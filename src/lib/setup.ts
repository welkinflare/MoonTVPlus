// 首次访问初始化（setup）的纯逻辑。
//
// 这里不直接依赖 `db`：所有存储访问都通过调用方注入的 `SetupStorage`，
// 这样 API 路由传 `db`，单元测试传假对象，逻辑本身不关心 D1 / KV / Redis。
//
// 管理员用户名固定取自 `USERNAME`（与仓库里 100+ 处 owner 判定一致），
// 首次初始化只让用户设置密码。

import { getAuthSecret } from './auth-secret';

export interface SetupStatus {
  needsSetup: boolean;
  username: string;
}

export interface SetupUserInfo {
  role: string;
}

export interface SetupStorage {
  getUserListV2(offset?: number, limit?: number): Promise<{ total: number }>;
  getUserInfoV2(userName: string): Promise<SetupUserInfo | null>;
  createUserV2(
    userName: string,
    password: string,
    role: 'owner',
    tags?: string[],
    oidcSub?: string,
    enabledApis?: string[]
  ): Promise<void>;
  /**
   * 校验用户名 + 密码是否匹配。
   *
   * 创建后回读必须用它而不是 `getUserInfoV2`：后者会给 `USERNAME` 伪造一条
   * 无密码哈希的 owner 记录，即使存储根本没写入也看起来“创建成功”。
   */
  verifyUserV2(userName: string, password: string): Promise<boolean>;
}

export const DEFAULT_SETUP_USERNAME = 'admin';
export const MIN_SETUP_PASSWORD_LENGTH = 8;

/** 已有用户（或已配置 PASSWORD）时再次初始化。 */
export class SetupAlreadyCompletedError extends Error {
  constructor() {
    super('系统已完成初始化，请直接登录');
    this.name = 'SetupAlreadyCompletedError';
  }
}

/** 输入不合法（密码太短、与用户名相同等），对应 HTTP 400。 */
export class SetupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupValidationError';
  }
}

/** 站点管理员用户名：允许通过 `USERNAME` 变量覆盖，默认 admin。 */
export function getSetupUsername(): string {
  return process.env.USERNAME || DEFAULT_SETUP_USERNAME;
}

/**
 * 是否需要首次初始化：没有 `PASSWORD` 且数据库里没有任何用户。
 * 存储读取失败时把错误抛给调用方，避免把“读不到”误判成“可初始化”。
 */
export async function getSetupStatus(
  storage: SetupStorage
): Promise<SetupStatus> {
  const username = getSetupUsername();

  if (process.env.PASSWORD) {
    return { needsSetup: false, username };
  }

  const { total } = await storage.getUserListV2(0, 1);
  return { needsSetup: total === 0, username };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /unique/i.test(error.message);
}

/**
 * 首次初始化是否开放：只认 Cloudflare 构建或显式 `ALLOW_SETUP=1`。
 * 其他部署保留旧的 `PASSWORD` 模式，不给远程创建 owner 留入口。
 */
export function isSetupEnabled(input: {
  buildTarget?: string;
  allowSetup?: string;
}): boolean {
  return input.buildTarget === 'cloudflare' || input.allowSetup === '1';
}

export type SetupPostDecision =
  | { action: 'reject'; status: 400 | 403 | 409; error: string }
  | { action: 'create' };

/**
 * `POST /api/setup` 的纯决策：403（未开放）> 400（密码为空）> 409（已完成初始化）。
 * `needsSetup` 缺省表示“还没查”，由调用方在需要时读取后再决定 409。
 */
export function decideSetupPost(input: {
  enabled: boolean;
  password: unknown;
  needsSetup?: boolean;
}): SetupPostDecision {
  if (!input.enabled) {
    return { action: 'reject', status: 403, error: '初始化接口未开放' };
  }
  if (typeof input.password !== 'string' || input.password.length === 0) {
    return { action: 'reject', status: 400, error: '密码不能为空' };
  }
  if (input.needsSetup === false) {
    return {
      action: 'reject',
      status: 409,
      error: '系统已完成初始化，请直接登录',
    };
  }
  return { action: 'create' };
}

/**
 * 创建首个 owner，并在创建成功后立刻把签名密钥落库。
 *
 * 并发（D1）：固定用户名 + 主键冲突只会有一个赢家；输家捕获 UNIQUE 错误后
 * 必须确认同名用户确实是 owner 才算成功（被别人抢注成普通用户时不能放行），
 * 且不重复生成 auth_secret —— 由赢家负责持久化，避免两个 isolate 分裂密钥。
 * KV 没有事务，同一用户名并发写入是 last-write-wins，仍只有一个 owner。
 */
export async function createOwner(
  input: { username: string; password: string },
  storage: SetupStorage
): Promise<void> {
  const { total } = await storage.getUserListV2(0, 1);
  if (total > 0) {
    throw new SetupAlreadyCompletedError();
  }

  if (input.password.length < MIN_SETUP_PASSWORD_LENGTH) {
    throw new SetupValidationError('密码至少 8 位');
  }
  if (input.password === input.username) {
    throw new SetupValidationError('密码不能与用户名相同');
  }

  try {
    await storage.createUserV2(input.username, input.password, 'owner');
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }

    const existing = await storage.getUserInfoV2(input.username);
    if (existing?.role !== 'owner') {
      // 同名用户被别人注册成非 owner：不能当成初始化成功。
      throw error;
    }

    // 另一个并发请求抢先建好了 owner（同名且是 owner），按成功处理。
    // 不在这里生成 auth_secret：赢家会持久化，Worker 在 users > 0 时自愈。
    return;
  }

  // 存储层可能没有真正写入（DbManager 对缺失的 createUserV2 静默 no-op）。
  // 不能用 getUserInfoV2 回读确认：它会给 `USERNAME` 伪造一条没有密码哈希的
  // owner 记录，静默没写也会“看起来成功”。用密码校验才能证明写入生效。
  const verified = await storage.verifyUserV2(input.username, input.password);
  if (!verified) {
    throw new Error('管理员创建失败：存储未写入用户');
  }

  // owner 已存在，此时生成并持久化 auth_secret：登录签名与 middleware 注入
  // 都依赖它，提前落库避免首次登录时再生成。
  await getAuthSecret();
}
