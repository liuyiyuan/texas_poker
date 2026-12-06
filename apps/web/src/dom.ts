import type { CardT, SeatRow } from './types.ts';

export interface ElProps {
  class?: string;
  text?: string;
  html?: string;
  attrs?: Record<string, string | number | boolean>;
  on?: Record<string, (ev: Event) => void>;
  style?: Partial<CSSStyleDeclaration>;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElProps = {},
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.class) node.className = props.class;
  if (props.text !== undefined) node.textContent = props.text;
  if (props.html !== undefined) node.innerHTML = props.html;
  if (props.attrs) {
    for (const [k, v] of Object.entries(props.attrs)) {
      if (typeof v === 'boolean') {
        if (v) node.setAttribute(k, '');
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  if (props.on) {
    for (const [k, fn] of Object.entries(props.on)) node.addEventListener(k, fn);
  }
  if (props.style) Object.assign(node.style, props.style);
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

const RANK_LABEL: Record<number, string> = {
  2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
  10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A',
};

const SUIT_LABEL: Record<string, string> = { s: '♠', h: '♥', d: '♦', c: '♣' };

export function rankLabel(rank: number): string {
  return RANK_LABEL[rank] ?? String(rank);
}

export function suitLabel(suit: string): string {
  return SUIT_LABEL[suit] ?? suit;
}

export function isRed(suit: string): boolean {
  return suit === 'h' || suit === 'd';
}

/** 一张明牌 */
export function cardEl(card: CardT, extraClass = ''): HTMLElement {
  return el(
    'div',
    { class: `card ${isRed(card.s) ? 'red' : 'black'} ${extraClass}`.trim() },
    el('span', { class: 'card-rank', text: rankLabel(card.r) }),
    el('span', { class: 'card-suit', text: suitLabel(card.s) }),
  );
}

/** 牌背 */
export function cardBackEl(extraClass = ''): HTMLElement {
  return el('div', { class: `card card-back ${extraClass}`.trim() });
}

export function emptyCardEl(): HTMLElement {
  return el('div', { class: 'card card-empty' });
}

export function seatStatusLabel(row: SeatRow): string {
  if (row.status === 'FOLDED') return '弃牌';
  if (row.status === 'ALLIN') return '全下';
  return '';
}

export function button(label: string, onClick: () => void, opts: { class?: string; disabled?: boolean } = {}): HTMLButtonElement {
  const node = el('button', {
    class: `btn ${opts.class ?? ''}`.trim(),
    text: label,
    attrs: { type: 'button', ...(opts.disabled ? { disabled: true } : {}) },
  });
  node.addEventListener('click', onClick);
  return node;
}
