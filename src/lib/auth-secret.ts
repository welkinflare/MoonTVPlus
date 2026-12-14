/* eslint-disable no-console */
// 服务端路由用的 auth secret 读取器。
//
// 与 auth-secret-core.ts 的分工：
//   * core 只认注入的 D1 / KV 绑定，给 Worker 入口和 middleware 用；
//   * 这里走仓库统一的 db 抽象（getGlobalValue / setGlobalValue），
//     给登录、刷新 token、OIDC 等跑在 Next 服务端的路由签名用。
//
// 两边读写同一个逻辑 key（auth_secret），所以 Worker 注入给 middleware 的 secret
// 与路由签名的 secret 是同一个值。`PASSWORD` 仍然优先，保证老部署行为不变。

import {
  AUTH_SECRET_KEY,
  clearAuthSecretCache as clearCoreAuthSecretCache,
  generateAuthSecretValue,
  resolveAuthSecretValue,
} from './auth-secret-core';
import { db } from './db';

/**
 * 读取已持久化 secret 的次数。
 *
 * `D1Storage.getGlobalValue` 会把读错误吞成 `null`，只读一次的话，一次瞬时错误
 * 就会被当成“没配置”，进而生成并写回一个新 secret、把线上正在用的密钥轮换掉。
 * 所以至少要连续两次读到 `null` 才生成。
 */
const AUTH_SECRET_READ_ATTEMPTS = 2;
/** 两次读取之间的等待：给瞬时错误（连接抖动、冷启动）一点恢复时间。 */
const AUTH_SECRET_READ_RETRY_DELAY_MS = 50;

let cachedSecret: string | null = null;

/** 清空模块级缓存（测试用）。 */
export function clearAuthSecretCache(): void {
  cachedSecret = null;
  clearCoreAuthSecretCache();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readStoredSecretOnce(): Promise<string | null> {
  try {
    return await db.getGlobalValue(AUTH_SECRET_KEY);
  } catch (error) {
    console.error('Failed to read auth secret from storage:', error);
    return null;
  }
}

/**
 * 带一次重试地读取已持久化 secret。
 * 只有连续 `AUTH_SECRET_READ_ATTEMPTS` 次都读到 `null` 才返回 `null`；读到值立刻返回。
 */
async function readStoredSecret(): Promise<string | null> {
  for (let attempt = 0; attempt < AUTH_SECRET_READ_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await delay(AUTH_SECRET_READ_RETRY_DELAY_MS);
    }
    const stored = await readStoredSecretOnce();
    if (stored) {
      return stored;
    }
  }
  return null;
}

/**
 * 获取用于 HMAC 签名的 secret。
 * 优先级：PASSWORD 环境变量 > 已持久化 > 新生成并写回。
 */
export async function getAuthSecret(): Promise<string> {
  if (cachedSecret) {
    return cachedSecret;
  }

  const envSecret = process.env.PASSWORD;

  let stored: string | null = null;
  if (!envSecret) {
    stored = await readStoredSecret();
  }

  const { value, shouldPersist } = resolveAuthSecretValue({
    envSecret,
    stored,
    generate: generateAuthSecretValue,
  });

  if (shouldPersist) {
    try {
      await db.setGlobalValue(AUTH_SECRET_KEY, value);
    } catch (error) {
      // 写失败就不缓存、并把错误抛给调用方：否则本 isolate 会用一个别处读不到、
      // 也验不过的 secret 签 cookie，表现为“登录成功但立刻掉登录”。
      console.error('Failed to persist auth secret:', error);
      throw error instanceof Error
        ? error
        : new Error('Failed to persist auth secret');
    }
  }

  cachedSecret = value;
  return cachedSecret;
}
