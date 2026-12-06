import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyCommand,
  aiView,
  legalActions,
  seededRng,
  startHand,
  type Card,
  type HandState,
} from '../src/shared/engine.ts';
import {
  decide,
  estimateEquity,
  observeFromEngine,
  preflopPercentile,
  STYLE_PARAMS,
  type AiDifficulty,
  type AiStyle,
} from '../src/modules/ai.ts';

function card(r: number, s: string): Card {
  return { r: r as Card['r'], s: s as Card['s'] };
}

test('风格参数与 PRD §5.5 一致（单调关系）', () => {
  assert.ok(STYLE_PARAMS.ROCK.vpip < STYLE_PARAMS.TAG.vpip);
  assert.ok(STYLE_PARAMS.TAG.vpip < STYLE_PARAMS.LAG.vpip);
  assert.ok(STYLE_PARAMS.LAG.vpip < STYLE_PARAMS.MANIAC.vpip);
  assert.ok(STYLE_PARAMS.CALLING_STATION.pfr < 0.1, '跟注站几乎不加注');
  assert.ok(STYLE_PARAMS.MANIAC.bluff > STYLE_PARAMS.ROCK.bluff);
});

test('起手牌百分位：AA 最强、72o 最弱、同花优于不同花', () => {
  assert.equal(preflopPercentile([card(14, 's'), card(14, 'h')]), 1);
  const aa = preflopPercentile([card(14, 's'), card(14, 'h')]);
  const aks = preflopPercentile([card(14, 's'), card(13, 's')]);
  const ako = preflopPercentile([card(14, 's'), card(13, 'h')]);
  const trash = preflopPercentile([card(7, 's'), card(2, 'h')]);
  assert.ok(aa > aks && aks > ako && ako > trash);
  assert.ok(trash < 0.1);
});

test('AI 观察数据只包含自己的底牌（无对手底牌、无牌堆）', () => {
  const started = startHand({
    handId: 'h_ai_obs',
    tableId: 't',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    players: [
      { seat: 0, id: 'a', stack: 10_000, isAI: true },
      { seat: 1, id: 'b', stack: 10_000, isAI: true },
    ],
  });
  const state = started.state;
  const view = aiView(state, 0);
  assert.equal(view.players[1].hole, null, '视图里对手底牌应为 null');

  const obs = observeFromEngine(state, 0, view, 100);
  assert.equal(obs.hole.length, 2);
  assert.deepEqual(obs.hole, state.players[0].hole, '只能拿到自己的牌');
  const json = JSON.stringify(obs);
  assert.ok(!json.includes('deck'), '观察数据不得包含牌堆');
  // 对手的两张底牌不应出现在观察数据里
  const oppCards = state.players[1].hole.map((c) => `${c.r}${c.s}`);
  for (const c of oppCards) assert.ok(!json.includes(c), `不应泄漏对手底牌 ${c}`);
});

test('胜率估算：AA 对随机手牌显著高于 72o', () => {
  const base = {
    seat: 0,
    board: [] as Card[],
    street: 'PREFLOP' as const,
    pot: 300,
    toCall: 100,
    bigBlind: 100,
    stack: 10_000,
    activeOpponents: 1,
    position: 'LATE' as const,
    legal: {
      actions: ['fold', 'call', 'raise'] as const,
      toCall: 100,
      minRaiseTo: 200,
      maxRaiseTo: 10_000,
      canRaise: true,
      isAllInPossible: true,
    } as never,
  };

  const rngA = seededRng(7);
  const aa = estimateEquity({ ...base, hole: [card(14, 's'), card(14, 'h')] }, 300, rngA);
  const rngB = seededRng(7);
  const trash = estimateEquity({ ...base, hole: [card(7, 's'), card(2, 'h')] }, 300, rngB);

  assert.ok(aa > 0.75, `AA 胜率应 > 0.75，实际 ${aa}`);
  assert.ok(trash < 0.45, `72o 胜率应 < 0.45，实际 ${trash}`);
});

/** 用引擎跑一整手，六个 AI 同风格对打 */
function simulateStyle(style: AiStyle, difficulty: AiDifficulty, hands: number, seed: number) {
  const rng = seededRng(seed);
  let voluntary = 0;
  let raised = 0;
  let dealt = 0;
  let decisions = 0;
  let illegal = 0;

  for (let h = 0; h < hands; h++) {
    const players = [0, 1, 2, 3, 4, 5].map((seat) => ({
      seat,
      id: `ai${seat}`,
      stack: 10_000,
      isAI: true,
    }));
    let state: HandState = startHand(
      {
        handId: `h_${style}_${h}`,
        tableId: 't_ai',
        buttonSeat: h % 6,
        smallBlind: 50,
        bigBlind: 100,
        players,
      },
      rng,
    ).state;

    const actedThisHand = new Set<number>();
    const raisedThisHand = new Set<number>();
    dealt += 6;

    let steps = 0;
    while (state.phase === 'BETTING' && steps++ < 500) {
      // VPIP/PFR 只统计翻牌前，翻牌一发就结束这一手，避免蒙特卡洛拖慢测试
      if (state.street !== 'PREFLOP') break;
      const seat = state.actingSeat;
      if (seat === null) break;
      const legal = legalActions(state, seat);
      const view = aiView(state, seat);
      const obs = observeFromEngine(state, seat, view, 100);
      const decision = decide(obs, style, difficulty, rng);
      decisions++;

      let action = decision.action;
      let amount = decision.amount;
      if (!legal.actions.includes(action)) {
        illegal++;
        action = legal.actions.includes('check') ? 'check' : 'fold';
        amount = undefined;
      }
      if (action === 'raise' && !legal.actions.includes('raise')) {
        action = legal.actions.includes('call') ? 'call' : 'check';
        amount = undefined;
      }

      if (state.street === 'PREFLOP') {
        const putMoney = (action === 'call' && legal.toCall > 0) || action === 'raise' || action === 'allin';
        if (putMoney) actedThisHand.add(seat);
        if (action === 'raise' || action === 'allin') raisedThisHand.add(seat);
      }

      const res = applyCommand(state, { type: 'ACTION', seat, action, amount });
      if (res.error) {
        illegal++;
        const fallback = applyCommand(state, { type: 'ACTION', seat, action: 'fold' });
        state = fallback.state;
      } else {
        state = res.state;
      }
    }

    voluntary += actedThisHand.size;
    raised += raisedThisHand.size;
  }

  return {
    vpip: voluntary / dealt,
    pfr: raised / dealt,
    decisions,
    illegal,
  };
}

test('模拟对局：五种风格的入池率/加注率落在目标区间，且决策始终合法', () => {
  const results: Record<string, { vpip: number; pfr: number; illegal: number }> = {};
  for (const style of Object.keys(STYLE_PARAMS) as AiStyle[]) {
    const r = simulateStyle(style, 'NORMAL', 150, 2026);
    results[style] = { vpip: r.vpip, pfr: r.pfr, illegal: r.illegal };
    assert.equal(r.illegal, 0, `${style} 产生了非法动作`);
  }
  console.log('AI 模拟结果', JSON.stringify(results, null, 2));

  const target = (style: AiStyle) => STYLE_PARAMS[style];
  const tol = 0.12;
  for (const style of Object.keys(STYLE_PARAMS) as AiStyle[]) {
    const got = results[style];
    const want = target(style);
    assert.ok(
      Math.abs(got.vpip - want.vpip) <= tol,
      `${style} VPIP 偏离过大：目标 ${want.vpip} 实际 ${got.vpip.toFixed(3)}`,
    );
    assert.ok(
      Math.abs(got.pfr - want.pfr) <= tol,
      `${style} PFR 偏离过大：目标 ${want.pfr} 实际 ${got.pfr.toFixed(3)}`,
    );
  }

  // 粗粒度排序：松凶入池率高于紧凶，跟注站加注率最低
  assert.ok(results.LAG.vpip > results.TAG.vpip);
  assert.ok(results.TAG.vpip > results.ROCK.vpip);
  assert.ok(results.CALLING_STATION.pfr < results.TAG.pfr);
});
