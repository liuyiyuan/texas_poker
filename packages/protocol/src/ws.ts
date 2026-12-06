import { z } from 'zod';

/** 统一信封（detail-design §5.1） */
export const envelopeSchema = z.object({
  v: z.literal(1),
  type: z.string().min(1),
  seq: z.number().int().nonnegative().optional(),
  ts: z.number().int().nonnegative(),
  tableId: z.string().optional(),
  handId: z.string().optional(),
  payload: z.unknown(),
  ref: z.string().optional(),
});

export interface Envelope<P = unknown> {
  v: 1;
  type: string;
  seq?: number;
  ts: number;
  tableId?: string;
  handId?: string;
  payload: P;
  ref?: string;
}

// ---------------------------------------------------------------- C→S

export const actionSchema = z.enum(['fold', 'check', 'call', 'raise', 'allin']);
export type ActionType = z.infer<typeof actionSchema>;

export const clientAuthSchema = z.object({
  token: z.string().min(8),
});

export const clientJoinSchema = z.object({
  tableId: z.string().min(1),
  /** 重连时带上已收到的最大 seq，服务端优先返回差量 */
  sinceSeq: z.number().int().nonnegative().optional(),
});

export const clientActionSchema = z.object({
  action: actionSchema,
  amount: z.number().int().positive().optional(),
  actionId: z.string().min(1),
});

export const clientSyncSchema = z.object({
  sinceSeq: z.number().int().nonnegative(),
});

export const clientReportSchema = z.object({
  targetUserId: z.string().min(1),
  reason: z.string().max(40).optional(),
});

export const clientChatSchema = z.object({
  text: z.string().min(1).max(120),
  kind: z.enum(['text', 'quick', 'emoji']).default('text'),
});

export const clientPingSchema = z.object({}).optional();

/** 客户端消息路由表：type → schema */
export const CLIENT_MESSAGE_SCHEMAS = {
  auth: clientAuthSchema,
  'table.join': clientJoinSchema,
  'game.action': clientActionSchema,
  'table.sync': clientSyncSchema,
  'chat.send': clientChatSchema,
  'chat.report': clientReportSchema,
  ping: clientPingSchema,
} as const;

export type ClientMessageType = keyof typeof CLIENT_MESSAGE_SCHEMAS;

/** 严格解析一条客户端消息（未知 type 由调用方拒绝） */
export function parseClientMessage(
  type: string,
  payload: unknown,
): { ok: true; type: ClientMessageType; payload: unknown } | { ok: false; error: string } {
  if (!(type in CLIENT_MESSAGE_SCHEMAS)) return { ok: false, error: `unknown type: ${type}` };
  const key = type as ClientMessageType;
  const schema = CLIENT_MESSAGE_SCHEMAS[key];
  const parsed = schema.safeParse(payload ?? {});
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  return { ok: true, type: key, payload: parsed.data };
}

// ---------------------------------------------------------------- S→C payloads

export interface ReadyPayload {
  userId: string;
  serverTime: number;
}

export interface MatchFoundPayload {
  tableId: string;
  levelId: string;
  smallBlind: number;
  bigBlind: number;
  seat: number;
}

export interface MatchPendingPayload {
  ticket: string;
  position: number;
  aiFillAt: number;
}

export interface SeatView {
  seat: number;
  userId: string | null;
  nickname: string;
  isAI: boolean;
  stack: number;
  bet: number;
  status: string;
  hole: Array<{ r: number; s: string }> | null;
  isTurn: boolean;
}

export interface TableStatePayload {
  table: {
    id: string;
    levelId: string;
    smallBlind: number;
    bigBlind: number;
    seats: SeatView[];
    status: string;
  };
  hand: {
    handId: string;
    street: string;
    board: unknown[];
    pot: number;
    betToCall: number;
    actingSeat: number | null;
    deadline: number;
  } | null;
}

export interface ActionRequiredPayload {
  seat: number;
  handId: string;
  actions: ActionType[];
  toCall: number;
  minRaiseTo: number | null;
  maxRaiseTo: number;
  deadline: number;
}

export interface ActionDonePayload {
  seat: number;
  action: ActionType;
  amount?: number;
  pot: number;
  stack: number;
}

export interface StreetPayload {
  street: string;
  board: unknown[];
}

export interface SettlePayload {
  handId: string;
  reason: string;
  potTotal: number;
  deltas: Record<string, number>;
  finalStacks: Record<string, number>;
}

export interface ErrPayload {
  code: string;
  msg: string;
  ref?: string;
}

export type ServerMessageType =
  | 'ready'
  | 'table.state'
  | 'table.sync_result'
  | 'table.seat_update'
  | 'match.found'
  | 'match.pending'
  | 'hand.start'
  | 'game.deal'
  | 'game.action_required'
  | 'game.action_done'
  | 'game.street'
  | 'game.showdown'
  | 'game.settle'
  | 'hand.settled'
  | 'err'
  | 'pong';
