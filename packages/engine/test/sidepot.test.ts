import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPots, allocatePots, sumAwards, type PotEntry } from '../src/sidepot.ts';
import { evaluate5, type HandRank } from '../src/evaluator.ts';
import { parseCards } from '../src/cards.ts';

const E: PotEntry[] = [
  { seat: 0, contribution: 1000, folded: false },
  { seat: 1, contribution: 3000, folded: false },
  { seat: 2, contribution: 5000, folded: false },
];

function rankOf(text: string): HandRank {
  return evaluate5(parseCards(text));
}

const RANK_A_WEAK = rankOf('2s 3h 4d 5c 7s'); // 高牌
const RANK_B_MID = rankOf('Ks Kh 9d 8c 7s'); // 一对 K
const RANK_C_BEST = rankOf('As Ah Ad 8c 7s'); // 三条 A

test('POT-001：按投入分层，Σ层金额 = Σ投入', () => {
  const pots = buildPots(E);
  assert.equal(pots.length, 3);
  assert.deepEqual(
    pots.map((p) => p.amount),
    [3000, 4000, 2000],
  );
  assert.deepEqual(pots[0].eligible, [0, 1, 2]);
  assert.deepEqual(pots[1].eligible, [1, 2]);
  assert.deepEqual(pots[2].eligible, [2]);
  assert.equal(pots.reduce((s, p) => s + p.amount, 0), 9000);
});

test('POT-001：C 最强时通吃全部三层', () => {
  const pots = buildPots(E);
  const awards = allocatePots(pots, E, { 0: RANK_A_WEAK, 1: RANK_B_MID, 2: RANK_C_BEST }, [0, 1, 2]);
  assert.deepEqual(sumAwards(awards), { 2: 9000 });
});

test('POT-001：A 只能赢主池，B 赢边池1，C 赢边池2', () => {
  const pots = buildPots(E);
  const awards = allocatePots(pots, E, { 0: RANK_C_BEST, 1: RANK_B_MID, 2: RANK_A_WEAK }, [0, 1, 2]);
  // seat0 的三条 A 最强 → 主池 3000；seat1 一对 K 赢边池1 4000；seat2 高牌只赢边池2 2000
  assert.deepEqual(sumAwards(awards), { 0: 3000, 1: 4000, 2: 2000 });
});

test('平手均分 + 零头给按钮左手第一位', () => {
  const entries: PotEntry[] = [
    { seat: 0, contribution: 501, folded: false },
    { seat: 1, contribution: 501, folded: false },
    { seat: 2, contribution: 501, folded: false },
  ];
  const tie = rankOf('As Kd Qh Jc Ts');
  const pots = buildPots(entries);
  assert.equal(pots.length, 1);
  assert.equal(pots[0].amount, 1503);

  // 按钮左手顺序：1 → 2 → 0，因此 1 拿零头
  const awards = allocatePots(pots, entries, { 0: tie, 1: tie, 2: rankOf('2s 3h 4d 6c 8s') }, [1, 2, 0]);
  assert.deepEqual(sumAwards(awards), { 0: 751, 1: 752 });
});

test('弃牌玩家的钱进池但不可赢', () => {
  const entries: PotEntry[] = [
    { seat: 0, contribution: 1000, folded: true },
    { seat: 1, contribution: 500, folded: false },
    { seat: 2, contribution: 500, folded: false },
  ];
  const pots = buildPots(entries);
  assert.equal(pots.reduce((s, p) => s + p.amount, 0), 2000);
  assert.deepEqual(pots[0].eligible, [1, 2]);

  const awards = allocatePots(
    pots,
    entries,
    { 1: RANK_B_MID, 2: RANK_A_WEAK },
    [1, 2, 0],
  );
  // 主池 1500 归 seat1；超过全下者的 500 无人可赢 → 退还给唯一贡献者 seat0
  assert.deepEqual(sumAwards(awards), { 0: 500, 1: 1500 });
});

test('边池全部由全下者贡献且无人可赢时按贡献比例退回', () => {
  const entries: PotEntry[] = [
    { seat: 0, contribution: 2000, folded: true },
    { seat: 1, contribution: 300, folded: false },
  ];
  const pots = buildPots(entries);
  const awards = allocatePots(pots, entries, { 1: RANK_B_MID }, [1, 0]);
  const total = awards.reduce((s, a) => s + a.amount, 0);
  assert.equal(total, 2300);
});
