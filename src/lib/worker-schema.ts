/**
 * Worker 入口的 D1 建表初始化。
 *
 * Cloudflare 自动创建的 D1 无法被 `wrangler d1 migrations apply` 解析，所以建表改成在
 * Worker 首个请求前执行一次幂等迁移（见 `d1-migrations.ts`）。这里负责两件事：
 *   1. 把「初始化成功」缓存下来，正常请求不再重复探测；
 *   2. 初始化失败时清空缓存，让下一个请求重试，而不是让整个 isolate 永久记住失败。
 */

import { type D1DatabaseLike, ensureD1Schema } from './d1-migrations';
import { D1_MIGRATIONS } from './d1-migrations.generated';

/**
 * 把一个初始化函数包装成「成功缓存、失败可重试」的幂等函数。
 *
 * 首次调用创建 Promise；成功后所有调用复用同一个 Promise；失败时清空缓存并原样抛出，
 * 下一次调用重新执行 `run`。
 */
export function createRetryableEnsurer<T>(
  run: () => Promise<T>
): () => Promise<T> {
  let cached: Promise<T> | null = null;

  return () => {
    if (cached) {
      return cached;
    }

    const attempt = Promise.resolve()
      .then(run)
      .catch((error: unknown) => {
        if (cached === attempt) {
          cached = null;
        }
        throw error;
      });

    cached = attempt;
    return attempt;
  };
}

/**
 * 为给定的 D1 绑定创建建表函数。
 *
 * 未绑定 D1（例如 KV 模式或 Docker 部署）时返回空操作，调用方无需分支判断。
 */
export function createSchemaEnsurer(db?: D1DatabaseLike): () => Promise<void> {
  if (!db) {
    return async () => undefined;
  }

  return createRetryableEnsurer(async () => {
    await ensureD1Schema(db, D1_MIGRATIONS);
  });
}
