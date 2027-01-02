// Where this plugin keeps its own state under the Harness home.
//
// One directory holds both halves of the plugin's state, and the split inside it
// is by kind rather than by accident: `settings.json` is the operator's
// configuration (one readable document to edit and diff) and `superagent.db` is
// the record store (tickets, Runs, events — machine data that only grows). The
// host's own `storages/` root is shared with other plugins, so the plugin owns a
// directory of its own under it instead of a file at the root.
import { join } from 'node:path'

/** The plugin's directory under `<Harness home>/storages/`. */
const STORAGE_DIRECTORY = 'workspace_superagent'

/** The operator's configuration file name inside that directory. */
const SETTINGS_FILE = 'settings.json'

/** The record store's file name inside that directory. */
const DATABASE_FILE = 'superagent.db'

/** The two files of one Harness home. */
export interface StorageLayout {
  /** The plugin's directory: the two files below, plus the database's `-wal`/`-shm` siblings while it is open. */
  root: string
  /** Absolute path of `settings.json`. */
  settings: string
  /** Absolute path of `superagent.db`. */
  database: string
}

/**
 * The plugin's storage layout under one Harness home.
 * @param dshHome - absolute path of the Harness home (`$DSH_HOME`, normally `~/.dsh`).
 * @returns the directory and the two paths inside it.
 */
export function storageLayout(dshHome: string): StorageLayout {
  const root = join(dshHome, 'storages', STORAGE_DIRECTORY)
  return { root, settings: join(root, SETTINGS_FILE), database: join(root, DATABASE_FILE) }
}
