#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
train_name.py — 国名神经网训练
================================================================================
语料 training/corpus_names.jsonl（gen_name_corpus.mjs 产出）。
交叉熵教师强制；val 5% 早停；沙箱 CPU 受限 → threads=2、小批次快跑。
产出 training/checkpoints/name_best.pt。
"""
import json
import os
import sys
import time

import torch
import torch.nn as nn

sys.stdout.reconfigure(line_buffering=True)
torch.set_num_threads(2)

HERE = os.path.dirname(os.path.abspath(__file__))
from name_model import NameGRU, COND_DIM, RACES, IDEOS

CORPUS = os.path.join(HERE, 'corpus_names.jsonl')
CKPT = os.path.join(HERE, 'checkpoints', 'name_best.pt')

EPOCHS = 16
BATCH = 256
LR = 3e-3
VAL_SPLIT = 0.05
PATIENCE = 4
SEED_NOISE_STD = 1.0     # 每个样本每次取用重采 → 模型学会边际化噪声（类隐变量正则）


def build_vocab(rows):
    chars = set()
    for r in rows:
        chars.update(r['name'])
    vocab = ['<BOS>', '<EOS>'] + sorted(chars)
    stoi = {c: i for i, c in enumerate(vocab)}
    return vocab, stoi


def main():
    t0 = time.time()
    rows = [json.loads(line) for line in open(CORPUS, encoding='utf-8')]
    print(f'语料 {len(rows)} 条')
    vocab, stoi = build_vocab(rows)
    V = len(vocab)
    print(f'词表 {V}（含 BOS/EOS）')

    def encode(r):
        cond = torch.zeros(COND_DIM)
        cond[RACES.index(r['race'])] = 1.0
        cond[4 + IDEOS.index(r['ideology'])] = 1.0
        seq = [0] + [stoi[ch] for ch in r['name']]      # BOS + name
        tgt = [stoi[ch] for ch in r['name']] + [1]      # name + EOS
        return cond, seq, tgt

    data = [encode(r) for r in rows]
    n_val = int(len(data) * VAL_SPLIT)
    val, train = data[:n_val], data[n_val:]
    print(f'训练 {len(train)} · 验证 {len(val)}')

    net = NameGRU(V)
    n_par = sum(p.numel() for p in net.parameters())
    print(f'NameGRU 参数量 {n_par:,}')

    opt = torch.optim.Adam(net.parameters(), lr=LR)
    lossfn = nn.CrossEntropyLoss()
    g = torch.Generator().manual_seed(7)

    def run_epoch(split, training):
        net.train(training)
        total, count = 0.0, 0
        order = torch.randperm(len(split), generator=g).tolist() if training else range(len(split))
        for s in range(0, len(order), BATCH):
            idxs = order[s:s + BATCH]
            B = len(idxs)
            conds = torch.stack([split[i][0] for i in idxs])
            maxlen = max(len(split[i][1]) for i in idxs)
            seqs = torch.zeros(B, maxlen, dtype=torch.long)       # 0=BOS 填充（被 loss mask 掉）
            tgts = torch.zeros(B, maxlen, dtype=torch.long)
            lens = torch.tensor([len(split[i][1]) for i in idxs])
            for b, i in enumerate(idxs):
                _, seq, tgt = split[i]
                seqs[b, :len(seq)] = torch.tensor(seq)
                tgts[b, :len(tgt)] = torch.tensor(tgt)
            # 每样本重采 seed 噪声（训练态）；验证固定均值 0（推理分布更平滑）
            if training:
                conds = conds.clone()
                conds[:, 9:] = torch.randn(B, 16, generator=g) * SEED_NOISE_STD
            h1 = torch.zeros(B, net.H)
            h2 = torch.zeros(B, net.H)
            logits = net(seqs, conds, h1, h2)                       # [B, T, V]
            mask = (torch.arange(maxlen)[None, :] < lens[:, None])
            loss = lossfn(logits[mask], tgts[mask])
            if training:
                opt.zero_grad()
                loss.backward()
                torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0)
                opt.step()
            total += loss.item() * B
            count += B
        return total / max(1, count)

    best, bad = float('inf'), 0
    for ep in range(1, EPOCHS + 1):
        te = time.time()
        tr_loss = run_epoch(train, True)
        va_loss = run_epoch(val, False)
        star = ''
        if va_loss < best - 1e-4:
            best, bad = va_loss, 0
            os.makedirs(os.path.dirname(CKPT), exist_ok=True)
            torch.save({'state_dict': net.state_dict(), 'val_loss': va_loss, 'vocab': vocab,
                        'epoch': ep}, CKPT)
            star = ' ★保存'
        else:
            bad += 1
        print(f'epoch {ep:2d}/{EPOCHS}  train {tr_loss:.4f}  val {va_loss:.4f}  '
              f'({time.time() - te:.0f}s){star}')
        if bad >= PATIENCE:
            print(f'早停（val 连续 {PATIENCE} 轮无改善）')
            break
    print(f'完成：best val {best:.4f} · 总耗时 {time.time() - t0:.0f}s → {CKPT}')


if __name__ == '__main__':
    main()
