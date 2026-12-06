import { api } from './api.ts';
import { navigate, currentPath } from './router.ts';
import { getState, setState, toast } from './store.ts';
import { socket } from './ws.ts';
import { renderLogin } from './views/login.ts';
import { renderLobby } from './views/lobby.ts';
import { renderTable } from './views/table.ts';
import { renderDealer } from './views/dealer.ts';

interface View {
  el: HTMLElement;
  dispose?: () => void;
}

const root = document.getElementById('app');
let current: View | null = null;

function mount(view: View): void {
  current?.dispose?.();
  current = view;
  if (root) {
    root.replaceChildren(view.el);
  }
}

function route(): void {
  const state = getState();
  const path = currentPath();

  if (!state.token || !state.user) {
    if (current === null || !(current.el instanceof HTMLElement) || !root?.querySelector('.login-card')) {
      mount(renderLogin());
    }
    return;
  }

  if (path.startsWith('/table/')) {
    const tableId = path.slice('/table/'.length);
    if (tableId && tableId !== 'pending') {
      mount(renderTable(tableId));
      return;
    }
  }
  if (path === '/settings/dealer') {
    mount(renderDealer());
    return;
  }
  mount(renderLobby());
}

async function boot(): Promise<void> {
  window.addEventListener('hashchange', route);

  // 匹配成功由全局处理：无论停在大厅哪个位置都能进桌
  socket.on('match.found', (payload: { tableId: string }) => {
    setState({ matchedTableId: payload.tableId, ticket: null });
    navigate(`/table/${payload.tableId}`);
  });

  socket.on('err', (payload: { code: string; msg: string }) => {
    toast(payload.msg || payload.code);
  });

  const state = getState();
  if (state.token && !state.user) {
    try {
      const user = await api.profile();
      setState({ user });
      socket.connect(state.token);
    } catch {
      localStorage.removeItem('poker.token');
      setState({ token: null, user: null });
    }
  }

  if (!location.hash) {
    location.hash = '#/lobby';
    return; // hashchange 会触发 route
  }
  route();
}

void boot();
