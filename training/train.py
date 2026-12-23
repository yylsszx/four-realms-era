#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
train.py — 行为克隆 + 优势加权精化（PyTorch）
================================================================================
教师 = 无头对局里的 Q 表决策器（collect.mjs 采集）；学生 = CivPolicyNet。

损失：
  · macro    —— 优势加权交叉熵（权重 = exp((R−R̄)/β)，R = 折扣回报流，
                让 BC 从"模仿每一步"升级为"模仿成功的那几步"，β = std(R)）
  · war      —— 槽0 交叉熵（类别权重逆频率，防多数类塌缩）
  · doctrine —— 槽0 交叉熵（类别权重；v3 新增：战争学说头）
  · policy   —— 交叉熵（类别权重）
  · expand   —— BCEWithLogits

自回归监督：war/doctrine/policy/expand 头以教师宏观动作为条件（macro_emb 输入），
与推理时序（宏观先行 → 条件化下层）一致。

用法：python3 train.py [--data training/data/episodes.jsonl] [--epochs 8]
产出：training/checkpoints/best.pt + metrics.json
"""
import argparse
import json
import math
import os
import random

import numpy as np
import torch
import torch.nn.functional as F

from model import CivPolicyNet, n_params, SELF_DIM, PAIR_DIM, GLOBAL_DIM, MAX_OTHERS

torch.manual_seed(42)
random.seed(42)
np.random.seed(42)
torch.set_num_threads(2)   # 沙盒 CPU 核数有限，避免线程争抢

HERE = os.path.dirname(os.path.abspath(__file__))


def load_dataset(path):
    """JSONL → 各头输入张量与标签"""
    rows = []
    with open(path, 'r', encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    kinds = [r for r in rows if r.get('kind') in ('macro', 'war', 'doctrine', 'policy', 'expand')]
    N = len(kinds)
    self_f = np.zeros((N, SELF_DIM), dtype=np.float32)
    others_f = np.zeros((N, MAX_OTHERS, PAIR_DIM), dtype=np.float32)
    mask_f = np.zeros((N, MAX_OTHERS), dtype=np.float32)
    global_f = np.zeros((N, GLOBAL_DIM), dtype=np.float32)
    label = np.full(N, -1, dtype=np.int64)          # expand 也用 int（0/1）；宏观 = 防抖前原始选择
    macro_act = np.zeros(N, dtype=np.int64)          # 自回归条件：决策时生效的宏观国策
    ret = np.full(N, np.nan, dtype=np.float32)      # 宏观回报
    kind_idx = np.zeros(N, dtype=np.int64)          # 0=macro 1=war 2=policy 3=expand 4=doctrine
    kind_map = {'macro': 0, 'war': 1, 'policy': 2, 'expand': 3, 'doctrine': 4}

    for i, r in enumerate(kinds):
        self_f[i] = r['self']
        others_f[i] = np.asarray(r['others'], dtype=np.float32).reshape(MAX_OTHERS, PAIR_DIM)
        mask_f[i] = np.asarray(r['mask'], dtype=np.float32)
        global_f[i] = r['global']
        # 宏观头监督 = 防抖前原始选择（防抖在游戏推理端同样保留，不能让它成为捷径特征）
        label[i] = int(r['raw']) if r['kind'] == 'macro' and r.get('raw') is not None else int(r['action'])
        macro_act[i] = int(r.get('macroAct', 0))
        kind_idx[i] = kind_map[r['kind']]
        if r['kind'] == 'macro' and r.get('return') is not None:
            ret[i] = r['return']

    # 数值卫生：任何 NaN → 0（防御性，特征层已保证有限，这里双保险）
    np.nan_to_num(self_f, copy=False); np.nan_to_num(others_f, copy=False); np.nan_to_num(global_f, copy=False)

    return (torch.from_numpy(self_f), torch.from_numpy(others_f), torch.from_numpy(mask_f),
            torch.from_numpy(global_f), torch.from_numpy(label), torch.from_numpy(ret),
            torch.from_numpy(kind_idx), torch.from_numpy(macro_act))


def class_weights(labels, n_classes, cap=4.0):
    cnt = torch.bincount(labels, minlength=n_classes).float()
    w = cnt.sum() / (cnt.clamp(min=1.0) * n_classes)
    return w.clamp(max=cap)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', default=os.path.join(HERE, 'data/episodes.jsonl'))
    ap.add_argument('--epochs', type=int, default=8)
    ap.add_argument('--batch', type=int, default=256)
    ap.add_argument('--lr', type=float, default=3e-4)
    ap.add_argument('--val-frac', type=float, default=0.05)
    args = ap.parse_args()

    self_f, others_f, mask_f, global_f, label, ret, kind_idx, macro_act = load_dataset(args.data)
    N = self_f.shape[0]
    print(f'数据集: {N} 条样本（macro={int((kind_idx==0).sum())} war={int((kind_idx==1).sum())} '
          f'policy={int((kind_idx==2).sum())} expand={int((kind_idx==3).sum())} doctrine={int((kind_idx==4).sum())}）')

    # 类别分布报告 + 类别权重
    w_macro = class_weights(label[kind_idx == 0], 5)
    w_war = class_weights(label[kind_idx == 1], 3)
    w_policy = class_weights(label[kind_idx == 2], 4)
    has_doctrine = (kind_idx == 4).any()
    w_doctrine = class_weights(label[kind_idx == 4], 5) if has_doctrine else None
    print('类别分布 macro :', torch.bincount(label[kind_idx == 0], minlength=5).tolist(), flush=True)
    print('类别分布 war   :', torch.bincount(label[kind_idx == 1], minlength=3).tolist(), flush=True)
    print('类别分布 policy:', torch.bincount(label[kind_idx == 2], minlength=4).tolist(), flush=True)
    if has_doctrine:
        print('类别分布 doctr :', torch.bincount(label[kind_idx == 4], minlength=5).tolist(), flush=True)
    print('expand fired  :', round(label[kind_idx == 3].float().mean().item(), 3), flush=True)

    # 优势权重（仅宏观）：w = exp((R − R̄)/β)，β = std(R)，裁剪 [0.25, 4]，均值归一
    adv_w = torch.ones(N)
    m_mask = kind_idx == 0
    R = ret[m_mask]
    valid = torch.isfinite(R)
    if valid.sum() > 10:
        Rv = R[valid]
        beta = Rv.std().clamp(min=0.1)
        w = torch.exp((Rv - Rv.mean()) / beta).clamp(0.25, 4.0)
        w = w / w.mean().clamp(min=1e-8)
        adv_w[m_mask.nonzero().squeeze(1)[valid]] = w
    print(f'优势权重: mean={adv_w[m_mask].mean():.3f} max={adv_w[m_mask].max():.3f} min={adv_w[m_mask].min():.3f}', flush=True)

    # 划分
    perm = torch.randperm(N)
    n_val = max(500, int(N * args.val_frac))
    val_idx, tr_idx = perm[:n_val], perm[n_val:]

    net = CivPolicyNet()
    print(f'网络参数量: {n_params(net):,}', flush=True)

    opt = torch.optim.Adam(net.parameters(), lr=args.lr)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=args.epochs * ((len(tr_idx) + args.batch - 1) // args.batch))
    best_val, best_state, patience = -1e9, None, 0

    def evaluate(net, idx):
        net.eval()
        agree = {'macro': [], 'war': [], 'doctrine': [], 'policy': [], 'expand': []}
        losses = []
        with torch.no_grad():
            for s in range(0, len(idx), args.batch):
                b = idx[s:s + args.batch]
                out = net(self_f[b], others_f[b], mask_f[b], global_f[b], macro_act[b])
                lm = F.cross_entropy(out['macro'][kind_idx[b] == 0], label[b][kind_idx[b] == 0]) if (kind_idx[b] == 0).any() else 0
                lw = F.cross_entropy(out['war'][:, 0, :][kind_idx[b] == 1], label[b][kind_idx[b] == 1]) if (kind_idx[b] == 1).any() else 0
                ld = F.cross_entropy(out['doctrine'][:, 0, :][kind_idx[b] == 4], label[b][kind_idx[b] == 4]) if (kind_idx[b] == 4).any() else 0
                lp = F.cross_entropy(out['policy'][kind_idx[b] == 2], label[b][kind_idx[b] == 2]) if (kind_idx[b] == 2).any() else 0
                le = F.binary_cross_entropy_with_logits(out['expand'].squeeze(-1)[kind_idx[b] == 3],
                                                         label[b][kind_idx[b] == 3].float()) if (kind_idx[b] == 3).any() else 0
                cnt = torch.bincount(kind_idx[b], minlength=5).float() + 1e-9
                losses.append((lm * cnt[0] + lw * cnt[1] + lp * cnt[2] + le * cnt[3] + ld * cnt[4]) / cnt.sum())
                for k, sel in (('macro', 0), ('war', 1), ('policy', 2), ('expand', 3), ('doctrine', 4)):
                    m = kind_idx[b] == sel
                    if m.any():
                        if k == 'expand':
                            pred = (out['expand'].squeeze(-1)[m] > 0).long()
                        elif k == 'war':
                            pred = out['war'][:, 0, :][m].argmax(-1)
                        elif k == 'doctrine':
                            pred = out['doctrine'][:, 0, :][m].argmax(-1)
                        else:
                            pred = out[k][m].argmax(-1)
                        agree[k].append((pred == label[b][m]).float().mean().item())
        net.train()
        return sum(losses) / max(1, len(losses)), {k: (sum(v) / len(v) if v else float('nan')) for k, v in agree.items()}

    print('\n开始训练……', flush=True)
    for ep in range(1, args.epochs + 1):
        net.train()
        order = tr_idx[torch.randperm(len(tr_idx))]
        ep_loss, steps = 0.0, 0
        for s in range(0, len(order), args.batch):
            b = order[s:s + args.batch]
            out = net(self_f[b], others_f[b], mask_f[b], global_f[b], macro_act[b])
            loss = 0
            m = kind_idx[b] == 0
            if m.any():
                loss = loss + (F.cross_entropy(out['macro'][m], label[b][m], weight=w_macro, reduction='none')
                               * adv_w[b][m]).sum() / adv_w[b][m].sum()
            m = kind_idx[b] == 1
            if m.any():
                loss = loss + F.cross_entropy(out['war'][:, 0, :][m], label[b][m], weight=w_war)
            m = kind_idx[b] == 2
            if m.any():
                loss = loss + F.cross_entropy(out['policy'][m], label[b][m], weight=w_policy)
            m = kind_idx[b] == 3
            if m.any():
                loss = loss + F.binary_cross_entropy_with_logits(out['expand'].squeeze(-1)[m], label[b][m].float())
            m = kind_idx[b] == 4
            if m.any():
                loss = loss + F.cross_entropy(out['doctrine'][:, 0, :][m], label[b][m], weight=w_doctrine)
            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 5.0)
            opt.step()
            sched.step()
            ep_loss += loss.item(); steps += 1

        if ep % 2 == 0 or ep == args.epochs:
            val_loss, agree = evaluate(net, val_idx)
        else:
            val_loss, agree = float('nan'), {'macro': -1, 'war': -1, 'doctrine': -1, 'policy': -1, 'expand': -1}
        marker = ''
        score = sum(v for v in agree.values() if v == v)   # NaN 跳过（无该类样本）
        if score > best_val:
            best_val, patience, marker = score, 0, '  ← best'
            best_state = {k: v.detach().clone() for k, v in net.state_dict().items()}
        else:
            patience += 1
        print(f'epoch {ep:3d}  train {ep_loss / max(1, steps):.4f}  val {val_loss:.4f}  '
              f"agree macro={agree['macro']:.3f} war={agree['war']:.3f} doctr={agree['doctrine']:.3f} "
              f"policy={agree['policy']:.3f} expand={agree['expand']:.3f}{marker}")
        if patience >= 5:
            print('早停：验证集总一致率 5 个评估周期未提升', flush=True)
            break

    ckpt_dir = os.path.join(HERE, 'checkpoints')
    os.makedirs(ckpt_dir, exist_ok=True)
    torch.save({'state_dict': best_state}, os.path.join(ckpt_dir, 'best.pt'))

    # 终评
    net.load_state_dict(best_state)
    val_loss, agree = evaluate(net, val_idx)
    metrics = {
        'samples': N,
        'by_kind': {k: int((kind_idx == i).sum()) for k, i in (('macro', 0), ('war', 1), ('policy', 2), ('expand', 3), ('doctrine', 4))},
        'val_agreement': {k: round(v, 4) for k, v in agree.items()},
        'params': n_params(net),
        'adv_weight_beta': 'std(R)',
    }
    with open(os.path.join(ckpt_dir, 'metrics.json'), 'w', encoding='utf-8') as f:
        json.dump(metrics, f, ensure_ascii=False, indent=2)
    print('\n最终验证一致率:', {k: round(v, 4) for k, v in agree.items()}, flush=True)
    print(f'已保存: {ckpt_dir}/best.pt + metrics.json', flush=True)


if __name__ == '__main__':
    main()
