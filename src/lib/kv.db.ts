import { CloudflareKvAdapter } from './kv-adapter';
import type { KVNamespaceLike } from './kv-types';
import { BaseRedisStorage } from './redis-base.db';

// KV 限流类错误：文档写入上限是每个 key 每秒 1 次写，429 需要秒级退避才能吸收。
// 单独拆出来，是为了给这类错误更长的退避时间。
const RATE_LIMIT_ERROR = /\b429\b|rate.?limit|too many (requests|writes)/i;

// 可重试的瞬时错误：限流类 + 网络抖动。
const RETRYABLE_KV_ERROR = new RegExp(
  `${RATE_LIMIT_ERROR.source}|network`,
  'i'
);

// 网络类错误快速重试：100ms * attempt。
const KV_RETRY_BASE_DELAY_MS = 100;

// 限流类错误至少等 1 秒：KV 的写限流窗口是 1 秒，100ms/200ms 的退避没有意义。
const KV_RATE_LIMIT_BASE_DELAY_MS = 1000;

// 抖动上限，避免多个 isolate 在同一毫秒重试。
const KV_RETRY_JITTER_MS = 250;

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface KvRetryOptions {
  /** 注入 sleep 便于测试退避时长；默认使用 setTimeout。 */
  sleep?: (ms: number) => Promise<void>;
  /** 注入随机源便于测试；默认 Math.random。 */
  random?: () => number;
}

/**
 * 创建 KV 瞬时错误重试器：最多尝试 `maxRetries` 次。
 * - 429 / rate limit / too many requests|writes：至少 1s 退避（`1000ms * attempt` + 抖动）；
 * - network：`100ms * attempt` + 抖动；
 * - 其他错误立即抛出，不做无意义的重试。
 */
export function createKvRetry(options: KvRetryOptions = {}) {
  const sleepFn = options.sleep ?? sleep;
  const random = options.random ?? Math.random;

  return async function withKvRetry<T>(
    operation: () => Promise<T>,
    maxRetries = 3
  ): Promise<T> {
    let attempt = 0;

    for (;;) {
      attempt += 1;
      try {
        return await operation();
      } catch (error) {
        const message = describeError(error);
        if (!RETRYABLE_KV_ERROR.test(message) || attempt >= maxRetries) {
          throw error;
        }

        const baseDelay = RATE_LIMIT_ERROR.test(message)
          ? KV_RATE_LIMIT_BASE_DELAY_MS
          : KV_RETRY_BASE_DELAY_MS;
        const jitter = Math.floor(random() * KV_RETRY_JITTER_MS);
        await sleepFn(baseDelay * attempt + jitter);
      }
    }
  };
}

const withKvRetry = createKvRetry();

/**
 * Cloudflare Workers KV 存储后端。
 * 复用 `BaseRedisStorage` 的全部业务逻辑，只把底层换成 KV 适配器。
 *
 * 一致性限制：Workers KV 是最终一致的（即使在同一 location 也不保证
 * read-after-write），并且会缓存 negative lookup。因此适配器里的进程内写锁
 * 只能串行化单个 isolate 内的 read-modify-write，无法保证跨 isolate 的
 * list/set/zset 并发写安全，也无法消除读到旧值的可能。
 * 生产环境推荐 D1；KV 适合数据量小、可容忍短暂不一致的部署。
 */
export class CloudflareKvStorage extends BaseRedisStorage {
  constructor(kv: KVNamespaceLike) {
    super(new CloudflareKvAdapter(kv), withKvRetry);
  }
}
