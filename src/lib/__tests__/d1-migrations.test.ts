import fs from 'node:fs';
import path from 'node:path';

import {
  D1DatabaseLike,
  D1Migration,
  D1StatementLike,
  ensureD1Schema,
  LEGACY_BASELINE_COLUMNS,
  LEGACY_BASELINE_TABLES,
  splitSqlStatements,
} from '@/lib/d1-migrations';

// The runner must not depend on a SQL parser, so the splitter is covered directly.
test('splits statements and drops comment-only lines', () => {
  const sql = `-- header\nCREATE TABLE a (id INTEGER);\n\nCREATE INDEX b ON a(id);\n`;
  expect(splitSqlStatements(sql)).toEqual([
    'CREATE TABLE a (id INTEGER)',
    'CREATE INDEX b ON a(id)',
  ]);
});

const MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');
const SCHEMA_MIGRATIONS_INSERT =
  'INSERT OR IGNORE INTO schema_migrations (filename, applied_at) VALUES (?, ?)';

/** Reads the real migrations so the baseline tests exercise the shipped filenames. */
function loadRepoMigrations(): D1Migration[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((filename) => ({
      filename,
      sql: fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8'),
    }));
}

interface FakeD1Options {
  /** Tables the legacy database already has. */
  tables?: string[];
  /** `schema_migrations` rows the legacy database already has. */
  applied?: string[];
  /** `favorites.is_invalid` exists (legacy database that already ran 016). */
  favoriteHasIsInvalid?: boolean;
  /** Pre-existing columns, formatted as `table.column`. */
  columns?: string[];
  /** Throw for matching statements, mimicking SQLite errors. */
  failStatement?: (sql: string) => Error | undefined;
  /** Runs at the start of `batch`, before anything is written. */
  beforeBatch?: (statements: FakeStatement[]) => void;
  /**
   * Runs after an applied-set query built its results, so a test can simulate a
   * racing isolate whose commit only becomes visible on the next read.
   */
  afterAppliedRead?: (readIndex: number, db: FakeD1Database) => void;
}

class FakeStatement implements D1StatementLike {
  constructor(
    private readonly db: FakeD1Database,
    readonly sql: string,
    readonly values: unknown[] = []
  ) {}

  bind(...values: unknown[]): D1StatementLike {
    return new FakeStatement(this.db, this.sql, values);
  }

  first<T = Record<string, unknown>>(): Promise<T | null> {
    return this.db.first<T>(this);
  }

  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }> {
    return this.db.all<T>(this);
  }

  run(): Promise<unknown> {
    return this.db.run(this);
  }
}

/**
 * In-memory D1 stand-in. `batch` is all-or-nothing, like D1's implicit transaction, so a
 * failed batch leaves no partial schema or migration record behind.
 */
class FakeD1Database implements D1DatabaseLike {
  readonly applied: Set<string>;
  readonly tables: Set<string>;
  readonly columns: Set<string>;
  readonly executed: string[] = [];
  readonly batches: string[][] = [];
  readonly favoriteHasIsInvalid: boolean;
  readonly failStatement?: (sql: string) => Error | undefined;
  beforeBatch?: (statements: FakeStatement[]) => void;
  afterAppliedRead?: (readIndex: number, db: FakeD1Database) => void;
  appliedReads = 0;

  constructor(options: FakeD1Options = {}) {
    this.applied = new Set(options.applied ?? []);
    this.tables = new Set(options.tables ?? []);
    this.columns = new Set(options.columns ?? []);
    this.favoriteHasIsInvalid = options.favoriteHasIsInvalid ?? false;
    this.failStatement = options.failStatement;
    this.beforeBatch = options.beforeBatch;
    this.afterAppliedRead = options.afterAppliedRead;
  }

  /** Statements that are not `schema_migrations` bookkeeping. */
  get migrationStatements(): string[] {
    return this.executed.filter((sql) => !/schema_migrations/i.test(sql));
  }

  prepare(sql: string): D1StatementLike {
    return new FakeStatement(this, sql);
  }

  async batch(statements: D1StatementLike[]): Promise<unknown> {
    const batch = statements as FakeStatement[];
    this.beforeBatch?.(batch);

    const appliedSnapshot = new Set(this.applied);
    const tablesSnapshot = new Set(this.tables);
    const columnsSnapshot = new Set(this.columns);
    const executedSnapshot = this.executed.length;

    try {
      for (const statement of batch) {
        this.apply(statement);
      }
    } catch (error) {
      this.applied.clear();
      appliedSnapshot.forEach((value) => this.applied.add(value));
      this.tables.clear();
      tablesSnapshot.forEach((value) => this.tables.add(value));
      this.columns.clear();
      columnsSnapshot.forEach((value) => this.columns.add(value));
      this.executed.length = executedSnapshot;
      throw error;
    }

    this.batches.push(batch.map((statement) => statement.sql));
    return { success: true };
  }

  async first<T = Record<string, unknown>>(
    statement: FakeStatement
  ): Promise<T | null> {
    const sql = statement.sql.trim();

    if (/^SELECT is_invalid FROM favorites/i.test(sql)) {
      if (!this.tables.has('favorites')) {
        throw new Error('no such table: favorites');
      }
      if (!this.favoriteHasIsInvalid) {
        throw new Error('no such column: is_invalid');
      }
      // The real probe succeeds on an empty table too; the row contents never matter.
      return null;
    }

    // The legacy-baseline probe: table count from `sqlite_master`, column counts
    // from `pragma_table_info`. Parse the table list so a drift in the production
    // SQL (e.g. a forgotten table) shows up here.
    if (/pragma_table_info/i.test(sql)) {
      const tableList = /name IN \(([^)]*)\)/i.exec(sql)?.[1] ?? '';
      const names = Array.from(tableList.matchAll(/'([^']+)'/g)).map(
        (match) => match[1]
      );
      const columnCounts = Object.fromEntries(
        LEGACY_BASELINE_COLUMNS.map(({ table, column }) => [
          `${table}_${column}`,
          this.columns.has(`${table}.${column}`) ? 1 : 0,
        ])
      );
      return {
        table_count: names.filter((name) => this.tables.has(name)).length,
        ...columnCounts,
      } as T;
    }

    if (/FROM sqlite_master/i.test(sql)) {
      const name = String(statement.values[0] ?? '');
      return (this.tables.has(name) ? { name } : null) as T | null;
    }

    throw new Error(`Unexpected fake D1 query: ${sql}`);
  }

  async all<T = Record<string, unknown>>(
    statement: FakeStatement
  ): Promise<{ results?: T[] }> {
    const sql = statement.sql.trim();

    if (/^SELECT filename FROM schema_migrations/i.test(sql)) {
      const results = Array.from(this.applied).map((filename) => ({
        filename,
      }));
      this.appliedReads += 1;
      // The snapshot above is already fixed, so a mutation here is only visible
      // to the next read — exactly how a racing isolate's late commit behaves.
      this.afterAppliedRead?.(this.appliedReads, this);
      return { results: results as unknown as T[] };
    }

    throw new Error(`Unexpected fake D1 query: ${sql}`);
  }

  async run(statement: D1StatementLike): Promise<unknown> {
    return this.apply(statement as FakeStatement);
  }

  private apply(statement: FakeStatement): unknown {
    const sql = statement.sql.trim();

    const failure = this.failStatement?.(sql);
    if (failure) {
      throw failure;
    }

    if (/^INSERT (?:OR IGNORE )?INTO schema_migrations/i.test(sql)) {
      const filename = String(statement.values[0]);
      if (this.applied.has(filename) && !/OR IGNORE/i.test(sql)) {
        throw new Error('UNIQUE constraint failed: schema_migrations.filename');
      }
      this.applied.add(filename);
      this.executed.push(sql);
      return { success: true };
    }

    const createTable = /^CREATE TABLE (?:IF NOT EXISTS )?(\w+)/i.exec(sql);
    if (createTable) {
      this.tables.add(createTable[1]);
      this.executed.push(sql);
      return { success: true };
    }

    const addColumn = /^ALTER TABLE (\w+) ADD COLUMN (\w+)/i.exec(sql);
    if (addColumn) {
      const key = `${addColumn[1]}.${addColumn[2]}`.toLowerCase();
      if (this.columns.has(key)) {
        // The statement was attempted; SQLite just refused it.
        this.executed.push(sql);
        throw new Error(`duplicate column name: ${addColumn[2]}`);
      }
      this.columns.add(key);
      this.executed.push(sql);
      return { success: true };
    }

    this.executed.push(sql);
    return { success: true };
  }
}

test('applies pending migrations in filename order and records them', async () => {
  const db = new FakeD1Database();
  const migrations: D1Migration[] = [
    { filename: '002_second.sql', sql: 'CREATE TABLE b (id INTEGER);' },
    { filename: '001_first.sql', sql: 'CREATE TABLE a (id INTEGER);' },
  ];

  const result = await ensureD1Schema(db, migrations);

  expect(result.applied).toEqual(['001_first.sql', '002_second.sql']);
  expect(db.migrationStatements).toEqual([
    'CREATE TABLE a (id INTEGER)',
    'CREATE TABLE b (id INTEGER)',
  ]);
  expect(Array.from(db.applied).sort()).toEqual([
    '001_first.sql',
    '002_second.sql',
  ]);
  // Each migration is one batch: its statements plus the bookkeeping insert.
  expect(db.batches).toEqual([
    ['CREATE TABLE a (id INTEGER)', SCHEMA_MIGRATIONS_INSERT],
    ['CREATE TABLE b (id INTEGER)', SCHEMA_MIGRATIONS_INSERT],
  ]);
});

test('does not re-run applied migrations', async () => {
  const db = new FakeD1Database();
  const migrations: D1Migration[] = [
    { filename: '001_first.sql', sql: 'CREATE TABLE a (id INTEGER);' },
  ];

  await ensureD1Schema(db, migrations);
  const batchCount = db.batches.length;
  const migrationStatementCount = db.migrationStatements.length;

  const second = await ensureD1Schema(db, migrations);

  expect(second.applied).toEqual([]);
  expect(db.batches.length).toBe(batchCount);
  expect(db.migrationStatements.length).toBe(migrationStatementCount);
});

test('seeds all migrations when the legacy database already has favorites.is_invalid', async () => {
  const migrations = loadRepoMigrations();
  expect(migrations).toHaveLength(16);

  const db = new FakeD1Database({
    tables: ['users', 'favorites', 'play_records'],
    favoriteHasIsInvalid: true,
  });

  const result = await ensureD1Schema(db, migrations);

  expect(result.applied).toEqual([]);
  expect(db.migrationStatements).toEqual([]);
  expect(db.applied.size).toBe(16);
  expect(
    migrations.every((migration) => db.applied.has(migration.filename))
  ).toBe(true);
});

/** Tables a migration creates, so tests can replay exactly what a racing isolate wrote. */
function tablesCreatedBy(sql: string): string[] {
  return Array.from(
    sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/gi),
    (match) => match[1]
  );
}

test('seeds 001-007 only when the legacy database already has every 001-007 artifact', async () => {
  const migrations = loadRepoMigrations();
  const db = new FakeD1Database({
    tables: [...LEGACY_BASELINE_TABLES],
    columns: LEGACY_BASELINE_COLUMNS.map(
      ({ table, column }) => `${table}.${column}`
    ),
  });

  const result = await ensureD1Schema(db, migrations);

  // 001-007 are assumed applied, 008 onwards actually runs (008 rebuilds notifications).
  expect(result.applied).toEqual(
    migrations
      .filter(
        (migration) => migration.filename >= '008_web_push_notifications.sql'
      )
      .map((migration) => migration.filename)
  );
  expect(db.applied.size).toBe(16);
  expect(db.applied.has('001_initial_schema.sql')).toBe(true);
  expect(db.applied.has('008_web_push_notifications.sql')).toBe(true);
  expect(
    db.migrationStatements.some((sql) =>
      /CREATE TABLE IF NOT EXISTS (users|music_v2_history|manga_shelf|book_shelf)/i.test(
        sql
      )
    )
  ).toBe(false);
  expect(
    db.migrationStatements.some((sql) => /ADD COLUMN new_episodes/i.test(sql))
  ).toBe(false);
  expect(db.migrationStatements[0]).toContain(
    'CREATE TABLE IF NOT EXISTS notification_push_subscriptions'
  );
});

test('does not seed the baseline when a racing isolate already applied only 001', async () => {
  const migrations = loadRepoMigrations();
  const initial = migrations[0];
  expect(initial.filename).toBe('001_initial_schema.sql');
  const initialTables = tablesCreatedBy(initial.sql);
  // The premise: 001 is only a subset of the 001-007 artifact set.
  expect(initialTables.length).toBeGreaterThan(0);
  expect(initialTables.length).toBeLessThan(LEGACY_BASELINE_TABLES.length);

  const db = new FakeD1Database();
  db.afterAppliedRead = (readIndex) => {
    if (readIndex !== 1) return;
    // Another isolate committed 001 after our first read snapshotted an empty set.
    db.applied.add(initial.filename);
    initialTables.forEach((table) => db.tables.add(table));
  };

  const result = await ensureD1Schema(db, migrations);

  // 001 is the only record we did not write, so the baseline seed never ran.
  expect(result.applied).not.toContain(initial.filename);
  expect(result.applied).toEqual(
    expect.arrayContaining([
      '002_add_music_play_records.sql',
      '003_add_new_episodes_to_play_records.sql',
      '004_add_tvbox_subscribe_token.sql',
      '005_music_v2.sql',
      '006_manga.sql',
      '007_books.sql',
    ])
  );

  const executed = db.migrationStatements.join('\n');
  expect(executed).toContain('ALTER TABLE play_records ADD COLUMN new_episodes');
  expect(executed).toContain('ALTER TABLE users ADD COLUMN tvbox_subscribe_token');
  expect(executed).toContain('CREATE TABLE IF NOT EXISTS music_v2_history');
  expect(executed).toContain('CREATE TABLE IF NOT EXISTS manga_shelf');
  expect(executed).toContain('CREATE TABLE IF NOT EXISTS book_shelf');
  expect(db.applied.size).toBe(16);
});

test('does not seed a brand-new database', async () => {
  const db = new FakeD1Database();
  const migrations: D1Migration[] = [
    { filename: '001_first.sql', sql: 'CREATE TABLE a (id INTEGER);' },
    { filename: '002_second.sql', sql: 'CREATE TABLE b (id INTEGER);' },
  ];

  const result = await ensureD1Schema(db, migrations);

  expect(result.applied).toEqual(['001_first.sql', '002_second.sql']);
  expect(db.migrationStatements).toEqual([
    'CREATE TABLE a (id INTEGER)',
    'CREATE TABLE b (id INTEGER)',
  ]);
});

test('treats duplicate column as applied and continues remaining statements', async () => {
  const db = new FakeD1Database({ columns: ['users.email'] });
  const migrations: D1Migration[] = [
    {
      filename: '017_add_email.sql',
      sql: [
        'ALTER TABLE users ADD COLUMN email TEXT;',
        'CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);',
      ].join('\n'),
    },
  ];

  const result = await ensureD1Schema(db, migrations);

  expect(result.applied).toEqual(['017_add_email.sql']);
  expect(db.migrationStatements).toEqual([
    'ALTER TABLE users ADD COLUMN email TEXT',
    'CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)',
  ]);
  expect(db.applied.has('017_add_email.sql')).toBe(true);
  // The batch failed, so the runner had to retry statement by statement.
  expect(db.batches).toEqual([]);
});

test('swallows a concurrent unique insert and rechecks applied set', async () => {
  const db = new FakeD1Database();
  const migrations: D1Migration[] = [
    { filename: '001_first.sql', sql: 'CREATE TABLE a (id INTEGER);' },
  ];

  // Another isolate wins the race: it records the file while our batch is in flight.
  db.beforeBatch = (statements) => {
    const insert = statements[statements.length - 1];
    db.applied.add(String(insert.values[0]));
    throw new Error('UNIQUE constraint failed: schema_migrations.filename');
  };

  await expect(ensureD1Schema(db, migrations)).resolves.toEqual({
    applied: [],
  });
  expect(db.migrationStatements).toEqual([]);
  expect(db.batches).toEqual([]);
});

test('waits out a concurrent atomic batch instead of replaying statements', async () => {
  const db = new FakeD1Database();
  const migration: D1Migration = {
    filename: '008_web_push_notifications.sql',
    sql: 'CREATE TABLE IF NOT EXISTS rebuilt (id INTEGER);',
  };

  // Our batch loses: the winning isolate has not committed yet.
  db.beforeBatch = () => {
    throw new Error('D1_ERROR: database is locked');
  };
  // The winner's commit only becomes visible during the backoff.
  db.afterAppliedRead = (readIndex) => {
    if (readIndex === 3) {
      db.applied.add(migration.filename);
    }
  };

  await expect(ensureD1Schema(db, [migration])).resolves.toEqual({
    applied: [],
  });
  expect(db.migrationStatements).toEqual([]);
  expect(db.applied.has(migration.filename)).toBe(true);
  expect(db.appliedReads).toBeGreaterThanOrEqual(3);
});

test('rethrows unexpected errors with the migration filename', async () => {
  const db = new FakeD1Database({
    failStatement: (sql) =>
      /CREATE TABLE broken/i.test(sql)
        ? new Error('syntax error near "broken"')
        : undefined,
  });
  const migrations: D1Migration[] = [
    { filename: '017_broken.sql', sql: 'CREATE TABLE broken (id INTEGER);' },
  ];

  await expect(ensureD1Schema(db, migrations)).rejects.toThrow(
    'D1 migration 017_broken.sql failed: syntax error near "broken"'
  );
});
