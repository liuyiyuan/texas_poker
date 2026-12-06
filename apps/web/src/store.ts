import type { CoinStatusT, LevelT, UserInfo } from './types.ts';

export interface AppState {
  token: string | null;
  user: UserInfo | null;
  coinStatus: CoinStatusT | null;
  levels: LevelT[];
  ticket: string | null;
  matchedTableId: string | null;
}

const TOKEN_KEY = 'poker.token';

const state: AppState = {
  token: localStorage.getItem(TOKEN_KEY),
  user: null,
  coinStatus: null,
  levels: [],
  ticket: null,
  matchedTableId: null,
};

const subscribers = new Set<() => void>();

export function getState(): AppState {
  return state;
}

export function setState(patch: Partial<AppState>): void {
  Object.assign(state, patch);
  for (const fn of subscribers) fn();
}

export function subscribe(fn: () => void): () => void {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  setState({ token });
}

export function formatCoins(value: number | string): string {
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return new Intl.NumberFormat('en-US').format(n);
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function toast(message: string): void {
  const node = document.getElementById('toast');
  if (!node) return;
  node.textContent = message;
  node.hidden = false;
  node.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.remove('show');
    node.hidden = true;
  }, 2200);
}

/** 顶栏余额是静态 DOM，状态变化后调用它同步（避免每处都重渲染整页） */
export function refreshCoinChip(): void {
  const node = document.querySelector('.coin-value');
  if (node) {
    node.textContent = formatCoins(getState().coinStatus?.balance ?? getState().user?.coins ?? '0');
  }
}
// ---------------------------------------------------------------- 屏蔽列表
// PRD FR-SOC-03：屏蔽是个人偏好，只存在本地，不上报服务端

const BLOCK_KEY = 'poker.blocked';

export function getBlockedUsers(): string[] {
  try {
    const raw = localStorage.getItem(BLOCK_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** 返回 true 表示现在处于屏蔽状态 */
export function toggleBlockedUser(userId: string): boolean {
  const set = new Set(getBlockedUsers());
  const blocked = !set.has(userId);
  if (blocked) set.add(userId);
  else set.delete(userId);
  localStorage.setItem(BLOCK_KEY, JSON.stringify([...set]));
  return blocked;
}

export function clearBlockedUsers(): void {
  localStorage.removeItem(BLOCK_KEY);
}