// The plugin's own record store: one SQLite database, one row per record, with
// the synchronous read side every module already reads (`repo.ts`).
//
// These tests drive the store through the seam the service uses — open a
// database, read and write records, close it — and check what an operator can
// observe afterwards: the rows survive a reopen, one record is one row, and a
// closed store refuses reads instead of answering from a stale mirror.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../src/host/store/database.ts'
import { recordSchema } from '../../src/host/store/schema.ts'

/** A throwaway directory, removed when the test ends. */
function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-db-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** One valid ticket record, as the domain schema expects it. */
function ticket(number = 1, state = 'pending') {
  return {
    ticketId: `w1|o/r|issue|${number}`,
    workspaceId: 'w1',
    repository: 'o/r',
    objectType: 'issue',
    number,
    state,
    links: [],
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  }
}

/** The poll cursor of one workspace. */
const pollState = {
  workspaceId: 'w1', since: '2026-12-19T00:00:00.000Z',
  bootstrappedAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z', failures: 0,
}

test('records written through the store are read back after a reopen', async (t) => {
  const path = join(temporaryDirectory(t), 'superagent.db')
  const first = openDatabase({ path })
  const key = 'w1|o/r|issue|1'
  await first.table('tickets').put(key, ticket())
  await first.table('poll_state').put('w1', pollState)
  await first.close()

  const second = openDatabase({ path })
  t.after(() => second.close())
  assert.equal(second.table('tickets').get(key).number, 1)
  assert.equal(second.table('tickets').get(key).state, 'pending')
  assert.equal(second.table('poll_state').get('w1').failures, 0)
  assert.equal(second.table('tickets').size, 1)
})

test('one record is one row, so an update touches no other record', async (t) => {
  const path = join(temporaryDirectory(t), 'superagent.db')
  const store = openDatabase({ path })
  t.after(() => store.close())
  for (const number of [1, 2, 3]) await store.table('tickets').put(`w1|o/r|issue|${number}`, ticket(number))

  // What an operator checks on disk: a real table with one row per record, not
  // one document holding everything.
  const db = new DatabaseSync(path)
  const rows = db.prepare('SELECT key, value FROM "tickets" ORDER BY key').all()
  db.close()
  assert.deepEqual(rows.map(row => row.key), ['w1|o/r|issue|1', 'w1|o/r|issue|2', 'w1|o/r|issue|3'])
  assert.equal(JSON.parse(rows[0].value).number, 1)

  await store.table('tickets').put('w1|o/r|issue|2', ticket(2, 'processed'))
  const db2 = new DatabaseSync(path)
  const after = db2.prepare('SELECT key, value FROM "tickets" ORDER BY key').all()
  db2.close()
  assert.deepEqual(after.map(row => JSON.parse(row.value).state), ['pending', 'processed', 'pending'])
  assert.equal(store.table('tickets').get('w1|o/r|issue|2').state, 'processed')
})

test('a delete removes the row from the database and from the read side', async (t) => {
  const path = join(temporaryDirectory(t), 'superagent.db')
  const store = openDatabase({ path })
  t.after(() => store.close())
  const key = 'w1|o/r|issue|1'
  await store.table('tickets').put(key, ticket())
  assert.equal(await store.table('tickets').delete(key), true)
  assert.equal(await store.table('tickets').delete(key), false)
  assert.equal(store.table('tickets').get(key), undefined)
  assert.equal(store.table('tickets').size, 0)

  const db = new DatabaseSync(path)
  assert.equal(db.prepare('SELECT count(*) AS n FROM "tickets"').get().n, 0)
  db.close()
})

test('a record that does not match its schema is refused and leaves the store unchanged', async (t) => {
  const path = join(temporaryDirectory(t), 'superagent.db')
  const store = openDatabase({ path })
  t.after(() => store.close())
  const key = 'w1|o/r|issue|1'
  await store.table('tickets').put(key, ticket())

  // `state` is an enum: an invented one must not reach the database, and must
  // not survive in the mirror the readers use either.
  await assert.rejects(store.table('tickets').put(key, { ...ticket(), state: 'invented' }))
  assert.equal(store.table('tickets').get(key).state, 'pending')
})

test('a closed store refuses reads instead of answering from its mirror', async (t) => {
  const path = join(temporaryDirectory(t), 'superagent.db')
  const store = openDatabase({ path })
  await store.table('tickets').put('w1|o/r|issue|1', ticket())
  // A handle taken before the stop still refuses: closing must not leave a
  // stale mirror answering the modules that stop() could not cancel in time.
  const tickets = store.table('tickets')
  await store.close()
  for (const read of [
    () => tickets.get('w1|o/r|issue|1'),
    () => tickets.entries(),
    () => tickets.keys(),
    () => tickets.size,
    () => store.table('tickets'),
  ]) {
    assert.throws(read, (error) => error.code === 'closed')
  }
  await assert.rejects(tickets.put('w1|o/r|issue|1', ticket()), (error) => error.code === 'closed')
})

test('a database stamped with another layout version is refused', (t) => {
  const path = join(temporaryDirectory(t), 'superagent.db')
  const db = new DatabaseSync(path)
  db.exec('PRAGMA user_version = 99')
  db.close()
  assert.throws(() => openDatabase({ path }), /layout version/)
})

test('a stored record that no longer parses refuses to open the store', async (t) => {
  const path = join(temporaryDirectory(t), 'superagent.db')
  const store = openDatabase({ path })
  await store.table('tickets').put('w1|o/r|issue|1', ticket())
  await store.close()

  const db = new DatabaseSync(path)
  db.prepare('UPDATE "tickets" SET value = ? WHERE key = ?').run('{"ticketId":"w1|o/r|issue|1"}', 'w1|o/r|issue|1')
  db.close()

  assert.throws(() => openDatabase({ path }), /tickets/)
})

test('the store creates its directory owner-only and the database file owner-only', (t) => {
  const dir = join(temporaryDirectory(t), 'workspace_superagent')
  const path = join(dir, 'superagent.db')
  const store = openDatabase({ path })
  store.close()
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('a delete the database refuses leaves the record visible in memory', async (t) => {
  const path = join(temporaryDirectory(t), 'superagent.db')
  const store = openDatabase({ path })
  t.after(() => store.close())
  const key = 'w1|o/r|issue|1'
  await store.table('tickets').put(key, ticket())

  // Another connection removes the table, so the store's own DELETE fails the
  // way a database error would. The read side must still answer with the
  // record: a delete is database-first, like a put.
  const db = new DatabaseSync(path)
  db.exec('DROP TABLE "tickets"')
  db.close()
  const table = store.table('tickets')
  assert.equal(table.get(key).number, 1, 'the record is still readable')
  await assert.rejects(table.delete(key))
  assert.equal(table.get(key)?.number, 1, 'a refused delete must not remove the record from the mirror')
  assert.equal(table.size, 1)
})

test('an existing directory that is too open is tightened to owner-only on open', (t) => {
  const dir = join(temporaryDirectory(t), 'workspace_superagent')
  mkdirSync(dir, { mode: 0o755 })
  chmodSync(dir, 0o755)
  const store = openDatabase({ path: join(dir, 'superagent.db') })
  store.close()
  assert.equal(statSync(dir).mode & 0o777, 0o700)
})

test('every table of the domain exists in the database, empty and readable', (t) => {
  const path = join(temporaryDirectory(t), 'superagent.db')
  const store = openDatabase({ path })
  t.after(() => store.close())
  const db = new DatabaseSync(path)
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name))
  db.close()
  for (const table of Object.keys(recordSchema.tables)) {
    assert.equal(names.has(table), true, `the database should carry the ${table} table`)
    assert.equal(store.table(table).size, 0)
  }
})
