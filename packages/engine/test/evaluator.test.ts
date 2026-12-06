import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate5, evaluate7, compareHands } from '../src/evaluator.ts';
import { parseCards } from '../src/cards.ts';

function rank(text: string) {
  return evaluate5(parseCards(text));
}

test('牌型类别：同花顺 > 四条 > 葫芦 > 同花 > 顺子 > 三条 > 两对 > 一对 > 高牌', () => {
  const cases: Array<[string, number]> = [
    ['As Ks Qs Js Ts', 8],
    ['9s 9h 9d 9c 2s', 7],
    ['9s 9h 9d 2c 2s', 6],
    ['As Ks 9s 5s 2s', 5],
    ['9s 8h 7d 6c 5s', 4],
    ['9s 9h 9d Ac 2s', 3],
    ['9s 9h Ad Ac 2s', 2],
    ['9s 9h Ad 7c 2s', 1],
    ['As Kh 9d 7c 2s', 0],
  ];
  for (const [text, expected] of cases) {
    assert.equal(rank(text).category, expected, text);
  }
});

test('A-5 轮子顺：高牌为 5，且被 6 大的顺子击败', () => {
  const wheel = rank('As 2h 3d 4c 5s');
  assert.equal(wheel.category, 4);
  assert.deepEqual(wheel.ranks, [5]);

  const six = rank('2h 3d 4c 5s 6h');
  assert.equal(compareHands(six, wheel) > 0, true);
});

test('踢脚比较：一对 A 配 K 胜一对 A 配 Q', () => {
  const withK = evaluate7(parseCards('As Ah Kd 7c 4s 2d 9h'));
  const withQ = evaluate7(parseCards('Ad Ac Qd 7h 4c 2s 9d'));
  assert.equal(withK.category, 1);
  assert.equal(compareHands(withK, withQ) > 0, true);
});

test('两对比踢脚：AA+KK > AA+QQ', () => {
  const better = rank('As Ah Kd Kc 2s');
  const worse = rank('Ad Ac Qd Qc 2h');
  assert.equal(compareHands(better, worse) > 0, true);
});

test('葫芦比较：三条点数大者胜，再比对子', () => {
  assert.equal(compareHands(rank('9s 9h 9d 2c 2s'), rank('8s 8h 8d Ac Ad')) > 0, true);
  assert.equal(compareHands(rank('9s 9h 9d Ac As'), rank('9c 9d 9h Kc Kd')) > 0, true);
});

test('同花比较：逐张比点数', () => {
  assert.equal(compareHands(rank('As Ks 9s 5s 3s'), rank('Ah Kh 9h 5h 2h')) > 0, true);
});

test('7 张取最优：公共牌成顺，手牌补成同花顺', () => {
  const h = evaluate7(parseCards('9s 8s 7s 6s 5s 2d Ac'));
  assert.equal(h.category, 8);
  assert.deepEqual(h.ranks, [9]);
});

test('7 张取最优：同花与顺子同时存在时取同花', () => {
  const h = evaluate7(parseCards('As Ks Qs 9s 2s 3d Jc'));
  assert.equal(h.category, 5);
});

test('平手判定：牌面完全一致返回 0', () => {
  const a = evaluate7(parseCards('As Kd Qh Jc Ts 2d 3c'));
  const b = evaluate7(parseCards('Ah Kc Qs Jd Tc 4d 5h'));
  assert.equal(compareHands(a, b), 0);
});
