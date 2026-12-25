#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
train_tactical.py — 军团战术神经网络训练（fourrealms_tactical_v1）
  MLP 36 → 128 → 128 → 96 → 8（SiLU），行为克隆（类平衡加权）
  数据：training/data/tactical.jsonl（{obs:[36], a:int}）
用法：python3 training/train_tactical.py [--epochs 12]
"""
import argparse, json, math, os, random, sys
import torch
import torch.nn as nn

sys.path.insert(0, os.path.dirname(__file__))
OBS_DIM, ACT_DIM = 36, 8
ACTIONS = ['advance', 'siege', 'intercept', 'defend', 'suppress', 'drill', 'rest', 'retreat']


class TacticalNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(OBS_DIM, 128), nn.SiLU(),
            nn.Linear(128, 128), nn.SiLU(),
            nn.Linear(128, 96), nn.SiLU(),
            nn.Linear(96, ACT_DIM),
        )

    def forward(self, x):
        return self.net(x)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', default='training/data/tactical.jsonl')
    ap.add_argument('--epochs', type=int, default=12)
    ap.add_argument('--batch', type=int, default=512)
    ap.add_argument('--lr', type=float, default=2e-3)
    ap.add_argument('--threads', type=int, default=2)
    args = ap.parse_args()

    torch.set_num_threads(args.threads)
    random.seed(42)
    torch.manual_seed(42)

    # ── 数据 ──
    obs_l, act_l = [], []
    with open(args.data, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            r = json.loads(line)
            obs_l.append(r['obs'])
            act_l.append(r['a'])
    X = torch.tensor(obs_l, dtype=torch.float32)
    Y = torch.tensor(act_l, dtype=torch.long)
    n = X.shape[0]
    perm = torch.randperm(n)
    X, Y = X[perm], Y[perm]
    n_val = max(512, n // 12)
    Xv, Yv, Xt, Yt = X[:n_val], Y[:n_val], X[n_val:], Y[n_val:]
    print(f'[tactical] 数据 {n} 条（训 {len(Xt)} / 验 {len(Xv)}）', flush=True)

    # 类平衡权重（防任务塌缩到 drill/defend）
    cls_n = torch.bincount(Yt, minlength=ACT_DIM).float()
    cls_w = (cls_n.sum() / cls_n.clamp(min=1)) ** 0.5
    cls_w = cls_w / cls_w.mean()
    print(f'[tactical] 类分布 {cls_n.long().tolist()} · 权重 {[round(w, 2) for w in cls_w.tolist()]}', flush=True)

    model = TacticalNet()
    print(f'[tactical] 参数量 {sum(p.numel() for p in model.parameters()):,}', flush=True)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=args.epochs * ((len(Xt) + args.batch - 1) // args.batch))
    crit = nn.CrossEntropyLoss(weight=cls_w)

    best_acc, best_state = 0.0, None
    for ep in range(1, args.epochs + 1):
        model.train()
        perm_t = torch.randperm(len(Xt))
        tot_loss = 0.0
        for i in range(0, len(Xt), args.batch):
            idx = perm_t[i:i + args.batch]
            xb, yb = Xt[idx], Yt[idx]
            logits = model(xb)
            loss = crit(logits, yb)
            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            sched.step()
            tot_loss += loss.item() * len(idx)
        model.eval()
        with torch.no_grad():
            pred = model(Xv).argmax(1)
            acc = (pred == Yv).float().mean().item()
            per = [(pred[Yv == k] == k).float().mean().item() if (Yv == k).any() else 0 for k in range(ACT_DIM)]
        print(f'[tactical] epoch {ep:02d} loss {tot_loss / len(Xt):.4f} val_acc {acc:.4f} per_act {[round(p, 2) for p in per]}', flush=True)
        if acc > best_acc:
            best_acc = acc
            best_state = {k: v.detach().clone() for k, v in model.state_dict().items()}

    if best_state:
        model.load_state_dict(best_state)
    torch.save(model.state_dict(), os.path.join(os.path.dirname(__file__), 'checkpoints', 'tactical_best.pt'))
    # 类别宏一致率（各任务一致率均值——对齐主网评价口径）
    model.eval()
    with torch.no_grad():
        pred = model(Xv).argmax(1)
        per = [(pred[Yv == k] == k).float().mean().item() if (Yv == k).any() else 0 for k in range(ACT_DIM)]
    macro = sum(per) / len(per)
    print(f'[tactical] best val_acc {best_acc:.4f} macro {macro:.4f} → checkpoints/tactical_best.pt', flush=True)


if __name__ == '__main__':
    main()
