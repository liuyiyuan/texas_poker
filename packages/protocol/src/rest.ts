import { z } from 'zod';

export const guestLoginBodySchema = z.object({
  nickname: z.string().min(1).max(24).optional(),
  locale: z.string().min(2).max(10).default('zh-CN'),
  timezone: z.string().min(3).max(64).default('Asia/Shanghai'),
});
export type GuestLoginBody = z.infer<typeof guestLoginBodySchema>;

export const quickMatchBodySchema = z.object({
  levelId: z.string().min(1),
  buyIn: z.number().int().positive(),
});
export type QuickMatchBody = z.infer<typeof quickMatchBodySchema>;

export const emptyBodySchema = z.object({}).optional();

export interface UserView {
  id: string;
  nickname: string;
  avatar: string | null;
  isGuest: boolean;
  locale: string;
  coins: string;
  createdAt: string;
}

export interface AuthResponse {
  token: string;
  expiresAt: number;
  user: UserView;
}

export interface CoinStatusResponse {
  balance: string;
  giftClaimed: boolean;
  checkinClaimed: boolean;
  streak: number;
  nextResetAt: string;
}

export interface ClaimResponse {
  amount: string;
  balance: string;
  streak?: number;
  capped: boolean;
}

export interface TableLevelView {
  id: string;
  name: string;
  smallBlind: string;
  bigBlind: string;
  minBuyIn: string;
  maxBuyIn: string;
  entryCoins: string;
  seatCount: number;
}

export interface QuickMatchResponse {
  ticket: string;
  levelId: string;
  position: number;
  aiFillAt: string;
}

export interface ApiError {
  error: { code: string; msg: string; details?: unknown };
}
