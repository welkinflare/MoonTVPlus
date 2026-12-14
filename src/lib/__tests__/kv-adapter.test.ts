import { TextEncoder as NodeTextEncoder } from 'node:util';

import { CloudflareKvStorage, createKvRetry } from '@/lib/kv.db';
import {
  CloudflareKvAdapter,
  KvCorruptValueError,
  KvKeyTooLongError,
  KvOperationLimitError,
} from '@/lib/kv-adapter';
import type { KVNamespaceLike } from '@/lib/kv-types';

// jest-environment-jsdom 27 没有 TextEncoder，但 Workers 运行时与 Node 都有。
// BaseRedisStorage.hashPassword 用它编码密码后交给 crypto.subtle，冒烟测试需要它。
const globalScope = globalThis as { TextEncoder?: typeof NodeTextEncoder };
if (!globalScope.TextEncoder) {
  globalScope.TextEncoder = NodeTextEncoder;
}

/**
 * Workers KV 的内存替身。`list` 的游标是字符串化的偏移量，默认每页 1000，
 * 与真实 KV 的分页形状一致（`list_complete` + `cursor`）。
 */
function createMemoryKv(): KVNamespaceLike & { store: Map<string, string> } {
  const store = new Map<string, string>();

  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async (options = {}) => {
      const prefix = options.prefix ?? '';
      const limit = options.limit ?? 1000;
      const names = Array.from(store.keys())
        .filter((key) => key.startsWith(prefix))
        .sort();
      const start = options.cursor ? Number.parseInt(options.cursor, 10) : 0;
      const page = names.slice(start, start + limit);
      const complete = start + limit >= names.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: complete,
        ...(complete ? {} : { cursor: String(start + limit) }),
      };
    },
  };
}

// ---------- string ----------

test('string set/get/delete/exists round-trip', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);

  await adapter.set('u:a:pwd', 'hash');
  expect(await adapter.get('u:a:pwd')).toBe('hash');
  expect(kv.store.get('k:u:a:pwd')).toBe('hash');
  expect(await adapter.exists('u:a:pwd')).toBe(1);
  expect(await adapter.mGet(['u:a:pwd', 'u:missing'])).toEqual(['hash', null]);

  await adapter.del('u:a:pwd');
  expect(await adapter.get('u:a:pwd')).toBeNull();
  expect(await adapter.exists('u:a:pwd')).toBe(0);
});

// ---------- hash ----------

test('hash field operations do not clobber sibling fields', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);

  await adapter.hSet('user:a:info', 'role', 'owner');
  await adapter.hSet('user:a:info', 'banned', 'false');

  expect(kv.store.get('h:user:a:info\x1frole')).toBe('owner');
  expect(await adapter.hGet('user:a:info', 'role')).toBe('owner');
  expect(await adapter.hGetAll('user:a:info')).toEqual({
    role: 'owner',
    banned: 'false',
  });
  expect(await adapter.exists('user:a:info')).toBe(1);

  await adapter.hDel('user:a:info', 'role');
  expect(await adapter.hGetAll('user:a:info')).toEqual({ banned: 'false' });
});

test('hash hSet with a record returns the number of new fields', async () => {
  const adapter = new CloudflareKvAdapter(createMemoryKv());

  expect(
    await adapter.hSet('user:a:info', { role: 'owner', banned: 'false' })
  ).toBe(2);
  expect(await adapter.hSet('user:a:info', { role: 'admin' })).toBe(0);
  expect(await adapter.hGet('user:a:info', 'role')).toBe('admin');
});

// ---------- list ----------

test('list push/range/trim/rem follow redis semantics', async () => {
  const adapter = new CloudflareKvAdapter(createMemoryKv());

  expect(await adapter.lPush('u:a:sh', 'a', 'b', 'c')).toBe(3);
  expect(await adapter.lRange('u:a:sh', 0, -1)).toEqual(['c', 'b', 'a']);
  expect(await adapter.lRange('u:a:sh', -2, -1)).toEqual(['b', 'a']);

  await adapter.lTrim('u:a:sh', 0, 1);
  expect(await adapter.lRange('u:a:sh', 0, -1)).toEqual(['c', 'b']);

  await adapter.lPush('u:a:sh', 'b');
  expect(await adapter.lRem('u:a:sh', 0, 'b')).toBe(2);
  expect(await adapter.lRange('u:a:sh', 0, -1)).toEqual(['c']);
  expect(await adapter.lRem('u:a:sh', 0, 'missing')).toBe(0);
});

test('list lRem count selects head or tail occurrences', async () => {
  const adapter = new CloudflareKvAdapter(createMemoryKv());

  await adapter.lPush('u:a:sh', 'x', 'y', 'x', 'x');
  // LPUSH x y x x → [x, x, y, x]

  expect(await adapter.lRem('u:a:sh', 1, 'x')).toBe(1);
  expect(await adapter.lRange('u:a:sh', 0, -1)).toEqual(['x', 'y', 'x']);
  expect(await adapter.lRem('u:a:sh', -1, 'x')).toBe(1);
  expect(await adapter.lRange('u:a:sh', 0, -1)).toEqual(['x', 'y']);
});

test('list keys are stored as json arrays and disappear when emptied', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);

  await adapter.lPush('u:a:sh', 'only');
  expect(JSON.parse(kv.store.get('l:u:a:sh') ?? 'null')).toEqual(['only']);

  await adapter.lTrim('u:a:sh', 5, 10);
  expect(await adapter.lRange('u:a:sh', 0, -1)).toEqual([]);
  expect(kv.store.has('l:u:a:sh')).toBe(false);
});

// ---------- set ----------

test('sAdd dedupes members and sRem removes them', async () => {
  const adapter = new CloudflareKvAdapter(createMemoryKv());

  expect(await adapter.sAdd('u:a:mr', 'r1', 'r2')).toBe(2);
  expect(await adapter.sAdd('u:a:mr', 'r2', 'r3')).toBe(1);
  expect(await adapter.sMembers('u:a:mr')).toEqual(
    expect.arrayContaining(['r1', 'r2', 'r3'])
  );
  expect(await adapter.sMembers('u:a:mr')).toHaveLength(3);

  expect(await adapter.sRem('u:a:mr', 'r1', 'missing')).toBe(1);
  expect(await adapter.sMembers('u:a:mr')).toHaveLength(2);
});

// ---------- sorted set ----------

test('zAdd sorts by score and updates an existing member without growing', async () => {
  const adapter = new CloudflareKvAdapter(createMemoryKv());

  expect(await adapter.zAdd('user:list', { score: 20, value: 'bob' })).toBe(1);
  expect(await adapter.zAdd('user:list', { score: 10, value: 'alice' })).toBe(
    1
  );

  expect(await adapter.zRange('user:list', 0, -1)).toEqual(['alice', 'bob']);
  expect(await adapter.zCard('user:list')).toBe(2);

  expect(await adapter.zAdd('user:list', { score: 5, value: 'bob' })).toBe(0);
  expect(await adapter.zRange('user:list', 0, -1)).toEqual(['bob', 'alice']);
  expect(await adapter.zCard('user:list')).toBe(2);

  expect(await adapter.zRem('user:list', 'bob')).toBe(1);
  expect(await adapter.zCard('user:list')).toBe(1);
  expect(await adapter.zRange('user:list', 0, -1)).toEqual(['alice']);
});

test('zRange uses an inclusive stop and supports negative indexes', async () => {
  const adapter = new CloudflareKvAdapter(createMemoryKv());

  await adapter.zAdd('user:list', { score: 3, value: 'c' });
  await adapter.zAdd('user:list', { score: 1, value: 'a' });
  await adapter.zAdd('user:list', { score: 2, value: 'b' });

  expect(await adapter.zRange('user:list', 0, 1)).toEqual(['a', 'b']);
  expect(await adapter.zRange('user:list', -2, -1)).toEqual(['b', 'c']);
  expect(await adapter.zRange('user:list', 5, 10)).toEqual([]);
});

// ---------- keys / exists ----------

test('keys returns only logical keys matching a trailing wildcard', async () => {
  const adapter = new CloudflareKvAdapter(createMemoryKv());

  await adapter.set('u:a:pr:1', 'one');
  await adapter.set('u:a:pr:2', 'two');
  await adapter.set('u:b:pr:1', 'three');
  // hash 形态下同一前缀的 logical key 也要被发现并去重。
  await adapter.hSet('u:a:pr:1', 'field', 'value');
  await adapter.hSet('u:a:pr:3', 'field', 'value');

  expect(await adapter.keys('u:a:pr:*')).toEqual([
    'u:a:pr:1',
    'u:a:pr:2',
    'u:a:pr:3',
  ]);
  expect(await adapter.keys('u:a:pr:1')).toEqual(['u:a:pr:1']);
  expect(await adapter.keys('u:a:pr:')).toEqual([]);
  expect(await adapter.keys('u:c:*')).toEqual([]);
  expect(await adapter.keys('*')).toEqual([
    'u:a:pr:1',
    'u:a:pr:2',
    'u:a:pr:3',
    'u:b:pr:1',
  ]);
});

test('exists counts logical keys across string, hash, list and zset shapes', async () => {
  const adapter = new CloudflareKvAdapter(createMemoryKv());

  await adapter.set('a:1', 'x');
  await adapter.hSet('a:2', 'f', 'v');
  await adapter.lPush('a:3', 'v');
  await adapter.zAdd('a:4', { score: 1, value: 'v' });
  await adapter.sAdd('a:5', 'v');

  expect(await adapter.exists('a:1', 'a:2', 'a:3', 'a:4', 'a:5', 'a:6')).toBe(
    5
  );
});

// ---------- pagination ----------

async function seedHashFields(
  adapter: CloudflareKvAdapter,
  key: string,
  count: number
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await adapter.hSet(key, `field-${index}`, `value-${index}`);
  }
}

test('hGetAll paginates beyond 1000 fields', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);
  await seedHashFields(adapter, 'u:a:big', 1005);

  let listCalls = 0;
  const originalList = kv.list;
  kv.list = async (options) => {
    listCalls += 1;
    return originalList(options);
  };

  const all = await adapter.hGetAll('u:a:big');
  expect(Object.keys(all)).toHaveLength(1005);
  expect(all['field-1004']).toBe('value-1004');
  // 1005 条 / 每页 1000 → 至少两页。
  expect(listCalls).toBeGreaterThan(1);
});

test('del removes hash fields across list pages', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);
  await seedHashFields(adapter, 'u:a:big', 1005);

  expect(await adapter.del('u:a:big')).toBe(1);
  expect(await adapter.hGetAll('u:a:big')).toEqual({});
  expect(
    Array.from(kv.store.keys()).filter((key) => key.startsWith('h:u:a:big'))
  ).toEqual([]);
});

// ---------- corrupt values / operation budget ----------

test('throws KvCorruptValueError instead of overwriting corrupt json', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);
  kv.store.set('l:u:a:bad', '{not-json');
  kv.store.set('z:u:a:bad', '{"score":1}');

  await expect(adapter.lPush('u:a:bad', 'x')).rejects.toBeInstanceOf(
    KvCorruptValueError
  );
  await expect(adapter.lRange('u:a:bad', 0, -1)).rejects.toBeInstanceOf(
    KvCorruptValueError
  );
  await expect(
    adapter.zAdd('u:a:bad', { score: 1, value: 'x' })
  ).rejects.toBeInstanceOf(KvCorruptValueError);

  const parseError = await adapter
    .lRange('u:a:bad', 0, -1)
    .then(() => null)
    .catch((err: unknown) => err as KvCorruptValueError);
  expect(parseError?.physicalKey).toBe('l:u:a:bad');

  // 损坏的值必须原样保留，等待人工处理。
  expect(kv.store.get('l:u:a:bad')).toBe('{not-json');
  expect(kv.store.get('z:u:a:bad')).toBe('{"score":1}');
});

test('translates the platform operation limit into KvOperationLimitError', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);
  await adapter.hSet('u:a:big', 'field', 'value');

  kv.get = async () => {
    throw new Error('Too many API requests by single Worker invocation');
  };

  await expect(adapter.hGetAll('u:a:big')).rejects.toBeInstanceOf(
    KvOperationLimitError
  );
  await expect(adapter.hGetAll('u:a:big')).rejects.toThrow(/operation limit/i);
});

test('hGetAll bounds in-flight field reads', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);
  await seedHashFields(adapter, 'u:a:big', 120);

  let inFlight = 0;
  let maxInFlight = 0;
  const originalGet = kv.get;
  kv.get = async (key) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return await originalGet(key);
    } finally {
      inFlight -= 1;
    }
  };

  const all = await adapter.hGetAll('u:a:big');
  expect(Object.keys(all)).toHaveLength(120);
  expect(maxInFlight).toBeGreaterThan(0);
  expect(maxInFlight).toBeLessThanOrEqual(50);
});

// ---------- key length ----------

test('throws KvKeyTooLongError for keys over 512 bytes', async () => {
  const adapter = new CloudflareKvAdapter(createMemoryKv());
  const longLogicalKey = `u:${'a'.repeat(520)}:pwd`;

  await expect(adapter.set(longLogicalKey, 'x')).rejects.toBeInstanceOf(
    KvKeyTooLongError
  );
  await expect(adapter.set(longLogicalKey, 'x')).rejects.toThrow(
    longLogicalKey
  );

  const longField = 'f'.repeat(510);
  const error = await adapter
    .hSet('u:a:info', longField, 'x')
    .then(() => null)
    .catch((err: unknown) => err as KvKeyTooLongError);

  expect(error).toBeInstanceOf(KvKeyTooLongError);
  expect(error?.logicalKey).toBe('u:a:info');
  expect(error?.field).toBe(longField);
  expect(error?.message).toContain('u:a:info');
  expect(error?.message).toContain(longField);
});

// ---------- CloudflareKvStorage ----------

test('CloudflareKvStorage can create and verify a hashed user', async () => {
  const storage = new CloudflareKvStorage(createMemoryKv());

  await storage.createUserV2('admin', '12345678', 'owner');

  expect(await storage.verifyUserV2('admin', '12345678')).toBe(true);
  expect(await storage.verifyUserV2('admin', 'wrong-pass')).toBe(false);
  expect(await storage.getUserInfoV2('admin')).toMatchObject({ role: 'owner' });
});

test('storage writes the physical keys the auth bootstrap depends on', async () => {
  const kv = createMemoryKv();
  const storage = new CloudflareKvStorage(kv);

  await storage.createUserV2('admin', '12345678', 'owner');
  await storage.setGlobalValue('auth_secret', 'generated-secret');

  expect(kv.store.get('h:user:admin:info\x1frole')).toBe('owner');
  expect(JSON.parse(kv.store.get('z:user:list') ?? '[]')).toEqual([
    { score: expect.any(Number), value: 'admin' },
  ]);
  expect(kv.store.get('k:global:auth_secret')).toBe('generated-secret');
  expect(await storage.getGlobalValue('auth_secret')).toBe('generated-secret');
});

test('retries transient kv failures but not permanent ones', async () => {
  const kv = createMemoryKv();
  let transientFailures = 2;
  const originalPut = kv.put;
  kv.put = async (key, value) => {
    if (transientFailures > 0) {
      transientFailures -= 1;
      // network 类错误走 100ms * attempt 的快速退避，避免测试变慢；
      // 429 的秒级退避由下面的 createKvRetry 测试覆盖。
      throw new Error('network connection reset');
    }
    return originalPut(key, value);
  };

  const storage = new CloudflareKvStorage(kv);
  await storage.createUserV2('admin', '12345678', 'owner');
  expect(transientFailures).toBe(0);

  let permanentAttempts = 0;
  kv.put = async () => {
    permanentAttempts += 1;
    throw new Error('invalid key');
  };
  await expect(storage.setGlobalValue('auth_secret', 'x')).rejects.toThrow(
    'invalid key'
  );
  expect(permanentAttempts).toBe(1);
});

test('backs off at least one second for rate limit errors', async () => {
  const delays: number[] = [];
  const retry = createKvRetry({
    sleep: async (ms) => {
      delays.push(ms);
    },
    random: () => 0,
  });

  let attempts = 0;
  const operation = async () => {
    attempts += 1;
    throw new Error('429 Too Many Requests');
  };

  await expect(retry(operation)).rejects.toThrow('429');
  expect(attempts).toBe(3);
  // 第 1、2 次失败后的退避都必须 ≥ 1s（1000ms * attempt）。
  expect(delays).toHaveLength(2);
  expect(delays[0]).toBeGreaterThanOrEqual(1000);
  expect(delays[1]).toBeGreaterThanOrEqual(1000);
  expect(delays[1]).toBeGreaterThan(delays[0]);
});

test('does not retry errors that do not look transient', async () => {
  const delays: number[] = [];
  const retry = createKvRetry({
    sleep: async (ms) => {
      delays.push(ms);
    },
  });

  let attempts = 0;
  const operation = async () => {
    attempts += 1;
    throw new Error('invalid key');
  };

  await expect(retry(operation)).rejects.toThrow('invalid key');
  expect(attempts).toBe(1);
  expect(delays).toEqual([]);
});
