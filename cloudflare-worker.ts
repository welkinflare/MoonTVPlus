// Cloudflare Workers 自定义入口 —— wrangler.toml 的 main 指向本文件。
//
// OpenNext 生成的 .open-next/worker.js 只导出 fetch，而：
//   * Durable Object 类必须由入口 export 出去才会被注册；
//   * Cloudflare 的定时任务要在入口 export 一个 scheduled。
// 所以这里把 OpenNext 的 fetch 复用过来，再补上上面两样。
//
// 参考：https://opennext.js.org/cloudflare/howtos/custom-worker

// @ts-ignore 构建期由 opennextjs-cloudflare 生成
import openNextWorker from './.open-next/worker.js';
import { shouldInjectAuthSecret } from './src/lib/auth-header-paths';
import {
  AUTH_SECRET_HEADER,
  resolveInjectedSecret,
} from './src/lib/auth-secret-core';
import type { D1DatabaseLike } from './src/lib/d1-migrations';
import type { KVNamespaceLike } from './src/lib/kv-types';
import { createSchemaEnsurer } from './src/lib/worker-schema';
import type { DurableObjectNamespace, ExecutionContext } from './src/worker/cf-runtime';

// 转发 OpenNext 自带的具名导出（DOQueueHandler / DOShardedTagCache / BucketCachePurge）。
// 当前 open-next.config.ts 用的是 dummy 缓存/队列，暂时用不到；但一旦换成真缓存，
// 这些类必须在入口注册，所以这里原样转发。
// @ts-ignore 构建期由 opennextjs-cloudflare 生成
export * from './.open-next/worker.js';

export { WatchRoomHub } from './src/worker/watch-room-hub';

interface Env {
  WATCH_ROOM: DurableObjectNamespace;
  CRON_PASSWORD?: string;
  /** D1 绑定。KV 模式或 Docker 部署可能没有，此时不做运行时迁移。 */
  DB?: D1DatabaseLike;
  /** Cloudflare Workers KV 绑定（KV 模式）。 */
  KV?: KVNamespaceLike;
  /** 兼容旧部署：设置后直接用它当签名密钥，不再自动生成。 */
  PASSWORD?: string;
  [key: string]: unknown;
}

// 建表函数按 isolate 缓存：同一个 Worker 实例只跑一次迁移，失败后自动清零重试。
let schemaEnsurer: (() => Promise<void>) | null = null;

function ensureSchema(env: Env): Promise<void> {
  if (!env.DB) {
    return Promise.resolve();
  }
  schemaEnsurer ??= createSchemaEnsurer(env.DB);
  return schemaEnsurer();
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 观影室的 Socket.IO 连接：整体交给 hub DO。
    // 客户端在 internal 模式下连同源 /socket.io（server-config 默认就是 internal），
    // 所以这里在进 Next 之前拦下来。
    if (url.pathname === '/socket.io' || url.pathname.startsWith('/socket.io/')) {
      const id = env.WATCH_ROOM.idFromName('hub');
      return env.WATCH_ROOM.get(id).fetch(request);
    }

    // 其余请求都会碰数据库，先确保表结构就绪（全新 D1 的首次请求不能 500）。
    await ensureSchema(env);

    // 建表之后再解析运行时签名密钥：它要读 global_config / KV，也依赖 users 表。
    // 注入成功就把密钥放进内部请求头交给 middleware；先删掉客户端可能伪造的同名头。
    // 只注入 middleware 真正覆盖的路径：matcher 排除的路由不验签，注入等于把密钥交出去。
    const headers = new Headers(request.headers);
    headers.delete(AUTH_SECRET_HEADER);
    const secret = await resolveInjectedSecret(env);
    if (secret && shouldInjectAuthSecret(url.pathname)) {
      headers.set(AUTH_SECRET_HEADER, secret);
    }

    return openNextWorker.fetch(new Request(request, { headers }), env, ctx);
  },

  // 定时任务：直接内部打一次 /api/cron/<password>。
  // wrangler.toml 里 CRON_WAIT_FOR_COMPLETION="true"，路由会等任务跑完再返回，
  // 所以这里 await（不要用 ctx.waitUntil —— 那是"先返回后台继续"的语义）。
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    await ensureSchema(env);

    const password = env.CRON_PASSWORD || 'mtvpls';
    const url = new URL(`/api/cron/${password}`, 'https://internal.invalid');
    await openNextWorker.fetch(new Request(url), env, ctx);
  },
};
