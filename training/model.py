#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
model.py — 四界纪元 · 神经决策系统 v3（MicroStar 式 AlphaStar-lite，PyTorch）
================================================================================
适配文明引擎的观测/动作空间（与 js/ai_features.js v3 严格对应）：

  观测                          维度
  ─ self   自身国势实体向量      48   (含种族/国策/经济周期 one-hot + 趋势量)
  ─ others 邻邦实体向量        7×20   (双边关系 + 对手内情 + 对方学说)
  ─ mask   邻邦有效位             7   (不足 7 邦补零并遮蔽注意力)
  ─ global 全球态势向量          11   (压力/相位/浪潮/周期/占用/支配/伟业动能)

  网络（预归一化 Transformer，实体 = [自身, 邻邦×7, 全球]）
  ─ enc_self / enc_pair / enc_global   MLP(→160) → d_model=96
  ─ encoder  3 × (MHA(6头) + FFN(224)) 排列等变，无位置编码
  ─ macro_emb  宏观动作嵌入（自回归条件：下层动作头以宏观决策为条件）

  动作头（自回归，对应 HRL-IM/CBS 的「军队整体 → 单单位」层级）
  ─ head_macro  宏观国策      5   开拓/内政/征伐/守成/远殖
  ─ head_war    战和动作      3   维持/升级/缓和 —— 每邻邦一个槽位
  ─ head_doctrine 战争学说    5   闪击/消耗/围攻/守御/游击 —— 每邻邦一槽（v3）
  ─ head_policy 政策取向      4   战时动员/生息养民/兴学重教/休养生息
  ─ head_expand 扩张门        1   sigmoid 概率

  推理时序：宏观 → (以宏观为条件) → 战和/学说/政策/扩张，与游戏回合序一致。

参数量 ≈ 348K（fp32 约 1.4MB），浏览器内单次前向 ~2ms。
"""
import torch
import torch.nn as nn

# 与 js/ai_features.js v3 严格一致（导出时经 manifest 双向校验）
SELF_DIM, PAIR_DIM, GLOBAL_DIM, MAX_OTHERS, N_STRATEGIES, N_DOCTRINES = 48, 20, 11, 7, 5, 5
D_MODEL, N_HEADS, N_LAYERS, D_FF, ENC_HID = 96, 6, 3, 224, 160


class Block(nn.Module):
    """预归一化 Transformer 块：x + MHA(LN(x))，x + FFN(LN(x))"""

    def __init__(self, d_model=D_MODEL, n_heads=N_HEADS, d_ff=D_FF):
        super().__init__()
        self.ln1 = nn.LayerNorm(d_model)
        self.q = nn.Linear(d_model, d_model)
        self.k = nn.Linear(d_model, d_model)
        self.v = nn.Linear(d_model, d_model)
        self.proj = nn.Linear(d_model, d_model)
        self.ln2 = nn.LayerNorm(d_model)
        self.ffn = nn.Sequential(nn.Linear(d_model, d_ff), nn.SiLU(), nn.Linear(d_ff, d_model))

    def forward(self, x, key_pad):  # x [B,N,D], key_pad [B,N] (1=有效, 0=遮蔽)
        h = self.ln1(x)
        B, N, D = h.shape
        H, dh = N_HEADS, D_MODEL // N_HEADS
        q = self.q(h).view(B, N, H, dh).transpose(1, 2)          # [B,H,N,dh]
        k = self.k(h).view(B, N, H, dh).transpose(1, 2)
        v = self.v(h).view(B, N, H, dh).transpose(1, 2)
        att = (q @ k.transpose(-2, -1)) * (dh ** -0.5)           # [B,H,N,N]
        att = att.masked_fill(key_pad[:, None, None, :] == 0, -1e9)
        att = att.softmax(dim=-1)
        out = (att @ v).transpose(1, 2).contiguous().view(B, N, D)
        x = x + self.proj(out)
        x = x + self.ffn(self.ln2(x))
        return x


class CivPolicyNet(nn.Module):
    """四界纪元文明决策网络 v3（MicroStar 式 AlphaStar-lite）"""

    def __init__(self):
        super().__init__()
        self.enc_self = nn.Sequential(nn.Linear(SELF_DIM, ENC_HID), nn.SiLU(), nn.Linear(ENC_HID, D_MODEL))
        self.enc_pair = nn.Sequential(nn.Linear(PAIR_DIM, ENC_HID), nn.SiLU(), nn.Linear(ENC_HID, D_MODEL))
        self.enc_glob = nn.Sequential(nn.Linear(GLOBAL_DIM, ENC_HID), nn.SiLU(), nn.Linear(ENC_HID, D_MODEL))
        self.macro_emb = nn.Embedding(N_STRATEGIES, D_MODEL)
        self.blocks = nn.ModuleList([Block() for _ in range(N_LAYERS)])
        self.ln_f = nn.LayerNorm(D_MODEL)
        self.head_macro = nn.Sequential(nn.Linear(D_MODEL, 64), nn.SiLU(), nn.Linear(64, N_STRATEGIES))
        self.head_war = nn.Sequential(nn.Linear(D_MODEL * 2, 96), nn.SiLU(), nn.Linear(96, 3))
        self.head_doctrine = nn.Sequential(nn.Linear(D_MODEL * 2, 96), nn.SiLU(), nn.Linear(96, N_DOCTRINES))
        self.head_policy = nn.Sequential(nn.Linear(D_MODEL, 64), nn.SiLU(), nn.Linear(64, 4))
        self.head_expand = nn.Sequential(nn.Linear(D_MODEL, 64), nn.SiLU(), nn.Linear(64, 1))

    def forward(self, self_f, others_f, mask, global_f, macro_act=None):
        """
        self_f [B,48] others_f [B,7,20] mask [B,7] global_f [B,11]
        macro_act [B] int64 —— 自回归条件（训练=教师动作；推理=已选宏观动作；None=零向量）
        """
        B = self_f.shape[0]
        tokens = torch.cat([self.enc_self(self_f)[:, None],
                            self.enc_pair(others_f),
                            self.enc_glob(global_f)[:, None]], dim=1)        # [B, 9, D]
        n = tokens.shape[1]
        key_pad = torch.cat([torch.ones(B, 1, device=self_f.device),
                             mask,
                             torch.ones(B, 1, device=self_f.device)], dim=1)
        for blk in self.blocks:
            tokens = blk(tokens, key_pad)
        tokens = self.ln_f(tokens)

        self_tok = tokens[:, 0]
        others_tok = tokens[:, 1:n - 1]                                    # [B, 7, D]

        # 宏观头：仅凭观测（决策序第一位）
        macro_logits = self.head_macro(self_tok)

        # 自回归条件：宏观动作嵌入注入下层上下文
        if macro_act is None:
            cond = torch.zeros(B, D_MODEL, device=self_f.device)
        else:
            cond = self.macro_emb(macro_act)
        ctx = self_tok + cond                                              # [B, D]

        # 战和头 / 学说头：自身上下文 ⊕ 每个邻邦槽 → [B, 7, 3] / [B, 7, 5]
        pair_in = torch.cat([ctx[:, None, :].expand(-1, MAX_OTHERS, -1), others_tok], dim=-1)
        war_logits = self.head_war(pair_in)
        doctrine_logits = self.head_doctrine(pair_in)

        policy_logits = self.head_policy(ctx)
        expand_logit = self.head_expand(ctx)
        return {'macro': macro_logits, 'war': war_logits, 'doctrine': doctrine_logits,
                'policy': policy_logits, 'expand': expand_logit}


def n_params(model) -> int:
    return sum(p.numel() for p in model.parameters())


if __name__ == '__main__':
    net = CivPolicyNet()
    print('参数量:', n_params(net), f'({n_params(net) * 4 / 1024:.0f} KB fp32)')
    x_self = torch.randn(3, SELF_DIM)
    x_others = torch.randn(3, MAX_OTHERS, PAIR_DIM)
    x_mask = torch.tensor([[1, 1, 0, 0, 0, 0, 0], [1, 1, 1, 1, 0, 0, 0], [1, 0, 0, 0, 0, 0, 0]], dtype=torch.float32)
    x_glob = torch.randn(3, GLOBAL_DIM)
    out = net(x_self, x_others, x_mask, x_glob, torch.tensor([0, 1, 2]))
    for k, v in out.items():
        print(k, tuple(v.shape))
    # 排列等变性检验：交换两个有效邻邦槽位，宏观测不受影响
    perm = x_others[0:1].clone()[:, [1, 0, 2, 3, 4, 5, 6], :]
    out_a = net(x_self[0:1], x_others[0:1], x_mask[0:1], x_glob[0:1], torch.tensor([0]))['macro']
    out_b = net(x_self[0:1], perm, x_mask[0:1], x_glob[0:1], torch.tensor([0]))['macro']
    print('排列等变(宏观测不变):', torch.allclose(out_a, out_b, atol=1e-6))
