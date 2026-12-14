jest.mock('@/lib/auth-secret', () => ({
  getAuthSecret: jest.fn(async () => 'test-auth-secret'),
}));

import { getAuthSecret } from '@/lib/auth-secret';
import {
  createOwner,
  decideSetupPost,
  getSetupStatus,
  isSetupEnabled,
  SetupAlreadyCompletedError,
} from '@/lib/setup';

const mockedGetAuthSecret = getAuthSecret as jest.MockedFunction<
  typeof getAuthSecret
>;

const ORIGINAL_USERNAME = process.env.USERNAME;
const ORIGINAL_PASSWORD = process.env.PASSWORD;

beforeEach(() => {
  mockedGetAuthSecret.mockClear();
  delete process.env.PASSWORD;
  process.env.USERNAME = 'admin';
});

afterAll(() => {
  if (ORIGINAL_USERNAME === undefined) {
    delete process.env.USERNAME;
  } else {
    process.env.USERNAME = ORIGINAL_USERNAME;
  }

  if (ORIGINAL_PASSWORD === undefined) {
    delete process.env.PASSWORD;
  } else {
    process.env.PASSWORD = ORIGINAL_PASSWORD;
  }
});

/** 读-only 的 fake：`getSetupStatus` 只用到 getUserListV2。 */
function statusStorage(total: number) {
  return {
    getUserListV2: async () => ({ users: [], total }),
    getUserInfoV2: async () => null,
    createUserV2: async () => {
      // getSetupStatus 不会写用户
    },
    verifyUserV2: async () => false,
  };
}

test('needs setup when no users and no password', async () => {
  const storage = statusStorage(0);
  await expect(getSetupStatus(storage)).resolves.toEqual({
    needsSetup: true,
    username: 'admin',
  });
});

test('does not need setup when PASSWORD is configured', async () => {
  process.env.PASSWORD = 'legacy-password';
  const storage = statusStorage(0);
  await expect(getSetupStatus(storage)).resolves.toMatchObject({
    needsSetup: false,
  });
});

test('refuses to create a second owner', async () => {
  const storage = {
    getUserListV2: async () => ({ users: [{ username: 'admin' }], total: 1 }),
    getUserInfoV2: async () => ({ role: 'owner' }),
    createUserV2: async () => {
      // 不应该被调用
    },
    verifyUserV2: async () => false,
  };
  await expect(
    createOwner({ username: 'admin', password: '12345678' }, storage)
  ).rejects.toBeInstanceOf(SetupAlreadyCompletedError);
});

test('rejects short passwords', async () => {
  const storage = {
    getUserListV2: async () => ({ users: [], total: 0 }),
    getUserInfoV2: async () => null,
    createUserV2: async () => {
      // 不应该被调用
    },
    verifyUserV2: async () => false,
  };
  await expect(
    createOwner({ username: 'admin', password: 'short' }, storage)
  ).rejects.toThrow('密码至少 8 位');
});

test('treats a concurrent UNIQUE insert of the same owner as success', async () => {
  let created = false;
  const verifyUserV2 = jest.fn(async () => false);
  const storage = {
    getUserListV2: async () => ({ users: [], total: created ? 1 : 0 }),
    getUserInfoV2: async () => (created ? { role: 'owner' } : null),
    createUserV2: async () => {
      created = true;
      throw new Error('UNIQUE constraint failed: users.username');
    },
    verifyUserV2,
  };
  await expect(
    createOwner({ username: 'admin', password: '12345678' }, storage)
  ).resolves.toBeUndefined();
  // 赢家负责持久化 secret，输家不能另外生成一份；也不需要再验证密码。
  expect(mockedGetAuthSecret).not.toHaveBeenCalled();
  expect(verifyUserV2).not.toHaveBeenCalled();
});

test('rejects a UNIQUE conflict when the same username is not an owner', async () => {
  // 第一次查询时还没有用户；插入时同名用户已被注册成普通用户。
  let listCalls = 0;
  const storage = {
    getUserListV2: async () => {
      listCalls += 1;
      return { users: [], total: listCalls === 1 ? 0 : 1 };
    },
    getUserInfoV2: async () => ({ role: 'user' }),
    createUserV2: async () => {
      throw new Error('UNIQUE constraint failed: users.username');
    },
    verifyUserV2: async () => false,
  };
  await expect(
    createOwner({ username: 'admin', password: '12345678' }, storage)
  ).rejects.toThrow('UNIQUE constraint failed');
  expect(mockedGetAuthSecret).not.toHaveBeenCalled();
});

test('fails when the storage silently skips the insert', async () => {
  const storage = {
    getUserListV2: async () => ({ users: [], total: 0 }),
    // 伪造的 owner 记录：D1 的 getUserInfoV2 对 USERNAME always 返回 owner，
    // 即使没有写入任何行。只看它无法发现“静默没写”。
    getUserInfoV2: async () => ({ role: 'owner' }),
    createUserV2: async () => {
      // 模拟没有实现的存储：DbManager 静默 no-op
    },
    verifyUserV2: async () => false,
  };
  await expect(
    createOwner({ username: 'admin', password: '12345678' }, storage)
  ).rejects.toThrow('管理员创建失败');
  expect(mockedGetAuthSecret).not.toHaveBeenCalled();
});

test('verifies the created owner password before succeeding', async () => {
  const verifyUserV2 = jest.fn(async () => true);
  const storage = {
    getUserListV2: async () => ({ users: [], total: 0 }),
    getUserInfoV2: async () => null,
    createUserV2: async () => {
      // 写入成功后由 verifyUserV2 证明
    },
    verifyUserV2,
  };

  await createOwner({ username: 'admin', password: '12345678' }, storage);

  expect(verifyUserV2).toHaveBeenCalledWith('admin', '12345678');
});

test('persists the auth secret right after creating the owner', async () => {
  const created: Array<[string, string, string]> = [];
  let hasOwner = false;
  const storage = {
    getUserListV2: async () => ({ users: [], total: 0 }),
    getUserInfoV2: async () => (hasOwner ? { role: 'owner' } : null),
    createUserV2: async (userName: string, password: string, role: string) => {
      created.push([userName, password, role]);
      hasOwner = true;
    },
    verifyUserV2: async () => hasOwner,
  };

  await createOwner({ username: 'admin', password: '12345678' }, storage);

  expect(created).toEqual([['admin', '12345678', 'owner']]);
  expect(mockedGetAuthSecret).toHaveBeenCalledTimes(1);
});

// ---------- 安全边界（403 / 400 / 409 决策） ----------

describe('isSetupEnabled', () => {
  test('allows cloudflare builds', () => {
    expect(isSetupEnabled({ buildTarget: 'cloudflare' })).toBe(true);
  });

  test('allows explicit ALLOW_SETUP=1', () => {
    expect(isSetupEnabled({ allowSetup: '1' })).toBe(true);
  });

  test('denies everything else, so non-cloudflare stays closed', () => {
    expect(isSetupEnabled({})).toBe(false);
    expect(isSetupEnabled({ buildTarget: 'edgeone' })).toBe(false);
    expect(isSetupEnabled({ allowSetup: 'true' })).toBe(false);
    expect(isSetupEnabled({ allowSetup: '0' })).toBe(false);
  });
});

describe('decideSetupPost', () => {
  test('rejects with 403 when setup is not enabled', () => {
    expect(decideSetupPost({ enabled: false, password: '12345678' })).toEqual({
      action: 'reject',
      status: 403,
      error: '初始化接口未开放',
    });
  });

  test('creates when enabled with a password and setup is needed', () => {
    expect(
      decideSetupPost({
        enabled: true,
        password: '12345678',
        needsSetup: true,
      })
    ).toEqual({ action: 'create' });
  });

  test('rejects with 400 when the password is missing', () => {
    expect(decideSetupPost({ enabled: true, password: '' })).toEqual({
      action: 'reject',
      status: 400,
      error: '密码不能为空',
    });
    expect(
      decideSetupPost({ enabled: true, password: undefined })
    ).toMatchObject({ action: 'reject', status: 400 });
  });

  test('rejects with 409 when the instance is already initialized', () => {
    expect(
      decideSetupPost({
        enabled: true,
        password: '12345678',
        needsSetup: false,
      })
    ).toEqual({
      action: 'reject',
      status: 409,
      error: '系统已完成初始化，请直接登录',
    });
  });
});
