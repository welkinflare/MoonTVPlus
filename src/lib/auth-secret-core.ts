/* eslint-disable no-console */
// 运行时 auth secret 的核心逻辑。
//
// 这个模块会被 Worker 入口（cloudflare-worker.ts）和 middleware 同时导入，所以：
//   * 不导入 db.ts（会把 better-sqlite3 / Next 服务端模块拖进来）；
//   * 不导入任何 Node 内置模块；
//   * 只通过注入的 D1 / KV 绑定读写，保证在 edge 与 Node 两侧都能跑。
//
// 背景：旧版本用 `PASSWORD` 环境变量既当站长密码又当 HMAC 签名密钥。零配置部署
// 不再要求配置 `PASSWORD`，改为首次请求时自动生成随机 secret 并持久化到存储层，
// 由 Worker 入口通过内部请求头 `x-mtv-auth-secret` 交给 middleware。

import type { D1DatabaseLike } from './d1-migrations';
import type { KVNamespaceLike } from './kv-types';

/** 存储层里 secret 的逻辑 key（global_config.key / KV 字符串 key 的后缀）。 */
export const AUTH_SECRET_KEY = 'auth_secret';

/** Worker 入口注入给 middleware 的内部请求头，转发前必须删除。 */
export const AUTH_SECRET_HEADER = 'x-mtv-auth-secret';

/** KV 字符串（global_config 等价物）的逻辑前缀。 */
export const KV_GLOBAL_PREFIX = 'global:';

/** KV 字符串的物理 key 前缀，与 KV 存储适配器保持一致。 */
export const KV_STRING_PREFIX = 'k:';

/** KV 里用户列表（zset 等价物）的物理 key，`BaseRedisStorage.userListKey()` 的映射。 */
export const KV_USER_LIST_KEY = 'z:user:list';

export type AuthSecretEnv = {
  DB?: D1DatabaseLike;
  KV?: KVNamespaceLike;
  PASSWORD?: string;
};

/** KV 里 secret 的物理 key：`k:global:auth_secret`。 */
function kvSecretKey(): string {
  return `${KV_STRING_PREFIX}${KV_GLOBAL_PREFIX}${AUTH_SECRET_KEY}`;
}

/**
 * 读取已持久化的 secret。`PASSWORD` 作为兼容覆盖优先返回。
 * 读取失败与“不存在”在这里都返回 null；需要区分二者的内部逻辑用
 * `readAuthSecretResult`（否则一次瞬时读错误会被误判成“没配置”，进而轮换密钥）。
 */
export async function readAuthSecret(
  env: AuthSecretEnv
): Promise<string | null> {
  const result = await readAuthSecretResult(env);
  return result.ok ? result.value : null;
}

type AuthSecretReadResult =
  | { ok: true; value: string | null }
  | { ok: false };

/**
 * 带状态的 secret 读取：`ok: false` 表示“读取出错”，
 * `ok: true, value: null` 表示“确实不存在”。任何错误都不抛出。
 */
async function readAuthSecretResult(
  env: AuthSecretEnv
): Promise<AuthSecretReadResult> {
  if (env.PASSWORD) {
    return { ok: true, value: env.PASSWORD };
  }

  if (env.KV) {
    try {
      const value = await env.KV.get(kvSecretKey());
      return { ok: true, value: value && value.length > 0 ? value : null };
    } catch (error) {
      console.error('Failed to read auth secret from KV:', error);
      return { ok: false };
    }
  }

  if (env.DB) {
    try {
      const row = await env.DB.prepare(
        'SELECT value FROM global_config WHERE key = ?'
      )
        .bind(AUTH_SECRET_KEY)
        .first<{ value?: string | null }>();
      const value = row?.value;
      return {
        ok: true,
        value: typeof value === 'string' && value.length > 0 ? value : null,
      };
    } catch (error) {
      console.error('Failed to read auth secret from D1:', error);
      return { ok: false };
    }
  }

  return { ok: true, value: null };
}

/**
 * 读取已存在的用户数量，用来区分“全新实例”（该去 /setup）和
 * “没有 secret 但已有用户的旧实例”（该自动补一个 secret）。
 * 读取失败返回 null，由调用方决定降级行为。
 */
export async function readStoredUserCount(
  env: AuthSecretEnv
): Promise<number | null> {
  if (env.KV) {
    try {
      const raw = await env.KV.get(KV_USER_LIST_KEY);
      if (!raw) {
        return 0;
      }
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.length : null;
    } catch (error) {
      console.error('Failed to read user list from KV:', error);
      return null;
    }
  }

  if (env.DB) {
    try {
      const row = await env.DB.prepare(
        'SELECT COUNT(*) AS count FROM users'
      ).first<{ count?: number | string | null }>();
      if (!row) {
        return null;
      }
      const count = Number(row.count);
      return Number.isFinite(count) ? count : null;
    } catch (error) {
      console.error('Failed to count users in D1:', error);
      return null;
    }
  }

  return null;
}

/** 把 secret 写入存储层：KV 用字符串 key，D1 用 global_config 表。 */
export async function persistAuthSecret(
  env: AuthSecretEnv,
  value: string
): Promise<void> {
  if (env.KV) {
    await env.KV.put(kvSecretKey(), value);
    return;
  }

  if (env.DB) {
    await env.DB.prepare(
      'INSERT INTO global_config (key, value, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    )
      .bind(AUTH_SECRET_KEY, value, Date.now())
      .run();
  }
}

/** 生成新的 secret：两个 UUID 拼接，共 64 位十六进制随机字符。 */
export function generateAuthSecretValue(): string {
  return `${crypto.randomUUID()}${crypto.randomUUID()}`;
}

/**
 * 纯函数：决定最终使用哪个 secret 以及是否需要写回存储。
 * 优先级：环境变量覆盖 > 已存储 > 新生成。
 */
export function resolveAuthSecretValue(input: {
  envSecret?: string;
  stored: string | null;
  generate: () => string;
}): { value: string; shouldPersist: boolean } {
  if (input.envSecret) {
    return { value: input.envSecret, shouldPersist: false };
  }

  if (input.stored) {
    return { value: input.stored, shouldPersist: false };
  }

  return { value: input.generate(), shouldPersist: true };
}

/**
 * 纯函数：缺 secret 时浏览器该去哪个页面。
 * 有 secret 一律不重定向；Cloudflare 部署去 /setup，本地 dev 维持 /warning。
 */
export function decideAuthRedirect(input: {
  hasSecret: boolean;
  isCloudflareBuild: boolean;
  pathname: string;
}): '/setup' | '/warning' | null {
  if (input.hasSecret) {
    return null;
  }

  const target = input.isCloudflareBuild ? '/setup' : '/warning';
  // 已经在目标页面上，不再重复重定向（避免自跳转）。
  return input.pathname === target ? null : target;
}

/**
 * 纯函数：middleware 应该用哪个 secret 验签。
 *
 * 内部请求头只有在 Cloudflare 构建里才可信 —— 那里 Worker 入口会先删掉客户端
 * 传来的同名头再注入。Docker/自托管没有这个入口，若信任该头，客户端发一个
 * `x-mtv-auth-secret: <自己的值>` 再用同一个值签 cookie 就能通过验签（完全绕过认证）。
 * 所以非 Cloudflare 构建只认 `PASSWORD`，没配就返回空串（fail closed → /warning）。
 */
export function selectMiddlewareSecret(input: {
  password?: string;
  headerSecret?: string | null;
  isCloudflareBuild: boolean;
}): string {
  if (input.password) {
    return input.password;
  }

  if (input.isCloudflareBuild && input.headerSecret) {
    return input.headerSecret;
  }

  return '';
}

// 只缓存非空结果：null 意味着“还没准备好”（空库待 setup / 读取失败），
// 下一次请求必须重新判断，否则全新实例创建 owner 后永远进不去。
let cachedSecret: string | null = null;

/** 清空模块级缓存（测试用，也可用于 setup 创建 owner 后强制重读）。 */
export function clearAuthSecretCache(): void {
  cachedSecret = null;
}

/**
 * Worker 入口用：解析要注入给 middleware 的 secret。
 *
 * 1. 缓存非空 → 直接返回；
 * 2. 已持久化（或 PASSWORD 覆盖）→ 缓存并返回；
 * 3. 持久化值读取失败 → 记日志并返回 null，绝不能当“没配置”而生成新 secret
 *    （会把线上正在用的 secret 轮换掉，所有 cookie 立即失效）；
 * 4. 没有任何用户 → 返回 null，middleware 把用户送到 /setup；
 * 5. 用户数读取失败 → 记日志并返回 null；
 * 6. 已有用户但没有 secret（旧部署升级）→ 生成、持久化、缓存并返回。
 */
export async function resolveInjectedSecret(
  env: AuthSecretEnv
): Promise<string | null> {
  if (cachedSecret) {
    return cachedSecret;
  }

  const stored = await readAuthSecretResult(env);
  if (!stored.ok) {
    console.error(
      'Unable to read the stored auth secret; skipping bootstrap so a transient error cannot rotate it.'
    );
    return null;
  }

  if (stored.value) {
    cachedSecret = stored.value;
    return cachedSecret;
  }

  const userCount = await readStoredUserCount(env);
  if (userCount === null) {
    console.error(
      'Unable to read user count; skipping auth secret bootstrap (setup page should surface the error).'
    );
    return null;
  }

  if (userCount === 0) {
    // 全新实例：等 /setup 创建 owner 时再生成 secret。
    return null;
  }

  const { value, shouldPersist } = resolveAuthSecretValue({
    stored: null,
    generate: generateAuthSecretValue,
  });

  if (shouldPersist) {
    try {
      await persistAuthSecret(env, value);
    } catch (error) {
      // 写失败就不要缓存：下一次请求重试，避免某个 isolate 用着别处看不到的 secret。
      console.error('Failed to persist bootstrapped auth secret:', error);
      return value;
    }
  }

  cachedSecret = value;
  return cachedSecret;
}
