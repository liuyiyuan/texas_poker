/** 业务错误：code 直接映射到 REST 错误体与 WS err 事件 */
export class AppError extends Error {
  code: string;
  status: number;
  details?: unknown;

  constructor(code: string, msg: string, status = 400, details?: unknown) {
    super(msg);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const ERR = {
  AUTH_REQUIRED: () => new AppError('AUTH_REQUIRED', '未登录或登录已过期', 401),
  FORBIDDEN: (msg = '无权限') => new AppError('FORBIDDEN', msg, 403),
  COIN_INSUFFICIENT: () => new AppError('COIN_INSUFFICIENT', '金币不足', 409),
  COIN_CAP_REACHED: () => new AppError('COIN_CAP_REACHED', '金币已达上限', 409),
  COIN_ALREADY_CLAIMED: () => new AppError('COIN_ALREADY_CLAIMED', '今日已领取', 409),
  TABLE_LEVEL_LOCKED: () => new AppError('TABLE_LEVEL_LOCKED', '未达到该级别准入金币门槛', 403),
  TABLE_BUYIN_INVALID: (msg = '带入金额超出范围') => new AppError('TABLE_BUYIN_INVALID', msg, 400),
  TABLE_FULL: () => new AppError('TABLE_FULL', '牌桌已满', 409),
  MATCH_NOT_FOUND: () => new AppError('MATCH_NOT_FOUND', '不在匹配队列中', 404),
  NOT_IN_ROOM: () => new AppError('NOT_IN_ROOM', '不在该牌桌', 404),
  BAD_REQUEST: (msg = '请求参数非法') => new AppError('BAD_REQUEST', msg, 400),
  CONFLICT: (msg: string) => new AppError('CONFLICT', msg, 409),
  INTERNAL: (msg = '服务器内部错误') => new AppError('INTERNAL', msg, 500),
} as const;

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}
