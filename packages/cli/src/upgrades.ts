import { parse as parseYaml } from 'yaml'
import { dockerComposeExecCapture } from './docker.js'

// Discriminated-union step kinds. The runner switches on `kind` to decide
// how to render and execute the step.
//
// `shell`  — a free-form command (`bundle update`); rendered + executed via
//            dockerComposeExec(['sh', '-c', command]).
// `rails`  — shorthand for `bin/rails <command>`. `command` may include
//            multiple compound tasks (`spree:install:migrations db:migrate`).
// `rake`   — shorthand for `bin/rake <task>`.
// `manual` — printed for the user to do by hand; the runner waits for
//            "done [Y/n/skip]" before continuing.
export interface BaseStep {
  id: string
  name: string
  /** True when the runner can execute this step. False/missing for manual steps. */
  automated?: boolean
  /** Re-runnable safely. Aggregator/backfill tasks should be true. Required for `rake` steps. */
  idempotent?: boolean
  /** Optional steps default to "skipped" unless the user explicitly asks. */
  optional?: boolean
  /** Free-form prose shown before the prompt. */
  notes?: string
  /** Anchor on the upgrade docs page when the step needs more context. */
  docs_anchor?: string
}

export interface ShellStep extends BaseStep {
  kind: 'shell'
  command: string
}

export interface RailsStep extends BaseStep {
  kind: 'rails'
  command: string
}

export interface RakeStep extends BaseStep {
  kind: 'rake'
  task: string
}

export interface ManualStep extends BaseStep {
  kind: 'manual'
}

export type Step = ShellStep | RailsStep | RakeStep | ManualStep

export interface Manifest {
  from: string
  to: string
  docs?: string
  steps: Step[]
}

// Inside-container path where manifests live in spree_core. Resolved at
// runtime via `bundle info` because the gem version (e.g. spree_core-5.5.0)
// is part of the path.
const MANIFEST_SUBPATH = 'lib/spree/upgrades'

// Parse a version string ("5.4", "5.4.3", "6.0") into [major, minor, patch?].
// Used for comparing and ordering manifests. Strict numeric — anything
// non-numeric in the version (rc, beta) is treated as 0 to keep ordering
// monotonic; this is fine for upgrade manifest selection where we expect
// stable release tags.
function parseVersion(v: string): number[] {
  return v
    .split('.')
    .map((seg) => Number.parseInt(seg, 10))
    .map((n) => (Number.isFinite(n) ? n : 0))
}

function compareVersions(a: string, b: string): number {
  const av = parseVersion(a)
  const bv = parseVersion(b)
  const len = Math.max(av.length, bv.length)
  for (let i = 0; i < len; i++) {
    const x = av[i] ?? 0
    const y = bv[i] ?? 0
    if (x !== y) return x - y
  }
  return 0
}

// Upgrade manifests live at minor-version boundaries (5_4_to_5_5), but
// installed versions are usually patch-pinned (5.4.3). Normalize both to
// major.minor for manifest lookups while preserving the original for display.
function minorVersion(v: string): string {
  const parts = parseVersion(v)
  return `${parts[0] ?? 0}.${parts[1] ?? 0}`
}

// Match the spree_core version on the very first line of `bundle info spree_core`:
//   "  * spree_core (5.4.3)"
function parseBundleInfoVersion(stdout: string): string | null {
  const match = stdout.match(/spree_core\s*\(([^)]+)\)/)
  return match ? match[1] : null
}

// Resolve the on-disk path of the spree_core gem inside the running container.
// `bundle info spree_core` prints "Path: /usr/local/bundle/.../spree_core-X.Y.Z".
async function resolveSpreeCoreGemPath(projectDir: string): Promise<string> {
  const stdout = await dockerComposeExecCapture(['bundle', 'info', 'spree_core'], projectDir)
  const match = stdout.match(/^\s*Path:\s*(.+)$/m)
  if (!match) {
    throw new Error(
      'Could not find spree_core gem path in the container. ' +
        'Is the dev stack running and Spree installed? Try `spree dev` first.',
    )
  }
  return match[1].trim()
}

// Read the version of spree_core currently installed in the container.
// Used by `spree upgrade` to auto-detect --from when omitted.
export async function detectCurrentVersion(projectDir: string): Promise<string> {
  const stdout = await dockerComposeExecCapture(['bundle', 'info', 'spree_core'], projectDir)
  const version = parseBundleInfoVersion(stdout)
  if (!version) {
    throw new Error('Could not parse spree_core version from `bundle info` output.')
  }
  return version
}

// Discover available upgrade manifests by listing directories under
// <spree_core>/lib/spree/upgrades/. Directory names use underscores to be
// path-safe (`5_4_to_5_5`); we parse them back into version pairs.
//
// Returns manifests sorted by `from` version so multi-hop walks are stable.
export async function listAvailableManifests(
  projectDir: string,
): Promise<{ from: string; to: string; dir: string }[]> {
  const gemPath = await resolveSpreeCoreGemPath(projectDir)
  const manifestRoot = `${gemPath}/${MANIFEST_SUBPATH}`

  let stdout: string
  try {
    // `ls -1` (one entry per line) keeps the parsing trivial. Filter out
    // anything that doesn't match the N_M_to_O_P pattern (README files etc.).
    stdout = await dockerComposeExecCapture(['ls', '-1', manifestRoot], projectDir)
  } catch {
    // ENOENT — no upgrades dir in this version of spree_core. Not an error,
    // just means we're on a Spree version that pre-dates the manifest scheme.
    return []
  }

  const entries: { from: string; to: string; dir: string }[] = []
  for (const line of stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
    // Match N_M_to_O_P where N.M is `from`, O.P is `to`. Supports
    // 2-segment (5_4_to_5_5) and 3-segment (5_4_0_to_5_4_1) versions.
    const m = line.match(/^([0-9_]+)_to_([0-9_]+)$/)
    if (!m) continue
    const from = m[1].replace(/_/g, '.')
    const to = m[2].replace(/_/g, '.')
    entries.push({ from, to, dir: `${manifestRoot}/${line}` })
  }

  return entries.sort((a, b) => compareVersions(a.from, b.from))
}

// Load and parse a manifest at a specific from→to pair.
export async function loadManifest(
  projectDir: string,
  from: string,
  to: string,
): Promise<Manifest> {
  const manifests = await listAvailableManifests(projectDir)
  const entry = manifests.find((m) => m.from === from && m.to === to)
  if (!entry) {
    throw new Error(
      `No manifest found for ${from} → ${to}. Available: ` +
        (manifests.length > 0
          ? manifests.map((m) => `${m.from}→${m.to}`).join(', ')
          : '(none)'),
    )
  }

  const content = await dockerComposeExecCapture(['cat', `${entry.dir}/manifest.yml`], projectDir)
  const parsed = parseYaml(content) as Manifest
  validateManifest(parsed, from, to)
  return parsed
}

// Pick the ordered set of manifests that walk `from` → `to` in single hops.
// Each manifest's `to` must equal the next's `from`; throw if there's a gap.
// Used for `spree upgrade --from 5.4 --to 6.0` chaining.
export async function manifestsBetween(
  projectDir: string,
  from: string,
  to: string,
): Promise<Manifest[]> {
  // Normalize patch-pinned versions (5.4.3) to minor boundaries (5.4) for
  // manifest lookup. The patch component never participates in manifest
  // identity.
  const fromMM = minorVersion(from)
  const toMM = minorVersion(to)

  if (compareVersions(fromMM, toMM) >= 0) {
    throw new Error(`--from (${from}) must be older than --to (${to})`)
  }

  const all = await listAvailableManifests(projectDir)
  const chain: Manifest[] = []
  let cursor = fromMM

  while (compareVersions(cursor, toMM) < 0) {
    const next = all.find((m) => m.from === cursor)
    if (!next) {
      throw new Error(
        `No upgrade path from ${cursor} towards ${toMM}. Available manifests: ` +
          (all.length > 0 ? all.map((m) => `${m.from}→${m.to}`).join(', ') : '(none)'),
      )
    }
    chain.push(await loadManifest(projectDir, next.from, next.to))
    cursor = next.to
  }

  if (cursor !== toMM) {
    throw new Error(`Manifest chain landed on ${cursor}, not the requested ${toMM}`)
  }

  return chain
}

// Sanity-check a parsed manifest. Front-loaded so the runner can trust
// the shape downstream.
function validateManifest(m: Manifest, expectedFrom: string, expectedTo: string): void {
  if (m.from !== expectedFrom || m.to !== expectedTo) {
    throw new Error(
      `Manifest says ${m.from}→${m.to} but was loaded as ${expectedFrom}→${expectedTo}. ` +
        'Directory name and manifest body disagree.',
    )
  }
  if (!Array.isArray(m.steps) || m.steps.length === 0) {
    throw new Error(`Manifest ${m.from}→${m.to} has no steps.`)
  }
  for (const step of m.steps) {
    if (!step.id || !step.name || !step.kind) {
      throw new Error(`Step in ${m.from}→${m.to} is missing id, name, or kind: ${JSON.stringify(step)}`)
    }
  }
}
