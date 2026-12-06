import { el, button, cardBackEl, cardEl, emptyCardEl, seatStatusLabel } from '../dom.ts';
import { clearBlockedUsers, formatCoins, getBlockedUsers, getState, toast, toggleBlockedUser } from '../store.ts';
import type { ActionRequiredT, CardT, HandInfo, SeatRow, SettleT, TableSnapshot } from '../types.ts';
import { socket } from '../ws.ts';
import { topbar } from './topbar.ts';
import { navigate } from '../router.ts';

const STREET_LABEL: Record<string, string> = {
  PREFLOP: '翻牌前',
  FLOP: '翻牌',
  TURN: '转牌',
  RIVER: '河牌',
};

const ACTION_LABEL: Record<string, string> = {
  fold: '弃牌',
  check: '过牌',
  call: '跟注',
  raise: '加注',
  allin: '全下',
};

export function renderTable(tableId: string): { el: HTMLElement; dispose: () => void } {
  const page = el('div', { class: 'page table-page' });
  const infoBar = el('div', { class: 'table-info' });
  const felt = el('div', { class: 'felt' });
  const boardNode = el('div', { class: 'board' });
  const potNode = el('div', { class: 'pot' });
  const seatsNode = el('div', { class: 'seats' });
  const actionNode = el('div', { class: 'action-bar' });
  const logNode = el('div', { class: 'hand-log' });

  // ---------------------------------------------------------------- 聊天
  const QUICK_PHRASES = ['GG', '好牌', 'Nice hand', '这把稳了', '再来一手'];
  const QUICK_EMOJI = ['👍', '😄', '😭', '🔥', '🎉', '🃏'];

  interface ChatLine {
    seat: number;
    userId: string | null;
    nickname: string;
    text: string;
    kind: string;
    filtered: boolean;
  }
  const chatLines: ChatLine[] = [];
  const chatList = el('div', { class: 'chat-list' });
  const chatBlockedCount = el('span', { class: 'muted small', text: '' });
  const chatInput = el('input', {
    class: 'input chat-input',
    attrs: { placeholder: '说点什么…（Enter 发送，间隔 2 秒）', maxlength: '120' },
  });

  const sendChat = (text: string, kind: 'text' | 'quick' | 'emoji'): void => {
    const value = text.trim();
    if (!value) return;
    socket.send('chat.send', { text: value, kind });
  };

  chatInput.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    sendChat(chatInput.value, 'text');
    chatInput.value = '';
  });

  const renderChat = (): void => {
    const blocked = new Set(getBlockedUsers());
    const visible = chatLines.filter((line) => !line.userId || !blocked.has(line.userId));
    chatList.replaceChildren(
      ...visible.map((line) =>
        el(
          'div',
          { class: 'chat-row' },
          el('span', { class: 'chat-name', text: line.nickname }),
          el('span', {
            class: 'chat-text',
            text: line.kind === 'emoji' ? line.text : `${line.text}${line.filtered ? '（已过滤）' : ''}`,
          }),
          line.userId && line.userId !== getState().user?.id
            ? el(
                'span',
                { class: 'chat-tools' },
                el('button', {
                  class: 'chat-block',
                  attrs: { type: 'button', title: '屏蔽该玩家' },
                  text: '×',
                  on: {
                    click: () => {
                      const blockedNow = toggleBlockedUser(line.userId as string);
                      toast(blockedNow ? `已屏蔽 ${line.nickname}` : `已取消屏蔽 ${line.nickname}`);
                      renderChat();
                    },
                  },
                }),
                el('button', {
                  class: 'chat-block',
                  attrs: { type: 'button', title: '举报该玩家' },
                  text: '⚑',
                  on: {
                    click: () => {
                      socket.send('chat.report', { targetUserId: line.userId, reason: 'inappropriate' });
                      toast('已提交举报，运营会复核');
                    },
                  },
                }),
              )
            : null,
        ),
      ),
    );
    chatBlockedCount.textContent = blocked.size > 0 ? `已屏蔽 ${blocked.size} 人` : '';
    chatList.scrollTop = chatList.scrollHeight;
  };

  const chatChips = (items: string[], kind: 'quick' | 'emoji'): HTMLElement =>
    el(
      'div',
      { class: 'chat-chips' },
      ...items.map((item) =>
        el('button', {
          class: 'chip',
          attrs: { type: 'button' },
          text: item,
          on: { click: () => sendChat(item, kind) },
        }),
      ),
    );

  const chatNode = el(
    'section',
    { class: 'chat-panel' },
    el(
      'div',
      { class: 'chat-head' },
      el('span', { text: '牌桌聊天' }),
      chatBlockedCount,
      el('button', {
        class: 'chat-block',
        text: '解除全部',
        attrs: { type: 'button', title: '解除全部屏蔽' },
        on: {
          click: () => {
            clearBlockedUsers();
            toast('已解除全部屏蔽');
            renderChat();
          },
        },
      }),
    ),
    chatList,
    chatChips(QUICK_PHRASES, 'quick'),
    chatChips(QUICK_EMOJI, 'emoji'),
    chatInput,
  );

  let table: TableSnapshot | null = null;
  let hand: HandInfo | null = null;
  let mySeat = -1;
  let myHole: CardT[] = [];
  let actionReq: ActionRequiredT | null = null;
  let reveals: Record<number, CardT[]> = {};
  let settle: SettleT | null = null;
  let pending = false;
  let raiseMode = false;
  let raiseValue = 0;
  let countdownTimer: number | null = null;
  let deadlineTotal = 20_000;
  let deadlineAt = 0;

  const offs: Array<() => void> = [];

  const stopCountdown = (): void => {
    if (countdownTimer !== null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  };

  const startCountdown = (): void => {
    stopCountdown();
    countdownTimer = window.setInterval(() => {
      const bar = actionNode.querySelector<HTMLElement>('.timer-fill');
      const label = actionNode.querySelector<HTMLElement>('.timer-text');
      if (!bar) return;
      const remaining = Math.max(0, deadlineAt - Date.now());
      bar.style.width = `${Math.min(100, (remaining / deadlineTotal) * 100)}%`;
      if (label) label.textContent = `${(remaining / 1000).toFixed(1)}s`;
      if (remaining <= 0) stopCountdown();
    }, 100);
  };

  const legalForMe = (): ActionRequiredT | null => (actionReq && actionReq.seat === mySeat ? actionReq : null);

  const sendAction = (action: string, amount?: number): void => {
    pending = true;
    raiseMode = false;
    socket.action(action, amount);
    render();
  };

  const renderSeats = (): void => {
    seatsNode.replaceChildren();
    if (!table) return;
    for (const seat of table.seats) {
      const slot = mySeat >= 0 ? (seat.seat - mySeat + 6) % 6 : seat.seat % 6;
      const isMe = seat.seat === mySeat;
      const revealed = reveals[seat.seat];
      const hole: CardT[] | null = isMe ? (myHole.length ? myHole : seat.hole) : revealed ?? null;
      const hasHidden = !hole && (seat.status === 'ACTIVE' || seat.status === 'ALLIN');

      seatsNode.append(
        el(
          'div',
          { class: `seat seat-${slot} ${isMe ? 'is-me' : ''} ${seat.isTurn ? 'is-turn' : ''}`, attrs: { 'data-seat': seat.seat } },
          el(
            'div',
            { class: 'seat-head' },
            el('span', { class: 'seat-name', text: seat.nickname }),
            seat.isAI ? el('span', { class: 'badge', text: 'AI' }) : null,
            seat.aiStyleLabel ? el('span', { class: 'badge', text: seat.aiStyleLabel }) : null,
            seatStatusLabel(seat) ? el('span', { class: 'badge badge-warn', text: seatStatusLabel(seat) }) : null,
          ),
          el(
            'div',
            { class: 'seat-cards' },
            ...(hole
              ? hole.map((c) => cardEl(c, isMe ? 'lg' : 'sm'))
              : hasHidden
                ? [cardBackEl('sm'), cardBackEl('sm')]
                : []),
          ),
          el('div', { class: 'seat-stack', text: formatCoins(seat.stack) }),
          seat.bet > 0 ? el('div', { class: 'seat-bet', text: `下注 ${formatCoins(seat.bet)}` }) : null,
        ),
      );
    }
  };

  const renderBoard = (): void => {
    boardNode.replaceChildren();
    const cards = hand?.board ?? [];
    for (let i = 0; i < 5; i++) {
      const card = cards[i];
      boardNode.append(card ? cardEl(card, 'md') : emptyCardEl());
    }
    const pot = hand?.pot ?? 0;
    const street = hand ? STREET_LABEL[hand.street] ?? hand.street : '等待开局';
    potNode.replaceChildren(
      el('div', { class: 'pot-amount', text: `底池 ${formatCoins(pot)}` }),
      el('div', { class: 'pot-street', text: street }),
    );
  };

  const renderInfo = (): void => {
    if (!table) {
      infoBar.replaceChildren(el('span', { text: '加载牌桌中…' }));
      return;
    }
    infoBar.replaceChildren(
      el('span', { class: 'table-name', text: `${table.levelId} · ${table.id.slice(0, 8)}` }),
      el('span', { class: 'table-blinds', text: `SB ${formatCoins(table.smallBlind)} / BB ${formatCoins(table.bigBlind)}` }),
      el('span', { class: 'table-count', text: `${table.seats.length}/${table.seats.length} 人` }),
      el('span', { class: 'spacer' }),
      button('返回大厅', () => {
        socket.leaveTable();
        navigate('/lobby');
      }, { class: 'btn-ghost btn-sm' }),
    );
  };

  const renderSettle = (): HTMLElement | null => {
    if (!settle) return null;
    const mine = settle.deltas[String(mySeat)] ?? 0;
    const sign = mine > 0 ? '+' : '';
    return el(
      'div',
      { class: `settle-banner ${mine > 0 ? 'win' : mine < 0 ? 'lose' : 'push'}` },
      el('strong', { text: mine > 0 ? '本手获胜' : mine < 0 ? '本手失利' : '本手平局' }),
      el('span', { text: ` ${sign}${formatCoins(mine)}` }),
      el('span', { class: 'muted small', text: ` · 底池 ${formatCoins(settle.potTotal)}` }),
    );
  };

  const renderActionBar = (): void => {
    actionNode.replaceChildren();
    stopCountdown();

    const settleBanner = renderSettle();

    if (pending) {
      actionNode.append(
        el('div', { class: 'waiting-action' }, el('span', { class: 'spinner small' }), el('span', { text: '已提交，等待其他玩家…' })),
      );
      return;
    }

    const mine = legalForMe();
    if (!mine) {
      if (settleBanner) actionNode.append(settleBanner);
      actionNode.append(
        el('div', { class: 'waiting-action' }, el('span', { text: table ? '等待开局…' : '连接中…' })),
      );
      return;
    }

    deadlineAt = mine.deadline;
    deadlineTotal = Math.max(1000, mine.deadline - Date.now());
    startCountdown();

    const raiseMin = mine.minRaiseTo ?? mine.maxRaiseTo;
    if (!raiseMode) raiseValue = Math.min(raiseMin, mine.maxRaiseTo);

    const timer = el(
      'div',
      { class: 'timer' },
      el('div', { class: 'timer-fill' }),
      el('span', { class: 'timer-text', text: `${(deadlineTotal / 1000).toFixed(1)}s` }),
    );

    const tools: HTMLElement[] = [];
    if (mine.actions.includes('fold')) tools.push(button('弃牌', () => sendAction('fold'), { class: 'btn-danger' }));
    if (mine.actions.includes('check')) tools.push(button('过牌', () => sendAction('check'), { class: 'btn-primary' }));
    if (mine.actions.includes('call')) {
      tools.push(
        button(`跟注 ${formatCoins(Math.min(mine.toCall, mine.maxRaiseTo))}`, () => sendAction('call'), {
          class: 'btn-primary',
        }),
      );
    }
    if (mine.actions.includes('raise')) {
      tools.push(
        button('加注', () => {
          raiseMode = true;
          render();
        }, { class: 'btn-secondary' }),
      );
    }
    if (mine.actions.includes('allin')) tools.push(button('全下', () => sendAction('allin'), { class: 'btn-secondary' }));

    actionNode.append(el('div', { class: 'action-shell' }, timer, el('div', { class: 'action-buttons' }, ...tools)));

    if (raiseMode) {
      const range = el('input', {
        class: 'range',
        attrs: {
          type: 'range',
          min: raiseMin,
          max: mine.maxRaiseTo,
          step: table?.bigBlind ?? 1000,
          value: raiseValue,
        },
      });
      const label = el('span', { class: 'raise-value', text: formatCoins(raiseValue) });
      range.addEventListener('input', () => {
        raiseValue = Number(range.value);
        label.textContent = formatCoins(raiseValue);
      });
      actionNode.append(
        el(
          'div',
          { class: 'raise-panel' },
          el('div', { class: 'raise-row' }, el('span', { text: '加注到' }), label),
          range,
          el(
            'div',
            { class: 'raise-actions' },
            button('取消', () => {
              raiseMode = false;
              render();
            }, { class: 'btn-ghost' }),
            button('确认加注', () => sendAction('raise', raiseValue), { class: 'btn-primary' }),
            button('全下', () => sendAction('allin'), { class: 'btn-secondary' }),
          ),
        ),
      );
    }
  };

  const renderLog = (): void => {
    const lines: string[] = [];
    if (table) lines.push(`牌桌 ${table.id}`);
    if (hand) lines.push(`手牌 ${hand.handId} · ${STREET_LABEL[hand.street] ?? hand.street}`);
    if (actionReq) {
      const row = table?.seats.find((s) => s.seat === actionReq!.seat);
      lines.push(`轮到 ${row?.nickname ?? `座位${actionReq.seat}`} 行动`);
    }
    logNode.replaceChildren(...lines.map((line) => el('div', { class: 'log-line', text: line })));
  };

  const render = (): void => {
    renderInfo();
    renderSeats();
    renderBoard();
    renderActionBar();
    renderLog();
  };

  // ---------------------------------------------------------------- 事件绑定

  offs.push(
    socket.on('table.state', (payload: { table: TableSnapshot; hand: HandInfo | null; action?: ActionRequiredT | null }) => {
      table = payload.table;
      hand = payload.hand;
      const me = table.seats.find((s) => s.userId === getState().user?.id);
      mySeat = me ? me.seat : -1;
      myHole = me?.hole ?? myHole;
      settlesReset();
      // 服务端快照里可能已经轮到自己（进桌/重连时错过 action_required）
      actionReq = payload.action ?? null;
      pending = false;
      render();
    }),
  );

  function settlesReset(): void {
    settle = null;
    reveals = {};
  }

  offs.push(
    socket.on('table.seat_update', (payload: { seat: number; nickname: string | null; isAI: boolean; stack: number }) => {
      if (!table) return;
      const idx = table.seats.findIndex((s) => s.seat === payload.seat);
      if (payload.nickname === null) {
        if (idx >= 0) table.seats.splice(idx, 1);
      } else if (idx >= 0) {
        table.seats[idx] = { ...table.seats[idx], stack: payload.stack, nickname: payload.nickname };
      } else {
        table.seats.push({
          seat: payload.seat,
          userId: null,
          nickname: payload.nickname,
          isAI: payload.isAI,
          stack: payload.stack,
          bet: 0,
          status: 'ACTIVE',
          hole: null,
          isTurn: false,
        });
      }
      render();
    }),
  );

  offs.push(
    socket.on('hand.start', (payload: { handId: string; buttonSeat: number; smallBlind: number; bigBlind: number }) => {
      settle = null;
      reveals = {};
      actionReq = null;
      pending = false;
      raiseMode = false;
      hand = {
        handId: payload.handId,
        street: 'PREFLOP',
        board: [],
        pot: payload.smallBlind + payload.bigBlind,
        betToCall: payload.bigBlind,
        actingSeat: null,
        deadline: 0,
      };
      render();
    }),
  );

  offs.push(
    socket.on('game.deal', (payload: { seat: number; cards: CardT[] }) => {
      if (payload.seat === mySeat) myHole = payload.cards;
      render();
    }),
  );

  offs.push(
    socket.on('game.action_required', (payload: ActionRequiredT) => {
      actionReq = payload;
      pending = false;
      raiseMode = false;
      if (table) {
        for (const s of table.seats) s.isTurn = s.seat === payload.seat;
      }
      render();
    }),
  );

  offs.push(
    socket.on(
      'game.action_done',
      (payload: { seat: number; action: string; amount?: number; pot: number; stack: number }) => {
        if (table) {
          const row = table.seats.find((s) => s.seat === payload.seat);
          if (row) {
            row.stack = payload.stack;
            row.isTurn = false;
            if (payload.action === 'fold') row.status = 'FOLDED';
            if (payload.action === 'allin') row.status = 'ALLIN';
          }
        }
        if (hand) hand.pot = payload.pot;
        if (actionReq && actionReq.seat === payload.seat) actionReq = null;
        render();
      },
    ),
  );

  offs.push(
    socket.on('game.street', (payload: { street: string; board: CardT[] }) => {
      if (hand) {
        hand.street = payload.street;
        hand.board = payload.board;
      }
      actionReq = null;
      for (const s of table?.seats ?? []) s.bet = 0;
      render();
    }),
  );

  offs.push(
    socket.on('game.showdown', (payload: { reveals: Array<{ seat: number; hole: CardT[] }> }) => {
      reveals = {};
      for (const r of payload.reveals) reveals[r.seat] = r.hole;
      render();
    }),
  );

  offs.push(
    socket.on('game.settle', (payload: SettleT) => {
      settle = payload;
      actionReq = null;
      pending = false;
      if (table) {
        for (const row of table.seats) {
          const stack = payload.finalStacks[String(row.seat)];
          if (typeof stack === 'number') row.stack = stack;
          row.bet = 0;
          row.isTurn = false;
          if (row.status !== 'FOLDED') row.status = 'ACTIVE';
        }
      }
      render();
      window.setTimeout(() => {
        settle = null;
        hand = null;
        reveals = {};
        render();
      }, 4000);
    }),
  );

  offs.push(
    socket.on('chat.message', (payload: ChatLine) => {
      chatLines.push(payload);
      if (chatLines.length > 60) chatLines.shift();
      renderChat();
    }),
  );

  offs.push(
    socket.on('err', (payload: { code: string; msg: string }) => {
      pending = false;
      toast(payload.msg || payload.code);
      render();
    }),
  );

  page.append(
    topbar('table'),
    infoBar,
    el('div', { class: 'table-shell' }, felt, el('div', { class: 'side-col' }, logNode, chatNode)),
    actionNode,
  );
  renderChat();
  felt.append(seatsNode, boardNode, potNode);

  socket.joinTable(tableId);
  render();

  // 进桌瞬间可能已经错过了 action_required（例如匹配到手牌已开始），
  // 400ms 后再拉一次全量快照：服务端的 table.state 会带上「轮到自己」时的合法动作。
  const resyncTimer = window.setTimeout(() => socket.sync(), 400);

  return {
    el: page,
    dispose: () => {
      stopCountdown();
      window.clearTimeout(resyncTimer);
      for (const off of offs) off();
      socket.leaveTable();
    },
  };
}
