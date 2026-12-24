#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
export_name.py — 国名神经网导出：PyTorch → JS 三工件
================================================================================
产出（models/）：
  fourrealms_name_v1.bin    FRN1 权重（js/nn_name.js 直读）
  fourrealms_name_v1.json   manifest：词表/维度/参数量/测试向量（加载即奇偶校验）

（本模型为 JS 专供的轻量字符 GRU，无 ONNX 需求；数值等价性由
 manifest.testVectors 在浏览器/Node 端强制复现保障，与策略网同一套防线。）
"""
import datetime
import hashlib
import json
import os
import sys

import torch

sys.stdout.reconfigure(line_buffering=True)
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from name_model import NameGRU, COND_DIM, RACES, IDEOS

MODELS = os.path.join(HERE, '..', 'models')
CKPT = os.path.join(HERE, 'checkpoints', 'name_best.pt')
VERSION = 'fourrealms_name_v1'


def export_js_weights(sd, path):
    """FRN1 二进制（与 export.py 策略网同一格式）"""
    tensors = []
    for name in sorted(sd.keys()):
        t = sd[name].detach().to(torch.float32).contiguous()
        tensors.append((name, list(t.shape), t.numpy()))
    total = 0
    with open(path, 'wb') as f:
        f.write(b'FRN1')
        f.write((1).to_bytes(2, 'little'))
        f.write((0).to_bytes(2, 'little'))
        f.write(len(tensors).to_bytes(4, 'little'))
        for name, shape, arr in tensors:
            nb = name.encode('utf-8')
            f.write(len(nb).to_bytes(4, 'little'))
            f.write(nb)
            f.write(len(shape).to_bytes(4, 'little'))
            for s in shape:
                f.write(int(s).to_bytes(4, 'little'))
            arr.tofile(f)
            total += arr.nbytes
    with open(path, 'rb') as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    return len(tensors), total, digest


def make_test_vectors(net, vocab, n=3):
    """确定性测试向量：cond + 逐步 charIdx → 最终步 logits（JS 逐步对齐）"""
    g = torch.Generator().manual_seed(20260102)
    V = len(vocab)
    vectors = []
    net.eval()
    cases = [
        ('human', 'shixi', [0, 12, 5]),        # BOS + 两字
        ('calamity', 'shenquan', [0, 30]),
        ('end', 'gonghe', [0, 61, 77, 3]),
    ]
    with torch.no_grad():
        for race, ideo, steps in cases[:n]:
            cond = torch.zeros(COND_DIM)
            cond[RACES.index(race)] = 1.0
            cond[4 + IDEOS.index(ideo)] = 1.0
            cond[9:] = torch.round(torch.randn(16, generator=g) * 1e4) / 1e4
            h1 = torch.zeros(1, net.H)
            h2 = torch.zeros(1, net.H)
            logits = None
            for ci in steps:
                logits, h1, h2 = net.step(torch.tensor([ci]), cond[None], h1, h2)
            # 词表抽样核对（合法字符必须有有限 logits——恒真，数值对齐才是重点）
            vectors.append({
                'input': {
                    'cond': [round(float(x), 6) for x in cond],
                    'steps': [{'charIdx': ci} for ci in steps],
                },
                'expect': {'logits': [round(float(x), 6) for x in logits[0]]},
            })
            assert len(vectors[-1]['expect']['logits']) == V
    return vectors


def main():
    ck = torch.load(CKPT, map_location='cpu', weights_only=False)
    vocab = ck['vocab']
    net = NameGRU(len(vocab))
    net.load_state_dict(ck['state_dict'])
    net.eval()
    n_par = sum(p.numel() for p in net.parameters())
    print(f'已加载 name_best.pt：val_loss={ck["val_loss"]:.4f} epoch={ck.get("epoch", "?")} · {n_par:,} 参数 · 词表 {len(vocab)}')

    os.makedirs(MODELS, exist_ok=True)
    sd = net.state_dict()

    # ── bin ──
    bin_path = os.path.join(MODELS, f'{VERSION}.bin')
    n_t, n_bytes, digest = export_js_weights(sd, bin_path)
    print(f'  bin: {n_t} 张量 · {n_bytes:,} B · sha256 {digest[:16]}…')

    # ── manifest ──
    vectors = make_test_vectors(net, vocab)
    manifest = {
        'version': VERSION,
        'kind': 'civ-name-gru',
        'arch': {'hidden': net.H, 'condDim': COND_DIM, 'layers': 2},
        'dims': {'vocab': len(vocab), 'hidden': net.H, 'condDim': COND_DIM,
                 'races': RACES, 'ideologies': IDEOS},
        'params': n_par,
        'trainedAt': datetime.datetime.now().strftime('%Y-%m-%d %H:%M'),
        'valLoss': round(float(ck['val_loss']), 4),
        'vocab': vocab,
        'testVectors': vectors,
    }
    json_path = os.path.join(MODELS, f'{VERSION}.json')
    with open(json_path, 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, separators=(',', ':'))
    print(f'  json: {os.path.getsize(json_path):,} B（含 {len(vectors)} 测试向量）')
    print('导出完成 → models/fourrealms_name_v1.{bin,json}')


if __name__ == '__main__':
    main()
