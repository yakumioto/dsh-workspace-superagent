// Guard for the npm publish workflow: the release tag, the top-level VERSION
// file and package.json must name the same strict vX.Y.Z version before the
// package is published.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseVersion, parseVersionFile } from '../../lib/core/release.js'

export function verifyPublishVersion({ tag, versionFile, packageVersion }) {
  const errors = []
  const rawTag = String(tag ?? '').trim()
  const tagVersion = rawTag.startsWith('v') ? parseVersionFile(rawTag) : null
  if (tagVersion === null) errors.push(`release tag ${JSON.stringify(rawTag)} must be vX.Y.Z`)
  const version = parseVersionFile(versionFile)
  if (version === null) errors.push(`VERSION file ${JSON.stringify(String(versionFile ?? '').trim())} must be X.Y.Z`)
  const manifestVersion = parseVersion(packageVersion) ? String(packageVersion).trim() : null
  if (manifestVersion === null) errors.push(`package.json version ${JSON.stringify(String(packageVersion ?? '').trim())} must be X.Y.Z`)
  if (tagVersion !== null && version !== null && manifestVersion !== null) {
    if (tagVersion !== version || tagVersion !== manifestVersion) {
      errors.push(`version mismatch: tag=${tagVersion}, VERSION=${version}, package.json=${manifestVersion}`)
    }
  }
  return { ok: errors.length === 0, version: tagVersion ?? version ?? manifestVersion, errors }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
  const tag = process.env.RELEASE_TAG ?? ''
  const result = verifyPublishVersion({
    tag,
    versionFile: readFileSync(join(root, 'VERSION'), 'utf8'),
    packageVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
  })
  if (!result.ok) {
    for (const error of result.errors) console.error(`FAIL: ${error}`)
    process.exit(1)
  }
  console.log(`Release ${tag} matches VERSION and package.json (${result.version})`)
}
