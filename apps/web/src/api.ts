import { getState, setToken } from './store.ts';
import type { CoinStatusT, LevelT, UserInfo } from './types.ts';

export class ApiError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getState().token;
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as
    | { data?: T; error?: { code?: string; msg?: string } }
    | null;

  if (!res.ok) {
    throw new ApiError(json?.error?.code ?? `HTTP_${res.status}`, json?.error?.msg ?? '请求失败');
  }
  return json?.data as T;
}

export interface AuthResult {
  token: string;
  expiresAt: number;
  user: UserInfo;
}

export const api = {
  async guestLogin(nickname: string): Promise<AuthResult> {
    const data = await request<AuthResult>('POST', '/api/auth/guest', { nickname: nickname || undefined });
    setToken(data.token);
    return data;
  },
  profile: () => request<UserInfo>('GET', '/api/user/profile'),
  coinStatus: () => request<CoinStatusT>('GET', '/api/coins/status'),
  claimGift: () => request<{ amount: string; balance: string }>('POST', '/api/coins/daily-gift'),
  claimCheckin: () => request<{ amount: string; balance: string; streak: number }>('POST', '/api/coins/checkin'),
  levels: () => request<LevelT[]>('GET', '/api/table-levels'),
  quickMatch: (levelId: string, buyIn: number) =>
    request<{ ticket: string; position: number; aiFillAt: string }>('POST', '/api/tables/quick-match', {
      levelId,
      buyIn,
    }),
  cancelMatch: () => request<{ cancelled: boolean }>('POST', '/api/tables/quick-match/cancel'),
  transactions: () =>
    request<
      Array<{ id: string; amount: string; balanceAfter: string; type: string; bizDate: string; createdAt: string }>
    >('GET', '/api/coins/transactions'),
};
