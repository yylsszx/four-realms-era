#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
name_model.py — 国名神经网（NameGRU）
================================================================================
两层 GRU 字符模型，与 js/nn_name.js 逐算子对齐：

    步输入 L1: x = [onehot(字符 V) | cond(25)]   → in1 = V + 25
    步输入 L2: x = [h1_new | cond(25)]           → in2 = H + 25
    输出:      h2_new → Linear(H → V) 下一字符 logits

cond(25) = race one-hot(4) + ideology one-hot(5) + seed 噪声(16)

state_dict 键与 js/nn_name.js NameNet.REQUIRED 一一对应：
    gru1.weight_ih / gru1.weight_hh / gru1.bias_ih / gru1.bias_hh
    gru2.* / head.weight / head.bias
"""
import torch
import torch.nn as nn

HIDDEN = 96
COND_DIM = 25           # race(4) + ideo(5) + seed(16)
RACES = ['human', 'calamity', 'nether', 'end']
IDEOS = ['shanrang', 'shixi', 'shenquan', 'buluo', 'gonghe']


class NameGRU(nn.Module):
    def __init__(self, vocab_size, hidden=HIDDEN):
        super().__init__()
        self.V = vocab_size
        self.H = hidden
        self.gru1 = nn.GRUCell(vocab_size + COND_DIM, hidden)
        self.gru2 = nn.GRUCell(hidden + COND_DIM, hidden)
        self.head = nn.Linear(hidden, vocab_size)

    def step(self, char_idx, cond, h1, h2):
        """单步（batch 维任意）。cond: [B, 25]；h1/h2: [B, H]"""
        B = char_idx.shape[0]
        onehot = torch.zeros(B, self.V, device=char_idx.device)
        onehot.scatter_(1, char_idx[:, None], 1.0)
        x1 = torch.cat([onehot, cond], dim=1)
        h1n = self.gru1(x1, h1)
        x2 = torch.cat([h1n, cond], dim=1)
        h2n = self.gru2(x2, h2)
        logits = self.head(h2n)
        return logits, h1n, h2n

    def forward(self, char_seq, cond, h1, h2):
        """教师强制整序列（训练用）。char_seq: [B, T]（含 BOS，不含 EOS）。"""
        logits_all = []
        for t in range(char_seq.shape[1]):
            logits, h1, h2 = self.step(char_seq[:, t], cond, h1, h2)
            logits_all.append(logits)
        return torch.stack(logits_all, dim=1)     # [B, T, V]

    @torch.no_grad()
    def generate(self, race, ideology, seed, temp=0.92, max_len=6, vocab=None, allowed_fn=None):
        """采样（PyTorch 侧自检用；与 JS 端 name_neural.js 同构）"""
        if vocab is None:
            return ''
        self.eval()
        cond = torch.zeros(1, COND_DIM)
        cond[0, RACES.index(race)] = 1.0
        cond[0, 4 + IDEOS.index(ideology)] = 1.0
        g = torch.Generator().manual_seed(seed)
        cond[0, 9:] = torch.randn(16, generator=g) * 1.0
        h1 = torch.zeros(1, self.H)
        h2 = torch.zeros(1, self.H)
        idx = 0   # BOS
        out = []
        for _ in range(max_len):
            logits, h1, h2 = self.step(torch.tensor([idx]), cond, h1, h2)
            if allowed_fn is not None:
                mask = torch.full_like(logits, float('-inf'))
                allowed, eos = allowed_fn(''.join(out))
                for i, ch in enumerate(vocab):
                    if ch in allowed or (eos and i == 1):
                        mask[0, i] = logits[0, i]
                logits = mask
            probs = torch.softmax(logits / temp, dim=-1)
            idx = int(torch.multinomial(probs, 1))
            if idx == 1:      # EOS
                break
            out.append(vocab[idx])
        return ''.join(out)
