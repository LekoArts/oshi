import { AsyncLocalStorage } from 'node:async_hooks';
import { extname, resolve } from 'node:path';
import { createClient, type Client, type Transaction, type TransactionMode } from '@libsql/client';

/** The scheduler's tables; `RateScheduler` also creates them so it can run against a bare database in tests. */
export const SCHEDULER_DDL = [
  'CREATE TABLE IF NOT EXISTS rate_slots (key TEXT PRIMARY KEY, last_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS call_locks (key TEXT PRIMARY KEY, holder TEXT NOT NULL, until INTEGER NOT NULL)',
  // A spent daily allowance (429 user_limit_exceeded / app_limit_exceeded), remembered until it resets.
  'CREATE TABLE IF NOT EXISTS quota_blocks (key TEXT PRIMARY KEY, code TEXT NOT NULL, until INTEGER NOT NULL)',
];

/** The whole application schema (Mastra's own tables are managed by LibSQLStore). Times are epoch milliseconds. */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS oauth_clients (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('dcr','cimd')),
    redirect_uris TEXT NOT NULL,
    client_name TEXT,
    cimd_url TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_requests (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    client_state TEXT,
    code_challenge TEXT NOT NULL,
    resource TEXT NOT NULL,
    scope TEXT NOT NULL,
    csrf_hash TEXT NOT NULL,
    browser_hash TEXT NOT NULL,
    upstream_state_hash TEXT NOT NULL UNIQUE,
    simkl_verifier_enc TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','consented','completed','denied')),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_codes (
    hash TEXT PRIMARY KEY,
    auth_request_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    resource TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    used_at INTEGER,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS grants (
    id TEXT PRIMARY KEY,
    simkl_user_id INTEGER NOT NULL,
    client_id TEXT NOT NULL,
    resource TEXT NOT NULL,
    scope TEXT NOT NULL,
    simkl_access_enc TEXT NOT NULL,
    simkl_refresh_enc TEXT NOT NULL,
    simkl_scope TEXT NOT NULL,
    simkl_expires_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','dead','revoked')),
    refreshing_until INTEGER NOT NULL DEFAULT 0,
    refresh_holder TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS access_tokens (
    hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    resource TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0
  )`,
  'CREATE INDEX IF NOT EXISTS access_tokens_grant ON access_tokens(grant_id)',
  `CREATE TABLE IF NOT EXISTS refresh_tokens (
    hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    resource TEXT NOT NULL,
    rotated_at INTEGER,
    replaced_by TEXT,
    expires_at INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0
  )`,
  'CREATE INDEX IF NOT EXISTS refresh_tokens_grant ON refresh_tokens(grant_id)',
  `CREATE TABLE IF NOT EXISTS write_approvals (
    id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','consumed','declined','superseded')),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS one_pending_per_grant ON write_approvals(grant_id) WHERE status='pending'",
  ...SCHEDULER_DDL,
  `CREATE TABLE IF NOT EXISTS list_cache (
    user_id INTEGER NOT NULL, list_id INTEGER NOT NULL, query TEXT NOT NULL, owner TEXT UNIQUE, revision TEXT UNIQUE,
    expires INTEGER NOT NULL, body TEXT, PRIMARY KEY(user_id,list_id,query)
  )`,
  'CREATE INDEX IF NOT EXISTS list_expiry ON list_cache(expires)',
  `CREATE TABLE IF NOT EXISTS library_items (
    simkl_user_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    simkl_id INTEGER NOT NULL,
    status TEXT,
    data_json TEXT NOT NULL,
    user_rating INTEGER,
    PRIMARY KEY (simkl_user_id, type, simkl_id)
  )`,
  `CREATE TABLE IF NOT EXISTS library_sync (
    simkl_user_id INTEGER PRIMARY KEY,
    activities_json TEXT,
    synced_at INTEGER,
    lease_holder TEXT,
    lease_until INTEGER,
    version INTEGER NOT NULL DEFAULT 0,
    dirty_gen INTEGER NOT NULL DEFAULT 0,
    episode_dates INTEGER NOT NULL DEFAULT 0,
    clean_gen INTEGER NOT NULL DEFAULT 0
  )`,
  // When the user last used a tool (throttled to one write a minute); sets the event refresh cadence.
  'CREATE TABLE IF NOT EXISTS user_activity (simkl_user_id INTEGER PRIMARY KEY, last_tool_at INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS event_occurrences (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    simkl_user_id INTEGER NOT NULL,
    event_name TEXT NOT NULL,
    event_id TEXT NOT NULL UNIQUE,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS event_occurrences_user ON event_occurrences(simkl_user_id, event_name, seq)',
  `CREATE TABLE IF NOT EXISTS event_watermarks (
    simkl_user_id INTEGER NOT NULL,
    source TEXT NOT NULL,
    value TEXT,
    checked_at INTEGER NOT NULL DEFAULT 0,
    claimed_until INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (simkl_user_id, source)
  )`,
  `CREATE TABLE IF NOT EXISTS event_retention (
    simkl_user_id INTEGER NOT NULL,
    event_name TEXT NOT NULL,
    deleted_through_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (simkl_user_id, event_name)
  )`,
];

const isBusy = (err: unknown) => /SQLITE_BUSY|database is locked/i.test(String((err as { code?: string })?.code ?? '') + String((err as Error)?.message ?? ''));
const busyPause = () => new Promise(r => setTimeout(r, 5 + Math.random() * 20));

/**
 * Serializes this process's use of one local database file. `@libsql/client` 0.18 leaves a statement that failed with
 * SQLITE_BUSY un-reset on its pooled connection, which makes every later COMMIT on that connection fail with
 * "cannot commit transaction - SQL statements in progress" (reproduced: a BEGIN IMMEDIATE that hits the lock poisons
 * the connection). So local clients never let two of their calls contend for the lock: a call waits for the gate, and
 * an interactive transaction holds it until it settles. Remote (Turso) clients are not gated.
 */
const fileGates = new Map<string, { tail: Promise<void> }>();
/** Set while `writeTransaction` runs its callback; a client call from there would wait on its own gate, so it is refused. */
const insideGate = new AsyncLocalStorage<string>();
const GATE_KEY = Symbol('oshi.gateKey');

function localFileKey(url: string): string | undefined {
  if (!url.startsWith('file:') || url.includes(':memory:')) return undefined;
  const path = url.slice(5).split('?')[0];
  return path ? resolve(path.replace(/^\/\/(?=\/)/, '')) : undefined;
}

function acquireGate(key: string): Promise<() => void> {
  const gate = fileGates.get(key) ?? { tail: Promise.resolve() };
  fileGates.set(key, gate);
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  const ready = gate.tail.then(() => release);
  gate.tail = gate.tail.then(() => held);
  return ready;
}

/** Mastra's own store: the configured database, or a local file. An empty variable counts as unset. */
export function storeDatabaseUrl(configured: string | undefined): string {
  // Spelled `process.env.TURSO_DATABASE_URL || literal` so Mastra's deploy preflight sees the local default is guarded
  // by the managed Turso variable. Callers pass that same variable, so this only adds a second read of it.
  return configured || process.env.TURSO_DATABASE_URL || 'file:./mastra.db';
}

/**
 * The app tables' database. On Turso it is the same database as Mastra's store. For a local file it is a sibling file
 * (`mastra.db` → `mastra.oshi.db`), because LibSQLStore opens its own ungated clients and their lock contention
 * could poison this process's pooled connections (see the gate above).
 */
export function appDatabaseUrl(configured: string | undefined): string {
  const url = storeDatabaseUrl(configured);
  if (!localFileKey(url)) return url;
  const [path, query] = [url.slice(5).split('?')[0]!, url.includes('?') ? url.slice(url.indexOf('?')) : ''];
  const ext = extname(path);
  return `file:${path.slice(0, path.length - ext.length)}.oshi${ext}${query}`;
}

/**
 * Opens the app database. `execute` and `batch` are retried while another connection holds the write lock
 * (SQLITE_BUSY means the statement did not run, and a batch is its own transaction), e.g. a client in another process.
 * Local file clients also pass through the in-process gate above.
 */
export function openDb(url = appDatabaseUrl(process.env.TURSO_DATABASE_URL), authToken = process.env.TURSO_AUTH_TOKEN || undefined): Client {
  const client = createClient({ url, authToken });
  const key = localFileKey(url);
  const refuseNested = () => {
    if (key && insideGate.getStore() === key) throw new Error('database client used inside writeTransaction; use the transaction instead');
  };
  const gated = async <R>(run: () => Promise<R>): Promise<R> => {
    refuseNested();
    if (!key) return run();
    const release = await acquireGate(key);
    try {
      return await run();
    } finally {
      release();
    }
  };
  const retry = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    for (let i = 1; ; i++) {
      try {
        return await gated(() => f(...a));
      } catch (err) {
        if (!isBusy(err) || i >= 200) throw err;
        await busyPause();
      }
    }
  };
  const execute = retry(client.execute.bind(client) as (...a: unknown[]) => Promise<unknown>);
  const batch = retry(client.batch.bind(client) as (...a: unknown[]) => Promise<unknown>);
  const transaction = async (mode?: TransactionMode): Promise<Transaction> => {
    refuseNested();
    if (!key) return client.transaction(mode);
    const release = await acquireGate(key);
    let tx: Transaction;
    try {
      tx = await client.transaction(mode);
    } catch (err) {
      release();
      throw err;
    }
    let released = false;
    const done = () => {
      if (!released) {
        released = true;
        release();
      }
    };
    return new Proxy(tx, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        if (prop === 'commit' || prop === 'rollback') return async (...a: unknown[]) => {
          try {
            return await (v as (...x: unknown[]) => Promise<unknown>).apply(target, a);
          } finally {
            done();
          }
        };
        if (prop === 'close') return (...a: unknown[]) => {
          try {
            return (v as (...x: unknown[]) => unknown).apply(target, a);
          } finally {
            done();
          }
        };
        return v.bind(target);
      },
    });
  };
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'execute') return execute;
      if (prop === 'batch') return batch;
      if (prop === 'transaction') return transaction;
      if (prop === GATE_KEY) return key;
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/**
 * Runs `fn` in an interactive write transaction, retrying the whole transaction while another connection holds the
 * write lock (SQLITE_BUSY). `fn` must only have effects through `tx`, so a retry is safe. Commit is `fn`'s job;
 * anything not committed is rolled back.
 */
export async function writeTransaction<T>(db: Client, fn: (tx: Transaction) => Promise<T>, attempts = 100): Promise<T> {
  for (let i = 1; ; i++) {
    const tx = await db.transaction('write').catch(err => {
      if (isBusy(err) && i < attempts) return null;
      throw err;
    });
    if (tx) {
      try {
        const key = (db as Client & { [GATE_KEY]?: string })[GATE_KEY];
        return await (key ? insideGate.run(key, () => fn(tx)) : fn(tx));
      } catch (err) {
        if (!isBusy(err) || i >= attempts) throw err;
      } finally {
        tx.close();
      }
    }
    await busyPause();
  }
}

export async function migrate(db: Client): Promise<void> {
  await db.batch(SCHEMA, 'write');
  // Columns added after a table first shipped; CREATE TABLE IF NOT EXISTS does not add them to existing tables.
  const addColumn = async (table: string, column: string, ddl: string) => {
    const cols = (await db.execute(`PRAGMA table_info(${table})`)).rows.map(r => String(r.name));
    if (cols.includes(column)) return;
    await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`).catch(err => {
      if (!/duplicate column/i.test(String((err as Error)?.message))) throw err;
    });
  };
  await addColumn('grants', 'refresh_holder', 'TEXT');
  await addColumn('library_sync', 'dirty_gen', 'INTEGER NOT NULL DEFAULT 0');
  await addColumn('library_sync', 'episode_dates', 'INTEGER NOT NULL DEFAULT 0');
  await addColumn('library_sync', 'clean_gen', 'INTEGER NOT NULL DEFAULT 0');
}

/** Lazily migrates once per client. */
export function migrator(db: Client): () => Promise<void> {
  let ready: Promise<void> | undefined;
  return () => (ready ??= migrate(db).catch(err => {
    ready = undefined;
    throw err;
  }));
}
