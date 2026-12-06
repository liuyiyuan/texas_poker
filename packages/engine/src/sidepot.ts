import type { SeatNo } from './types.ts';
import { compareHands, type HandRank } from './evaluator.ts';

export interface PotLayer {
  index: number;
  kind: 'MAIN' | 'SIDE';
  amount: number;
  eligible: SeatNo[];
  from: number;
  to: number;
}

export interface PotEntry {
  seat: SeatNo;
  contribution: number;
  folded: boolean;
}

export interface Award {
  seat: SeatNo;
  amount: number;
  potIndex: number;
  kind: 'MAIN' | 'SIDE' | 'REFUND';
}

/**
 * 按本手累计投入分层建池。
 * 关键：金额用"全体玩家的 min(contribution, level) 差分"累加 —— 弃牌玩家的钱进池但不在 eligible 中。
 * 不变式：Σ layers.amount === Σ entries.contribution
 */
export function buildPots(entries: PotEntry[]): PotLayer[] {
  const levels = [...new Set(entries.map((e) => e.contribution))]
    .filter((v) => v > 0)
    .sort((a, b) => a - b);

  const layers: PotLayer[] = [];
  let prev = 0;
  let index = 0;

  for (const level of levels) {
    let amount = 0;
    for (const e of entries) {
      amount += Math.min(e.contribution, level) - Math.min(e.contribution, prev);
    }
    if (amount > 0) {
      layers.push({
        index,
        kind: index === 0 ? 'MAIN' : 'SIDE',
        amount,
        eligible: entries
          .filter((e) => !e.folded && e.contribution >= level)
          .map((e) => e.seat),
        from: prev,
        to: level,
      });
      index++;
    }
    prev = level;
  }
  return layers;
}

/**
 * 逐层分配。每层在 eligible 内比牌，平手均分，零头（odd chip）
 * 按「按钮左手起顺时针」顺序逐个发给赢家。
 *
 * @param ranks 已摊牌者的牌力；只剩一人时传空对象
 * @param orderFromButton 从按钮下家开始的座位顺时针序列
 */
export function allocatePots(
  layers: PotLayer[],
  entries: PotEntry[],
  ranks: Record<number, HandRank>,
  orderFromButton: SeatNo[],
): Award[] {
  const awards: Award[] = [];
  const entryBySeat = new Map(entries.map((e) => [e.seat, e]));

  for (const layer of layers) {
    const candidates = layer.eligible.filter((seat) => {
      const e = entryBySeat.get(seat);
      return e !== undefined && !e.folded;
    });

    // 罕见兜底：该层无人可赢（例如除全下者外全部弃牌且全下者投入不足）→ 按该层贡献比例退回
    if (candidates.length === 0) {
      refundLayer(layer, entries, awards);
      continue;
    }

    const winners =
      Object.keys(ranks).length === 0 ? candidates : pickWinners(candidates, ranks);

    const share = Math.floor(layer.amount / winners.length);
    let remainder = layer.amount - share * winners.length;

    for (const seat of winners) {
      if (share > 0) {
        awards.push({ seat, amount: share, potIndex: layer.index, kind: layer.kind });
      }
    }

    // 零头按按钮左手顺时针发，一次一个
    const ordered = [...winners].sort(
      (a, b) => orderFromButton.indexOf(a) - orderFromButton.indexOf(b),
    );
    let oi = 0;
    while (remainder > 0 && ordered.length > 0) {
      const seat = ordered[oi % ordered.length];
      awards.push({ seat, amount: 1, potIndex: layer.index, kind: layer.kind });
      remainder--;
      oi++;
    }
  }

  return awards;
}

function pickWinners(candidates: SeatNo[], ranks: Record<number, HandRank>): SeatNo[] {
  let best: HandRank | null = null;
  for (const seat of candidates) {
    const rank = ranks[seat];
    if (!rank) continue;
    if (best === null || compareHands(rank, best) > 0) best = rank;
  }
  if (best === null) return candidates;
  const winners = candidates.filter((seat) => {
    const rank = ranks[seat];
    return rank !== undefined && compareHands(rank, best as HandRank) === 0;
  });
  return winners.length > 0 ? winners : candidates;
}

function refundLayer(layer: PotLayer, entries: PotEntry[], awards: Award[]): void {
  const contributors = entries
    .map((e) => ({
      seat: e.seat,
      part: Math.min(e.contribution, layer.to) - Math.min(e.contribution, layer.from),
    }))
    .filter((c) => c.part > 0);

  const total = contributors.reduce((sum, c) => sum + c.part, 0);
  if (total <= 0) return;

  let given = 0;
  for (const c of contributors) {
    const amount = Math.floor((layer.amount * c.part) / total);
    if (amount > 0) {
      awards.push({ seat: c.seat, amount, potIndex: layer.index, kind: 'REFUND' });
      given += amount;
    }
  }
  let rest = layer.amount - given;
  // 余数给投入最多者（并列时按座位号，保证确定性）
  const sorted = [...contributors].sort((a, b) => b.part - a.part || a.seat - b.seat);
  let i = 0;
  while (rest > 0 && sorted.length > 0) {
    awards.push({ seat: sorted[i % sorted.length].seat, amount: 1, potIndex: layer.index, kind: 'REFUND' });
    rest--;
    i++;
  }
}

/** 钱包视角的净变动（把多笔 award 合并到座位） */
export function sumAwards(awards: Award[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const a of awards) out[a.seat] = (out[a.seat] ?? 0) + a.amount;
  return out;
}
