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

export interface SetupStorage {
  getUserListV2(offset?: number, limit?: number): Promise<{ total: number }>;
  createUserV2(
    userName: string,
    password: string,
    role: 'owner',
    tags?: string[],
    oidcSub?: string,
    enabledApis?: string[]
  ): Promise<void>;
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
 * 创建首个 owner，并在创建成功后立刻把签名密钥落库。
 *
 * 并发（D1）：固定用户名 + 主键冲突只会有一个赢家；输家捕获 UNIQUE 错误后
 * 重新确认是否已经有用户，有则视为成功（另一个 isolate 已经建好了 owner）。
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

    const { total: afterConflict } = await storage.getUserListV2(0, 1);
    if (afterConflict === 0) {
      throw error;
    }
    // 另一个并发请求抢先建好了 owner，按成功处理。
  }

  // owner 已存在，此时生成并持久化 auth_secret：登录签名与 middleware 注入
  // 都依赖它，提前落库避免首次登录时再生成。
  await getAuthSecret();
}
