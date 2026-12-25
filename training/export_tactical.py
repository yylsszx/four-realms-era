#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
export_tactical.py — 导出军团战术网（FRN1 权重 + manifest + 测试向量）
  产物：models/fourrealms_tactical_v2.{bin,json}
  （训练态 ONNX 可选导出——纯 MLP 极小，JS 逐算子推理为主链路）
"""
import json, os, random, sys
import numpy as np
import torch

sys.path.insert(0, os.path.dirname(__file__))
from train_tactical import TacticalNet, ACTIONS, OBS_DIM, ACT_DIM

VERSION = 'fourrealms_tactical_v2'
CKPT = os.path.join(os.path.dirname(__file__), 'checkpoints', 'tactical_best.pt')
OUT_DIR = os.path.join(os.path.dirname(__file__), '..', 'models')


def write_frn1(path, tensors):
    """[FRN1][u16 ver=1][u16 pad][u32 n] 每张量: [u32 名长][name][u32 ndim][dims][f32 LE]"""
    buf = bytearray()
    buf += b'FRN1'
    buf += (1).to_bytes(2, 'little')
    buf += (0).to_bytes(2, 'little')
    buf += len(tensors).to_bytes(4, 'little')
    for name, arr in tensors:
        nb = name.encode('utf-8')
        buf += len(nb).to_bytes(4, 'little')
        buf += nb
        buf += len(arr.shape).to_bytes(4, 'little')
        for d in arr.shape:
            buf += int(d).to_bytes(4, 'little')
        buf += arr.astype('<f4').tobytes()
    with open(path, 'wb') as f:
        f.write(bytes(buf))


def main():
    model = TacticalNet()
    model.load_state_dict(torch.load(CKPT, map_location='cpu'))
    model.eval()

    # 展平权重：net.{i}.weight / bias（Sequential）
    tensors = []
    sd = model.state_dict()
    for name in sorted(sd.keys(), key=lambda k: (int(k.split('.')[1]), 0 if 'weight' in k else 1)):
        tensors.append((name, sd[name].numpy()))
    n_params = sum(a.size for _, a in tensors)
    print(f'[export-tactical] 张量 {len(tensors)} · 参数 {n_params:,}')

    os.makedirs(OUT_DIR, exist_ok=True)
    bin_path = os.path.join(OUT_DIR, f'{VERSION}.bin')
    write_frn1(bin_path, tensors)

    # 测试向量（4 组随机输入）
    random.seed(2026)
    test_vectors = []
    for _ in range(4):
        rng_np = np.random.RandomState(random.randint(0, 99999))
        x = torch.tensor((rng_np.randn(1, OBS_DIM) * 0.7).astype(np.float32))
        with torch.no_grad():
            logits = model(x)
            probs = torch.softmax(logits, -1)[0]
        test_vectors.append({
            'input': np.round(x[0].numpy(), 5).tolist(),
            'expect': np.round(probs.numpy(), 6).tolist(),
        })

    manifest = {
        'version': VERSION,
        'kind': 'tactical-mlp',
        'arch': {'hidden': [128, 128, 96], 'activation': 'silu'},
        'dims': {'obs': OBS_DIM, 'actions': ACT_DIM},
        'actions': ACTIONS,
        'params': int(n_params),
        'trainedAt': __import__('datetime').datetime.now().strftime('%Y-%m-%d %H:%M'),
        'testVectors': test_vectors,
    }
    with open(os.path.join(OUT_DIR, f'{VERSION}.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    print(f'[export-tactical] → {bin_path} + manifest（含 {len(test_vectors)} 组测试向量）')


if __name__ == '__main__':
    main()
