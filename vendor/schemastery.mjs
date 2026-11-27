/**
 * Resolution shim for one harness-provided package.
 *
 * The plugin needs `@deepseek-ai/schemastery` only to declare its `Config`
 * schema. Where that package can be found depends on how the plugin was
 * installed:
 *
 * - Copied into a profile's `node_modules` (the normal npm install): the bare
 *   specifier resolves by walking up from this directory, so it is tried first.
 * - Linked into a profile by a `link:` dependency: Node resolves from the real
 *   path of this directory, which has no `@deepseek-ai` above it, so the bare
 *   import fails and the copy the host installed inside the active profile (or
 *   inside the Desktop application archive) is located by path instead.
 *
 * Schemastery keys its schema metadata with `Symbol.for('schemastery')`, a
 * globally registered symbol, so even a second module instance produces schema
 * objects the host recognizes as schemas.
 *
 * The lookup never throws: a missing copy exports `undefined`, and the plugin
 * then omits its `Config` export instead of failing to load.
 */

import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Profile directories that may hold the harness copy, most specific first. */
function profileCandidates() {
  const candidates = []
  const configured = process.env.DSH_PROFILE_DIR ?? process.env.DSH_PROFILE
  if (typeof configured === 'string' && configured.length > 0) {
    candidates.push(configured)
    candidates.push(join(homedir(), '.dsh', 'profiles', configured))
  }
  const root = join(homedir(), '.dsh', 'profiles')
  try {
    for (const name of readdirSync(root)) candidates.push(join(root, name))
  } catch {
    // No profile root: fall through to the installation copies below.
  }
  // Desktop installations also carry the package inside the application archive.
  if (process.execPath !== undefined) {
    const resources = join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules')
    candidates.push(join(resources, '..', '..', '..', '..'))
    candidates.push(resources)
  }
  return candidates
}

/** Absolute path of the harness copy's ESM entry, or undefined when none exists. */
function locate() {
  for (const directory of profileCandidates()) {
    const direct = join(directory, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')
    if (existsSync(direct)) return direct
    const nested = join(directory, '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')
    if (existsSync(nested)) return nested
  }
  return undefined
}

let factory
try {
  // A normal install resolves the bare specifier; a linked install does not.
  factory = (await import('@deepseek-ai/schemastery')).default
} catch {
  factory = undefined
}

if (factory === undefined) {
  try {
    const entry = locate()
    if (entry !== undefined) factory = (await import(pathToFileURL(entry).href)).default
  } catch {
    factory = undefined
  }
}

export default factory
