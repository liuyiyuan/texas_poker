/**
 * 业务日与日切（PRD §5.2：签到/赠送按用户时区 00:00 刷新）。
 * 全部用 IANA 时区 + UTC 瞬时计算，避免服务器本地时区污染。
 */

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function partsInZone(instant: Date, timeZone: string): ZonedParts {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = dtf.formatToParts(instant);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 该时区相对 UTC 的偏移（毫秒，东区为正） */
export function tzOffsetMs(instant: Date, timeZone: string): number {
  const p = partsInZone(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - instant.getTime();
}

/** 业务日：'2026-11-29'（按用户时区） */
export function bizDate(instant: Date, timeZone: string): string {
  const p = partsInZone(instant, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** 某业务日 00:00（该时区）对应的 UTC 瞬时 */
export function startOfBizDay(instant: Date, timeZone: string): Date {
  const p = partsInZone(instant, timeZone);
  // 先按"当地墙上时间 = UTC"猜一个瞬时，再用偏移校正；DST 边界再校正一次
  let guess = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0) - tzOffsetMs(instant, timeZone);
  guess = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0) - tzOffsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

/** 下一次日切时刻（该时区明日 00:00 的 UTC 瞬时） */
export function nextResetAt(instant: Date, timeZone: string): Date {
  const today = startOfBizDay(instant, timeZone);
  const p = partsInZone(today, timeZone);
  let next = Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0) - tzOffsetMs(today, timeZone);
  next = Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0) - tzOffsetMs(new Date(next), timeZone);
  return new Date(next);
}

/** 'YYYY-MM-DD' + n 天 */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d + n);
  const dt = new Date(t);
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/** b - a 的天数差（按日期字符串） */
export function diffDays(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}
