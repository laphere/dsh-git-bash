/**
 * dsh-git-bash — register the `bash` tool with a fixed Git Bash backend.
 *
 * Why this plugin exists: the official `@deepseek-ai/dsh-tool-bash` row is
 * `disabled: process.platform === 'win32'` in dsh-base (cordis.patch.yml
 * around line 281) and in the PTC presets, and its executor
 * (`@deepseek-ai/dsh-bash-local`) spawns `bash` resolved from PATH — on this
 * machine that is WSL's C:\Windows\System32\bash.exe, which would run the
 * command inside Linux. This plugin registers the same tool name with an
 * explicit, probed Git Bash (MSYS2) executable instead.
 *
 * Zero third-party imports: the tool is registered as a plain object through
 * `ctx.tools.register` and everything else uses node: builtins — profile
 * node_modules may contain broken @deepseek-ai/* symlinks, so importing
 * those packages (including `defineTool`) would crash at load.
 *
 * `workingDirectory` is deliberately NOT a hard inject: the service is read
 * defensively inside execute() so a composition without it still gets a
 * working tool (falling back to process.cwd()).
 */

import { resolve as resolvePath } from 'node:path'
import {
  clampTimeoutMs,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  resolveShell,
  runBash,
} from './shell.js'

/** Cordis plugin name (diagnostics only; the loader row names the package). */
export const name = 'dsh-git-bash'

/** Hard dependency: without the tool registry this row registers nothing. */
export const inject = ['tools']

/**
 * Cooperative per-call budget for the shared timeout policy: the largest
 * internal timeout (600s) plus the 2s kill grace and spawn slack, so the
 * executor deadline never fires before our own kill ceremony finishes.
 */
const CALL_BUDGET_MS = MAX_TIMEOUT_MS + 10000

const TOOL_DESCRIPTION = 'Execute a bash command in Git Bash on Windows and return stdout, stderr, and the exit code. '
  + 'Each call runs in a fresh shell; pass `workdir` instead of using `cd`. '
  + 'This is MSYS2 Git Bash, not WSL: Windows paths work and drives appear as /d/…. '
  + 'Non-zero exit codes are normal results, not tool errors. '
  + 'Long output is truncated to its tail (64 KiB per stream). '
  + 'Provide `description` before `command` in the arguments.'

/** Model-facing parameter schema (raw JSON Schema, like defineTool compiles to). */
const PARAMETERS = {
  type: 'object',
  properties: {
    description: {
      type: 'string',
      description: 'Clear, concise description of what this command does in active voice, '
        + '5-10 words (shown in the UI). Examples: "ls" → "List files in current directory"; '
        + '"git status" → "Show working tree status".',
    },
    command: { type: 'string', description: 'The bash command to execute.' },
    workdir: {
      type: 'string',
      description: 'Working directory for this command. A relative path is resolved against the session working directory.',
    },
    timeoutMs: {
      type: 'number',
      description: 'Timeout in milliseconds: default 120000, capped at 600000. On expiry the process tree is killed and the result carries timedOut: true.',
    },
  },
  required: ['description', 'command'],
}

/** Canonical output schema enforced against every successful result value. */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['exitCode', 'stdout', 'stderr', 'timedOut'],
  properties: {
    exitCode: {
      type: 'integer',
      description: 'Process exit code; a non-zero code is a normal result, not a tool error.',
    },
    stdout: {
      type: 'string',
      description: 'Captured stdout, UTF-8 decoded; each stream keeps its last 64 KiB with a truncation notice.',
    },
    stderr: {
      type: 'string',
      description: 'Captured stderr, UTF-8 decoded; same 64 KiB tail cap as stdout.',
    },
    timedOut: {
      type: 'boolean',
      description: 'Whether the command was killed for exceeding timeoutMs.',
    },
  },
}

/** Validate raw model arguments; everything invalid fails the call loudly. */
function validateArgs(args) {
  if (typeof args !== 'object' || args === null) {
    throw new Error('invalid arguments: expected an object')
  }
  const { command, description, workdir, timeoutMs } = args
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new Error('invalid command: expected a non-empty string')
  }
  if (typeof description !== 'string' || description.trim().length === 0) {
    throw new Error('invalid description: expected a non-empty string')
  }
  if (workdir !== undefined && (typeof workdir !== 'string' || workdir.trim().length === 0)) {
    throw new Error('invalid workdir: expected a non-empty string, or omit it')
  }
  if (timeoutMs !== undefined) clampTimeoutMs(timeoutMs)
  return { command, description, workdir, timeoutMs }
}

/** The clamped timeout a call actually ran with (render must never throw). */
function effectiveTimeoutMs(args) {
  const raw = typeof args === 'object' && args !== null ? args.timeoutMs : undefined
  try {
    return clampTimeoutMs(raw)
  } catch {
    return DEFAULT_TIMEOUT_MS
  }
}

function stripTrailingNewlines(text) {
  return text.replace(/\n+$/, '')
}

/** Pure projection: stdout, optional [stderr] section, timeout line, exit marker. */
function renderResult(args, value) {
  const out = typeof value.stdout === 'string' ? value.stdout : ''
  const err = typeof value.stderr === 'string' ? value.stderr : ''
  const parts = []
  if (out !== '') parts.push(stripTrailingNewlines(out))
  if (err !== '') parts.push(`[stderr]\n${stripTrailingNewlines(err)}`)
  if (value.timedOut === true) parts.push(`[timed out after ${effectiveTimeoutMs(args)} ms]`)
  const exitCode = typeof value.exitCode === 'number' ? value.exitCode : 0
  parts.push(`[exit code: ${exitCode}]`)
  return parts.join('\n')
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} [config] - row config (unused; no knobs yet).
 * The type import is comment-only; no @deepseek-ai package is loaded.
 */
export function apply(ctx, config = {}) {
  // Resolve exactly once per apply; every call awaits the same promise, and
  // a resolution failure fails every call with the actionable message
  // instead of taking the whole composition down.
  const shellPromise = resolveShell()
  shellPromise.catch(error => {
    const message = `dsh-git-bash: ${error instanceof Error ? error.message : String(error)}`
    console.error(message)
    try {
      ctx.logger?.error(message)
    } catch {
      /* diagnostics only */
    }
  })

  ctx.tools.register({
    name: 'bash',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (args, value) => [{ type: 'text', text: renderResult(args, value) }],
    },
    timeoutMs: CALL_BUDGET_MS,
    async execute(args, exec) {
      const toolArgs = validateArgs(args)
      const shell = await shellPromise

      // Session working directory when available; tolerate its absence.
      let sessionCwd
      try {
        // Optional-service access must go through ctx.get() — the documented
        // accessor for services this plugin did not hard-inject (dsh-tool-bash
        // reads ctx.get('sandboxPolicy') the same way). A direct
        // ctx.workingDirectory property read returns undefined for undeclared
        // services, which silently degraded the default cwd to the host
        // process cwd (observed: C:\Users\laphe\.dsh\profiles\desktop).
        const workingDirectory = typeof ctx.get === 'function'
          ? ctx.get('workingDirectory')
          : ctx.workingDirectory
        if (workingDirectory !== undefined && exec.agent !== undefined) {
          sessionCwd = await workingDirectory.ensure(exec.agent, exec.signal)
        }
      } catch {
        // No working-directory service, no agent session, or ensure() failed.
      }
      const base = sessionCwd ?? process.cwd()
      const cwd = toolArgs.workdir === undefined ? base : resolvePath(base, toolArgs.workdir)

      return runBash(shell.path, {
        command: toolArgs.command,
        cwd,
        timeoutMs: clampTimeoutMs(toolArgs.timeoutMs),
        signal: exec.signal,
      })
    },
  })
}
