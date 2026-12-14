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
const TABLE_EXISTS_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?";

/**
 * 旧库基线切点：文件名小于该值的迁移视为已在旧 Actions 部署里跑过。
 * 与 `scripts/init-sqlite.js` 的 `MIGRATION_BASELINE_CUTOFF` 一致。
 */
const MIGRATION_BASELINE_CUTOFF = '008_web_push_notifications.sql';

/** `favorites.is_invalid` 由 016 引入，查询成功说明旧库已跑完全部迁移。 */
const LEGACY_LATEST_COLUMN_PROBE_SQL =
  'SELECT is_invalid FROM favorites LIMIT 1';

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

async function tableExists(
  db: D1DatabaseLike,
  tableName: string
): Promise<boolean> {
  const row = await db
    .prepare(TABLE_EXISTS_SQL)
    .bind(tableName)
    .first<{ name: string }>();
  return row !== null && row !== undefined;
}

async function legacyHasLatestColumn(db: D1DatabaseLike): Promise<boolean> {
  try {
    await db.prepare(LEGACY_LATEST_COLUMN_PROBE_SQL).first();
    return true;
  } catch {
    return false;
  }
}

async function legacyHasCoreTables(db: D1DatabaseLike): Promise<boolean> {
  if (!(await tableExists(db, 'users'))) {
    return false;
  }
  return tableExists(db, 'play_records');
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

/**
 * 幂等地把 `migrations` 应用到 D1 绑定，返回本次真正执行的迁移文件名。
 *
 * - 全新库：从 001 开始执行。
 * - 旧库（无 `schema_migrations`，但已有 `favorites.is_invalid`）：全部标记为已应用，不执行 SQL。
 * - 旧库（无 `schema_migrations`，只有核心表）：001–007 标记为已应用，从 008 开始执行。
 *
 * 每个迁移优先走一次 `batch`（语句 + 迁移记录），失败后重新核对已应用集合并退回逐条执行，
 * 以容忍并发 isolate 与旧库的良性错误。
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

    if (await legacyHasCoreTables(db)) {
      await markMigrationsApplied(
        db,
        filenames.filter((filename) => filename < MIGRATION_BASELINE_CUTOFF)
      );
      applied = await readAppliedMigrations(db);
    }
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
