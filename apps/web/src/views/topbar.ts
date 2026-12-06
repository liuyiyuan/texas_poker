import { el } from '../dom.ts';
import { formatCoins, getState, setState, setToken } from '../store.ts';
import { socket } from '../ws.ts';
import { navigate } from '../router.ts';

export function topbar(active: 'lobby' | 'table' | 'dealer'): HTMLElement {
  const state = getState();
  const balance = state.coinStatus?.balance ?? state.user?.coins ?? '0';

  const navLink = (label: string, hash: string, key: string): HTMLElement =>
    el('a', {
      class: `nav-link ${active === key ? 'active' : ''}`.trim(),
      text: label,
      attrs: { href: `#${hash}` },
    });

  return el(
    'header',
    { class: 'topbar' },
    el('div', { class: 'brand' }, el('span', { class: 'brand-mark', text: '♠' }), el('span', { text: '德州扑克' })),
    el(
      'nav',
      { class: 'nav' },
      navLink('大厅', '/lobby', 'lobby'),
      navLink('荷官', '/settings/dealer', 'dealer'),
    ),
    el(
      'div',
      { class: 'topbar-right' },
      el(
        'div',
        { class: 'coin-chip', attrs: { title: '金币余额' } },
        el('span', { class: 'coin-icon', text: '🪙' }),
        el('span', { class: 'coin-value', text: formatCoins(balance) }),
      ),
      el('span', { class: 'nickname', text: state.user?.nickname ?? '' }),
      el('button', {
        class: 'btn btn-ghost btn-sm',
        text: '退出',
        attrs: { type: 'button' },
        on: {
          click: () => {
            socket.disconnect();
            setToken(null);
            setState({ user: null, coinStatus: null, ticket: null, matchedTableId: null });
            navigate('/login');
          },
        },
      }),
    ),
  );
}
