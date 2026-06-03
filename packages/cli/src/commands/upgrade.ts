import * as p from '@clack/prompts'
import type { Command } from 'commander'
import pc from 'picocolors'
import { detectProject } from '../context.js'
import { dockerComposeExec } from '../docker.js'
import {
  type Manifest,
  type Step,
  detectCurrentVersion,
  listAvailableManifests,
  manifestsBetween,
} from '../upgrades.js'

// Walks the user through a Spree upgrade by reading the per-version
// manifests shipped inside the spree_core gem (lib/spree/upgrades/<v>/
// manifest.yml). Each step prints its identity, then prompts to run.
//
// Design notes:
//   - This is scripted guidance, NOT magic. Some steps must be done by
//     hand (manual kind); the runner just sequences and reminds.
//   - All automated steps (shell/rails/rake) are run inside the dev
//     container via dockerComposeExec, same execution path as the rest
//     of the CLI.
//   - --plan never executes; useful for capturing the runbook into a
//     PR description before actually upgrading.
//   - --step <id> runs a single step by id (searching across the
//     manifest chain). Useful for retrying after a fix.
//   - --yes only skips prompts on automated steps. Manual steps always
//     pause; we can't do them for the user.
export function registerUpgradeCommand(program: Command): void {
  program
    .command('upgrade')
    .description('Walk through a Spree version upgrade interactively')
    .option('--from <version>', 'source version (default: auto-detect from Gemfile.lock)')
    .option('--to <version>', 'target version (default: latest available manifest)')
    .option('--plan', 'print the upgrade plan without executing anything')
    .option(
      '--step <id>',
      'run a single step by id (searches across the manifest chain)',
    )
    .option('--yes', 'skip prompts on automated steps (manual steps still pause)')
    .action(
      async (flags: {
        from?: string
        to?: string
        plan?: boolean
        step?: string
        yes?: boolean
      }) => {
        const ctx = detectProject()
        const chain = await resolveManifestChain(ctx.projectDir, flags)

        if (flags.step) {
          await runSingleStep(ctx.projectDir, chain, flags.step, flags)
          return
        }

        for (const manifest of chain) {
          await runManifest(ctx.projectDir, manifest, flags)
        }

        p.outro(pc.green('Upgrade walkthrough complete.'))
      },
    )
}

// Figure out which manifest(s) we're walking. Three branches by flag combo:
//   --from + --to  →  manifestsBetween(from, to)
//   --from only    →  walk from there to the highest available `to`
//   neither        →  detect from, walk to the highest available
async function resolveManifestChain(
  projectDir: string,
  flags: { from?: string; to?: string },
): Promise<Manifest[]> {
  const available = await listAvailableManifests(projectDir)
  if (available.length === 0) {
    throw new Error(
      'No upgrade manifests available in spree_core. Either the installed Spree ' +
        'version pre-dates the manifest scheme, or no upgrades are needed yet.',
    )
  }

  let from = flags.from
  if (!from) {
    from = await detectCurrentVersion(projectDir)
    p.log.info(`Detected current Spree version: ${pc.bold(from)}`)
  }

  // Default --to = the `to` of the manifest with the highest `to`. We
  // already have them sorted by `from`, so the last entry's `to` is the
  // furthest target.
  const to = flags.to ?? available[available.length - 1].to

  return manifestsBetween(projectDir, from, to)
}

async function runManifest(
  projectDir: string,
  manifest: Manifest,
  flags: { plan?: boolean; yes?: boolean },
): Promise<void> {
  p.note(
    [
      pc.bold(`Spree ${manifest.from} → ${manifest.to}`),
      manifest.docs ? `Docs: ${pc.cyan(manifest.docs)}` : '',
      `${manifest.steps.length} step(s)`,
    ]
      .filter(Boolean)
      .join('\n'),
    'Upgrade plan',
  )

  for (let i = 0; i < manifest.steps.length; i++) {
    const step = manifest.steps[i]
    await runStep(projectDir, step, i + 1, manifest.steps.length, manifest, flags)
  }
}

async function runStep(
  projectDir: string,
  step: Step,
  index: number,
  total: number,
  manifest: Manifest,
  flags: { plan?: boolean; yes?: boolean },
): Promise<void> {
  printStepHeader(step, index, total, manifest)

  if (flags.plan) {
    // Plan mode: never execute, never prompt. Just render the step and move on.
    return
  }

  // Optional steps default to skipped — only run if the user opts in.
  if (step.optional && !flags.yes) {
    const enable = await p.confirm({
      message: `This step is optional. Show details and offer to run?`,
      initialValue: false,
    })
    if (p.isCancel(enable) || !enable) {
      p.log.info(pc.dim('Skipped.'))
      return
    }
  }

  if (step.kind === 'manual') {
    await runManualStep(step)
    return
  }

  // Automated step. --yes runs without prompting; otherwise confirm.
  if (!flags.yes) {
    const action = await p.select({
      message: 'Run this step now?',
      options: [
        { value: 'run', label: 'Run' },
        { value: 'skip', label: 'Skip — I\'ll come back to it' },
        { value: 'abort', label: 'Abort the upgrade' },
      ],
      initialValue: 'run',
    })
    if (p.isCancel(action) || action === 'abort') {
      p.cancel('Upgrade aborted.')
      process.exit(0)
    }
    if (action === 'skip') {
      p.log.warn(pc.yellow(`Skipped. Re-run with --step ${step.id} when ready.`))
      return
    }
  }

  await executeAutomatedStep(projectDir, step)
}

// Manual steps don't auto-execute under --yes — we can't do them for the
// user. Always prompt for "done" before continuing.
async function runManualStep(step: Step): Promise<void> {
  if (step.kind !== 'manual') return // type narrowing for TS; never hit at runtime

  const action = await p.select({
    message: 'Mark this manual step as…',
    options: [
      { value: 'done', label: 'Done — continue' },
      { value: 'skip', label: 'Skip for now' },
      { value: 'abort', label: 'Abort the upgrade' },
    ],
    initialValue: 'done',
  })
  if (p.isCancel(action) || action === 'abort') {
    p.cancel('Upgrade aborted.')
    process.exit(0)
  }
  if (action === 'skip') {
    p.log.warn(pc.yellow(`Skipped. Re-run with --step ${step.id} when ready.`))
  }
}

async function executeAutomatedStep(projectDir: string, step: Step): Promise<void> {
  const argv = resolveStepCommand(step)
  if (!argv) {
    p.log.warn(pc.yellow(`Step ${step.id} has no executable command — skipping.`))
    return
  }

  try {
    await dockerComposeExec(argv, projectDir)
    p.log.success(pc.green(`✓ ${step.id} completed`))
  } catch (err) {
    p.log.error(pc.red(`✗ ${step.id} failed`))
    const cont = await p.confirm({
      message: 'Continue with the next step anyway?',
      initialValue: false,
    })
    if (p.isCancel(cont) || !cont) {
      p.cancel(
        `Upgrade stopped at ${step.id}. Fix the underlying issue and re-run with ` +
          `\`spree upgrade --step ${step.id}\` to resume.`,
      )
      process.exit(typeof (err as { exitCode?: number }).exitCode === 'number'
        ? (err as { exitCode: number }).exitCode
        : 1)
    }
  }
}

// Turn a step into the argv we pass to dockerComposeExec.
// Compound commands (e.g. "spree:install:migrations db:migrate" in a rails
// step) are split on whitespace; the shell-split would be more correct for
// quoted args but no current step needs that, so keep it simple.
function resolveStepCommand(step: Step): string[] | null {
  switch (step.kind) {
    case 'shell':
      // Use sh -c so the command string is parsed by a shell — supports
      // `&&`, pipes, env-var expansion, quoting.
      return ['sh', '-c', step.command]
    case 'rails':
      return ['bin/rails', ...step.command.split(/\s+/)]
    case 'rake':
      return ['bin/rake', step.task]
    case 'manual':
      return null
  }
}

function printStepHeader(step: Step, index: number, total: number, manifest: Manifest): void {
  const kindLabel = step.kind.toUpperCase().padEnd(7)
  const optionalLabel = step.optional ? pc.dim(' (optional)') : ''
  const idLabel = pc.dim(`[${step.id}]`)

  const headerLines: string[] = [
    `${pc.bold(`Step ${index}/${total}`)} ${idLabel}${optionalLabel}`,
    `${pc.cyan(kindLabel)} ${step.name}`,
  ]

  const argv = resolveStepCommand(step)
  if (argv) {
    // Render the resolved command so users see exactly what would run.
    const display = argv[0] === 'sh' && argv[1] === '-c' ? argv[2] : argv.join(' ')
    headerLines.push(pc.dim(`> ${display}`))
  }

  if (step.notes) {
    headerLines.push('')
    headerLines.push(step.notes.trim())
  }

  if (step.docs_anchor && manifest.docs) {
    headerLines.push('')
    headerLines.push(pc.dim(`Docs: ${manifest.docs}#${step.docs_anchor}`))
  }

  p.note(headerLines.join('\n'))
}

async function runSingleStep(
  projectDir: string,
  chain: Manifest[],
  stepId: string,
  flags: { plan?: boolean; yes?: boolean },
): Promise<void> {
  for (const manifest of chain) {
    const idx = manifest.steps.findIndex((s) => s.id === stepId)
    if (idx === -1) continue
    await runStep(projectDir, manifest.steps[idx], idx + 1, manifest.steps.length, manifest, flags)
    return
  }
  throw new Error(
    `No step with id "${stepId}" found in the resolved manifest chain. ` +
      `Try \`spree upgrade --plan\` to see available step ids.`,
  )
}
