import type { KVNamespaceLike } from './kv-types';
import type { RedisAdapter } from './redis-adapter';

// Workers KV 的物理 key 布局（锁死，见实施计划 Task 6）：
//   string  k:<logicalKey>
//   hash    h:<logicalKey>\x1f<field>
//   list    l:<logicalKey>
//   set     s:<logicalKey>
//   zset    z:<logicalKey>
const HASH_SEPARATOR = '\x1f';

// Workers KV key 上限（字节，UTF-8）
const KV_MAX_KEY_BYTES = 512;

// list() 每页条数
const KV_LIST_PAGE_SIZE = 1000;

// 单次请求内并发 KV 操作的上限。Workers 平台对每次 invocation 的
// KV+D1+fetch 操作数有总上限（约 1000），这里限制的是同时在途的请求数，
// 避免大 hash 一次性打满连接；它不能突破平台的调用总量上限。
const KV_MAX_CONCURRENT_OPS = 50;

// 平台“单次 Worker 调用操作数超限”的错误文案（别名可能随 wrangler 版本变化）。
const KV_OPERATION_LIMIT_PATTERN =
  /too many (api )?requests|single worker invocation|operation limit|exceeded.*(requests|operations)/i;

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 以固定并发度执行 mapper，保持结果顺序。
 * 用于 hGetAll / 批量删除这类“每个 field 一次 KV 操作”的场景，
 * 避免一个 Promise.all 同时发起上千个请求。
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  const workerCount = Math.min(limit, items.length);
  const workers: Promise<void>[] = [];
  for (let worker = 0; worker < workerCount; worker += 1) {
    workers.push(
      (async () => {
        for (;;) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= items.length) return;
          results[index] = await mapper(items[index]);
        }
      })()
    );
  }

  await Promise.all(workers);
  return results;
}

// 模块级写锁：同一 logical key 的 read-modify-write 串行执行。
// 进程内串行化，多 isolate 并发仍是 last-write-wins（KV 本身无事务）。
const writeQueues = new Map<string, Promise<void>>();

/**
 * 统计 UTF-8 字节数。不依赖 TextEncoder / Buffer：Workers 运行时没有 Buffer，
 * 仓库的 jsdom 测试环境（jest-environment-jsdom 27）没有 TextEncoder。
 */
function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index);
    if (code === undefined) break;
    if (code > 0xffff) {
      // 代理对：codePointAt 已给出完整码点，跳过低位代理。
      index += 1;
    }
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code < 0x10000) {
      bytes += 3;
    } else {
      bytes += 4;
    }
  }
  return bytes;
}

/**
 * 串行执行同一 logical key 的读改写，避免并发 lPush/sAdd/zAdd 互相覆盖。
 * 前一个操作失败不影响后续操作。
 */
async function withKeyLock<T>(
  logicalKey: string,
  operation: () => Promise<T>
): Promise<T> {
  const previous = writeQueues.get(logicalKey) ?? Promise.resolve();
  const current = previous.then(operation, operation);
  const tail = current.then(
    () => undefined,
    () => undefined
  );
  writeQueues.set(logicalKey, tail);

  try {
    return await current;
  } finally {
    // 只有队尾还是自己时才清理，避免删掉后来者排队用的尾部 Promise。
    if (writeQueues.get(logicalKey) === tail) {
      writeQueues.delete(logicalKey);
    }
  }
}

export class KvKeyTooLongError extends Error {
  readonly logicalKey: string;
  readonly physicalKey: string;
  readonly byteLength: number;
  readonly field?: string;

  constructor(
    logicalKey: string,
    physicalKey: string,
    byteLength: number,
    field?: string
  ) {
    super(
      `KV key exceeds ${KV_MAX_KEY_BYTES} bytes (${byteLength}): ` +
        `logical key "${logicalKey}"` +
        (field === undefined ? '' : ` field "${field}"`) +
        ` maps to physical key "${physicalKey}"`
    );
    this.name = 'KvKeyTooLongError';
    this.logicalKey = logicalKey;
    this.physicalKey = physicalKey;
    this.byteLength = byteLength;
    this.field = field;
    // ES5 目标下 extends Error 需要手动修复原型链，instanceof 才成立。
    Object.setPrototypeOf(this, KvKeyTooLongError.prototype);
  }
}

/**
 * KV 里该是 JSON 数组的值损坏了（无法解析，或解析出来不是数组）。
 * 绝不能把它当成 `[]` 再写回去：那会静默清空用户的列表/集合。
 */
export class KvCorruptValueError extends Error {
  readonly physicalKey: string;

  constructor(physicalKey: string, reason: string) {
    super(
      `KV value at "${physicalKey}" is not a JSON array (${reason}); ` +
        'refusing to overwrite it'
    );
    this.name = 'KvCorruptValueError';
    this.physicalKey = physicalKey;
    Object.setPrototypeOf(this, KvCorruptValueError.prototype);
  }
}

/**
 * 平台拒绝了操作：单次 Worker invocation 的 KV/D1/fetch 操作数超限。
 * 换成显式错误，提示调用方拆分大 hash 或减少单次读取的 field 数量。
 */
export class KvOperationLimitError extends Error {
  readonly operation: string;

  constructor(operation: string, detail: string) {
    super(
      `KV ${operation} exceeded the Workers per-invocation operation limit ` +
        `(about 1000 KV/D1/fetch operations): ${detail}. ` +
        'Split large hashes or read fewer fields per request.'
    );
    this.name = 'KvOperationLimitError';
    this.operation = operation;
    Object.setPrototypeOf(this, KvOperationLimitError.prototype);
  }
}

/**
 * `RedisAdapter` 的 Workers KV 实现。
 *
 * KV 没有 hash/list/set/zset，全部用 JSON 文档或逐 field 的独立 entry 模拟：
 * - hash 每个 field 一个 entry，避免整块重写导致并发丢字段；
 * - list/set/zset 存单个 JSON 数组，读改写用进程内锁串行化。
 *
 * 操作预算：hash 每个 field 需要一次 `get`，Workers 每次 invocation 的
 * KV+D1+fetch 操作总数约 1000，所以单个 hash 实际应控制在几百个 field；
 * 分页/并发限制只能避免一次列出或拉取过多数据，不能突破平台总量上限。
 */
export class CloudflareKvAdapter implements RedisAdapter {
  constructor(private readonly kv: KVNamespaceLike) {}

  // ---------- kv call wrappers ----------

  /** 把平台的“操作数超限”错误翻译成显式类型，其余错误原样抛出。 */
  private fail(operation: string, error: unknown): never {
    const detail = describeError(error);
    if (KV_OPERATION_LIMIT_PATTERN.test(detail)) {
      throw new KvOperationLimitError(operation, detail);
    }
    throw error;
  }

  private async kvGet(key: string): Promise<string | null> {
    try {
      return await this.kv.get(key);
    } catch (error) {
      this.fail(`get "${key}"`, error);
    }
  }

  private async kvPut(key: string, value: string): Promise<void> {
    try {
      await this.kv.put(key, value);
    } catch (error) {
      this.fail(`put "${key}"`, error);
    }
  }

  private async kvDelete(key: string): Promise<void> {
    try {
      await this.kv.delete(key);
    } catch (error) {
      this.fail(`delete "${key}"`, error);
    }
  }

  private async kvList(
    options: Parameters<KVNamespaceLike['list']>[0]
  ): Promise<Awaited<ReturnType<KVNamespaceLike['list']>>> {
    try {
      return await this.kv.list(options);
    } catch (error) {
      this.fail(`list "${options?.prefix ?? ''}"`, error);
    }
  }

  // ---------- key helpers ----------

  private stringKey(logicalKey: string): string {
    const physical = `k:${logicalKey}`;
    this.assertKey(physical, logicalKey);
    return physical;
  }

  private hashKey(logicalKey: string, field: string): string {
    const physical = `h:${logicalKey}${HASH_SEPARATOR}${field}`;
    this.assertKey(physical, logicalKey, field);
    return physical;
  }

  private hashPrefix(logicalKey: string): string {
    return `h:${logicalKey}${HASH_SEPARATOR}`;
  }

  private listKey(logicalKey: string): string {
    const physical = `l:${logicalKey}`;
    this.assertKey(physical, logicalKey);
    return physical;
  }

  private setKey(logicalKey: string): string {
    const physical = `s:${logicalKey}`;
    this.assertKey(physical, logicalKey);
    return physical;
  }

  private sortedSetKey(logicalKey: string): string {
    const physical = `z:${logicalKey}`;
    this.assertKey(physical, logicalKey);
    return physical;
  }

  private assertKey(
    physicalKey: string,
    logicalKey: string,
    field?: string
  ): void {
    const byteLength = utf8ByteLength(physicalKey);
    if (byteLength > KV_MAX_KEY_BYTES) {
      throw new KvKeyTooLongError(logicalKey, physicalKey, byteLength, field);
    }
  }

  /** 按游标分页列出 prefix 下所有 entry 名。 */
  private async listNames(prefix: string): Promise<string[]> {
    const names: string[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (;;) {
      const page = await this.kvList({
        prefix,
        limit: KV_LIST_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      });

      for (const item of page.keys ?? []) {
        names.push(item.name);
      }

      if (page.list_complete) break;
      const next = page.cursor;
      if (!next || next === cursor || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    return names;
  }

  /**
   * 读取 JSON 数组。缺失（null）返回 `[]`，但**损坏的值必须报错**：
   * 把解析失败当成空数组再写回会静默清空用户数据。
   */
  private async readJsonArray<T>(physicalKey: string): Promise<T[]> {
    const raw = await this.kvGet(physicalKey);
    if (raw === null) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new KvCorruptValueError(physicalKey, 'invalid json');
    }
    if (!Array.isArray(parsed)) {
      throw new KvCorruptValueError(physicalKey, 'not an array');
    }
    return parsed as T[];
  }

  private async writeJsonArray<T>(
    physicalKey: string,
    values: T[]
  ): Promise<void> {
    if (values.length === 0) {
      await this.kvDelete(physicalKey);
      return;
    }
    await this.kvPut(physicalKey, JSON.stringify(values));
  }

  // ---------- hash ----------

  hSet(key: string, field: string, value: string): Promise<number>;
  hSet(key: string, data: Record<string, string>): Promise<number>;
  async hSet(
    key: string,
    fieldOrData: string | Record<string, string>,
    value?: string
  ): Promise<number> {
    const entries: Array<[string, string]> =
      typeof fieldOrData === 'string'
        ? [[fieldOrData, value ?? '']]
        : Object.entries(fieldOrData);

    if (entries.length === 0) return 0;

    // 先做 key 长度校验，任何超长 field 都不应该写进 KV。
    const physicalKeys = entries.map(([field]) => this.hashKey(key, field));

    return withKeyLock(key, async () => {
      let created = 0;
      for (let index = 0; index < entries.length; index += 1) {
        const fieldValue = entries[index][1];
        const physicalKey = physicalKeys[index];
        if ((await this.kvGet(physicalKey)) === null) {
          created += 1;
        }
        await this.kvPut(physicalKey, fieldValue);
      }
      return created;
    });
  }

  async hGet(key: string, field: string): Promise<string | null> {
    return this.kvGet(this.hashKey(key, field));
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    const prefix = this.hashPrefix(key);
    // hGetAll 至少需要枚举 h:<key>\x1f，前缀超过上限时直接报错。
    this.assertKey(prefix, key);

    const names = await this.listNames(prefix);
    // 每个 field 一次 get：用固定并发度分块，避免一次打满上千个请求。
    const values = await mapWithConcurrency(
      names,
      KV_MAX_CONCURRENT_OPS,
      async (name) => {
        const field = name.slice(prefix.length);
        return [field, await this.kvGet(name)] as const;
      }
    );

    const result: Record<string, string> = {};
    for (const [field, fieldValue] of values) {
      if (fieldValue !== null) {
        result[field] = fieldValue;
      }
    }
    return result;
  }

  async hDel(key: string, ...fields: string[]): Promise<number> {
    if (fields.length === 0) return 0;

    const physicalKeys = fields.map((field) => this.hashKey(key, field));

    return withKeyLock(key, async () => {
      let removed = 0;
      for (const physicalKey of physicalKeys) {
        if ((await this.kvGet(physicalKey)) !== null) {
          await this.kvDelete(physicalKey);
          removed += 1;
        }
      }
      return removed;
    });
  }

  // ---------- string ----------

  async set(key: string, value: string): Promise<void> {
    await this.kvPut(this.stringKey(key), value);
  }

  async get(key: string): Promise<string | null> {
    return this.kvGet(this.stringKey(key));
  }

  async del(keys: string | string[]): Promise<number> {
    const keyArray = Array.isArray(keys) ? keys : [keys];
    const uniqueKeys = Array.from(new Set(keyArray));
    let removed = 0;

    for (const key of uniqueKeys) {
      const existed = await withKeyLock(key, () => this.delLogical(key));
      if (existed) removed += 1;
    }
    return removed;
  }

  /** 删除一个 logical key 的所有物理形态，返回它此前是否存在。 */
  private async delLogical(key: string): Promise<boolean> {
    let existed = false;

    const stringKey = this.stringKey(key);
    if ((await this.kvGet(stringKey)) !== null) {
      await this.kvDelete(stringKey);
      existed = true;
    }

    const hashPrefix = this.hashPrefix(key);
    const hashNames = await this.listNames(hashPrefix);
    // 分块删除：大 hash 一次删除上千个 field 会触发平台操作数上限。
    await mapWithConcurrency(hashNames, KV_MAX_CONCURRENT_OPS, async (name) => {
      await this.kvDelete(name);
    });
    if (hashNames.length > 0) {
      existed = true;
    }

    const arrayKeys = [
      this.listKey(key),
      this.setKey(key),
      this.sortedSetKey(key),
    ];
    for (const physicalKey of arrayKeys) {
      if ((await this.kvGet(physicalKey)) !== null) {
        await this.kvDelete(physicalKey);
        existed = true;
      }
    }

    return existed;
  }

  async exists(...keys: string[]): Promise<number> {
    let count = 0;

    for (const key of keys) {
      const stringKey = this.stringKey(key);
      if ((await this.kvGet(stringKey)) !== null) {
        count += 1;
        continue;
      }

      const hashPage = await this.kvList({
        prefix: this.hashPrefix(key),
        limit: 1,
      });
      if ((hashPage.keys ?? []).length > 0) {
        count += 1;
        continue;
      }

      const arrayKeys = [
        this.listKey(key),
        this.setKey(key),
        this.sortedSetKey(key),
      ];
      for (const physicalKey of arrayKeys) {
        if ((await this.kvGet(physicalKey)) !== null) {
          count += 1;
          break;
        }
      }
    }

    return count;
  }

  async keys(pattern: string): Promise<string[]> {
    const isWildcard = pattern.endsWith('*');
    if (!isWildcard) {
      return (await this.exists(pattern)) > 0 ? [pattern] : [];
    }

    const logicalPrefix = pattern.slice(0, -1);

    // 五种物理前缀都要枚举：同一个 logical key 在不同类型下各有一份 entry。
    // hash 用 `h:<logicalPrefix>`（不是带分隔符的 field 前缀），
    // 这样 `keys('*')` 也能列出所有 hash 的 logical key。
    const physicalPrefixes = [
      `k:${logicalPrefix}`,
      `h:${logicalPrefix}`,
      `l:${logicalPrefix}`,
      `s:${logicalPrefix}`,
      `z:${logicalPrefix}`,
    ];

    const logicalKeys = new Set<string>();
    for (const physicalPrefix of physicalPrefixes) {
      const names = await this.listNames(physicalPrefix);
      for (const name of names) {
        // 去掉 2 字节的类型前缀；hash 再截到第一个分隔符。
        const withoutPrefix = name.slice(2);
        const logicalKey = withoutPrefix.split(HASH_SEPARATOR)[0];
        if (logicalKey) {
          logicalKeys.add(logicalKey);
        }
      }
    }

    return Array.from(logicalKeys).sort();
  }

  async mGet(keys: string[]): Promise<(string | null)[]> {
    return Promise.all(keys.map((key) => this.get(key)));
  }

  // ---------- list ----------

  async lPush(key: string, ...values: string[]): Promise<number> {
    const physicalKey = this.listKey(key);

    return withKeyLock(key, async () => {
      const list = await this.readJsonArray<string>(physicalKey);
      // Redis LPUSH 逐个插到表头：LPUSH k a b → [b, a]
      for (const value of values) {
        list.unshift(value);
      }
      if (values.length > 0) {
        await this.writeJsonArray(physicalKey, list);
      }
      return list.length;
    });
  }

  async lRange(key: string, start: number, stop: number): Promise<string[]> {
    const list = await this.readJsonArray<string>(this.listKey(key));
    const range = normalizeRange(list.length, start, stop);
    if (!range) return [];
    return list.slice(range.from, range.to + 1);
  }

  async lRem(key: string, count: number, value: string): Promise<number> {
    const physicalKey = this.listKey(key);

    return withKeyLock(key, async () => {
      const list = await this.readJsonArray<string>(physicalKey);
      if (list.length === 0) return 0;

      const limit = count === 0 ? Number.POSITIVE_INFINITY : Math.abs(count);
      let removed = 0;

      if (count >= 0) {
        // 从头开始删。
        const kept: string[] = [];
        for (const item of list) {
          if (item === value && removed < limit) {
            removed += 1;
            continue;
          }
          kept.push(item);
        }
        if (removed > 0) await this.writeJsonArray(physicalKey, kept);
      } else {
        // 从尾开始删，反向遍历后再翻回来。
        const keptReversed: string[] = [];
        for (let index = list.length - 1; index >= 0; index -= 1) {
          const item = list[index];
          if (item === value && removed < limit) {
            removed += 1;
            continue;
          }
          keptReversed.push(item);
        }
        if (removed > 0) {
          await this.writeJsonArray(physicalKey, keptReversed.reverse());
        }
      }

      return removed;
    });
  }

  async lTrim(key: string, start: number, stop: number): Promise<void> {
    const physicalKey = this.listKey(key);

    await withKeyLock(key, async () => {
      const list = await this.readJsonArray<string>(physicalKey);
      const range = normalizeRange(list.length, start, stop);
      const trimmed = range ? list.slice(range.from, range.to + 1) : [];
      await this.writeJsonArray(physicalKey, trimmed);
    });
  }

  // ---------- set ----------

  async sAdd(key: string, ...members: string[]): Promise<number> {
    if (members.length === 0) return 0;
    const physicalKey = this.setKey(key);

    return withKeyLock(key, async () => {
      const current = new Set(await this.readJsonArray<string>(physicalKey));
      let added = 0;
      for (const member of members) {
        if (!current.has(member)) {
          current.add(member);
          added += 1;
        }
      }
      await this.writeJsonArray(physicalKey, Array.from(current));
      return added;
    });
  }

  async sMembers(key: string): Promise<string[]> {
    return this.readJsonArray<string>(this.setKey(key));
  }

  async sRem(key: string, ...members: string[]): Promise<number> {
    if (members.length === 0) return 0;
    const physicalKey = this.setKey(key);
    const toRemove = new Set(members);

    return withKeyLock(key, async () => {
      const current = await this.readJsonArray<string>(physicalKey);
      const kept = current.filter((member) => !toRemove.has(member));
      const removed = current.length - kept.length;
      if (removed > 0) {
        await this.writeJsonArray(physicalKey, kept);
      }
      return removed;
    });
  }

  // ---------- sorted set ----------

  async zAdd(
    key: string,
    member: { score: number; value: string }
  ): Promise<number> {
    const physicalKey = this.sortedSetKey(key);

    return withKeyLock(key, async () => {
      const members = await this.readJsonArray<SortedSetMember>(physicalKey);
      const existing = members.find((item) => item.value === member.value);
      let added = 0;

      if (existing) {
        // 成员已存在：只更新 score，Redis 返回 0。
        existing.score = member.score;
      } else {
        members.push({ score: member.score, value: member.value });
        added = 1;
      }

      members.sort(compareSortedSetMembers);
      await this.writeJsonArray(physicalKey, members);
      return added;
    });
  }

  async zRange(key: string, start: number, stop: number): Promise<string[]> {
    const members = await this.readJsonArray<SortedSetMember>(
      this.sortedSetKey(key)
    );
    const range = normalizeRange(members.length, start, stop);
    if (!range) return [];
    return members
      .slice(range.from, range.to + 1)
      .map((member) => member.value);
  }

  async zCard(key: string): Promise<number> {
    const members = await this.readJsonArray<SortedSetMember>(
      this.sortedSetKey(key)
    );
    return members.length;
  }

  async zRem(key: string, ...members: string[]): Promise<number> {
    if (members.length === 0) return 0;
    const physicalKey = this.sortedSetKey(key);
    const toRemove = new Set(members);

    return withKeyLock(key, async () => {
      const current = await this.readJsonArray<SortedSetMember>(physicalKey);
      const kept = current.filter((member) => !toRemove.has(member.value));
      const removed = current.length - kept.length;
      if (removed > 0) {
        await this.writeJsonArray(physicalKey, kept);
      }
      return removed;
    });
  }
}

interface SortedSetMember {
  score: number;
  value: string;
}

/** Redis 的排序规则：先 score 升序，再按成员字典序。 */
function compareSortedSetMembers(
  a: SortedSetMember,
  b: SortedSetMember
): number {
  if (a.score !== b.score) return a.score - b.score;
  if (a.value < b.value) return -1;
  if (a.value > b.value) return 1;
  return 0;
}

/** 把闭区间 [start, stop]（支持负索引）折算成数组下标；空区间返回 null。 */
function normalizeRange(
  length: number,
  start: number,
  stop: number
): { from: number; to: number } | null {
  let from = start < 0 ? length + start : start;
  let to = stop < 0 ? length + stop : stop;

  if (from < 0) from = 0;
  if (to < 0) return null; // 例如 stop = -length-1
  if (to >= length) to = length - 1;
  if (from >= length || from > to) return null;

  return { from, to };
}
