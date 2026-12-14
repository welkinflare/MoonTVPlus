import { CloudflareKvAdapter } from './kv-adapter';
import type { KVNamespaceLike } from './kv-types';
import { BaseRedisStorage } from './redis-base.db';

// 只有这些瞬时错误值得重试：KV 限流（429 / rate limit）与网络抖动。
const RETRYABLE_KV_ERROR = /429|rate|network/i;

const KV_RETRY_BASE_DELAY_MS = 100;

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Workers KV 的瞬时错误重试：最多尝试 `maxRetries` 次，
 * 第 n 次失败（n 从 1 开始）后等待 `100ms * n` 再试。
 * 非 429 / rate / network 类错误直接抛出，不做无意义的重试。
 */
async function withKvRetry<T>(
  operation: () => Promise<T>,
  maxRetries = 3
): Promise<T> {
  let attempt = 0;

  for (;;) {
    attempt += 1;
    try {
      return await operation();
    } catch (error) {
      const retryable = RETRYABLE_KV_ERROR.test(describeError(error));
      if (!retryable || attempt >= maxRetries) {
        throw error;
      }
      await sleep(KV_RETRY_BASE_DELAY_MS * attempt);
    }
  }
}

/**
 * Cloudflare Workers KV 存储后端。
 * 复用 `BaseRedisStorage` 的全部业务逻辑，只把底层换成 KV 适配器。
 */
export class CloudflareKvStorage extends BaseRedisStorage {
  constructor(kv: KVNamespaceLike) {
    super(new CloudflareKvAdapter(kv), withKvRetry);
  }
}
