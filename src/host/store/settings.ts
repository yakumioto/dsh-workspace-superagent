// The operator's own configuration file: `<storage root>/settings.json`.
//
// The workspace rows used to live in the DSH profile's `cordis.patch.yml`, which
// put the plugin's business configuration in the Host's composition file and made
// every save ride the Host's config editor and a plugin reload. They live beside
// the plugin's database instead, in one readable JSON document the plugin reads
// at start and writes on save — so a save is this file plus an in-place apply,
// and the plugin never restarts to change its own settings.
//
// The document is validated against the same `Config` schema the plugin entry
// exports, so a hand-edited file is refused with the field that is wrong instead
// of starting the service on a shape it does not expect.
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { Config } from '../../config.ts'

/** The configuration document this file holds: the plugin's raw config shape. */
export type SettingsDocument = Record<string, unknown>

/** The operator's configuration file, and the live view the service reads. */
export interface Settings {
  /** Absolute path of `settings.json` (for messages and diagnostics). */
  readonly path: string
  /**
   * The object the running service reads its configuration from. It is the same
   * object for the life of the process: opening seeds it and a save replaces its
   * fields, so every runtime read sees the current configuration without a
   * restart and without a reference indirection.
   */
  readonly live: SettingsDocument
  /** Read and validate the file into the live view; a missing file is the empty configuration. */
  load(): SettingsDocument
  /** Validate the next document, persist it, then replace the live view. */
  save(next: SettingsDocument): void
}

/** Validate one document against the plugin's config schema, naming what is wrong. */
function validated(config: SettingsDocument, path: string): SettingsDocument {
  try {
    // The schema's parse is the check; its answer is not used as the value,
    // because a save must persist exactly what the operator wrote.
    Config(config)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`the settings file ${path} does not match the plugin configuration: ${detail}`)
  }
  return config
}

/** Replace one object's fields with another's, keeping the first object's identity. */
function replaceFields(target: SettingsDocument, source: SettingsDocument): void {
  // `load()` answers the live object and a caller may hand it straight back to
  // `save()`; clearing first would then empty the document it is about to copy.
  if (target === source) return
  for (const key of Object.keys(target)) delete target[key]
  Object.assign(target, source)
}

/**
 * Open the settings file at `path`.
 * @param path - absolute path of `settings.json`.
 * @returns the file's operations and the live view it keeps current.
 */
export function openSettings(path: string): Settings {
  const live: SettingsDocument = {}

  return {
    path,
    live,

    load(): SettingsDocument {
      let text: string
      try {
        text = readFileSync(path, 'utf8')
      } catch (error) {
        // A missing file is a first start, or an operator who keeps every value
        // at its default: both mean "nothing configured yet".
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          replaceFields(live, {})
          return live
        }
        throw new Error(`cannot read the settings file ${path}: ${String(error)}`)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        throw new Error(`the settings file ${path} is not readable JSON: ${String(error)}`)
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`the settings file ${path} must hold one JSON object`)
      }
      const document = validated(parsed as SettingsDocument, path)
      replaceFields(live, document)
      // `live`, not the parsed document: the caller keeps this object for the
      // life of the process and a save replaces its fields, so answering with
      // the freshly parsed object would stop tracking the file the moment the
      // operator saved.
      return live
    },

    save(next: SettingsDocument): void {
      const document = validated(next, path)
      const directory = dirname(path)
      // Both this file and the record database live in the Harness home and
      // hold the bot credentials an operator typed in, so owner-only on both.
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      // `mkdirSync`'s mode only applies to a directory it creates; an existing
      // one keeps whatever mode it had, so tighten it on every save.
      chmodSync(directory, 0o700)
      // Publish through a sibling temporary file and a rename, so a reader (or a
      // crash) sees either the previous document or the next one, never half of
      // one. The temporary name is fixed because two saves of this file cannot
      // overlap: the operator surface serializes them.
      const temporary = join(directory, `.${basename(path)}.tmp`)
      try {
        const fd = openSync(temporary, 'w', 0o600)
        try {
          writeSync(fd, `${JSON.stringify(document, null, 2)}\n`)
          // Durable before it replaces the old file: a save the operator has
          // been told succeeded must survive a power loss.
          fsyncSync(fd)
          // Owner-only on the temporary, before it becomes the settings file:
          // the file is never readable by anyone else, not even for the instant
          // between the rename and a later chmod.
          chmodSync(temporary, 0o600)
        } finally {
          closeSync(fd)
        }
        renameSync(temporary, path)
      } catch (error) {
        try { rmSync(temporary, { force: true }) } catch {}
        throw new Error(`cannot write the settings file ${path}: ${String(error)}`)
      }
      replaceFields(live, document)
    },
  }
}
