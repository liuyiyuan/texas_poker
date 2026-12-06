import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDeck, formatCard, parseCards, shuffle, seededRng } from '../src/cards.ts';
import { startHand, applyCommand, legalActions, verifyConservation } from '../src/hand.ts';
import { view, auditView } from '../src/view.ts';
import type { ActionType, Card, HandState } from '../src/types.ts';

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/** 前 n 张按给定顺序，其余补足，保证 52 张不重复 */
function deckOf(prefix: string): Card[] {
  const pre = parseCards(prefix);
  const used = new Set(pre.map(formatCard));
  const rest = createDeck().filter((c) => !used.has(formatCard(c)));
  return [...pre, ...rest];
}

function act(state: HandState, seat: number, action: ActionType, amount?: number): HandState {
  const res = applyCommand(state, { type: 'ACTION', seat, action, amount });
  assert.equal(res.error, undefined, `动作失败: ${JSON.stringify(res.error)}`);
  return res.state;
}

function newHand(prefix: string, players: Array<[number, number]>, buttonSeat: number, sb = 500, bb = 1000) {
  return startHand({
    handId: 'h_test',
    tableId: 't_test',
    buttonSeat,
    smallBlind: sb,
    bigBlind: bb,
    players: players.map(([seat, stack]) => ({ seat, id: `p${seat}`, stack })),
    deckOverride: deckOf(prefix),
  });
}

// ---------------------------------------------------------------------------
// 单挑完整手牌
// ---------------------------------------------------------------------------

const HU_DECK = 'As Kh Ah Kc 8h 2c 7d 9s Jd 3c 5h 4d';

test('单挑：AA 对 KK 全程过牌 → AA 赢下 2000 底池', () => {
  const started = newHand(HU_DECK, [[0, 10000], [1, 10000]], 0);
  assert.equal(started.error, undefined);
  let s = started.state;

  assert.equal(s.actingSeat, 0, '单挑由按钮/小盲先行动');
  s = act(s, 0, 'call');
  assert.equal(s.actingSeat, 1, '大盲应享有 option');
  s = act(s, 1, 'check');

  assert.equal(s.street, 'FLOP');
  assert.deepEqual(s.board.map(formatCard), ['2c', '7d', '9s']);
  assert.equal(s.actingSeat, 1, '翻后由按钮下家先行动（单挑即大盲）');

  // 翻牌/转牌/河牌 三轮全部过牌
  for (const street of ['TURN', 'RIVER'] as const) {
    s = act(s, 1, 'check');
    s = act(s, 0, 'check');
    assert.equal(s.street, street);
  }
  s = act(s, 1, 'check');
  s = act(s, 0, 'check');

  assert.equal(s.phase, 'DONE');
  assert.equal(s.pot, 2000);
  assert.equal(s.players[0].stack, 11000);
  assert.equal(s.players[1].stack, 9000);
  assert.equal(verifyConservation(s).ok, true);
});

test('单挑：小盲弃牌 → 大盲直接收下 1500', () => {
  const started = newHand(HU_DECK, [[0, 10000], [1, 10000]], 0);
  const s = act(started.state, 0, 'fold');
  assert.equal(s.phase, 'DONE');
  assert.equal(s.players[0].stack, 9500);
  assert.equal(s.players[1].stack, 10500);
  assert.equal(verifyConservation(s).ok, true);
});

test('大盲 option：过牌与加注都在合法动作里', () => {
  const started = newHand(HU_DECK, [[0, 10000], [1, 10000]], 0);
  const s = act(started.state, 0, 'call');
  const legal = legalActions(s, 1);
  assert.ok(legal.actions.includes('check'));
  assert.ok(legal.actions.includes('raise'));
  assert.equal(legal.toCall, 0);
});

// ---------------------------------------------------------------------------
// 加注权（ADR-002）
// ---------------------------------------------------------------------------

test('short all-in 不重开加注权：已行动者只能跟注或弃牌', () => {
  // 按钮 seat2 先行动，SB seat0 短码 1500 全下（加注幅度 500 < 最小加注 1000）
  const started = newHand(
    'As Ks Qs Ad Kd Qd 8c 2c 7h 9s Jc 3d 5c 4c',
    [[0, 1500], [1, 10000], [2, 10000]],
    2,
  );
  let s = started.state;
  assert.equal(s.actingSeat, 2, '按钮先行动（UTG）');

  s = act(s, 2, 'call');
  s = act(s, 0, 'allin'); // 1500，加注幅度 500 < minRaise 1000

  assert.equal(s.betToCall, 1500, '不足额全下仍然提高跟注额');
  assert.equal(s.minRaise, 1000, '最小加注幅度不变');

  s = act(s, 1, 'call');

  assert.equal(s.actingSeat, 2);
  const legal = legalActions(s, 2);
  assert.equal(legal.canRaise, false, 'short all-in 之后已行动者没有加注权');
  assert.ok(!legal.actions.includes('raise'));

  const res = applyCommand(s, { type: 'ACTION', seat: 2, action: 'raise', amount: 3000 });
  assert.equal(res.error?.code, 'NO_RAISE_RIGHT');

  s = act(s, 2, 'call');
  assert.equal(s.street, 'FLOP');
});

test('完整加注会重开加注权', () => {
  const started = newHand(
    'As Ks Qs Ad Kd Qd 8c 2c 7h 9s Jc 3d 5c 4c',
    [[0, 1500], [1, 10000], [2, 10000]],
    2,
  );
  let s = act(started.state, 2, 'call');
  s = act(s, 0, 'allin'); // short all-in
  s = act(s, 1, 'raise', 3000); // 3000 - 1500 = 1500 >= minRaise → 完整加注

  const legal = legalActions(s, 2);
  assert.equal(legal.canRaise, true, '完整加注后其他玩家重新获得加注权');
});

test('最小加注额校验：低于下限被拒绝', () => {
  const started = newHand(HU_DECK, [[0, 10000], [1, 10000]], 0);
  const res = applyCommand(started.state, { type: 'ACTION', seat: 0, action: 'raise', amount: 1200 });
  assert.equal(res.error?.code, 'ILLEGAL_AMOUNT');
});

// ---------------------------------------------------------------------------
// 边池
// ---------------------------------------------------------------------------

test('边池：短码全下，AA 赢主池、KK 赢边池', () => {
  const started = newHand(
    'As Ks Qs Ad Kd Qd 8c 2c 7h 9s Jc 3d 5c 4c',
    [[0, 1500], [1, 10000], [2, 10000]],
    2,
  );
  let s = started.state;

  s = act(s, 2, 'call'); // 1000
  s = act(s, 0, 'allin'); // 1500（short all-in）
  s = act(s, 1, 'raise', 4000); // 完整加注
  s = act(s, 2, 'call'); // 补到 4000

  assert.equal(s.street, 'FLOP');
  for (const street of ['FLOP', 'TURN', 'RIVER']) {
    s = act(s, 1, 'check');
    s = act(s, 2, 'check');
    if (street !== 'RIVER') assert.equal(s.street, street === 'FLOP' ? 'TURN' : 'RIVER');
  }

  assert.equal(s.phase, 'DONE');
  assert.equal(s.pots.length, 2);
  assert.equal(s.pots[0].amount, 4500, '主池 = 1500 × 3');
  assert.equal(s.pots[1].amount, 5000, '边池 = 2500 × 2');
  assert.deepEqual(s.pots[0].eligible, [0, 1, 2]);
  assert.deepEqual(s.pots[1].eligible, [1, 2]);

  assert.equal(s.players[0].stack, 4500, 'seat0 赢主池');
  assert.equal(s.players[1].stack, 11000, 'seat1 赢边池');
  assert.equal(s.players[2].stack, 6000);
  assert.equal(verifyConservation(s).ok, true);
});

test('只剩一人未弃牌时立即结算，不发剩余公共牌', () => {
  const started = newHand(HU_DECK, [[0, 10000], [1, 10000]], 0);
  const s = act(started.state, 0, 'fold');
  assert.equal(s.board.length, 0, '不该继续发公共牌');
});

// ---------------------------------------------------------------------------
// 超时
// ---------------------------------------------------------------------------

test('超时：无待跟注则过牌，有待跟注则弃牌', () => {
  const started = newHand(HU_DECK, [[0, 10000], [1, 10000]], 0);
  const res = applyCommand(started.state, { type: 'TIMEOUT', seat: 0 });
  assert.equal(res.error, undefined);
  assert.equal(res.state.players[0].status, 'FOLDED', '有待跟注额时超时弃牌');
  assert.equal(res.state.phase, 'DONE');
});

// ---------------------------------------------------------------------------
// 视角投影
// ---------------------------------------------------------------------------

test('视角投影：他人底牌不可见，牌堆永不外泄', () => {
  const started = newHand(HU_DECK, [[0, 10000], [1, 10000]], 0);
  const v0 = view(started.state, 0);
  assert.equal(v0.players[0].hole?.length, 2, '本人底牌可见');
  assert.equal(v0.players[1].hole, null, '他人底牌必须为 null');
  assert.deepEqual(auditView(v0, 0), []);

  const json = JSON.stringify(v0);
  assert.ok(!json.includes('deck'), '序列化结果不得包含牌堆');
});

// ---------------------------------------------------------------------------
// 随机对局性质测试
// ---------------------------------------------------------------------------

function randomInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

test('随机对局 200 手：每手都能正常结束且筹码守恒', () => {
  const rng = seededRng(20261129);

  for (let hand = 0; hand < 200; hand++) {
    const playerCount = randomInt(rng, 2, 6);
    const seats = [0, 1, 2, 3, 4, 5].slice(0, playerCount);
    const players = seats.map((seat) => ({
      seat,
      id: `p${seat}`,
      stack: randomInt(rng, 20, 120) * 100, // 2000..12000，保证覆盖短码
    }));
    const buttonSeat = seats[randomInt(rng, 0, seats.length - 1)];

    const started = startHand({
      handId: `h_${hand}`,
      tableId: 't',
      buttonSeat,
      smallBlind: 50,
      bigBlind: 100,
      players,
      deckOverride: shuffle(createDeck(), rng),
    });
    assert.equal(started.error, undefined, `第 ${hand} 手开局失败`);
    let s = started.state;

    let steps = 0;
    while (s.phase !== 'DONE' && steps < 500) {
      steps++;
      const seat = s.actingSeat;
      assert.notEqual(seat, null, `第 ${hand} 手没有行动者但没有结束`);
      const legal = legalActions(s, seat as number);
      assert.ok(legal.actions.length > 0, `第 ${hand} 手无合法动作`);

      const action = legal.actions[randomInt(rng, 0, legal.actions.length - 1)];
      let amount: number | undefined;
      if (action === 'raise') {
        const min = legal.minRaiseTo ?? legal.maxRaiseTo;
        amount = randomInt(rng, min, legal.maxRaiseTo);
        if (amount <= min) amount = min;
      }

      const res = applyCommand(s, { type: 'ACTION', seat: seat as number, action, amount });
      assert.equal(
        res.error,
        undefined,
        `第 ${hand} 手动作被拒: ${JSON.stringify(res.error)} legal=${JSON.stringify(legal)}`,
      );
      s = res.state;

      const conv = verifyConservation(s);
      assert.equal(conv.ok, true, `第 ${hand} 手筹码/底池不守恒`);
    }

    assert.equal(s.phase, 'DONE', `第 ${hand} 手未在 500 步内结束`);
    const conv = verifyConservation(s);
    assert.equal(conv.initialTotal, conv.finalTotal, `第 ${hand} 手筹码不守恒`);
    assert.equal(conv.potTotal, conv.layersTotal, `第 ${hand} 手底池分层不守恒`);
  }
});

test('可确定性重放：同牌堆 + 同动作 → 同终态', () => {
  const play = () => {
    const started = newHand(HU_DECK, [[0, 10000], [1, 10000]], 0);
    let s = started.state;
    s = act(s, 0, 'raise', 3000);
    s = act(s, 1, 'call');
    s = act(s, 1, 'check');
    s = act(s, 0, 'allin');
    s = act(s, 1, 'call');
    return s;
  };
  const a = play();
  const b = play();
  assert.equal(a.players[0].stack, b.players[0].stack);
  assert.equal(a.players[1].stack, b.players[1].stack);
  assert.deepEqual(a.board.map(formatCard), b.board.map(formatCard));
  assert.equal(verifyConservation(a).ok, true);
});
