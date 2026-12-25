#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
export.py — 模型导出：PyTorch → ONNX（规范工件） + JS 权重（游戏运行时）
================================================================================
产出（models/ 目录）：
  fourrealms_policy_v4.onnx   ONNX 标准工件（动态 batch，供未来 onnxruntime-web 等）
  fourrealms_policy_v4.bin    JS 权重（FRN1 格式，js/nn.js 直读）
  fourrealms_policy_v4.json  manifest：维度/结构/哈希/测试向量（JS 端加载即奇偶校验）

三重校验：
  1. torch.onnx.export 后（若 onnx 可用）做图检查；
  2. onnxruntime（若可用）与 torch 前向逐值比对（< 1e-4）；
  3. 测试向量写入 manifest —— 浏览器/Node 端 js/nn.js 加载时必须复现（< 2e-3）。
"""
import datetime
import hashlib
import json
import os

import numpy as np
import torch

from model import (CivPolicyNet, SELF_DIM, PAIR_DIM, GLOBAL_DIM, MAX_OTHERS,
                   N_STRATEGIES, D_MODEL, N_HEADS, N_LAYERS)

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, '..', 'models')
CKPT = os.path.join(HERE, 'checkpoints', 'best.pt')
VERSION = 'fourrealms_policy_v4'


def make_test_vectors(net, n=4):
    """确定性测试向量（覆盖 0/1/3/7 有效邻邦与不同宏观条件）"""
    g = torch.Generator().manual_seed(20260101)
    masks = [[1] * 7, [1, 1, 1, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0, 0], [0] * 7]
    macro_acts = [0, 2, 4, 1]
    vectors = []
    net.eval()
    with torch.no_grad():
        for mask, ma in zip(masks, macro_acts):
            inp = {
                'self': torch.round(torch.randn(SELF_DIM, generator=g) * 1e4) / 1e4,
                'others': torch.round(torch.randn(MAX_OTHERS, PAIR_DIM, generator=g) * 1e4) / 1e4,
                'mask': torch.tensor(mask, dtype=torch.float32),
                'global': torch.round(torch.randn(GLOBAL_DIM, generator=g) * 1e4) / 1e4,
                'macroAct': ma,
            }
            out = net(inp['self'][None], inp['others'][None], inp['mask'][None],
                      inp['global'][None], torch.tensor([ma]))
            vectors.append({
                # others 扁平化（7×20 → 140），与 JS 端 Float32Array.from 对齐
                'input': {k: (v.reshape(-1).tolist() if k == 'others' else v.tolist()) if k != 'macroAct' else v
                          for k, v in inp.items()},
                'expect': {
                    'macro': out['macro'][0].tolist(),
                    'war': out['war'][0].reshape(-1).tolist(),
                    'doctrine': out['doctrine'][0].reshape(-1).tolist(),
                    'policy': out['policy'][0].tolist(),
                    # 与 js/nn.js forward 一致：expand 输出概率（sigmoid 后）
                    'expand': float(torch.sigmoid(out['expand'][0, 0])),
                },
            })
    return vectors


class ExportWrapper(torch.nn.Module):
    """ONNX 导出包装：扁平输入输出"""

    def __init__(self, net):
        super().__init__()
        self.net = net

    def forward(self, self_f, others_f, mask, global_f, macro_act):
        out = self.net(self_f, others_f, mask, global_f, macro_act)
        return out['macro'], out['war'], out['doctrine'], out['policy'], out['expand']


def export_js_weights(net, path):
    """FRN1 二进制：[magic][u16 ver][u16 pad][u32 n] + 每张量 {名, shape, f32 LE}"""
    sd = net.state_dict()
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


def main():
    net = CivPolicyNet()
    state = torch.load(CKPT, map_location='cpu', weights_only=True)
    net.load_state_dict(state['state_dict'])
    net.eval()
    n_par = sum(p.numel() for p in net.parameters())
    print(f'已加载 checkpoint：{n_par:,} 参数')

    os.makedirs(MODELS, exist_ok=True)

    # ── 1. ONNX（标准工件） ──
    onnx_path = os.path.join(MODELS, f'{VERSION}.onnx')
    try:
        wrapper = ExportWrapper(net)
        dummy = (torch.randn(1, SELF_DIM), torch.randn(1, MAX_OTHERS, PAIR_DIM),
                 torch.ones(1, MAX_OTHERS), torch.randn(1, GLOBAL_DIM), torch.tensor([0], dtype=torch.int64))
        torch.onnx.export(wrapper, dummy, onnx_path,
                          input_names=['self_f', 'others_f', 'mask', 'global_f', 'macro_act'],
                          output_names=['macro', 'war', 'doctrine', 'policy', 'expand'],
                          dynamic_axes={
                              'self_f': {0: 'B'}, 'others_f': {0: 'B'}, 'mask': {0: 'B'},
                              'global_f': {0: 'B'}, 'macro_act': {0: 'B'},
                              'macro': {0: 'B'}, 'war': {0: 'B'}, 'doctrine': {0: 'B'}, 'policy': {0: 'B'}, 'expand': {0: 'B'},
                          },
                          opset_version=17, do_constant_folding=True, dynamo=False)
        print(f'ONNX 导出: {os.path.relpath(onnx_path, MODELS)}（{os.path.getsize(onnx_path) // 1024} KB）')
    except Exception as e:
        print(f'⚠ ONNX 导出失败（不影响 JS 部署）: {e}')
        onnx_path = None

    # ── 2. onnxruntime 与 torch 前向逐值比对（可选） ──
    if onnx_path and os.path.exists(onnx_path):
        try:
            import onnxruntime as ort
            sess = ort.InferenceSession(onnx_path, providers=['CPUExecutionProvider'])
            g = torch.Generator().manual_seed(7)
            worst = 0.0
            for _ in range(5):
                s = torch.randn(3, SELF_DIM, generator=g)
                o = torch.randn(3, MAX_OTHERS, PAIR_DIM, generator=g)
                m = (torch.rand(3, MAX_OTHERS, generator=g) < 0.6).float()
                gl = torch.randn(3, GLOBAL_DIM, generator=g)
                ma = torch.randint(0, N_STRATEGIES, (3,), generator=g)
                with torch.no_grad():
                    ref = net(s, o, m, gl, ma)
                got = sess.run(None, {'self_f': s.numpy(), 'others_f': o.numpy(), 'mask': m.numpy(),
                                       'global_f': gl.numpy(), 'macro_act': ma.numpy()})
                for a, b in zip((ref['macro'], ref['war'], ref['doctrine'], ref['policy'], ref['expand']), got):
                    worst = max(worst, float(np.abs(a.numpy() - b).max()))
            print(f'ONNX Runtime ↔ PyTorch 一致性: max|Δ| = {worst:.2e} {"✓" if worst < 1e-4 else "✗"}')
            assert worst < 1e-4
        except ImportError:
            print('⚠ onnxruntime 未安装，跳过 ONNX 逐值校验（测试向量仍将校验 JS 端）')

    # ── 3. JS 权重 + manifest ──
    bin_path = os.path.join(MODELS, f'{VERSION}.bin')
    n_tensors, n_bytes, digest = export_js_weights(net, bin_path)
    print(f'JS 权重: {os.path.relpath(bin_path, MODELS)}（{n_tensors} 张量, {n_bytes / 1024:.0f} KB, sha256 {digest[:12]}…）')

    metrics_path = os.path.join(HERE, 'checkpoints', 'metrics.json')
    metrics = {}
    if os.path.exists(metrics_path):
        with open(metrics_path, encoding='utf-8') as f:
            metrics = json.load(f)

    manifest = {
        'version': VERSION,
        'trainedAt': datetime.datetime.now().strftime('%Y-%m-%d %H:%M'),
        'framework': f'PyTorch {torch.__version__}',
        'params': n_par,
        'specVersion': 'v4',   # 与 js/ai_features.js SPEC_VERSION 严格同步
        'dims': {'self': SELF_DIM, 'pair': PAIR_DIM, 'global': GLOBAL_DIM,
                 'maxOthers': MAX_OTHERS, 'strategies': N_STRATEGIES},
        'arch': {'dModel': D_MODEL, 'nHeads': N_HEADS, 'nLayers': N_LAYERS},
        'sha256': digest,
        'valAgreement': metrics.get('val_agreement', {}),
        'testVectors': make_test_vectors(net),
    }
    mj_path = os.path.join(MODELS, f'{VERSION}.json')
    with open(mj_path, 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, separators=(',', ':'))
    print(f'Manifest: {os.path.relpath(mj_path, MODELS)}（含 {len(manifest["testVectors"])} 组测试向量）')
    print('\n导出完成。游戏端加载即做 JS↔PyTorch 数值奇偶校验（见 js/ai_neural.js）。')


if __name__ == '__main__':
    main()
