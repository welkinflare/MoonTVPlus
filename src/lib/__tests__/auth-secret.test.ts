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
} from '@/lib/auth-secret-core';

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
