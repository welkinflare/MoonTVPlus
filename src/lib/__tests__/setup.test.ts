jest.mock('@/lib/auth-secret', () => ({
  getAuthSecret: jest.fn(async () => 'test-auth-secret'),
}));

import { getAuthSecret } from '@/lib/auth-secret';
import {
  createOwner,
  getSetupStatus,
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

test('needs setup when no users and no password', async () => {
  const storage = {
    getUserListV2: async () => ({ users: [], total: 0 }),
    createUserV2: async () => {
      // getSetupStatus 不会写用户
    },
  };
  await expect(getSetupStatus(storage)).resolves.toEqual({
    needsSetup: true,
    username: 'admin',
  });
});

test('does not need setup when PASSWORD is configured', async () => {
  process.env.PASSWORD = 'legacy-password';
  const storage = {
    getUserListV2: async () => ({ users: [], total: 0 }),
    createUserV2: async () => {
      // getSetupStatus 不会写用户
    },
  };
  await expect(getSetupStatus(storage)).resolves.toMatchObject({
    needsSetup: false,
  });
});

test('refuses to create a second owner', async () => {
  const storage = {
    getUserListV2: async () => ({ users: [{ username: 'admin' }], total: 1 }),
    createUserV2: async () => {
      // getSetupStatus 不会写用户
    },
  };
  await expect(
    createOwner({ username: 'admin', password: '12345678' }, storage)
  ).rejects.toBeInstanceOf(SetupAlreadyCompletedError);
});

test('rejects short passwords', async () => {
  const storage = {
    getUserListV2: async () => ({ users: [], total: 0 }),
    createUserV2: async () => {
      // getSetupStatus 不会写用户
    },
  };
  await expect(
    createOwner({ username: 'admin', password: 'short' }, storage)
  ).rejects.toThrow('密码至少 8 位');
});

test('treats a concurrent UNIQUE insert of the same owner as success', async () => {
  let total = 0;
  const storage = {
    getUserListV2: async () => ({ users: [], total }),
    createUserV2: async () => {
      total = 1;
      throw new Error('UNIQUE constraint failed: users.username');
    },
  };
  await expect(
    createOwner({ username: 'admin', password: '12345678' }, storage)
  ).resolves.toBeUndefined();
});

test('persists the auth secret right after creating the owner', async () => {
  const created: Array<[string, string, string]> = [];
  const storage = {
    getUserListV2: async () => ({ users: [], total: 0 }),
    createUserV2: async (userName: string, password: string, role: string) => {
      created.push([userName, password, role]);
    },
  };

  await createOwner(
    { username: 'admin', password: '12345678' },
    storage as never
  );

  expect(created).toEqual([['admin', '12345678', 'owner']]);
  expect(mockedGetAuthSecret).toHaveBeenCalledTimes(1);
});
