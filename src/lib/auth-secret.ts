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

let cachedSecret: string | null = null;

/** 清空模块级缓存（测试用）。 */
export function clearAuthSecretCache(): void {
  cachedSecret = null;
  clearCoreAuthSecretCache();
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
    try {
      stored = await db.getGlobalValue(AUTH_SECRET_KEY);
    } catch (error) {
      console.error('Failed to read auth secret from storage:', error);
      stored = null;
    }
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
