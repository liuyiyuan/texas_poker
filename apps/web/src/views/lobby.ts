import { api } from '../api.ts';
import { el, button } from '../dom.ts';
import { formatCoins, getState, refreshCoinChip, setState, subscribe, toast } from '../store.ts';
import type { CoinStatusT, LevelT } from '../types.ts';
import { topbar } from './topbar.ts';

export function renderLobby(): { el: HTMLElement; dispose: () => void } {
  const page = el('div', { class: 'page' });
  const welfare = el('section', { class: 'welfare' });
  const levelsGrid = el('div', { class: 'level-grid' });
  const waiting = el('div', { class: 'match-overlay', attrs: { hidden: true } });

  let status: CoinStatusT | null = null;
  let levels: LevelT[] = [];
  let modal: HTMLElement | null = null;

  const cleanupModal = (): void => {
    if (modal) {
      modal.remove();
      modal = null;
    }
  };

  const refreshStatus = async (): Promise<void> => {
    status = await api.coinStatus();
    setState({ coinStatus: status });
    refreshCoinChip();
    paint();
  };

  const claimGift = async (): Promise<void> => {
    try {
      const res = await api.claimGift();
      toast(`领取成功 +${formatCoins(res.amount)}`);
      await refreshStatus();
    } catch (e) {
      toast(e instanceof Error ? e.message : '领取失败');
    }
  };

  const claimCheckin = async (): Promise<void> => {
    try {
      const res = await api.claimCheckin();
      toast(`签到成功 +${formatCoins(res.amount)}，已连续 ${res.streak} 天`);
      await refreshStatus();
    } catch (e) {
      toast(e instanceof Error ? e.message : '签到失败');
    }
  };

  const renderWelfare = (): void => {
    welfare.replaceChildren(
      el(
        'div',
        { class: `welfare-card ${status?.giftClaimed ? 'done' : ''}`.trim() },
        el('div', { class: 'welfare-icon', text: '🎁' }),
        el(
          'div',
          { class: 'welfare-body' },
          el('div', { class: 'welfare-title', text: '每日赠送' }),
          el('div', { class: 'welfare-amount', text: '100M' }),
          el('div', { class: 'welfare-desc', text: status?.giftClaimed ? '今日已领取，明日再来' : '登录即领，每天一次' }),
        ),
        button(status?.giftClaimed ? '已领取' : '领取', () => void claimGift(), {
          class: 'btn-secondary',
          disabled: status?.giftClaimed ?? true,
        }),
      ),
      el(
        'div',
        { class: `welfare-card ${status?.checkinClaimed ? 'done' : ''}`.trim() },
        el('div', { class: 'welfare-icon', text: '📅' }),
        el(
          'div',
          { class: 'welfare-body' },
          el('div', { class: 'welfare-title', text: '每日签到' }),
          el('div', { class: 'welfare-amount', text: '5M' }),
          el('div', {
            class: 'welfare-desc',
            text: status?.checkinClaimed
              ? `今日已签到 · 连续 ${status.streak} 天`
              : `连续签到有额外奖励 · 当前 ${status?.streak ?? 0} 天`,
          }),
        ),
        button(status?.checkinClaimed ? '已签到' : '签到', () => void claimCheckin(), {
          class: 'btn-secondary',
          disabled: status?.checkinClaimed ?? true,
        }),
      ),
    );
  };

  const openBuyIn = (level: LevelT): void => {
    cleanupModal();
    const min = Number(level.minBuyIn);
    const max = Number(level.maxBuyIn);
    const bb = Number(level.bigBlind);
    const balance = Number(getState().coinStatus?.balance ?? getState().user?.coins ?? 0);
    const preferred = Math.min(max, Math.max(min, bb * 100));
    const initial = Math.min(preferred, Math.max(min, Math.min(max, balance)));
    let buyIn = initial;

    const amount = el('div', { class: 'buyin-amount', text: formatCoins(buyIn) });
    const range = el('input', {
      class: 'range',
      attrs: { type: 'range', min, max, step: bb, value: buyIn },
    });
    range.addEventListener('input', () => {
      buyIn = Number(range.value);
      amount.textContent = formatCoins(buyIn);
    });

    const confirm = button(
      '确认入座',
      () => {
        if (buyIn > balance) {
          toast('金币不足，先去领取今日福利');
          return;
        }
        cleanupModal();
        void startMatch(level, buyIn);
      },
      { class: 'btn-primary btn-block' },
    );

    modal = el(
      'div',
      { class: 'modal-mask', attrs: { 'data-testid': 'buyin-modal' } },
      el(
        'div',
        { class: 'modal' },
        el('h3', { class: 'modal-title', text: `${level.name} · 带入` }),
        el('div', { class: 'modal-meta', text: `${level.id} · SB ${formatCoins(level.smallBlind)} / BB ${formatCoins(level.bigBlind)}` }),
        el('div', { class: 'modal-row' }, el('span', { text: '带入范围' }), el('span', { text: `${formatCoins(min)} ~ ${formatCoins(max)}` })),
        el('div', { class: 'modal-row' }, el('span', { text: '我的余额' }), el('span', { text: formatCoins(balance) })),
        amount,
        range,
        el('div', { class: 'modal-actions' }, button('取消', cleanupModal, { class: 'btn-ghost' }), confirm),
      ),
    );
    document.body.append(modal);
  };

  const startMatch = async (level: LevelT, buyIn: number): Promise<void> => {
    try {
      const res = await api.quickMatch(level.id, buyIn);
      setState({ ticket: res.ticket });
      await refreshStatus();
      paint();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '匹配失败';
      toast(msg);
    }
  };

  const cancelMatch = async (): Promise<void> => {
    try {
      await api.cancelMatch();
      setState({ ticket: null });
      await refreshStatus();
      paint();
    } catch (e) {
      toast(e instanceof Error ? e.message : '取消失败');
    }
  };

  const renderWaiting = (): void => {
    const ticket = getState().ticket;
    if (!ticket) {
      waiting.hidden = true;
      return;
    }
    waiting.hidden = false;
    waiting.replaceChildren(
      el(
        'div',
        { class: 'waiting-card' },
        el('div', { class: 'spinner' }),
        el('h3', { text: '正在为你匹配牌桌…' }),
        el('p', { class: 'muted', text: '同级别玩家优先同桌；等待过久会自动补入 AI 陪练。' }),
        el('p', { class: 'muted small', text: `排队凭证 ${ticket.slice(0, 8)}` }),
        button('取消匹配', () => void cancelMatch(), { class: 'btn-ghost' }),
      ),
    );
  };

  const renderLevels = (): void => {
    levelsGrid.replaceChildren(
      ...levels.map((level) => {
        const locked = Number(getState().coinStatus?.balance ?? 0) < Number(level.entryCoins);
        return el(
          'article',
          { class: `level-card ${locked ? 'locked' : ''}`.trim(), attrs: { 'data-level': level.id } },
          el('div', { class: 'level-head' }, el('span', { class: 'level-id', text: level.id }), el('span', { class: 'level-name', text: level.name })),
          el('div', { class: 'level-blinds', text: `SB ${formatCoins(level.smallBlind)} / BB ${formatCoins(level.bigBlind)}` }),
          el('div', { class: 'level-meta', text: `带入 ${formatCoins(level.minBuyIn)} ~ ${formatCoins(level.maxBuyIn)}` }),
          locked
            ? el('div', { class: 'level-lock', text: `需 ${formatCoins(level.entryCoins)} 准入` })
            : button('快速开局', () => openBuyIn(level), { class: 'btn-primary btn-sm' }),
        );
      }),
    );
  };

  const paint = (): void => {
    renderWelfare();
    renderLevels();
    renderWaiting();
  };

  page.append(topbar('lobby'), welfare, el('h2', { class: 'section-title', text: '选择牌桌级别' }), levelsGrid, waiting);
  waiting.hidden = true;

  const unsubscribeStore = subscribe(() => {
    if (getState().ticket) renderWaiting();
  });

  void (async () => {
    try {
      const [st, lv] = await Promise.all([api.coinStatus(), api.levels()]);
      status = st;
      levels = lv;
      setState({ coinStatus: st, levels: lv });
      paint();
    } catch (e) {
      toast(e instanceof Error ? e.message : '加载失败');
    }
  })();

  return {
    el: page,
    dispose: () => {
      unsubscribeStore();
      cleanupModal();
    },
  };
}
