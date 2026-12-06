import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import {
  guestLoginBodySchema,
  quickMatchBodySchema,
  type ClaimResponse,
  type CoinStatusResponse,
  type QuickMatchResponse,
} from './shared/protocol.ts';
import { loadConfig, type AppConfig } from './config.ts';
import { AppError, ERR, isAppError } from './errors.ts';
import { systemClock, type Clock } from './infra/clock.ts';
import { AuthService } from './modules/auth.ts';
import { Gateway } from './modules/gateway.ts';
import { TABLE_LEVELS, toLevelView } from './modules/levels.ts';
import { Matcher } from './modules/matcher.ts';
import { RoomManager } from './modules/roomManager.ts';
import { WalletService } from './modules/wallet.ts';
import { MemoryStore, type Store } from './store.ts';
import { MemoryMatchQueue, type MatchQueuePort } from './queue.ts';
import { MemorySnapshotStore, type RoomSnapshotStore } from './snapshot.ts';

export interface AppDeps {
  config?: AppConfig;
  store?: Store;
  clock?: Clock;
  /** 撮合队列：默认内存，多实例用 Redis */
  queue?: MatchQueuePort;
  /** 房间快照：重启续局 */
  snapshots?: RoomSnapshotStore;
}

export interface AppContext {
  app: FastifyInstance;
  config: AppConfig;
  store: Store;
  clock: Clock;
  auth: AuthService;
  wallet: WalletService;
  rooms: RoomManager;
  matcher: Matcher;
  gateway: Gateway;
  queue: MatchQueuePort;
  snapshots: RoomSnapshotStore;
  /** 从快照恢复房间并续局，返回恢复数量 */
  restoreFromSnapshots(): Promise<number>;
  close(): Promise<void>;
}

function parseBody<T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { issues: Array<{ path: Array<string | number>; message: string }> } } }, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const msg = (parsed.error?.issues ?? []).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw ERR.BAD_REQUEST(msg || '参数非法');
  }
  return parsed.data as T;
}

export function buildApp(deps: AppDeps = {}): AppContext {
  const config = deps.config ?? loadConfig();
  const store = deps.store ?? new MemoryStore();
  const queue: MatchQueuePort = deps.queue ?? new MemoryMatchQueue();
  const snapshots: RoomSnapshotStore = deps.snapshots ?? new MemorySnapshotStore();
  const clock = deps.clock ?? systemClock;

  const app = Fastify({ logger: false, forceCloseConnections: true });
  const auth = new AuthService(store, config, clock);
  const wallet = new WalletService(store, config, clock);
  const rooms = new RoomManager(config, clock, {
    onHandDone: (record) => {
      void store.saveHand(record).catch((e) => console.error('[store] saveHand', e));
    },
    onRoomClosed: (roomId) => {
      void store.closeTable(roomId).catch((e) => console.error('[store] closeTable', e));
      void snapshots.remove(roomId).catch((e) => console.error('[store] removeSnapshot', e));
    },
    onSnapshot: (snapshot) => {
      void snapshots.save(snapshot).catch((e) => console.error('[store] saveSnapshot', e));
    },
    onChat: (record) => {
      void store.appendChat(record).catch((e) => console.error('[store] appendChat', e));
    },
    onReport: (record) => {
      void store.appendReport(record).catch((e) => console.error('[store] appendReport', e));
    },
  });
  const gateway = new Gateway(config, clock, auth, rooms);
  const matcher = new Matcher({
    store,
    queue,
    wallet,
    rooms,
    config,
    clock,
    onMatch: (userId, info) => gateway.notify(userId, 'match.found', info, { tableId: info.tableId }),
    onCancelled: (userId, code) => gateway.notify(userId, 'err', { code, msg: '匹配超时，已退还带入金币' }),
  });

  const requireUser = (req: FastifyRequest): string => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) throw ERR.AUTH_REQUIRED();
    return auth.verify(header.slice('Bearer '.length));
  };

  app.setErrorHandler((error, _req, reply) => {
    if (isAppError(error)) {
      return reply.status(error.status).send({ error: { code: error.code, msg: error.message, details: error.details } });
    }
    const e = error as Error & { statusCode?: number };
    if (e.statusCode && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: { code: 'BAD_REQUEST', msg: e.message } });
    }
    return reply.status(500).send({ error: { code: 'INTERNAL', msg: '服务器内部错误' } });
  });

  app.get('/api/health', async () => {
    const [storageOk, queueOk] = await Promise.all([
      store.ping().catch(() => false),
      queue.ping ? queue.ping().catch(() => false) : Promise.resolve(true),
    ]);
    return {
      data: {
        ok: storageOk && queueOk,
        uptime: process.uptime(),
        storage: { driver: config.storage.driver, ok: storageOk },
        queue: { driver: config.queue.driver, ok: queueOk },
      },
    };
  });

  // ---------------------------------------------------------------- 账号

  app.post('/api/auth/guest', async (req) => {
    const body = parseBody(guestLoginBodySchema, req.body);
    const result = await auth.guestLogin(body);
    return {
      data: {
        token: result.token,
        expiresAt: result.expiresAt,
        user: await auth.toView(result.user),
      },
    };
  });

  app.get('/api/user/profile', async (req) => {
    const userId = requireUser(req);
    const user = await auth.getUser(userId);
    return { data: await auth.toView(user) };
  });

  // ---------------------------------------------------------------- 金币

  app.get('/api/coins/balance', async (req) => {
    const userId = requireUser(req);
    return { data: { balance: String(await wallet.balance(userId)) } };
  });

  app.get('/api/coins/status', async (req) => {
    const userId = requireUser(req);
    const status = await wallet.status(userId);
    const body: CoinStatusResponse = {
      balance: String(status.balance),
      giftClaimed: status.giftClaimed,
      checkinClaimed: status.checkinClaimed,
      streak: status.streak,
      nextResetAt: status.nextResetAt,
    };
    return { data: body };
  });

  app.post('/api/coins/daily-gift', async (req) => {
    const userId = requireUser(req);
    const result = await wallet.claimDailyGift(userId);
    const body: ClaimResponse = {
      amount: String(result.credited),
      balance: String(result.balance),
      capped: result.capped,
    };
    return { data: body };
  });

  app.post('/api/coins/checkin', async (req) => {
    const userId = requireUser(req);
    const result = await wallet.claimCheckin(userId);
    const body: ClaimResponse = {
      amount: String(result.credited + result.bonus),
      balance: String(result.balance),
      streak: result.streak,
      capped: result.capped,
    };
    return { data: body };
  });

  app.get('/api/coins/transactions', async (req) => {
    const userId = requireUser(req);
    const list = await wallet.transactions(userId, 50);
    return {
      data: list.map((t) => ({
        id: t.id,
        amount: String(t.amount),
        balanceAfter: String(t.balanceAfter),
        type: t.type,
        bizDate: t.bizDate,
        createdAt: new Date(t.createdAt).toISOString(),
      })),
    };
  });

  // ---------------------------------------------------------------- 牌桌

  app.get('/api/table-levels', async () => {
    return { data: TABLE_LEVELS.map(toLevelView) };
  });

  app.post('/api/tables/quick-match', async (req) => {
    const userId = requireUser(req);
    const body = parseBody(quickMatchBodySchema, req.body);
    const result = await matcher.enqueue(userId, body.levelId, body.buyIn);
    const body2: QuickMatchResponse = {
      ticket: result.ticket,
      levelId: body.levelId,
      position: result.position,
      aiFillAt: new Date(result.aiFillAt).toISOString(),
    };
    return { data: body2 };
  });

  app.post('/api/tables/quick-match/cancel', async (req) => {
    const userId = requireUser(req);
    await matcher.cancel(userId);
    return { data: { cancelled: true } };
  });

  // ---------------------------------------------------------------- 前端静态资源
  // 零构建：浏览器请求 .ts 时按需擦除类型后下发。
  // 本环境无法运行 Vite（子进程被沙箱拦截），因此前端采用原生 ES 模块；
  // 接入真实构建流水线后可改为静态产物目录，见 README。
  if (config.web.enabled) {
    const webRoot = path.resolve(process.cwd(), config.web.dir);
    const MIME: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
    };

    app.get('/*', async (req, reply) => {
      let urlPath = '/';
      try {
        urlPath = decodeURIComponent((req.raw.url ?? '/').split('?')[0] ?? '/');
      } catch {
        return reply.code(400).send({ error: { code: 'BAD_REQUEST', msg: 'bad url' } });
      }
      if (urlPath.startsWith('/api/') || urlPath === '/ws') {
        return reply.code(404).send({ error: { code: 'NOT_FOUND', msg: 'not found' } });
      }
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const full = path.resolve(webRoot, rel);
      if (full !== webRoot && !full.startsWith(webRoot + path.sep)) {
        return reply.code(403).send({ error: { code: 'FORBIDDEN', msg: 'forbidden' } });
      }

      try {
        const buf = await readFile(full);
        if (full.endsWith('.ts')) {
          const js = stripTypeScriptTypes(buf.toString('utf8'));
          return reply
            .type('application/javascript; charset=utf-8')
            .header('cache-control', 'no-store')
            .send(js);
        }
        return reply.type(MIME[path.extname(full)] ?? 'application/octet-stream').send(buf);
      } catch {
        if (!path.extname(rel)) {
          const html = await readFile(path.join(webRoot, 'index.html'));
          return reply.type('text/html; charset=utf-8').send(html);
        }
        return reply.code(404).send({ error: { code: 'NOT_FOUND', msg: 'not found' } });
      }
    });
  }

  /** 启动时从快照恢复房间；恢复后重新挂计时器，玩家重连即可继续 */
  const restoreFromSnapshots = async (): Promise<number> => {
    const list = await snapshots.loadAll();
    let restored = 0;
    for (const snap of list) {
      const room = rooms.restore(snap);
      if (!room) {
        await snapshots.remove(snap.roomId);
        continue;
      }
      room.resume();
      restored++;
    }
    if (restored > 0) console.log(`[rooms] 从快照恢复 ${restored} 张牌桌`);
    return restored;
  };

  const close = async (): Promise<void> => {
    await gateway.close();
    await app.close();
    await queue.close?.();
    await snapshots.close?.();
    await store.close();
  };

  return {
    app,
    config,
    store,
    clock,
    auth,
    wallet,
    rooms,
    matcher,
    gateway,
    queue,
    snapshots,
    restoreFromSnapshots,
    close,
  };
}

export { AppError };
