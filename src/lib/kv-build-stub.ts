// Next.js 在 `next build` 预渲染阶段会执行部分路由/页面，从而触发存储读取。
// 此时没有 Cloudflare 运行时上下文，`getCloudflareContext()` 会抛错并把整段
// 构建日志刷成 ERROR。这里提供一个纯内存的 KV 实现，只在构建期替代真实绑定，
// 让预渲染读到“空数据”并回退默认配置；运行时仍使用真实 KV。
import type { KVNamespaceLike } from './kv-types';

const PRODUCTION_BUILD_PHASE = 'phase-production-build';

export function isNextProductionBuild(): boolean {
  return process.env.NEXT_PHASE === PRODUCTION_BUILD_PHASE;
}

export function createBuildTimeKvNamespace(): KVNamespaceLike {
  const store = new Map<string, string>();

  return {
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
    async list(options?: {
      prefix?: string;
      cursor?: string;
      limit?: number;
    }): Promise<{
      keys: Array<{ name: string }>;
      list_complete: boolean;
      cursor?: string;
    }> {
      const prefix = options?.prefix ?? '';
      const limit = options?.limit ?? 1000;
      const names = Array.from(store.keys())
        .filter((name) => name.startsWith(prefix))
        .sort();
      const start = options?.cursor ? Number(options.cursor) : 0;
      const page = names.slice(start, start + limit);
      const next = start + page.length;
      const listComplete = next >= names.length;
      const result: {
        keys: Array<{ name: string }>;
        list_complete: boolean;
        cursor?: string;
      } = {
        keys: page.map((name) => ({ name })),
        list_complete: listComplete,
      };
      if (!listComplete) {
        result.cursor = String(next);
      }
      return result;
    },
  };
}
