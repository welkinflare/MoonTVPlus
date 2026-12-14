# MoonTVPlus 零配置 Cloudflare 部署（D1/KV）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 MoonTVPlus 的 Cloudflare 部署改成 inkstone 式“连 GitHub 仓库即可”，由 Workers Builds 自动创建 D1/KV、运行时自动建表、首次访问引导创建管理员，不再要求手动填 `database_id`、跑迁移、配 API Token。

**Architecture:** 在 Worker 入口（`cloudflare-worker.ts`）于首个请求前执行幂等 D1 迁移；迁移 SQL 在构建期从 `migrations/*.sql` 生成 TS 模块。管理员凭据不再依赖 `PASSWORD` 环境变量：首次访问进入 `/setup` 创建 owner，登录签名密钥自动生成并存入存储层；Worker 入口把该密钥通过内部请求头交给 middleware。Cloudflare 只支持 D1 与 Workers KV 两种存储，其余后端保留给 Docker/自托管。

**Tech Stack:** Next.js 14.2.33、OpenNext Cloudflare 1.15.x、Wrangler 4.60、TypeScript 4.9、Jest 27、pnpm 10.14、Node 24。

**Spec:** 本文件「范围与假设」一节即本次需求的规格说明（用户要求：像 inkstone 一样部署，只支持 D1/KV）。

---

## Global Constraints

- 仓库位置：`D:\github\MoonTVPlus`，基线 `main@a9f0879`（227.2.0）。
- Cloudflare 目标只允许 `NEXT_PUBLIC_STORAGE_TYPE=d1` 或 `kv`；其他值在构建期直接报错。
- 非 Cloudflare 路径（Docker、SQLite、Redis、Upstash、Postgres、Turso）不得删除，也不得改变既有行为。
- Cloudflare 部署不得要求任何手动 secret 才能启动；`USERNAME` 允许有仓库内默认值，`PASSWORD` 变为可选覆盖。
- D1 自动创建通过省略 `database_id` 实现；KV 自动创建通过省略 `id` 实现。自动创建的资源 ID 不会写回仓库。
- 兼容旧部署：已有 `PASSWORD` 的实例继续按环境变量模式工作，不强制 setup。
- 所有新代码必须通过 `pnpm typecheck`、`pnpm lint:strict`、`pnpm test`。
- 提交信息使用英文祈使句，单任务单提交。
- 不修改播放、搜索、源、弹幕等业务功能；只改部署、初始化、认证和存储装配。

---

## 范围与假设

1. **“KV”指 Cloudflare Workers KV。** 当前仓库没有 Cloudflare KV 后端，需要新增一个实现 `IStorage` 的存储类（复用 `BaseRedisStorage` + 新的 KV 适配器）。
2. **其他存储后端保留。** Docker/自托管仍可用 Redis/Upstash/Kvrocks/Postgres/Turso；只是 Cloudflare 构建拒绝它们。
3. **`USERNAME` 继续作为“站长用户名”变量。** 代码里有 100+ 处 `process.env.USERNAME` 的 owner 判定，全部改写成“查数据库 role”风险过大。方案是在 `wrangler.toml [vars]` 写入默认 `USERNAME = "admin"`，setup 只让用户设置密码；想换名字就改这个变量后再首次部署。
4. **`PASSWORD` 不再是启动必需项。** 它仍可作为“手工指定站长密码 + 签名密钥”的兼容开关；未设置时走 setup + 自动生成 `auth_secret`。
5. **middleware 不直接查数据库。** Worker 入口读取 `auth_secret` 后通过内部请求头 `x-mtv-auth-secret` 注入；middleware 读取后立即从转发头里删除。这样不依赖 `getCloudflareContext` 在 middleware 中是否可用。
6. **D1 迁移在运行时执行。** `wrangler d1 migrations apply` 目前无法解析自动创建的库（workers-sdk#13632），所以不能沿用 CI 迁移。
7. **KV 是二等存储。** Workers KV 最终一致、单 key 每秒 1 次写、key 最大 512 字节；文档中明确建议生产优先 D1。
8. **删除 GitHub Actions 部署工作流。** 部署改由 Workers Builds 完成；需要 CI 的用户可自行恢复，但不作为默认路径。

---

## Review Focus

1. **全新空 D1 的第一次请求**：不能 500，必须自动建表并把用户送到 `/setup`，而不是 `/warning` 或登录死循环。
2. **已有数据但没有 `schema_migrations` 的 D1**（旧 Actions 部署）：运行时迁移必须靠基线识别出已跑过的版本，不能重复执行 008 的 `notifications` 重建，也不能丢数据。
3. **并发首次访问 / 并发 setup**：迁移与创建 owner 只能成功一次，不能出现两个 owner 或半套表结构。
4. **无 `PASSWORD` 且无 secret、但已有用户的实例**（旧 Actions 部署升级）：首个请求应自动生成并持久化 secret，把用户送到 `/login`，而不是永远重定向 `/setup`；同时旧 cookie 失效属预期。
5. **KV 的边界**：超过 1000 个 hash field、超过 512 字节的 key、并发写同一个 zset 时，行为必须是可解释的（分页、明确报错、进程内串行化），不能静默丢数据。

---

## 文件结构（先锁定职责）

| 文件 | 动作 | 职责 |
| --- | --- | --- |
| `scripts/generate-d1-migrations.js` | 新增 | 读取 `migrations/*.sql`，生成 `src/lib/d1-migrations.generated.ts` |
| `src/lib/d1-migrations.ts` | 新增 | SQL 拆分、`ensureD1Schema()`、迁移结果类型 |
| `src/lib/d1-migrations.generated.ts` | 生成并提交 | 构建产物，供 Worker 运行时导入 |
| `src/lib/worker-schema.ts` | 新增 | `createSchemaEnsurer(db)`：缓存成功结果，失败后清空以便重试 |
| `src/lib/kv-types.ts` | 新增 | `KVNamespaceLike` 等结构化类型（项目未装 workers-types） |
| `src/lib/auth-secret-core.ts` | 新增 | 常量、从 D1/KV 绑定读取 secret（无 Node 依赖，Worker 与 middleware 可用） |
| `src/lib/auth-secret.ts` | 新增 | 服务端 `getAuthSecret()`，读写 `global_config`/KV |
| `src/lib/setup.ts` | 新增 | setup 状态判断、校验、创建 owner |
| `src/lib/kv-adapter.ts` | 新增 | `RedisAdapter` 的 Workers KV 实现 |
| `src/lib/kv.db.ts` | 新增 | `CloudflareKvStorage extends BaseRedisStorage` |
| `src/app/api/setup/route.ts` | 新增 | 创建 owner |
| `src/app/api/setup/status/route.ts` | 新增 | 返回是否需要 setup |
| `src/app/setup/page.tsx` | 新增 | 首次设置页面 |
| `wrangler.toml` | 修改 | 去掉 `database_id`，默认 D1，`USERNAME=admin` |
| `wrangler.kv.toml` | 新增 | KV 模式配置，`[[kv_namespaces]] binding = "KV"` 无 id |
| `cloudflare-worker.ts` | 修改 | 运行时迁移 + 注入内部 auth secret 头 |
| `src/middleware.ts` | 修改 | 不再依赖 `PASSWORD`；读取内部头；放行 `/setup` |
| `src/app/api/login/route.ts` | 修改 | 用运行时 secret 签名；不再因无 `PASSWORD` 拒绝 owner |
| `src/lib/auth-cookie.ts` | 修改 | 用运行时 secret 签名 |
| `src/lib/middleware-auth.ts` | 修改 | 刷新 token 用运行时 secret |
| `src/app/api/auth/refresh/route.ts` | 修改 | localstorage 分支外不再依赖 `PASSWORD` |
| `src/lib/oidc-session.ts` | 修改 | OIDC 会话签名用运行时 secret |
| `src/app/api/auth/oidc/callback/route.ts` | 修改 | 同上 |
| `src/app/api/auth/oidc/complete-register/route.ts` | 修改 | 同上 |
| `src/lib/db.ts` | 修改 | 新增 `case 'kv'`，懒加载 KV 绑定 |
| `next.config.js` | 修改 | Cloudflare 构建只允许 d1/kv |
| `package.json` | 修改 | 构建/部署脚本、wrangler 依赖、生成迁移 |
| `.github/workflows/cloudflare-deploy.yml` | 删除 | 不再需要手动 token / D1 ID / 迁移 |
| `README.md` | 修改 | Workers Builds 部署文档 |
| `jest.setup.js` | 修改 | 为 jsdom 测试补 `crypto.webcrypto` |

---

## Task 0：确认基线与测试入口

**Files:**
- Modify: `jest.setup.js`
- Modify: `.eslintrc.js`
- Modify: `package.json`
- Test: `src/lib/__tests__/smoke.test.ts`

**Interfaces:**
- Produces: 可用的 Jest 环境（`crypto.subtle` 存在、`test/expect` 类型与 lint 全局可用），后续任务都依赖。

- [ ] **Step 1: 写一个会失败的环境测试**

```ts
// src/lib/__tests__/smoke.test.ts
test('crypto.subtle is available in tests', () => {
  expect(globalThis.crypto?.subtle).toBeDefined();
});
```

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm test -- src/lib/__tests__/smoke.test.ts`
Expected: FAIL，`crypto.subtle` 为 undefined。

- [ ] **Step 3: 在 `jest.setup.js` 补 polyfill**

```js
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    configurable: true,
  });
}
```

同一提交内：
- `.eslintrc.js` 的 `env` 增加 `jest: true`。
- `package.json` 的 devDependencies 增加 `"@types/jest": "^27.5.2"`，并运行 `pnpm install`。

- [ ] **Step 4: 运行并确认通过**

Run: `pnpm test -- src/lib/__tests__/smoke.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add jest.setup.js .eslintrc.js package.json pnpm-lock.yaml src/lib/__tests__/smoke.test.ts
git commit -m "test: add jest crypto polyfill and smoke test"
```

---

## Task 1：D1 运行时迁移引擎

**Files:**
- Create: `src/lib/d1-migrations.ts`
- Test: `src/lib/__tests__/d1-migrations.test.ts`

**Interfaces:**
- Produces:
  - `export interface D1StatementLike { bind(...values: unknown[]): D1StatementLike; first<T = Record<string, unknown>>(): Promise<T | null>; all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>; run(): Promise<unknown> }`
  - `export interface D1DatabaseLike { prepare(sql: string): D1StatementLike; batch(statements: D1StatementLike[]): Promise<unknown> }`
  - `export interface D1Migration { filename: string; sql: string }`
  - `export function splitSqlStatements(sql: string): string[]`
  - `export async function ensureD1Schema(db: D1DatabaseLike, migrations: readonly D1Migration[]): Promise<{ applied: string[] }>`
- Consumes: 无。

**行为约定：**
- `splitSqlStatements` 先删除以 `--` 开头的整行注释，再按 `;` 拆分并 trim；空语句丢弃。与 `scripts/init-sqlite.js` 保持一致。
- `ensureD1Schema` 先 `CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`。
- 读取已应用文件名集合；若为空，先做旧库基线，与 `scripts/init-sqlite.js` 的 `seedExistingMigrationBaseline` 对齐：
  - `legacyHasLatestColumn`：`SELECT is_invalid FROM favorites LIMIT 1` 成功 → 说明旧 Actions 部署已跑完 016，**把全部迁移标记为已应用**，不再执行任何 SQL。
  - 否则 `legacyHasCoreTables`：`users` 与 `play_records` 都存在 → 标记文件名 `< '008_web_push_notifications.sql'` 的迁移（001–007），从 008 开始执行。008 会重建 `notifications`，对已经跑过 008 的库是“复制→改名”，数据保留。
  - 两者都不成立（全新库）→ 不写基线，从 001 开始。
- 对每个未应用迁移，优先把「全部语句 + `INSERT OR IGNORE INTO schema_migrations`」放进一次 `db.batch()`。
- 若 batch 抛错：重新读取已应用集合，若该文件已被别的 isolate 标记则跳过；否则逐条执行并忽略三类良性错误（`already exists` 的表/索引、`duplicate column name`），全部跑完后写入 `schema_migrations`。
- 其他错误必须带上 `filename` 重新抛出。

- [ ] **Step 1: 写拆分器失败测试**

```ts
import { splitSqlStatements } from '@/lib/d1-migrations';

test('splits statements and drops comment-only lines', () => {
  const sql = `-- header\nCREATE TABLE a (id INTEGER);\n\nCREATE INDEX b ON a(id);\n`;
  expect(splitSqlStatements(sql)).toEqual([
    'CREATE TABLE a (id INTEGER)',
    'CREATE INDEX b ON a(id)',
  ]);
});
```

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm test -- src/lib/__tests__/d1-migrations.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 `splitSqlStatements`**

按「行为约定」实现，不引入 SQL parser 依赖。

- [ ] **Step 4: 写迁移执行器测试（使用内存 Fake D1）**

测试名与断言：
- `applies pending migrations in filename order and records them`：两个迁移，断言执行顺序与 `schema_migrations` 两条记录。
- `does not re-run applied migrations`：第二次调用不产生任何 batch。
- `seeds all migrations when the legacy database already has favorites.is_invalid`：Fake 的 `SELECT is_invalid FROM favorites LIMIT 1` 成功，断言不执行任何迁移 SQL、`schema_migrations` 出现 16 条记录。
- `seeds 001-007 when the legacy database only has core tables`：`is_invalid` 查询抛错、`users`/`play_records` 存在，断言 001–007 未执行、008 开始执行。
- `does not seed a brand-new database`：所有探测都失败，断言 001 被真正执行。
- `treats duplicate column as applied and continues remaining statements`：迁移含 `ALTER TABLE users ADD COLUMN email TEXT;`，Fake 抛 `duplicate column name`，断言后续语句仍执行且文件被记录。
- `swallows a concurrent unique insert and rechecks applied set`：第一次 batch 抛 `UNIQUE constraint failed`，同时 Fake 的已应用集合已包含该文件，断言不抛错。

- [ ] **Step 5: 运行并确认失败**

Run: `pnpm test -- src/lib/__tests__/d1-migrations.test.ts`
Expected: FAIL，`ensureD1Schema` 未实现。

- [ ] **Step 6: 实现 `ensureD1Schema`**

使用上述 Interfaces；不打印敏感信息；错误信息格式 `D1 migration <filename> failed: <message>`。

- [ ] **Step 7: 运行并确认通过**

Run: `pnpm test -- src/lib/__tests__/d1-migrations.test.ts`
Expected: 7 个测试全部 PASS。

- [ ] **Step 8: 提交**

```bash
git add src/lib/d1-migrations.ts src/lib/__tests__/d1-migrations.test.ts
git commit -m "feat: add idempotent d1 migration runner"
```

---

## Task 2：构建期生成迁移模块并接入 Worker 入口

**Files:**
- Create: `scripts/generate-d1-migrations.js`
- Create: `src/lib/d1-migrations.generated.ts`（由脚本生成）
- Create: `src/lib/worker-schema.ts`
- Modify: `cloudflare-worker.ts`
- Modify: `package.json`
- Test: `src/lib/__tests__/generated-migrations.test.ts`
- Test: `src/lib/__tests__/worker-schema.test.ts`

**Interfaces:**
- Consumes: `ensureD1Schema`, `D1Migration`（Task 1）。
- Produces: `export const D1_MIGRATIONS: D1Migration[]`；`export function createRetryableEnsurer<T>(run: () => Promise<T>): () => Promise<T>`；`export function createSchemaEnsurer(db?: D1DatabaseLike): () => Promise<void>`；Worker 首个请求前完成建表。

- [ ] **Step 1: 写生成结果测试**

```ts
import { D1_MIGRATIONS } from '@/lib/d1-migrations.generated';

test('generated migrations cover all top-level sql files in order', () => {
  expect(D1_MIGRATIONS.map((m) => m.filename)).toEqual([
    '001_initial_schema.sql',
    '002_add_music_play_records.sql',
    '003_add_new_episodes_to_play_records.sql',
    '004_add_tvbox_subscribe_token.sql',
    '005_music_v2.sql',
    '006_manga.sql',
    '007_books.sql',
    '008_web_push_notifications.sql',
    '009_telegram_bot.sql',
    '010_add_is_anime_to_play_records.sql',
    '011_local_settings_sync.sql',
    '012_music_v2_history_sort_order.sql',
    '013_add_is_duanju_to_play_records.sql',
    '014_ensure_legacy_columns.sql',
    '015_add_line_to_play_records.sql',
    '016_add_is_invalid_to_favorites.sql',
  ]);
});
```

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm test -- src/lib/__tests__/generated-migrations.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现生成脚本**

`scripts/generate-d1-migrations.js`：
- 读取 `path.join(__dirname, '../migrations')` 下顶层 `*.sql`（排除 `migrations/postgres`）。
- 按文件名 `localeCompare` 排序。
- 输出：
  ```ts
  // AUTO-GENERATED by scripts/generate-d1-migrations.js. Do not edit.
  import type { D1Migration } from './d1-migrations';

  export const D1_MIGRATIONS: D1Migration[] = [
    { filename: '001_initial_schema.sql', sql: "..." },
  ];
  ```
- SQL 字符串使用 `JSON.stringify`，避免反引号/`${` 注入。
- 若文件数与预期不符，脚本 `process.exit(1)` 并打印原因。

- [ ] **Step 4: 运行脚本并确认测试通过**

Run: `node scripts/generate-d1-migrations.js && pnpm test -- src/lib/__tests__/generated-migrations.test.ts`
Expected: PASS，16 个文件。

- [ ] **Step 5: 写「失败后重试」测试**

Create: `src/lib/worker-schema.ts`（先只导出下面这个通用函数）

```ts
export function createRetryableEnsurer<T>(
  run: () => Promise<T>
): () => Promise<T> {
  // 首次调用创建并缓存 Promise；成功后复用同一 Promise；
  // 失败时清空缓存并原样抛出，下一次调用重新执行 run。
}
```

Test: `src/lib/__tests__/worker-schema.test.ts`
```ts
test('retries after a failed initialization', async () => {
  let calls = 0;
  const ensure = createRetryableEnsurer(async () => {
    calls += 1;
    if (calls === 1) throw new Error('boom');
    return 'ok';
  });
  await expect(ensure()).rejects.toThrow('boom');
  await expect(ensure()).resolves.toBe('ok');
  expect(calls).toBe(2);
});

test('caches a successful initialization', async () => {
  let calls = 0;
  const ensure = createRetryableEnsurer(async () => {
    calls += 1;
    return calls;
  });
  expect(await ensure()).toBe(1);
  expect(await ensure()).toBe(1);
  expect(calls).toBe(1);
});
```

- [ ] **Step 6: 实现 `createSchemaEnsurer` 并在 Worker 入口接入**

在 `src/lib/worker-schema.ts` 追加：
```ts
import { ensureD1Schema, type D1DatabaseLike } from './d1-migrations';
import { D1_MIGRATIONS } from './d1-migrations.generated';

export function createSchemaEnsurer(
  db?: D1DatabaseLike
): () => Promise<void> {
  if (!db) return async () => undefined;
  return createRetryableEnsurer(async () => {
    await ensureD1Schema(db, D1_MIGRATIONS);
  });
}
```

`cloudflare-worker.ts` 增加：
```ts
import { createSchemaEnsurer } from './src/lib/worker-schema';
import type { D1DatabaseLike } from './src/lib/d1-migrations';

interface Env {
  DB?: D1DatabaseLike;
  // ...已有字段
}

let schemaEnsurer: (() => Promise<void>) | null = null;

function ensureSchema(env: Env): Promise<void> {
  if (!env.DB) return Promise.resolve();
  schemaEnsurer ??= createSchemaEnsurer(env.DB);
  return schemaEnsurer();
}
```
- `fetch`：先处理 `/socket.io`（不需要表），其余请求 `await ensureSchema(env)` 后再交给 `openNextWorker.fetch`。
- `scheduled`：同样先 `await ensureSchema(env)`。
- 失败时 `createRetryableEnsurer` 内部已清空缓存，下一次请求重试。

- [ ] **Step 7: 运行测试与类型检查**

Run: `pnpm test -- src/lib/__tests__/worker-schema.test.ts`
Expected: PASS。

Run: `pnpm typecheck`
Expected: PASS。

- [ ] **Step 8: 提交**

```bash
git add scripts/generate-d1-migrations.js src/lib/d1-migrations.generated.ts src/lib/worker-schema.ts cloudflare-worker.ts src/lib/__tests__/generated-migrations.test.ts src/lib/__tests__/worker-schema.test.ts
git commit -m "feat: embed d1 migrations and initialize schema in worker entry"
```

---

## Task 3：去掉手动 D1 / CI 配置，默认 Workers Builds

**Files:**
- Modify: `wrangler.toml`
- Modify: `package.json`
- Modify: `next.config.js`
- Delete: `.github/workflows/cloudflare-deploy.yml`

**Interfaces:**
- Consumes: Task 2。
- Produces: `pnpm build:cloudflare` + `pnpm deploy:cloudflare` 可完成一次自动建库部署；`next.config.js` 在构建期拒绝非 d1/kv。

- [ ] **Step 1: 修改 `wrangler.toml`**

```toml
name = "moontv-plus"
compatibility_date = "2024-09-23"
compatibility_flags = ["nodejs_compat"]
main = "./cloudflare-worker.ts"
minify = true

[assets]
directory = ".open-next/assets"
binding = "ASSETS"

[[d1_databases]]
binding = "DB"
database_name = "moontvplus"

# Durable Object / triggers 保持不变

[vars]
NODE_ENV = "production"
BUILD_TARGET = "cloudflare"
CRON_WAIT_FOR_COMPLETION = "true"
USERNAME = "admin"
```

要点：
- 删除 `database_id`（自动创建）。
- `compatibility_date` 保持 `2024-09-23`，不要在本次改动中升级，避免引入无关运行时行为变化。
- 保留 `[vars]` 在文件末尾的习惯，并把原来「cloudflare-deploy.yml 会追加变量」的注释改成「Workers Builds / Dashboard 的环境变量由平台注入，这里只放默认值」。
- 不写 `PASSWORD`。

- [ ] **Step 2: 修改 `package.json`**

新增/替换脚本：
```json
"build:cloudflare": "node scripts/generate-d1-migrations.js && BUILD_TARGET=cloudflare NEXT_PUBLIC_STORAGE_TYPE=d1 pnpm gen:manifest && BUILD_TARGET=cloudflare NEXT_PUBLIC_STORAGE_TYPE=d1 pnpm exec opennextjs-cloudflare build",
"deploy:cloudflare": "wrangler deploy",
"preview:cloudflare": "wrangler dev",
```
新增 devDependency：`"wrangler": "4.60.0"`。
删除对 `npx @opennextjs/cloudflare build` 的依赖，改用项目内二进制。

- [ ] **Step 3: 安装并锁定依赖**

Run: `pnpm install`
Expected: `pnpm-lock.yaml` 出现 `wrangler` 的直接依赖记录，`node_modules/.bin/wrangler` 存在。

- [ ] **Step 4: 在 `next.config.js` 加构建期守卫**

在 `isCloudflare` 为真时：
```js
const storageType = process.env.NEXT_PUBLIC_STORAGE_TYPE;
if (storageType !== 'd1' && storageType !== 'kv') {
  throw new Error(
    `Cloudflare build requires NEXT_PUBLIC_STORAGE_TYPE=d1 or kv (got: ${storageType ?? 'unset'})`
  );
}
```

- [ ] **Step 5: 删除 GitHub Actions 工作流**

```bash
git rm .github/workflows/cloudflare-deploy.yml
```

- [ ] **Step 6: 验证构建**

Run: `pnpm build:cloudflare`
Expected: 成功生成 `.open-next/worker.js`，无 D1 id 相关报错。

Run（Git Bash/WSL/macOS）: `BUILD_TARGET=cloudflare NEXT_PUBLIC_STORAGE_TYPE=upstash pnpm exec opennextjs-cloudflare build`
Expected: 构建期抛错，提示只允许 d1/kv。

- [ ] **Step 7: 提交**

```bash
git add wrangler.toml package.json next.config.js pnpm-lock.yaml
git commit -m "chore: enable zero-config d1 deployment via workers builds"
```

---

## Task 4：运行时 auth secret，替换 PASSWORD 签名

**Files:**
- Create: `src/lib/kv-types.ts`
- Create: `src/lib/auth-secret-core.ts`
- Create: `src/lib/auth-secret.ts`
- Modify: `cloudflare-worker.ts`
- Modify: `src/middleware.ts`
- Modify: `src/lib/auth-cookie.ts`
- Modify: `src/lib/middleware-auth.ts`
- Modify: `src/app/api/login/route.ts`
- Modify: `src/lib/oidc-session.ts`
- Modify: `src/app/api/auth/oidc/callback/route.ts`
- Modify: `src/app/api/auth/oidc/complete-register/route.ts`
- Test: `src/lib/__tests__/auth-secret.test.ts`

**Interfaces:**
- Produces:
  - `src/lib/kv-types.ts`: `export interface KVNamespaceLike { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void>; delete(key: string): Promise<void>; list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean; cursor?: string }> }`（Task 6 复用，不再重复创建）
  - `export const AUTH_SECRET_KEY = 'auth_secret'`
  - `export const AUTH_SECRET_HEADER = 'x-mtv-auth-secret'`
  - `export const KV_GLOBAL_PREFIX = 'global:'`
  - `export const KV_STRING_PREFIX = 'k:'`（与 Task 6 的物理 key 布局一致）
  - `export type AuthSecretEnv = { DB?: D1DatabaseLike; KV?: KVNamespaceLike; PASSWORD?: string }`
  - `export async function readAuthSecret(env: AuthSecretEnv): Promise<string | null>`
  - `export async function readStoredUserCount(env: AuthSecretEnv): Promise<number | null>`
  - `export async function persistAuthSecret(env: AuthSecretEnv, value: string): Promise<void>`
  - `export function generateAuthSecretValue(): string`
  - `export async function resolveInjectedSecret(env: AuthSecretEnv): Promise<string | null>`（带模块级缓存，只缓存非空结果）
  - `export async function getAuthSecret(): Promise<string>`
  - `export function clearAuthSecretCache(): void`
  - `export function resolveAuthSecretValue(input: { envSecret?: string; stored: string | null; generate: () => string }): { value: string; shouldPersist: boolean }`（纯函数，供测试）
  - `export function decideAuthRedirect(input: { hasSecret: boolean; isCloudflareBuild: boolean; pathname: string }): '/setup' | '/warning' | null`（只决定“缺 secret 时去哪”；有 secret 一律 `null`）
- Consumes: `db.getGlobalValue` / `db.setGlobalValue`（仓库已有）、Task 1 的 `D1DatabaseLike`。

**行为约定：**
- `readAuthSecret`：`PASSWORD` 优先；有 `KV` 读 `` `${KV_STRING_PREFIX}${KV_GLOBAL_PREFIX}${AUTH_SECRET_KEY}` ``（即 `k:global:auth_secret`）；有 `DB` 读 `SELECT value FROM global_config WHERE key = ?`；任何错误返回 `null`。
- `readStoredUserCount`：有 `KV` 读 `z:user:list`（`BaseRedisStorage.userListKey()` 的物理 key），JSON 数组长度；有 `DB` 执行 `SELECT COUNT(*) AS count FROM users`；错误返回 `null`。
- `generateAuthSecretValue`：`crypto.randomUUID() + crypto.randomUUID()`（64+ 位十六进制随机串）。
- `persistAuthSecret`：有 `KV` 写 `k:global:auth_secret`；有 `DB` 执行 `INSERT INTO global_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`。
- `resolveInjectedSecret` 顺序：
  1. 模块缓存非空 → 返回。
  2. `readAuthSecret(env)` 非空 → 缓存并返回。
  3. `readStoredUserCount(env)`：等于 `0` → 返回 `null`（触发 `/setup`）；`null`（读取失败）→ 记录日志并返回 `null`（`/setup` 页会显示读取错误）；`> 0`（旧实例）→ 生成、`persistAuthSecret`、缓存并返回。
- `getAuthSecret`（服务端路由用）：`PASSWORD` 优先；内存缓存；否则读存储（`db.getGlobalValue`），缺失则生成并写回（`db.setGlobalValue`），再缓存。
- Worker 入口：先 `ensureSchema`，再 `resolveInjectedSecret(env)`；构造新 `Headers`，先 `delete(AUTH_SECRET_HEADER)`，有 secret 时 `set`，再交给 `openNextWorker.fetch`。
- middleware：`const secret = request.headers.get(AUTH_SECRET_HEADER) || process.env.PASSWORD || ''`。放行响应一律用 `nextWithoutSecret(request)`，它复制 headers 并删除该头。
- 无 secret 时：Cloudflare 构建（`BUILD_TARGET === 'cloudflare'`）重定向 `/setup`；本地 dev 维持 `/warning`。

- [ ] **Step 1: 写纯函数测试**

```ts
import { resolveAuthSecretValue } from '@/lib/auth-secret-core';

test('prefers env secret and does not persist', () => {
  expect(
    resolveAuthSecretValue({ envSecret: 'env', stored: 'db', generate: () => 'new' })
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
```

同一文件追加（每个测试前调用 `clearAuthSecretCache()`）：
```ts
import {
  clearAuthSecretCache,
  resolveInjectedSecret,
} from '@/lib/auth-secret-core';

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

test('returns null secret when no owner exists so middleware sends /setup', async () => {
  const kv = fakeKv();
  await expect(resolveInjectedSecret({ KV: kv })).resolves.toBeNull();
  expect(kv.store.has('k:global:auth_secret')).toBe(false);
});

test('bootstraps and persists a secret for legacy instances that already have users', async () => {
  const kv = fakeKv({ 'z:user:list': JSON.stringify([{ score: 1, value: 'admin' }]) });
  const secret = await resolveInjectedSecret({ KV: kv });
  expect(secret).toMatch(/^[0-9a-f-]{64,}$/i);
  expect(kv.store.get('k:global:auth_secret')).toBe(secret);
});
```

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm test -- src/lib/__tests__/auth-secret.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `auth-secret-core.ts` 与 `auth-secret.ts`**

`auth-secret-core.ts` 不导入 `db.ts`、不导入 Next 模块；`auth-secret.ts` 只给服务端路由使用。

- [ ] **Step 4: 改 Worker 入口注入请求头**

```ts
const headers = new Headers(request.headers);
headers.delete(AUTH_SECRET_HEADER);
const secret = await resolveInjectedSecret(env);
if (secret) headers.set(AUTH_SECRET_HEADER, secret);
return openNextWorker.fetch(new Request(request, { headers }), env, ctx);
```
顺序必须是：`await ensureSchema(env)` → `await resolveInjectedSecret(env)` → 转发。`/socket.io` 分支在此之前返回，不读取 secret。

- [ ] **Step 5: 改 middleware**

顺序改成：
```ts
const secret = request.headers.get(AUTH_SECRET_HEADER) || process.env.PASSWORD || '';
const redirectTo = decideAuthRedirect({
  hasSecret: secret.length > 0,
  isCloudflareBuild: process.env.BUILD_TARGET === 'cloudflare',
  pathname,
});
if (redirectTo) {
  return pathname === redirectTo
    ? nextWithoutSecret(request)
    : NextResponse.redirect(new URL(redirectTo, request.url));
}
```
其余替换点：
- 删除 `if (!process.env.PASSWORD) redirect('/warning')` 的全局硬拦截，改由上面的 `decideAuthRedirect` 决定。
- localstorage 分支保留：仍比较 `authInfo.password !== process.env.PASSWORD`。
- 验证签名用 `secret`，不再用 `process.env.PASSWORD || ''`。
- 所有 `NextResponse.next()` 改为 `nextWithoutSecret(request)`（复制 headers 并删除 `AUTH_SECRET_HEADER`）。
- `matcher` 的负向断言里加入 `setup|api/setup`。

- [ ] **Step 6: 替换签名调用点**

- `src/app/api/login/route.ts`：
  - `generateAuthCookie` 内 `await getAuthSecret()`。
  - 删除 `if (username && process.env.PASSWORD)` 的门槛（DB 模式始终写 username/timestamp/signature）。
  - owner 分支改为 `else if (process.env.PASSWORD && username === process.env.USERNAME)`，避免无 `PASSWORD` 时拦截 DB owner。
- `src/lib/auth-cookie.ts`：删除 `if (input.username && process.env.PASSWORD)` 里的 `&& process.env.PASSWORD`，签名改为 `await generateAuthSignature(dataToSign, await getAuthSecret())`。
- `src/lib/middleware-auth.ts`：`refreshAccessToken` 内签名用 `await getAuthSecret()`。
- `src/lib/oidc-session.ts`：`signOidcSession`/`verifyOidcSession` 用 `await getAuthSecret()`，删除 `PASSWORD is not configured` 抛错；`session-info` 路由通过它自动生效。
- `src/app/api/auth/oidc/callback/route.ts`、`complete-register/route.ts`：删除 `username && process.env.PASSWORD` 门槛，签名用 `await getAuthSecret()`。
- `src/app/api/auth/refresh/route.ts`：本任务不改；`PASSWORD` 只出现在 localstorage 分支，KV/D1 模式不受影响。

- [ ] **Step 7: 写 middleware 决策测试**

对 `decideAuthRedirect` 断言：
- `{ hasSecret:false, isCloudflareBuild:true, pathname:'/' }` → `/setup`
- `{ hasSecret:false, isCloudflareBuild:false, pathname:'/' }` → `/warning`
- `{ hasSecret:true, isCloudflareBuild:true, pathname:'/' }` → `null`
- `{ hasSecret:true, isCloudflareBuild:true, pathname:'/setup' }` → `null`

- [ ] **Step 8: 运行测试与类型检查**

Run: `pnpm test -- src/lib/__tests__/auth-secret.test.ts && pnpm typecheck`
Expected: PASS。

- [ ] **Step 9: 提交**

```bash
git add src/lib/kv-types.ts src/lib/auth-secret-core.ts src/lib/auth-secret.ts cloudflare-worker.ts src/middleware.ts src/lib/auth-cookie.ts src/lib/middleware-auth.ts src/app/api/login/route.ts src/lib/oidc-session.ts src/app/api/auth/oidc/callback/route.ts src/app/api/auth/oidc/complete-register/route.ts src/lib/__tests__/auth-secret.test.ts
git commit -m "feat: use runtime-generated auth secret instead of required password"
```

---

## Task 5：首次访问 setup 创建 owner

**Files:**
- Create: `src/lib/setup.ts`
- Create: `src/app/api/setup/status/route.ts`
- Create: `src/app/api/setup/route.ts`
- Create: `src/app/setup/page.tsx`
- Modify: `src/app/login/page.tsx`（可选：显示“首次使用请先初始化”链接）
- Test: `src/lib/__tests__/setup.test.ts`

**Interfaces:**
- Produces:
  - `export interface SetupStatus { needsSetup: boolean; username: string }`
  - `export interface SetupStorage { getUserListV2(offset?: number, limit?: number): Promise<{ total: number }>; createUserV2(userName: string, password: string, role: 'owner', tags?: string[], oidcSub?: string, enabledApis?: string[]): Promise<void> }`
  - `export async function getSetupStatus(storage: SetupStorage): Promise<SetupStatus>`
  - `export async function createOwner(input: { username: string; password: string }, storage: SetupStorage): Promise<void>`
  - `export class SetupAlreadyCompletedError extends Error`
- Consumes: `db`（`getUserListV2(0,1)`、`createUserV2`）、`getAuthSecret()`（Task 4，用于创建后立即落库 secret）。

**行为约定：**
- `needsSetup`：没有 `PASSWORD` 且数据库用户总数为 0。
- `username`：`process.env.USERNAME || 'admin'`。
- 密码至少 8 位；与用户名不能相同。
- `createOwner` 先查总数；>0 抛 `SetupAlreadyCompletedError`。
- 创建后调用 `await getAuthSecret()`，确保 `auth_secret` 立即落库。
- 并发（D1）：固定用户名 + 主键冲突；捕获 UNIQUE 错误后重新检查该用户是否存在，存在则视为成功。KV 没有事务，同一用户名并发写入是 last-write-wins，仍只有一个 owner，记录为已知限制。
- `/api/setup` 只在 `BUILD_TARGET === 'cloudflare'` 或 `ALLOW_SETUP=1` 时开放；已有 `PASSWORD` 时返回 409。
- 页面：用户名只读展示，密码 + 确认密码，成功后 `router.replace('/login')`。

- [ ] **Step 1: 写测试**

测试前保存并清除相关环境变量，测试后恢复（Windows 本机默认有 `USERNAME`）：
```ts
const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  delete process.env.PASSWORD;
  process.env.USERNAME = 'admin';
});

afterAll(() => {
  process.env = ORIGINAL_ENV;
});

test('needs setup when no users and no password', async () => {
  const storage = { getUserListV2: async () => ({ users: [], total: 0 }) };
  await expect(getSetupStatus(storage)).resolves.toEqual({
    needsSetup: true,
    username: 'admin',
  });
});

test('does not need setup when PASSWORD is configured', async () => {
  process.env.PASSWORD = 'legacy-password';
  const storage = { getUserListV2: async () => ({ users: [], total: 0 }) };
  await expect(getSetupStatus(storage)).resolves.toMatchObject({
    needsSetup: false,
  });
});

test('refuses to create a second owner', async () => {
  const storage = {
    getUserListV2: async () => ({ users: [{ username: 'admin' }], total: 1 }),
    createUserV2: async () => {},
  };
  await expect(
    createOwner({ username: 'admin', password: '12345678' }, storage)
  ).rejects.toBeInstanceOf(SetupAlreadyCompletedError);
});

test('rejects short passwords', async () => {
  const storage = {
    getUserListV2: async () => ({ users: [], total: 0 }),
    createUserV2: async () => {},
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
```
> 注：`getSetupStatus` 的 `storage` 参数在测试中传对象即可，签名见 Interfaces；`createOwner` 成功后调用 `getAuthSecret()`，测试里用 `jest.mock('@/lib/auth-secret')` 隔离。

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm test -- src/lib/__tests__/setup.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `setup.ts` 与两个 API 路由**

- `GET /api/setup/status`：`{ needsSetup, username }`，`Cache-Control: no-store`。
- `POST /api/setup`：解析 `{ password }`（用户名固定），失败返回 400/409，成功返回 `{ ok: true, username }`。
- 路由内不调用 `ensureD1Schema`；Worker 入口已保证 schema 就绪，避免路由与部署细节耦合。

- [ ] **Step 4: 实现 `/setup` 页面**

复用登录页的视觉样式；密码输入带显示/隐藏；提交时禁用按钮；错误展示在表单内；成功后跳转 `/login`。挂载时请求 `/api/setup/status`，若 `needsSetup === false` 直接 `router.replace('/login')`。

- [ ] **Step 5: 在登录页加初始化提示**

`GET /api/setup/status` 返回 `needsSetup: true` 时，在页面上显示“首次使用，请先初始化管理员”链接到 `/setup`。仅在 `BUILD_TARGET === 'cloudflare'` 下请求，避免本地多余请求。

- [ ] **Step 6: 运行测试与类型检查**

Run: `pnpm test -- src/lib/__tests__/setup.test.ts && pnpm typecheck`
Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add src/lib/setup.ts src/app/api/setup src/app/setup src/app/login/page.tsx src/lib/__tests__/setup.test.ts
git commit -m "feat: add first-run setup flow for cloudflare deployments"
```

---

## Task 6：Workers KV 存储适配器

**Files:**
- Create: `src/lib/kv-adapter.ts`
- Create: `src/lib/kv.db.ts`
- Test: `src/lib/__tests__/kv-adapter.test.ts`

**Interfaces:**
- Produces:
  - `export class CloudflareKvAdapter implements RedisAdapter`
  - `export class CloudflareKvStorage extends BaseRedisStorage`
  - `export class KvKeyTooLongError extends Error`
- Consumes: `KVNamespaceLike`（Task 4 已创建 `src/lib/kv-types.ts`）、`RedisAdapter`（`src/lib/redis-adapter.ts`）、`BaseRedisStorage`（`src/lib/redis-base.db.ts`）。

**物理 key 布局（锁死，后续不得随意改）：**
- String：`k:<logicalKey>`
- Hash：`h:<logicalKey>\x1f<field>`（每个 field 一个 KV entry）
- List：`l:<logicalKey>`（JSON 数组）
- Set：`s:<logicalKey>`（JSON 数组，去重）
- Sorted set：`z:<logicalKey>`（JSON 数组，元素 `{ score, value }`，按 score 升序）
- `global:<key>` 是 `BaseRedisStorage` 的 logical key，最终变成 `k:global:<key>`。
- 超过 512 字节（UTF-8）的物理 key 抛 `KvKeyTooLongError`，错误信息包含 logical key 与 field。

**行为约定：**
- `hGetAll` 用 `list({ prefix })` 分页（每页 1000），聚合 field。
- `keys(pattern)`：只支持结尾 `*` 或精确匹配；列出五种前缀后按 logical key 去重、过滤。
- `mGet` 并发 `get`。
- List/Set/ZSet 的 read-modify-write 用模块级 `Map<string, Promise<void>>` 串行化同 key 操作。
- `del` 对 hash 先列出所有 field 再逐个删除；返回删除数量。
- `exists` 用 `k:`、`h:` 前缀（limit 1）、`l/s/z` 逐个探测。
- 返回值对齐 Redis：`lPush` 返回新长度；`sAdd` 返回新增成员数；`zAdd` 成员已存在时只更新 score 并返回 `0`，新增返回 `1`；`lRem` 的 `count > 0` 从头删、`count < 0` 从尾删、`count === 0` 全删；`lRange`/`zRange` 的 `stop` 为闭区间且支持 `-1`。
- `lTrim(key, start, stop)` 保留该闭区间（支持负索引），其余丢弃。
- 测试文件顶部实现 `createMemoryKv(): KVNamespaceLike & { store: Map<string, string> }`：支持 `get/put/delete` 与 `list({ prefix, cursor, limit })` 的游标分页（默认 limit 1000），供所有 KV 测试复用。

- [ ] **Step 1: 写 string/hash 测试**

```ts
test('string set/get/delete/exists round-trip', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);
  await adapter.set('u:a:pwd', 'hash');
  expect(await adapter.get('u:a:pwd')).toBe('hash');
  expect(await adapter.exists('u:a:pwd')).toBe(1);
  await adapter.del('u:a:pwd');
  expect(await adapter.get('u:a:pwd')).toBeNull();
});

test('hash field operations do not clobber sibling fields', async () => {
  const kv = createMemoryKv();
  const adapter = new CloudflareKvAdapter(kv);
  await adapter.hSet('user:a:info', 'role', 'owner');
  await adapter.hSet('user:a:info', 'banned', 'false');
  expect(await adapter.hGet('user:a:info', 'role')).toBe('owner');
  expect(await adapter.hGetAll('user:a:info')).toEqual({
    role: 'owner',
    banned: 'false',
  });
  await adapter.hDel('user:a:info', 'role');
  expect(await adapter.hGetAll('user:a:info')).toEqual({ banned: 'false' });
});
```

- [ ] **Step 2: 运行并确认失败**

Run: `pnpm test -- src/lib/__tests__/kv-adapter.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `kv-adapter.ts` 的 string/hash 部分**

只实现 `set/get/del/exists/mGet/keys/hSet/hGet/hGetAll/hDel`，其余方法抛 `not implemented`，保证测试聚焦。

- [ ] **Step 4: 写 list/set/zset 测试**

测试名与断言：
- `lPush/lRange/lTrim/lRem`：push 3 个，`lRange 0 -1` 返回 3 个；trim 后只剩 2 个；rem 删除指定值。
- `sAdd/sMembers/sRem`：重复 add 不增加数量；members 去重。
- `zAdd/zRange/zCard/zRem`：按 score 排序；`zRange 0 -1` 返回 value 数组；rem 后 card 减少。
- `keys`：存在 `u:a:pr:1`、`u:a:pr:2`、`u:b:pr:1`，`keys('u:a:pr:*')` 返回前两个。
- `hGetAll paginates beyond 1000 fields`：写入 1005 个 field，断言全部返回。
- `throws KvKeyTooLongError for keys over 512 bytes`：构造长 key，断言错误类型与信息。

- [ ] **Step 5: 运行并确认失败**

Run: `pnpm test -- src/lib/__tests__/kv-adapter.test.ts`
Expected: FAIL（未实现）。

- [ ] **Step 6: 实现剩余方法**

按「物理 key 布局」和「行为约定」实现；不引入第三方依赖。

- [ ] **Step 7: 实现 `CloudflareKvStorage`**

```ts
import { BaseRedisStorage } from './redis-base.db';
import { CloudflareKvAdapter } from './kv-adapter';
import type { KVNamespaceLike } from './kv-types';

function withKvRetry<T>(
  operation: () => Promise<T>,
  maxRetries = 3
): Promise<T> {
  // 失败信息命中 /429|rate|network/i 时，等待 100ms * attempt 后重试；否则直接抛。
}

export class CloudflareKvStorage extends BaseRedisStorage {
  constructor(kv: KVNamespaceLike) {
    super(new CloudflareKvAdapter(kv), withKvRetry);
  }
}
```

- [ ] **Step 8: 写存储级冒烟测试**

```ts
test('CloudflareKvStorage can create and verify a hashed user', async () => {
  const storage = new CloudflareKvStorage(createMemoryKv());
  await storage.createUserV2('admin', '12345678', 'owner');
  expect(await storage.verifyUserV2('admin', '12345678')).toBe(true);
  expect(await storage.verifyUserV2('admin', 'wrong-pass')).toBe(false);
  expect(await storage.getUserInfoV2('admin')).toMatchObject({ role: 'owner' });
});
```

- [ ] **Step 9: 运行测试**

Run: `pnpm test -- src/lib/__tests__/kv-adapter.test.ts`
Expected: 全部 PASS。

- [ ] **Step 10: 提交**

```bash
git add src/lib/kv-adapter.ts src/lib/kv.db.ts src/lib/__tests__/kv-adapter.test.ts
git commit -m "feat: add workers kv storage backend"
```

---

## Task 7：把 KV 接入存储工厂与部署配置

**Files:**
- Modify: `src/lib/db.ts`
- Modify: `src/app/api/login/route.ts`
- Modify: `src/app/api/register/route.ts`
- Modify: `src/app/api/auth/refresh/route.ts`
- Modify: `src/lib/auth-cookie.ts`
- Modify: `src/lib/telegram.ts`
- Modify: `src/components/UserMenu.tsx`
- Create: `wrangler.kv.toml`
- Modify: `package.json`
- Modify: `next.config.js`

**Interfaces:**
- Consumes: `CloudflareKvStorage`, `KVNamespaceLike`（Task 6）。
- Produces: `NEXT_PUBLIC_STORAGE_TYPE=kv` 时 `getStorage()` 返回 KV 存储；`pnpm build:cloudflare:kv` / `pnpm deploy:cloudflare:kv` 可用。

- [ ] **Step 1: 在 `db.ts` 增加 `case 'kv'`**

模仿 `case 'd1'` 的懒加载 Proxy：
- 首次访问属性时 `getCloudflareContext().env.KV`，缺失则抛 `KV namespace binding (KV) not found in Cloudflare environment`。
- `new CloudflareKvStorage(env.KV)`。
- 类型 union 增加 `'kv'`，更新注释。

- [ ] **Step 2: 补齐存储类型 union 与客户端白名单**

按 `git grep -n "'kvrocks'" -- src` 的结果，在以下位置加入 `'kv'`：
- `src/app/api/login/route.ts`
- `src/app/api/register/route.ts`
- `src/app/api/auth/refresh/route.ts`
- `src/lib/auth-cookie.ts`
- `src/lib/telegram.ts`
- `src/components/UserMenu.tsx` 的存储类型列表

- [ ] **Step 3: 新增 `wrangler.kv.toml`**

复制 `wrangler.toml`，做三处修改：
- `name = "moontv-plus-kv"`
- 删除 `[[d1_databases]]`
- 增加：
  ```toml
  [[kv_namespaces]]
  binding = "KV"
  ```
其余 `[assets]`、DO、cron、`[vars]` 保持一致。

- [ ] **Step 4: 新增构建/部署脚本**

```json
"build:cloudflare:kv": "node scripts/generate-d1-migrations.js && BUILD_TARGET=cloudflare NEXT_PUBLIC_STORAGE_TYPE=kv pnpm gen:manifest && BUILD_TARGET=cloudflare NEXT_PUBLIC_STORAGE_TYPE=kv pnpm exec opennextjs-cloudflare build",
"deploy:cloudflare:kv": "wrangler deploy --config wrangler.kv.toml",
"preview:cloudflare:kv": "wrangler dev --config wrangler.kv.toml"
```

- [ ] **Step 5: 允许 KV 通过构建守卫**

`next.config.js` 的守卫已允许 `kv`（Task 3）；确认 `db.ts` 的 `IS_CLOUDFLARE_BUILD` 不会把 kv 当成不支持的后端。

- [ ] **Step 6: 验证构建**

Run: `pnpm build:cloudflare:kv`
Expected: 成功；产物与 D1 构建相同，只是编译期常量为 `kv`。

- [ ] **Step 7: 提交**

```bash
git add src/lib/db.ts src/app/api/login/route.ts src/app/api/register/route.ts src/app/api/auth/refresh/route.ts src/lib/auth-cookie.ts src/lib/telegram.ts src/components/UserMenu.tsx wrangler.kv.toml package.json next.config.js pnpm-lock.yaml
git commit -m "feat: wire workers kv backend and kv deployment config"
```

---

## Task 8：README 与部署文档

**Files:**
- Modify: `README.md`

**Interfaces:**
- Consumes: Task 3/7 的脚本与配置。
- Produces: 用户可以照文档完成“fork → 连 GitHub → 部署 → /setup”。

- [ ] **Step 1: 替换 Cloudflare 部署章节**

删除「通过 GitHub Actions」描述，替换为：

1. Fork 仓库。
2. Cloudflare Dashboard → Workers & Pages → Create → Workers → Connect to Git，选择仓库与 `main`。
3. 构建命令：`pnpm build:cloudflare`；部署命令：`pnpm deploy:cloudflare`；根目录 `/`。
4. 首次部署会自动创建名为 `moontvplus` 的 D1 数据库并绑定为 `DB`，无需填写 `database_id`。
5. 打开 Worker 域名 → 自动跳转 `/setup` → 设置管理员密码（用户名默认 `admin`，由 `wrangler.toml` 的 `USERNAME` 决定）。
6. **部署后立即完成 `/setup`**：在完成之前，第一个打开站点的人会成为 owner。
7. 可选：在 Dashboard 设置 `TMDB_API_KEY` 等运行变量；不再需要 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`D1_DATABASE_ID`、`PASSWORD`、`UPSTASH_*`。

- [ ] **Step 2: 新增 KV 模式小节**

说明：
- 新建第二个 Worker，构建命令 `pnpm build:cloudflare:kv`，部署命令 `pnpm deploy:cloudflare:kv`。
- 自动创建 KV namespace 并绑定 `KV`。
- KV 的最终一致性、单 key 写频率限制；生产推荐 D1。

- [ ] **Step 3: 更新环境变量表**

删除 Cloudflare 章节里已不再需要的变量，保留并标注“可选”的 `USERNAME`、`TMDB_API_KEY`、`CRON_PASSWORD` 等。

- [ ] **Step 4: 校对**

Run: `pnpm exec prettier -w README.md`
Run: `pnpm exec prettier -c README.md`
Expected: 第二条命令输出 `All matched files use Prettier code style!`。

- [ ] **Step 5: 提交**

```bash
git add README.md
git commit -m "docs: document workers builds deployment for d1 and kv"
```

---

## Task 9：端到端验收

**Files:** 无代码改动（只允许修复验收中发现的问题）。

**Interfaces:**
- Consumes: 前 8 个任务。
- Produces: 可复现的验收记录。

- [ ] **Step 1: 静态检查**

Run: `pnpm lint:strict && pnpm typecheck && pnpm test`
Expected: 全部 PASS。

- [ ] **Step 2: 两种构建**

Run: `pnpm build:cloudflare`
Run: `pnpm build:cloudflare:kv`
Expected: 均成功。

- [ ] **Step 3: 本地 D1 冒烟（不部署）**

Run: `pnpm preview:cloudflare`
Expected:
- 首个请求返回 302 到 `/setup`（`wrangler.toml` 的 `BUILD_TARGET=cloudflare` 生效）。
- D1 本地库中出现 `schema_migrations` 和 16 条记录。
- 如果 wrangler 在 dev 时自动创建远程资源，记录到验收日志，避免误以为本地操作无副作用。

- [ ] **Step 4: 真实部署（D1）**

在测试 Cloudflare 账号：
1. 连 GitHub 仓库，构建/部署命令按 README。
2. 首次部署成功，Dashboard 出现自动创建的 D1。
3. 打开域名 → `/setup` → 创建 `admin`。
4. 登录成功；保存一条播放记录，刷新后仍在。
5. 退出后重新登录；等待 access token 过期后确认自动刷新仍可用。
6. 检查 `/api/cron/<CRON_PASSWORD>`（若设置）可执行。

- [ ] **Step 5: 真实部署（KV）**

同样流程，使用 `build:cloudflare:kv` / `deploy:cloudflare:kv`：
1. 自动创建 KV namespace。
2. `/setup` 创建 owner。
3. 播放记录、收藏、搜索历史各写入并读取一次。
4. 重启/等待一段时间后（KV 最终一致）数据仍可读。

- [ ] **Step 6: 旧数据兼容验证**

用一个已有数据的 D1（旧 Actions 部署导出的库）绑定到新 Worker：
1. 不配置 `PASSWORD`，直接访问。
2. 确认不会重复执行 `ALTER TABLE` 导致 500。
3. 首个请求应在 `global_config` 中生成 `auth_secret`；旧 cookie 失效、需重新登录属预期。
4. 用已有用户登录成功。
5. 抽查 `notifications` 表数据仍在。

- [ ] **Step 7: 记录并提交修复**

把验收命令与结果写入 `docs/superpowers/plans/2026-12-14-cloudflare-zero-config-d1-kv-verification.md`；如有修复，按任务拆分提交。

---

## 风险与回退

| 风险 | 处理 |
| --- | --- |
| middleware 拿不到注入头（OpenNext 改写请求） | 先在本地/预览环境打日志确认；若失败，回退为 middleware 内 `getCloudflareContext({ async: true })` 读 D1/KV（Task 4 已隔离读取逻辑） |
| D1 `batch` 不支持 DDL | 回退为「先占位 `schema_migrations` → 逐条执行 → 标记」；Task 1 的逐条 fallback 已经覆盖 |
| Workers Builds 不识别 pnpm 10 | 在 Dashboard 设置 `PNPM_VERSION=10.14.0`，或用 `corepack enable`；README 补充 |
| KV 并发写丢更新 | 文档标注；高并发场景推荐 D1；必要时后续引入 Durable Object 做写串行化 |
| 自动创建 D1 与别的 fork 同名共享 | README 提醒把 `database_name` 改成唯一值；后续可支持 `wrangler.toml` 注释说明 |
| 旧用户依赖 `PASSWORD` 做签名 | `PASSWORD` 优先级最高，旧部署行为不变；切换后旧 cookie 失效属预期 |

---

## 验收清单（对应 Review Focus）

- [ ] 空 D1 首请求 → `/setup`，无 500。
- [ ] 旧 D1 无 `schema_migrations` → 基线识别生效（不重跑 008），`notifications` 数据保留。
- [ ] 并发 setup → 只有一个 owner。
- [ ] 无 `PASSWORD` 但有旧用户 → 首个请求生成并落库 secret，可进 `/login`。
- [ ] KV 1005 个 hash field 全量读取；长 key 明确报错。
