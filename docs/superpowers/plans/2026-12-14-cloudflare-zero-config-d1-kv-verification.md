# Cloudflare 零配置（D1/KV）验收记录

- 计划：`docs/superpowers/plans/2026-12-14-cloudflare-zero-config-d1-kv.md`（Task 9）
- 分支：`feat/cloudflare-zero-config`（基线 `main@a9f0879`）
- 验收日期：2026-12-14 / 2026-12-15
- 本机环境：Windows（非管理员、未开启开发者模式）、Node `v24.19.0`、pnpm `10.14.0`、Next.js `14.2.35`、`@opennextjs/cloudflare` `1.15.1`、wrangler `4.60.0`
- 相关提交：`9e2441c`（lint 修复）、`d284daa`（Worker bundle 修复）、`docs: record cloudflare acceptance results`（本记录）

## 结论摘要

| 项目                                                | 结果                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm test`                                         | ✅ 78/78 通过（7 个 suite）                                                                                                           |
| `pnpm typecheck`                                    | ✅ EXIT=0                                                                                                                             |
| `pnpm lint:strict`                                  | ⚠️ 仓库基线红：99 errors / 1198 warnings，与 `main` 完全一致（本分支新增代码 0 新增问题）                                             |
| `pnpm exec eslint --max-warnings=0 <changed files>` | ⚠️ 23 errors / 16 warnings，全部来自 `cloudflare-worker.ts` 与 `src/lib/db.ts` 的历史问题，且与 `main` 同名文件计数逐项相同（见 1.4） |
| `pnpm build:cloudflare`                             | ✅ EXIT=0，产出 `.open-next/worker.js`                                                                                                |
| `pnpm build:cloudflare:kv`                          | ✅ EXIT=0，产出 `.open-next/worker.js`                                                                                                |
| 本地 D1 端到端（`pnpm preview:cloudflare`）         | ✅ 全部通过：`/setup` 引导 → 建 owner → 重复 setup 409 → 登录发 cookie → 已登录访问 `/` 不再跳转                                      |
| 真实 Cloudflare 账号部署（D1/KV）与旧库导入         | ⏸ 未执行（无账号凭据），转为人工清单（第 5 节）                                                                                       |

验收过程中发现并修复了 2 个真实问题（第 4 节）：本分支新增的 4 处 lint 违规，以及会让**每个请求都 500** 的 OpenNext 构建产物缺陷。

---

## 1. 静态检查

所有静态检查都在干净树上执行（执行前删除了 `.next`、`.open-next`）。

### 1.1 `pnpm test`

```
> moontv@0.1.0 test
> jest

Test Suites: 7 passed, 7 total
Tests:       78 passed, 78 total
EXIT=0
```

### 1.2 `pnpm typecheck`

```
> tsc --noEmit --incremental false
EXIT=0
```

### 1.3 `pnpm lint:strict`（仓库基线红）

```
$ pnpm lint:strict
✖ 1297 problems (99 errors, 1198 warnings)
EXIT=1
```

这是**基线状态**，不是本分支引入的：修复前实测为 `103 errors`，其中 `src/lib/db.ts` 比 `main` 多 4 条（`case 'kv'` 分支新增的 `no-case-declarations` / `no-var-requires`）。按 Task 9 要求只修本分支引入的部分（提交 `9e2441c`），修复后仓库口径回到 99 errors，与控制器记录的基线一致。其余 99 条分散在 40+ 个未改动文件里，未做任何无关清理。

### 1.4 变更文件逐项 lint（`--max-warnings=0`）

```
$ pnpm exec eslint --max-warnings=0 <39 changed files + scripts/patch-opennext-middleware-manifest.js>
2e 2w   cloudflare-worker.ts
0e 2w   src/app/api/auth/refresh/route.ts
0e 1w   src/app/api/local-settings-sync/route.ts
0e 1w   src/app/api/login/route.ts
0e 1w   src/app/layout.tsx
0e 1w   src/app/login/page.tsx
0e 6w   src/components/UserMenu.tsx
21e 1w  src/lib/db.ts
0e 1w   src/lib/telegram.ts
TOTAL errors=23 warnings=16 files=40
EXIT=1
```

**为什么不是 0**：仅有两个文件有 error，且都是历史问题。证明方式——把同名文件回退成 `main` 版本后按文件路径重跑同一命令：

```
$ git checkout main -- cloudflare-worker.ts src/app/api/auth/refresh/route.ts src/app/api/local-settings-sync/route.ts \
    src/app/api/login/route.ts src/app/layout.tsx src/app/login/page.tsx src/components/UserMenu.tsx src/lib/db.ts src/lib/telegram.ts
$ pnpm exec eslint --max-warnings=0 --format json <same files>
BASELINE 2e 2w  cloudflare-worker.ts
BASELINE 0e 2w  src/app/api/auth/refresh/route.ts
BASELINE 0e 1w  src/app/api/local-settings-sync/route.ts
BASELINE 0e 1w  src/app/api/login/route.ts
BASELINE 0e 1w  src/app/layout.tsx
BASELINE 0e 2w  src/app/login/page.tsx
BASELINE 0e 6w  src/components/UserMenu.tsx
BASELINE 21e 1w  src/lib/db.ts
BASELINE 0e 1w  src/lib/telegram.ts
$ git checkout HEAD -- <same files>
```

逐项对比：`db.ts` 21→21（修复后；修复前 25）、`cloudflare-worker.ts` 2→2、其余文件错误数均为 0，`login/page.tsx` 警告还从 2 降到 1。即**本分支新增代码对 lint 的净贡献为 0**；文件里剩下的 error 是 `switch` 里 `require()` 的既有写法（`db.ts` 全部 7 个 case 都是如此）与 `@ts-ignore`（`cloudflare-worker.ts`），清理它们属于无关重构，未在验收中处理。

新增的 `scripts/patch-opennext-middleware-manifest.js` 为 0 findings，`prettier -c` 通过。

---

## 2. 构建（D1 与 KV）

每次构建前删除 `.next`、`.open-next`（磁盘紧张，C: 约 2.7 GB 可用）。

### 2.1 主机限制：Windows 无 symlink 权限

裸跑 `pnpm build:cloudflare` 在 Next 的 `copyTracedFiles` 阶段失败：

```
⚠ Failed to copy traced files for ...\.next\server\pages\_app.js
Error: EPERM: operation not permitted, symlink
  '...\node_modules\.pnpm\react@18.3.1\node_modules\react'
  -> '...\.next\standalone\node_modules\react'
> Build error occurred
Error: EPERM: operation not permitted, symlink
  '...\node_modules\.pnpm\@next+env@14.2.35\node_modules\@next\env'
  -> '...\.next\standalone\node_modules\.pnpm\next@14.2.35_...\node_modules\@next\env'
ELIFECYCLE  Command failed with exit code 1.
```

这是**本机权限问题**，与代码无关（Workers Builds / Linux CI 不会有）。沿用 Task 3 的进程级预加载把目录 symlink 降级为 junction，不改仓库：

```
$env:NODE_OPTIONS='--require C:\Users\King\AppData\Local\Temp\symlink-fallback.cjs'
```

### 2.2 D1 构建

```
$ pnpm build:cloudflare
✅ Generated src\lib\d1-migrations.generated.ts from 16 migrations
✅ Generated manifest.json with site name: MoonTVPlus
  ▲ Next.js 14.2.35
 ✓ Generating static pages (290/290)
⚙️ Bundling the OpenNext server...
Worker saved in `.open-next\worker.js` 🚀
OpenNext build complete.
patch-opennext-middleware-manifest: patched .open-next\server-functions\default\handler.mjs (getMiddlewareManifest -> null)
patch-opennext-middleware-manifest: 1 handler(s) patched, 1 checked
EXIT=0
```

### 2.3 KV 构建

```
$ pnpm build:cloudflare:kv
✅ Generated src\lib\d1-migrations.generated.ts from 16 migrations
  ▲ Next.js 14.2.35
 ✓ Generating static pages (290/290)
Worker saved in `.open-next\worker.js` 🚀
OpenNext build complete.
patch-opennext-middleware-manifest: patched .open-next\server-functions\default\handler.mjs (getMiddlewareManifest -> null)
patch-opennext-middleware-manifest: 1 handler(s) patched, 1 checked
EXIT=0
```

两次构建日志里都有 `getCloudflareContext has been called in sync mode...` / `Dynamic server usage` 之类的**预渲染噪声**（`/api/*` 在 `next build` 阶段被静态预渲染时必然出现），不影响产物；构建结束后产物形态与 Task 3 的记录一致（本次 D1 构建实测 `.open-next/worker.js` 2646 字节、SHA256 `F06DF8BB…56E91D`；第 4.2 节的补丁只改 `handler.mjs`，不动 `worker.js`）。

构建完成后为第 3 节重新构建了一次 D1（`.open-next` 必须来自 D1 构建，`wrangler dev` 才能拿到 `NEXT_PUBLIC_STORAGE_TYPE=d1` 的产物），并删除 `.wrangler/state` 让本地 D1 处于全新状态。

---

## 3. 本地 D1 端到端

命令：

```
$ pnpm preview:cloudflare          # wrangler dev，前台改为后台运行，等待端口就绪
Proxy environment variables detected. We'll use your proxy for fetch requests.
⛅️ wrangler 4.60.0
Your Worker has access to the following bindings:
env.WATCH_ROOM (WatchRoomHub)        Durable Object            local
env.DB (moontvplus)                  D1 Database               local
env.ASSETS                           Assets                    local
env.NODE_ENV ("production")          Environment Variable      local
env.BUILD_TARGET ("cloudflare")      Environment Variable      local
env.CRON_WAIT_FOR_COMPLETION ("true") Environment Variable     local
env.USERNAME ("admin")               Environment Variable      local
[wrangler:info] Ready on http://127.0.0.1:8787
```

要点：

- 省略 `database_id` 的 D1 绑定在 `wrangler dev`（本地模式）下可正常解析，无需 `--local`，也没有任何远程副作用（所有绑定 Mode 均为 `local`，整个过程不需要 `wrangler login`）。
- `[vars]` 确实进入运行时 `process.env`：`USERNAME` 返回 `admin`、`BUILD_TARGET=cloudflare` 让 middleware 判定为 Cloudflare 构建。这是 `GET /api/setup/status` 返回 `username: "admin"` 的直接证据。

### 3.1 HTTP 流程（全新状态，逐字输出）

```
### 1) GET /api/setup/status (fresh state)
HTTP/1.1 200 OK
Content-Type: application/json
Cache-Control: no-store
x-opennext: 1

{"needsSetup":true,"username":"admin"}

### 2) GET / without cookie
HTTP/1.1 307 Temporary Redirect
Location: http://localhost:8787/setup

### 3) POST /api/setup  {"password":"e2e-password-123"}
HTTP/1.1 200 OK
Content-Type: application/json
Cache-Control: no-store

{"ok":true,"username":"admin"}

### 4) GET /api/setup/status after setup
{"needsSetup":false,"username":"admin"}

### 5) POST /api/setup again
HTTP/1.1 409 Conflict
Content-Type: application/json

{"error":"系统已完成初始化，请直接登录"}

### 6) POST /api/login  {"username":"admin","password":"e2e-password-123"}
HTTP/1.1 200 OK
Set-Cookie: auth=%257B%2522role%2522%253A%2522owner%2522%252C%2522username%2522%253A%2522admin%2522%252C...%257D; Path=/; Expires=Fri, 12 Feb 2027 19:55:59 GMT; SameSite=lax
{"ok":true,"token":"...","auth":{"role":"owner","username":"admin","timestamp":1797278159586,"tokenId":"1f1e...","refreshToken":"3313...","refreshExpires":1802462159586,"signature":"264a..."}}

### 7) GET / with auth cookie
HTTP/1.1 200 OK
Content-Type: text/html; charset=utf-8
Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate
x-opennext: 1
x-powered-by: Next.js
body: 53104 bytes, <title>MoonTVPlus</title>

### 8) POST /api/auth/refresh with auth cookie
status=200

### 9) page status codes (no cookie)
/login=200
/setup=200
```

`wrangler dev` 侧请求日志（无任何 ERROR）：

```
[wrangler:info] Ready on http://127.0.0.1:8787
[wrangler:info] GET /api/setup/status 200 OK (964ms)
[wrangler:info] GET / 307 Temporary Redirect (23ms)
[wrangler:info] POST /api/setup 200 OK (38ms)
[wrangler:info] GET /api/setup/status 200 OK (14ms)
[wrangler:info] POST /api/setup 409 Conflict (13ms)
[wrangler:info] POST /api/login 200 OK (32ms)
[wrangler:info] GET / 200 OK (249ms)
[wrangler:info] POST /api/auth/refresh 200 OK (14ms)
[wrangler:info] GET /login 200 OK (19ms)
[wrangler:info] GET /setup 200 OK (22ms)
```

补充说明：`GET /` 无 cookie 时是 **307**（Next 的 `NextResponse.redirect` 默认状态码），语义与“跳转到 `/setup`”一致；Location 用的是 `http://localhost:8787`（请求 Host 为 `127.0.0.1`，Next 归一化为 `localhost`）。

### 3.2 本地 D1 数据检查

`wrangler d1 execute` 在省略 `database_id` 时无法解析库名（`Couldn't find a D1 DB with the name or binding 'moontvplus'`，与 workers-sdk#13632 同源），因此直接只读打开 Miniflare 的本地 sqlite：

```
db: .wrangler/state/v3/d1/miniflare-D1DatabaseObject/e7352547….sqlite
tables( 26 ): _cf_METADATA, admin_config, book_read_records, book_shelf, danmaku_filter_configs,
  favorite_check_times, favorites, global_config, manga_read_records, manga_shelf, movie_requests,
  music_v2_history, music_v2_playlist_items, music_v2_playlists, notification_push_subscriptions,
  notifications, play_records, schema_migrations, search_history, skip_configs, sqlite_sequence,
  telegram_bind_sessions, telegram_bindings, user_local_settings, user_movie_requests, users
schema_migrations count: {"c":16}
last 3 migrations: 016_add_is_invalid_to_favorites.sql,015_add_line_to_play_records.sql,014_ensure_legacy_columns.sql
users: [{"username":"admin","role":"owner"}]
global_config keys: auth_secret,user_tokens:admin:1f1e8440eaaca23969d6da23893e38c8
```

即：首个请求自动建表（26 张表 + `schema_migrations` 16 条）、`/setup` 只创建一个 owner、登录签名密钥 `auth_secret` 由运行时自动生成并落库（计划 Review Focus 1 的“全新空 D1 首个请求不能 500”在本地得到验证）。

验收结束后已停止 dev server，并删除 `.next`、`.open-next`。

---

## 4. 验收发现并修复的问题

### 4.1 `fix: keep new kv storage case lint-clean`（`9e2441c`）

`case 'kv'` 分支按仓库既有写法使用了 `const` + `require()`，在 `pnpm lint:strict` 下让 `db.ts` 从 21 errors 涨到 25（仓库总数 99→103）。修复：把该 case 包成块级作用域，并给两处 `require()` 加上窄范围的 `eslint-disable-next-line @typescript-eslint/no-var-requires`。运行时行为不变，修复后仓库回到 99 errors。

### 4.2 `fix: patch opennext middleware manifest lookup in worker bundle`（`d284daa`）

**现象**：本地 preview 启动正常，但任何页面/接口都 500：

```
X [ERROR] ⨯ Error: Dynamic require of "/.next/server/middleware-manifest.json" is not supported
      at __require (.../.wrangler/tmp/dev-1SKgDb/cloudflare-worker.js:1:273)
      at Re.getMiddlewareManifest (.../.open-next/server-functions/default/handler.mjs:4910:21704)
      at Re.getMiddleware (.../.open-next/server-functions/default/handler.mjs:4910:21800)
      at Ke.handleNextDataRequest (.../handler.mjs:40:28998)
      at Ke.normalizeAndAttachMetadata (...)
      at async Re.handleRequestImpl (...)
[wrangler:info] GET /api/setup/status 500 Internal Server Error (665ms)
```

同一时刻 `GET /` 反而是 307（middleware 在独立 bundle 里直接返回，不经过 Next server）。

**根因**：OpenNext 要求 `NextNodeServer#getMiddlewareManifest` 被改写成 `return null`（middleware 由独立 bundle 处理）。`@opennextjs/cloudflare@1.15.1` 的 `patchNextServer` 只把这个补丁打到 tracing 出来的 `next/dist/server/next-server.js`，而 pnpm 的 `node_modules` 布局让这份拷贝是指回 workspace store 的链接，esbuild 实际打包的是**未打补丁**的 store 版本，于是 `require(this.middlewareManifestPath)` 在 workerd 里变成动态 require 并抛错。上游同源问题：opennextjs/opennextjs-cloudflare#1232、#1380、cloudflare/workers-sdk#10236。

**影响面**：与“本地”无关——Workers Builds 同样用 pnpm，同样会打包出未打补丁的 `next-server.js`，因此真实部署也会每个请求 500。属于阻塞性问题。

**修复**：新增 `scripts/patch-opennext-middleware-manifest.js`，在 `opennextjs-cloudflare build` 之后、`wrangler dev/deploy` 之前，对 `.open-next/server-functions/**/handler.mjs` 应用上游同一条规则（`getMiddlewareManifest` → `return null`），并在找不到可改写的调用点时**让构建失败**（避免依赖升级后静默失效）。该脚本已接入 `build:cloudflare` 与 `build:cloudflare:kv`，对使用者和 Workers Builds 透明。

**验证**：打补丁后重新构建（D1、KV 各一次）并完整跑通第 3 节流程，`wrangler dev` 无 ERROR。

**待跟进**：升级到支持 Next 15/16 的 `@opennextjs/cloudflare`（≥1.16 已不支持 Next 14.2）后，应确认产物里 `getMiddlewareManifest` 已由上游修好，然后删除该脚本。

---

## 5. 需要真实 Cloudflare 账号完成的人工清单

以下步骤在本次验收中**未执行**（无账号凭据，未伪造结果）。

### 5.1 真实部署（D1）

1. Fork 仓库 → Cloudflare Dashboard → Workers & Pages → Create → Connect to Git，构建命令 `pnpm build:cloudflare`，部署命令 `pnpm deploy:cloudflare`，根目录 `/`。
2. 首次部署应成功，Dashboard 出现自动创建的 D1 数据库 `moontvplus`（`database_id` 不需要填写，也不应回写仓库）。
3. 打开 Worker 域名 → 自动跳到 `/setup` → 用 `admin` + 新密码创建 owner（应返回 200）。
4. 再次打开 `/api/setup/status` → `needsSetup:false`；再次 `POST /api/setup` → 409。
5. 登录成功，保存一条播放记录，刷新后仍在（证明 D1 写入与读回）。
6. 登出后重新登录；等 access token 过期后确认 `/api/auth/refresh` 仍自动续期（运行时 `auth_secret` 从 D1 读取，不随 isolate 变化）。
7. 若配置了 `CRON_PASSWORD`，确认 `/api/cron/<CRON_PASSWORD>` 可执行、`scheduled` 触发器正常。
8. 期望日志中不再出现 `Dynamic require of "/.next/server/middleware-manifest.json"`（即 `d284daa` 的修复在远程同样生效）。

### 5.2 真实部署（KV）

1. 另建一个 Worker，构建命令 `pnpm build:cloudflare:kv`，部署命令 `pnpm deploy:cloudflare:kv`（`wrangler.kv.toml`）。
2. 首次部署应自动创建 KV namespace 并绑定为 `KV`（`wrangler.kv.toml` 里 `[[kv_namespaces]]` 无 `id`）。
3. `/setup` 创建 owner → 登录成功。
4. 播放记录、收藏、搜索历史各写入并读取一次（分别落在 `z:`/`s:`/`l:` 等物理 key 上）。
5. 等待一段时间（KV 最终一致）或重新部署后，数据仍可读。
6. 已知限制：KV 单 key 每秒 1 次写、最终一致、key ≤ 512 字节；写入频率高的场景应优先 D1（README 已说明）。

### 5.3 旧 D1 兼容（旧 Actions 部署导出库）

1. 把旧库导入新账号 D1，并在 Worker 上绑定为 `DB`（或用 `wrangler.toml` 临时指定 `database_id` 做验证，验证后移除）。
2. **不要**配置 `PASSWORD`，直接访问站点。
3. 首个请求不得 500：运行时应识别出“已有 `favorites.is_invalid`”并把 16 个迁移全部标记为已应用，不重复执行 `ALTER TABLE`。
4. 检查 `global_config` 中出现自动生成的 `auth_secret`（首个请求写入）；旧 cookie 因换签名失效、需重新登录属预期。
5. 用旧库中已有用户登录成功（不再被引导到 `/setup`）。
6. 抽查 `notifications` 表数据仍在（不被 008 迁移重建清空）。

---

## 6. 未覆盖项与已知限制

- 未执行真实 D1/KV 部署与旧库导入（见第 5 节）。
- 未运行 KV 模式的本地 preview（`pnpm preview:cloudflare:kv`）：KV 构建成功、产物与 D1 构建共用同一 handler（含 `d284daa` 补丁），但端到端行为未在本机跑通；KV 存储逻辑由 `src/lib/__tests__/kv-adapter.test.ts` 覆盖。
- `wrangler d1 execute` 在省略 `database_id` 时无法定位本地库（`Couldn't find a D1 DB with the name or binding ...`），验收改用只读打开 Miniflare sqlite 取证；这是零配置方案的既有取舍，不影响运行时迁移。
- Windows 本机需要 `NODE_OPTIONS=--require …\symlink-fallback.cjs` 才能完成构建（无 symlink 权限）；Workers Builds / Linux CI 不需要，仓库里没有任何相关改动。
- 仓库级 `pnpm lint:strict` 仍为红（99 errors / 1198 warnings），属基线问题，按计划不在本任务范围内。
