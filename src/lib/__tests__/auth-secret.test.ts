jest.mock('@/lib/db', () => ({
  db: {
    getGlobalValue: jest.fn(),
    setGlobalValue: jest.fn(),
  },
}));

import {
  clearAuthSecretCache as clearServerAuthSecretCache,
  getAuthSecret,
} from '@/lib/auth-secret';
import {
  AUTH_SECRET_KEY,
  clearAuthSecretCache,
  decideAuthRedirect,
  generateAuthSecretValue,
  persistAuthSecret,
  readAuthSecret,
  readStoredUserCount,
  resolveAuthSecretValue,
  resolveInjectedSecret,
  selectMiddlewareSecret,
} from '@/lib/auth-secret-core';
import type { D1DatabaseLike } from '@/lib/d1-migrations';
import { db } from '@/lib/db';

const mockedDb = db as unknown as {
  getGlobalValue: jest.Mock<Promise<string | null>, [string]>;
  setGlobalValue: jest.Mock<Promise<void>, [string, string]>;
};

beforeEach(() => {
  clearAuthSecretCache();
});

function fakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async () => ({ keys: [], list_complete: true }),
  };
}

test('prefers env secret and does not persist', () => {
  expect(
    resolveAuthSecretValue({
      envSecret: 'env',
      stored: 'db',
      generate: () => 'new',
    })
  ).toEqual({ value: 'env', shouldPersist: false });
});

test('uses stored secret when env is absent', () => {
  expect(
    resolveAuthSecretValue({ stored: 'db', generate: () => 'new' })
  ).toEqual({ value: 'db', shouldPersist: false });
});

test('generates and persists when nothing exists', () => {
  expect(
    resolveAuthSecretValue({ stored: null, generate: () => 'new' })
  ).toEqual({ value: 'new', shouldPersist: true });
});

test('returns null secret when no owner exists so middleware sends /setup', async () => {
  const kv = fakeKv();
  await expect(resolveInjectedSecret({ KV: kv })).resolves.toBeNull();
  expect(kv.store.has('k:global:auth_secret')).toBe(false);
});

test('bootstraps and persists a secret for legacy instances that already have users', async () => {
  const kv = fakeKv({
    'z:user:list': JSON.stringify([{ score: 1, value: 'admin' }]),
  });
  const secret = await resolveInjectedSecret({ KV: kv });
  expect(secret).toMatch(/^[0-9a-f-]{64,}$/i);
  expect(kv.store.get('k:global:auth_secret')).toBe(secret);
});

test('returns null instead of generating when the user count cannot be read', async () => {
  const kv = fakeKv();
  kv.get = async () => {
    throw new Error('kv unavailable');
  };
  await expect(resolveInjectedSecret({ KV: kv })).resolves.toBeNull();
  expect(kv.store.has('k:global:auth_secret')).toBe(false);
});

test('caches a resolved secret and clears it on demand', async () => {
  const kv = fakeKv({ 'k:global:auth_secret': 'stored-secret' });
  await expect(resolveInjectedSecret({ KV: kv })).resolves.toBe('stored-secret');

  // 缓存命中后即使存储被清空，也不会重新读取。
  kv.store.clear();
  await expect(resolveInjectedSecret({ KV: kv })).resolves.toBe('stored-secret');

  clearAuthSecretCache();
  await expect(resolveInjectedSecret({ KV: kv })).resolves.toBeNull();
});

test('reads and persists the secret through the kv string key', async () => {
  const kv = fakeKv();
  await persistAuthSecret({ KV: kv }, 'generated-secret');
  expect(kv.store.get('k:global:auth_secret')).toBe('generated-secret');
  await expect(readAuthSecret({ KV: kv })).resolves.toBe('generated-secret');
  expect(AUTH_SECRET_KEY).toBe('auth_secret');
});

test('prefers PASSWORD over stored values', async () => {
  const kv = fakeKv({ 'k:global:auth_secret': 'stored-secret' });
  await expect(readAuthSecret({ KV: kv, PASSWORD: 'env-secret' })).resolves.toBe(
    'env-secret'
  );
});

test('counts users from the kv sorted set', async () => {
  const kv = fakeKv({
    'z:user:list': JSON.stringify([
      { score: 1, value: 'admin' },
      { score: 2, value: 'bob' },
    ]),
  });
  await expect(readStoredUserCount({ KV: kv })).resolves.toBe(2);
});

test('generates a long random secret value', () => {
  const first = generateAuthSecretValue();
  const second = generateAuthSecretValue();
  expect(first).toMatch(/^[0-9a-f-]{64,}$/i);
  expect(first).not.toBe(second);
});

test('redirects to /setup on cloudflare builds when the secret is missing', () => {
  expect(
    decideAuthRedirect({
      hasSecret: false,
      isCloudflareBuild: true,
      pathname: '/',
    })
  ).toBe('/setup');
});

test('keeps the /warning page for local dev when the secret is missing', () => {
  expect(
    decideAuthRedirect({
      hasSecret: false,
      isCloudflareBuild: false,
      pathname: '/',
    })
  ).toBe('/warning');
});

test('does not redirect when a secret exists', () => {
  expect(
    decideAuthRedirect({
      hasSecret: true,
      isCloudflareBuild: true,
      pathname: '/',
    })
  ).toBeNull();
  expect(
    decideAuthRedirect({
      hasSecret: true,
      isCloudflareBuild: true,
      pathname: '/setup',
    })
  ).toBeNull();
});

test('does not rotate the stored secret when reading it fails', async () => {
  const kv = fakeKv({
    'z:user:list': JSON.stringify([{ score: 1, value: 'admin' }]),
  });
  const get = kv.get;
  kv.get = async (key: string) => {
    if (key === 'k:global:auth_secret') {
      throw new Error('transient kv read failure');
    }
    return get(key);
  };

  await expect(resolveInjectedSecret({ KV: kv })).resolves.toBeNull();
  expect(kv.store.has('k:global:auth_secret')).toBe(false);
});

// ---------- middleware secret selection ----------

describe('selectMiddlewareSecret', () => {
  test('uses PASSWORD when set, on a cloudflare build', () => {
    expect(
      selectMiddlewareSecret({
        password: 'pw',
        headerSecret: 'injected',
        isCloudflareBuild: true,
      })
    ).toBe('pw');
  });

  test('uses PASSWORD when set, outside cloudflare', () => {
    expect(
      selectMiddlewareSecret({
        password: 'pw',
        headerSecret: 'attacker',
        isCloudflareBuild: false,
      })
    ).toBe('pw');
  });

  test('trusts the injected header on a cloudflare build without PASSWORD', () => {
    expect(
      selectMiddlewareSecret({
        password: undefined,
        headerSecret: 'injected',
        isCloudflareBuild: true,
      })
    ).toBe('injected');
  });

  test('ignores the header outside cloudflare, so a client cannot pick the key', () => {
    expect(
      selectMiddlewareSecret({
        password: undefined,
        headerSecret: 'attacker',
        isCloudflareBuild: false,
      })
    ).toBe('');
    expect(
      selectMiddlewareSecret({
        password: '',
        headerSecret: null,
        isCloudflareBuild: false,
      })
    ).toBe('');
  });

  test('returns an empty secret when a cloudflare build injected nothing', () => {
    expect(
      selectMiddlewareSecret({
        password: undefined,
        headerSecret: null,
        isCloudflareBuild: true,
      })
    ).toBe('');
  });
});

// ---------- D1 path ----------

type D1Handler = (sql: string, values: unknown[]) => unknown;

function fakeD1(handler: D1Handler): D1DatabaseLike {
  const database = {
    prepare(sql: string) {
      let values: unknown[] = [];
      const statement = {
        bind(...next: unknown[]) {
          values = next;
          return statement;
        },
        async first<T = Record<string, unknown>>(): Promise<T | null> {
          return (await handler(sql, values)) as T | null;
        },
        async all<T = Record<string, unknown>>() {
          return { results: [] as T[] };
        },
        async run(): Promise<unknown> {
          await handler(sql, values);
          return { success: true };
        },
      };
      return statement;
    },
    async batch() {
      return [];
    },
  };
  return database as unknown as D1DatabaseLike;
}

test('reads the secret from global_config through D1', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const d1 = fakeD1((sql, values) => {
    calls.push({ sql, values });
    return { value: 'd1-secret' };
  });

  await expect(readAuthSecret({ DB: d1 })).resolves.toBe('d1-secret');
  expect(calls).toHaveLength(1);
  expect(calls[0].sql).toContain('FROM global_config');
  expect(calls[0].values).toEqual([AUTH_SECRET_KEY]);
});

test('counts users through D1', async () => {
  const calls: string[] = [];
  const d1 = fakeD1((sql) => {
    calls.push(sql);
    return { count: 3 };
  });

  await expect(readStoredUserCount({ DB: d1 })).resolves.toBe(3);
  expect(calls[0]).toContain('COUNT(*)');
  expect(calls[0]).toContain('FROM users');
});

test('persists the secret through the global_config upsert', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const d1 = fakeD1((sql, values) => {
    calls.push({ sql, values });
    return null;
  });

  await persistAuthSecret({ DB: d1 }, 'generated-secret');

  expect(calls).toHaveLength(1);
  expect(calls[0].sql).toContain('INSERT INTO global_config');
  expect(calls[0].sql).toContain('ON CONFLICT(key) DO UPDATE');
  expect(calls[0].values[0]).toBe(AUTH_SECRET_KEY);
  expect(calls[0].values[1]).toBe('generated-secret');
  expect(typeof calls[0].values[2]).toBe('number');
});

test('bootstraps a secret for legacy D1 instances with users', async () => {
  const d1 = fakeD1((sql, values) => {
    if (sql.includes('FROM global_config')) {
      return null;
    }
    if (sql.includes('COUNT(*)')) {
      return { count: 1 };
    }
    if (sql.includes('INSERT INTO global_config')) {
      expect(values[1]).toMatch(/^[0-9a-f-]{64,}$/i);
      return null;
    }
    throw new Error(`unexpected sql: ${sql}`);
  });

  const secret = await resolveInjectedSecret({ DB: d1 });
  expect(secret).toMatch(/^[0-9a-f-]{64,}$/i);
});

// ---------- getAuthSecret (server routes) ----------

describe('getAuthSecret', () => {
  const originalPassword = process.env.PASSWORD;

  beforeEach(() => {
    clearServerAuthSecretCache();
    mockedDb.getGlobalValue.mockReset();
    mockedDb.setGlobalValue.mockReset();
    mockedDb.setGlobalValue.mockResolvedValue(undefined);
    delete process.env.PASSWORD;
  });

  afterAll(() => {
    if (originalPassword === undefined) {
      delete process.env.PASSWORD;
    } else {
      process.env.PASSWORD = originalPassword;
    }
  });

  test('prefers PASSWORD and never touches storage', async () => {
    process.env.PASSWORD = 'env-secret';

    await expect(getAuthSecret()).resolves.toBe('env-secret');
    expect(mockedDb.getGlobalValue).not.toHaveBeenCalled();
    expect(mockedDb.setGlobalValue).not.toHaveBeenCalled();
  });

  test('uses the stored secret', async () => {
    mockedDb.getGlobalValue.mockResolvedValue('stored-secret');

    await expect(getAuthSecret()).resolves.toBe('stored-secret');
    expect(mockedDb.setGlobalValue).not.toHaveBeenCalled();
  });

  test('generates and persists a missing secret after two empty reads', async () => {
    mockedDb.getGlobalValue.mockResolvedValue(null);

    const secret = await getAuthSecret();

    expect(secret).toMatch(/^[0-9a-f-]{64,}$/i);
    expect(mockedDb.getGlobalValue).toHaveBeenCalledTimes(2);
    expect(mockedDb.setGlobalValue).toHaveBeenCalledTimes(1);
    expect(mockedDb.setGlobalValue).toHaveBeenCalledWith(
      AUTH_SECRET_KEY,
      secret
    );
  });

  test('reuses a secret found by the retry instead of rotating it', async () => {
    // D1Storage.getGlobalValue 把读错误吞成 null，第一次 miss 可能只是瞬时错误。
    mockedDb.getGlobalValue
      .mockResolvedValueOnce(null)
      .mockResolvedValue('stored-secret');

    await expect(getAuthSecret()).resolves.toBe('stored-secret');
    expect(mockedDb.getGlobalValue).toHaveBeenCalledTimes(2);
    expect(mockedDb.setGlobalValue).not.toHaveBeenCalled();
  });

  test('does not cache a secret whose persistence failed', async () => {
    mockedDb.getGlobalValue.mockResolvedValue(null);
    mockedDb.setGlobalValue.mockRejectedValueOnce(new Error('d1 write failed'));

    await expect(getAuthSecret()).rejects.toThrow('d1 write failed');

    // 失败不缓存：下一次调用会重新读取、重新生成并再次写回。
    await expect(getAuthSecret()).resolves.toMatch(/^[0-9a-f-]{64,}$/i);
    expect(mockedDb.setGlobalValue).toHaveBeenCalledTimes(2);
  });
});
