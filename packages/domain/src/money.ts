/** 金币显示与数值口径（PRD §5.2「金币数值规范」） */

export const DEFAULT_COIN_CAP = 9_990_000_000; // 9.99B

export function clampToCap(balance: number, amount: number, cap: number): number {
  const next = balance + amount;
  return next > cap ? cap - balance : amount;
}

/** 精确值：1234567 -> "1,234,567" */
export function formatCoins(value: number, locale = 'en-US'): string {
  return new Intl.NumberFormat(locale).format(value);
}

/**
 * 缩写：105000000 -> "105.0M"，1050000000 -> "1.05B"
 * 规则：≥1B 用 B（两位小数后去尾），≥1M 用 M（一位小数）。
 */
export function abbreviateCoins(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000_000) return `${(value / 1_000_000_000_000).toFixed(2)}T`;
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

/** 展示用：千分位 + 单位缩写，例："105.0M" */
export function displayCoins(value: number): string {
  return abbreviateCoins(value);
}
