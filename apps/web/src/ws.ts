/** 极简 WS 客户端：鉴权、断线重连、按 type 分发、重连后自动回桌 */

type Handler = (payload: any, envelope: EnvelopeLike) => void;

export interface EnvelopeLike {
  v: 1;
  type: string;
  seq?: number;
  ts: number;
  tableId?: string;
  handId?: string;
  payload: any;
}

export class PokerSocket {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  /** 每种类型最近一次事件：新订阅者立刻收到，修复「订阅前错过 action_required」的竞态 */
  private lastEvent = new Map<string, { payload: any; envelope: EnvelopeLike }>();
  private outbox: string[] = [];
  private token: string | null = null;
  private tableId: string | null = null;
  /** 已收到的最大事件 seq，重连时用于请求差量补帧 */
  private lastSeq = 0;
  private retries = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUs = false;

  status: 'idle' | 'connecting' | 'open' | 'closed' = 'idle';

  connect(token: string): void {
    this.token = token;
    this.closedByUs = false;
    this.open();
  }

  private open(): void {
    if (!this.token || this.ws) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    this.status = 'connecting';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;

    ws.onopen = () => {
      this.status = 'open';
      this.retries = 0;
      this.send('auth', { token: this.token });
      if (this.tableId) {
        this.send('table.join', this.lastSeq > 0 ? { tableId: this.tableId, sinceSeq: this.lastSeq } : { tableId: this.tableId });
      }
      for (const raw of this.outbox.splice(0)) ws.send(raw);
    };

    ws.onmessage = (ev) => {
      let env: EnvelopeLike;
      try {
        env = JSON.parse(String(ev.data)) as EnvelopeLike;
      } catch {
        return;
      }
      if (env.type === 'table.sync_result') {
        const events = (env.payload as { events: Array<{ seq: number; type: string; handId?: string; payload: any }> }).events ?? [];
        for (const e of events) this.dispatch(e.type, e.payload, { ...env, type: e.type, seq: e.seq, handId: e.handId });
        if (events.length > 0) this.lastSeq = Math.max(this.lastSeq, events[events.length - 1].seq);
        return;
      }
      this.dispatch(env.type, env.payload, env);
    };

    ws.onclose = () => {
      this.ws = null;
      this.status = 'closed';
      if (!this.closedByUs) this.scheduleReconnect();
    };

    ws.onerror = () => ws.close();
  }

  private dispatch(type: string, payload: any, envelope: EnvelopeLike): void {
    if (typeof envelope.seq === 'number') this.lastSeq = Math.max(this.lastSeq, envelope.seq);
    if (type !== 'err' && type !== 'pong') {
      this.lastEvent.set(type, { payload, envelope });
    }
    const set = this.handlers.get(type);
    if (set) for (const fn of set) fn(payload, envelope);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(8000, 400 * 2 ** this.retries);
    this.retries += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private raw(payload: unknown): string {
    return JSON.stringify({ v: 1, type: (payload as { type: string }).type, ts: Date.now(), payload: (payload as { payload: unknown }).payload });
  }

  send(type: string, payload: unknown = {}): void {
    const raw = this.raw({ type, payload });
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(raw);
    else this.outbox.push(raw);
  }

  on(type: string, handler: Handler): () => void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(handler);
    const last = this.lastEvent.get(type);
    if (last) queueMicrotask(() => {
      if (set?.has(handler)) handler(last.payload, last.envelope);
    });
    return () => set?.delete(handler);
  }

  joinTable(tableId: string): void {
    // 换桌时重置 seq：不同牌桌的 seq 流互不相关
    if (this.tableId !== tableId) this.lastSeq = 0;
    this.tableId = tableId;
    this.send('table.join', this.lastSeq > 0 ? { tableId, sinceSeq: this.lastSeq } : { tableId });
  }

  /** 主动请求差量补帧（服务端判断无法差分时会回全量快照） */
  sync(): void {
    this.send('table.sync', { sinceSeq: this.lastSeq });
  }

  get lastSeqSeen(): number {
    return this.lastSeq;
  }

  leaveTable(): void {
    this.tableId = null;
    this.lastSeq = 0;
  }

  action(action: string, amount?: number): void {
    this.send('game.action', {
      action,
      ...(amount === undefined ? {} : { amount }),
      actionId: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    });
  }

  disconnect(): void {
    this.closedByUs = true;
    this.tableId = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close();
    this.ws = null;
  }
}

export const socket = new PokerSocket();
