// The plugin's own record store: one SQLite database, one row per record.
//
// Business state used to sit in one JSON document the host's JSON backend
// rewrote in full on every write. That file grew to megabytes, so a single
// record update copied the whole thing. Here each record is its own row in
// `<root>/superagent.db`, and a write touches one row.
//
// Reads stay synchronous: the plugin's modules call `repo.tickets.get(…)` and
// expect an answer, so the database is mirrored into memory once at open and
// every write updates the database first and the mirror second. A write the
// database refuses therefore never shadows it in the mirror either.
//
// The store owns the medium, so its layout is stamped in `PRAGMA user_version`
// and checked on open: a database written by another layout is refused instead
// of being read as if it had today's shape. A stored document that no longer
// matches the schema refuses the open too — a corrupted record would otherwise
// reach the modules as a typed value it is not.
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { recordSchema } from './schema.ts'
import type { StorageRecords, TableName } from './schema.ts'
import type { RecordStore, StorageTable } from './repo.ts'

/**
 * The physical layout of the database file. Bump it when a table's rows change
 * shape in a way an older store must not read; a mismatch refuses the open
 * rather than migrating, because this plugin keeps no compatibility path.
 */
export const LAYOUT_VERSION = 1

/** What `openDatabase` accepts. */
export interface OpenDatabaseOptions {
  /** Absolute path of the SQLite database file. Its directory is created. */
  path: string
}

/** The open store: the domain the repo reads plus the medium's lifetime. */
export interface Database extends RecordStore {
  /** Close the database and refuse every later read and write. */
  close(): Promise<void>
}

/** The failure every read and write after `close()` reports. */
function closedError(name: string): Error & { code: 'closed' } {
  const error = new Error(`the record store is closed: cannot use the ${name} table`) as Error & { code: 'closed' }
  error.code = 'closed'
  return error
}

/** The statements one table needs: replace a row and drop a row. */
interface TableStatements {
  upsert: ReturnType<DatabaseSync['prepare']>
  remove: ReturnType<DatabaseSync['prepare']>
}

/** One table: the memory mirror for synchronous reads plus its two statements. */
function createTable(
  name: TableName,
  records: Map<string, unknown>,
  statements: TableStatements,
  assertOpen: (name: string) => void,
): StorageTable<string, unknown> {
  return {
    get(key) {
      assertOpen(name)
      return records.get(key)
    },
    // A snapshot pair iterator, so a write during iteration cannot disturb it.
    entries() {
      assertOpen(name)
      return [...records.entries()][Symbol.iterator]()
    },
    keys() {
      assertOpen(name)
      return [...records.keys()][Symbol.iterator]()
    },
    get size() {
      assertOpen(name)
      return records.size
    },
    // Validate, persist, then publish to the mirror: a record the domain would
    // refuse never reaches either side.
    async put(key, value) {
      assertOpen(name)
      const record = recordSchema.tables[name].valueSchema.parse(value)
      statements.upsert.run(key, JSON.stringify(record))
      records.set(key, record)
    },
    async delete(key) {
      assertOpen(name)
      // Database first, mirror second, like `put`: a delete the database refuses
      // must leave the record visible instead of vanishing from memory while
      // the row stays on disk.
      const existed = records.has(key)
      if (existed) statements.remove.run(key)
      records.delete(key)
      return existed
    },
  }
}

/** Read every row of one table into a validated mirror. */
function loadTable(db: DatabaseSync, name: TableName): Map<string, unknown> {
  const schema = recordSchema.tables[name].valueSchema
  const records = new Map<string, unknown>()
  for (const row of db.prepare(`SELECT key, value FROM "${name}"`).all() as { key: string, value: string }[]) {
    let parsed: unknown
    try {
      parsed = JSON.parse(row.value)
    } catch (error) {
      throw new Error(`record ${row.key} of the ${name} table is not readable JSON: ${String(error)}`)
    }
    try {
      records.set(row.key, schema.parse(parsed))
    } catch (error) {
      throw new Error(`record ${row.key} of the ${name} table does not match its schema: ${String(error)}`)
    }
  }
  return records
}

/**
 * Refuse a database written by another layout instead of misreading it.
 *
 * A file carrying no table at all is a fresh database and gets today's stamp;
 * any other version is a different layout, which this store does not migrate.
 */
function assertLayout(db: DatabaseSync, path: string): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const version = row?.user_version ?? 0
  if (version === LAYOUT_VERSION) return
  const hasTable = (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n?: number }).n !== 0
  if (version !== 0 || hasTable) {
    db.close()
    throw new Error(`the record store at ${path} has layout version ${version}, not ${LAYOUT_VERSION}`)
  }
  db.exec(`PRAGMA user_version = ${LAYOUT_VERSION}`)
}

/**
 * Open the record store at `path`, creating its directory.
 * @param options - the database file to open.
 * @returns the open store; the caller owns it and closes it at stop.
 */
export function openDatabase({ path }: OpenDatabaseOptions): Database {
  // The store lives beside the operator's configuration in the Harness home, so
  // the directory and the file are owner-only: they hold the bot credentials a
  // workspace row names and the whole business record of every workspace.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // `mkdirSync`'s mode only applies to a directory it creates; an existing one
  // keeps whatever mode it had, so tighten it explicitly on every open.
  chmodSync(dirname(path), 0o700)
  let db: DatabaseSync
  try {
    db = new DatabaseSync(path)
  } catch (error) {
    throw new Error(`cannot open the record store at ${path}: ${String(error)}`)
  }
  chmodSync(path, 0o600)
  // WAL keeps one record's write from rewriting the database and lets a reader
  // see a consistent file; `synchronous = FULL` keeps a resolved write durable,
  // which is what the modules assume when they move on to the next step.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA foreign_keys = ON')

  let closed = false
  const assertOpen = (name: string): void => {
    if (closed) throw closedError(name)
  }
  try {
    assertLayout(db, path)
    // One row per record: `key` plus its JSON document, and nothing else.
    for (const name of Object.keys(recordSchema.tables) as TableName[]) {
      db.exec(`CREATE TABLE IF NOT EXISTS "${name}" (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)`)
    }
    const tables = new Map<TableName, StorageTable<string, unknown>>()
    for (const name of Object.keys(recordSchema.tables) as TableName[]) {
      tables.set(name, createTable(name, loadTable(db, name), {
        upsert: db.prepare(`INSERT INTO "${name}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
        remove: db.prepare(`DELETE FROM "${name}" WHERE key = ?`),
      }, assertOpen))
    }
    return {
      name: recordSchema.name,
      table<N extends TableName>(name: N): StorageTable<string, StorageRecords[N]> {
        assertOpen(name)
        const table = tables.get(name)
        if (table === undefined) throw new Error(`the record store has no ${name} table`)
        return table as StorageTable<string, StorageRecords[N]>
      },
      async close() {
        if (closed) return
        closed = true
        tables.clear()
        db.close()
      },
    }
  } catch (error) {
    // A half-built store would keep the file locked and the service would then
    // start against a database nobody owns.
    try { db.close() } catch {}
    closed = true
    throw error
  }
}
