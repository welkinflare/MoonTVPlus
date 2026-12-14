/**
 * D1 运行时迁移引擎。
 *
 * Cloudflare 部署不再手动执行 `wrangler d1 migrations apply`，而是在 Worker 首个请求前调用
 * {@link ensureD1Schema} 幂等地建表。旧 Actions 部署的库没有 `schema_migrations` 记录，
 * 因此这里复刻 `scripts/init-sqlite.js` 的旧库基线逻辑，避免重复执行已跑过的迁移。
 */

/**
 * 结构化 D1 语句类型。
 *
 * 仓库没有安装 `@cloudflare/workers-types`，所以用结构化类型描述绑定，避免依赖外部类型包。
 */
export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<unknown>;
}

/** 结构化 D1 数据库类型，只包含迁移需要的 `prepare` 与 `batch`。 */
export interface D1DatabaseLike {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown>;
}

/** 一条待执行的迁移：文件名 + 原始 SQL。 */
export interface D1Migration {
  filename: string;
  sql: string;
}

/**
 * 把迁移 SQL 拆成单条语句。
 *
 * 与 `scripts/init-sqlite.js` 保持一致：先丢弃以 `--` 开头的整行注释，再按 `;` 拆分并 trim，
 * 空语句丢弃。不引入 SQL parser 依赖。
 */
export function splitSqlStatements(sql: string): string[] {
  const withoutLineComments = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

  return withoutLineComments
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

const SCHEMA_MIGRATIONS_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)';
const APPLIED_FILENAMES_SQL = 'SELECT filename FROM schema_migrations';
const MARK_APPLIED_SQL =
  'INSERT OR IGNORE INTO schema_migrations (filename, applied_at) VALUES (?, ?)';

/**
 * 旧库基线切点：文件名小于该值的迁移视为已在旧 Actions 部署里跑过。
 * 与 `scripts/init-sqlite.js` 的 `MIGRATION_BASELINE_CUTOFF` 一致。
 */
const MIGRATION_BASELINE_CUTOFF = '008_web_push_notifications.sql';

/** `favorites.is_invalid` 由 016 引入，查询成功说明旧库已跑完全部迁移。 */
const LEGACY_LATEST_COLUMN_PROBE_SQL =
  'SELECT is_invalid FROM favorites LIMIT 1';

/**
 * 001–007 建出的完整表集合（002 已废弃、不建表）。
 *
 * 旧库基线只有在这些表全部存在时才成立：基线会跳过 001–007 的 SQL，一旦误判，
 * 缺失的表/列就永久补不回来了。刚执行完 001 的新库只会有 001 的表，不满足该条件，
 * 所以并发 isolate 不会把它当成旧库。
 */
export const LEGACY_BASELINE_TABLES = [
  // 001_initial_schema.sql
  'users',
  'play_records',
  'favorites',
  'search_history',
  'skip_configs',
  'danmaku_filter_configs',
  'notifications',
  'movie_requests',
  'user_movie_requests',
  'global_config',
  'admin_config',
  'favorite_check_times',
  // 005_music_v2.sql
  'music_v2_history',
  'music_v2_playlists',
  'music_v2_playlist_items',
  // 006_manga.sql
  'manga_shelf',
  'manga_read_records',
  // 007_books.sql
  'book_shelf',
  'book_read_records',
] as const;

/** 003 / 004 用 `ALTER TABLE ADD COLUMN` 加的列，旧库基线同样要求它们已存在。 */
export const LEGACY_BASELINE_COLUMNS = [
  { table: 'play_records', column: 'new_episodes' },
  { table: 'users', column: 'tvbox_subscribe_token' },
] as const;

/**
 * 单条探针：一次问清 001–007 的全部产物。
 *
 * 表用 `sqlite_master` 统计，列用 `pragma_table_info` 统计，避免在改表过程中
 * 逐条查询产生更多竞态窗口。表名与列名都是本文件的字面量常量，不存在注入。
 */
const LEGACY_BASELINE_PROBE_SQL = [
  `SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN (${LEGACY_BASELINE_TABLES.map(
    (table) => `'${table}'`
  ).join(', ')})) AS table_count`,
  ...LEGACY_BASELINE_COLUMNS.map(
    ({ table, column }) =>
      `  , (SELECT COUNT(*) FROM pragma_table_info('${table}') WHERE name = '${column}') AS ${table}_${column}`
  ),
].join('\n');

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/**
 * 旧库重跑时会出现三类良性错误：`CREATE TABLE/INDEX ... already exists`（旧库已建过）与
 * `duplicate column name`（`ALTER TABLE ADD COLUMN` 没有 `IF NOT EXISTS`）。
 */
function isIgnorableMigrationError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return (
    (message.includes('table') && message.includes('already exists')) ||
    (message.includes('index') && message.includes('already exists')) ||
    message.includes('duplicate column name')
  );
}

function compareFilenames(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

async function readAppliedMigrations(db: D1DatabaseLike): Promise<Set<string>> {
  const result = await db
    .prepare(APPLIED_FILENAMES_SQL)
    .all<{ filename: string }>();
  const rows = result?.results ?? [];
  return new Set(rows.map((row) => row.filename));
}

async function legacyHasLatestColumn(db: D1DatabaseLike): Promise<boolean> {
  try {
    await db.prepare(LEGACY_LATEST_COLUMN_PROBE_SQL).first();
    return true;
  } catch {
    return false;
  }
}

interface LegacyBaselineProbeRow {
  table_count?: number | string | null;
  [column: string]: unknown;
}

/**
 * 旧库基线的唯一依据：001–007 的产物是否**全部**存在。
 *
 * 只看 `users` / `play_records` 会误判：并发 isolate 刚跑完 001 时也有这两张表，
 * 若据此把 001–007 都标记为已应用，003–007 的表/列就永远缺失。探针失败时一律
 * 当作“不是旧库”——重跑 001–007 是幂等的（`IF NOT EXISTS`，重复列被逐条回退吞掉），
 * 比误判漏建安全。
 */
async function legacyHasFullBaselineArtifacts(
  db: D1DatabaseLike
): Promise<boolean> {
  try {
    const row = await db
      .prepare(LEGACY_BASELINE_PROBE_SQL)
      .first<LegacyBaselineProbeRow>();
    if (!row) {
      return false;
    }

    const tableCount = Number(row.table_count);
    if (!(tableCount >= LEGACY_BASELINE_TABLES.length)) {
      return false;
    }

    return LEGACY_BASELINE_COLUMNS.every(({ table, column }) => {
      const columnCount = Number(row[`${table}_${column}`]);
      return columnCount >= 1;
    });
  } catch {
    return false;
  }
}

async function markMigrationsApplied(
  db: D1DatabaseLike,
  filenames: readonly string[]
): Promise<void> {
  if (filenames.length === 0) {
    return;
  }
  const appliedAt = Date.now();
  const statements = filenames.map((filename) =>
    db.prepare(MARK_APPLIED_SQL).bind(filename, appliedAt)
  );
  await db.batch(statements);
}

/** 批处理失败后等待并发 isolate 提交的次数：3 次，每次 50–150ms（含抖动）。 */
const FALLBACK_RECHECK_ATTEMPTS = 3;
const FALLBACK_RECHECK_MIN_DELAY_MS = 50;
const FALLBACK_RECHECK_JITTER_MS = 100;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 批处理失败后等待并发 isolate 的原子批提交完成。
 *
 * 只重读一次是不够的：赢家的事务可能还在跑，输家此时逐条重放语句会与赢家的
 * 事务交错（008 会重建 notifications，交错执行会留下半套表）。所以先退避重读
 * 若干次，确认迁移仍未应用才退回逐条执行。
 */
async function waitForConcurrentApply(
  db: D1DatabaseLike,
  filename: string
): Promise<boolean> {
  for (let attempt = 0; attempt < FALLBACK_RECHECK_ATTEMPTS; attempt += 1) {
    await delay(
      FALLBACK_RECHECK_MIN_DELAY_MS +
        Math.random() * FALLBACK_RECHECK_JITTER_MS
    );
    const rechecked = await readAppliedMigrations(db);
    if (rechecked.has(filename)) {
      return true;
    }
  }
  return false;
}

/**
 * 幂等地把 `migrations` 应用到 D1 绑定，返回本次真正执行的迁移文件名。
 *
 * - 全新库：从 001 开始执行。
 * - 旧库（无 `schema_migrations`，但已有 `favorites.is_invalid`）：全部标记为已应用，不执行 SQL。
 * - 旧库（无 `schema_migrations`，但 001–007 的产物齐全）：001–007 标记为已应用，从 008 开始执行。
 *
 * 每个迁移优先走一次 `batch`（语句 + 迁移记录），失败后退避重读已应用集合，
 * 仍未被并发 isolate 应用才退回逐条执行，以容忍旧库的良性错误。
 */
export async function ensureD1Schema(
  db: D1DatabaseLike,
  migrations: readonly D1Migration[]
): Promise<{ applied: string[] }> {
  const ordered = migrations
    .slice()
    .sort((left, right) => compareFilenames(left.filename, right.filename));

  await db.prepare(SCHEMA_MIGRATIONS_TABLE_SQL).run();

  let applied = await readAppliedMigrations(db);

  if (applied.size === 0) {
    const filenames = ordered.map((migration) => migration.filename);

    if (await legacyHasLatestColumn(db)) {
      // 旧库已跑完全部迁移：只补记录，绝不重跑 SQL（008 会重建 notifications）。
      await markMigrationsApplied(db, filenames);
      return { applied: [] };
    }

    if (await legacyHasFullBaselineArtifacts(db)) {
      await markMigrationsApplied(
        db,
        filenames.filter((filename) => filename < MIGRATION_BASELINE_CUTOFF)
      );
    }

    // 探针期间并发 isolate 可能已经写下部分记录（例如刚建完 001）。重新读一次，
    // 既避免把它的迁移再执行一遍，也让后续循环基于最新快照。
    applied = await readAppliedMigrations(db);
  }

  const appliedNow: string[] = [];

  for (const migration of ordered) {
    if (applied.has(migration.filename)) {
      continue;
    }

    const statements = splitSqlStatements(migration.sql);
    const batchStatements = statements.map((statement) =>
      db.prepare(statement)
    );
    batchStatements.push(
      db.prepare(MARK_APPLIED_SQL).bind(migration.filename, Date.now())
    );

    try {
      await db.batch(batchStatements);
      applied.add(migration.filename);
      appliedNow.push(migration.filename);
      continue;
    } catch {
      // 可能是并发 isolate 抢先应用，也可能是旧库的良性错误；下面逐条重试并核对。
    }

    const rechecked = await readAppliedMigrations(db);
    if (rechecked.has(migration.filename)) {
      applied.add(migration.filename);
      continue;
    }

    // 赢家的原子批可能还没提交：先退避重读，别和它的事务交错执行。
    if (await waitForConcurrentApply(db, migration.filename)) {
      applied.add(migration.filename);
      continue;
    }

    try {
      for (const statement of statements) {
        try {
          await db.prepare(statement).run();
        } catch (error) {
          if (isIgnorableMigrationError(error)) {
            continue;
          }
          throw error;
        }
      }
      await db
        .prepare(MARK_APPLIED_SQL)
        .bind(migration.filename, Date.now())
        .run();
    } catch (error) {
      throw new Error(
        `D1 migration ${migration.filename} failed: ${errorMessage(error)}`
      );
    }

    applied.add(migration.filename);
    appliedNow.push(migration.filename);
  }

  return { applied: appliedNow };
}
