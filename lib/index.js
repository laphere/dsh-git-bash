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
 * Background jobs are opt-in by composition: the registry is read
 * defensively with `ctx.get('jobs')` and the tool swaps between a
 * foreground-only registration and a job-backed one as the registry comes
 * and goes. Without it the tool is exactly the foreground tool it always was.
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
  startBash,
  streamText,
  STREAM_LIMIT_BYTES,
} from './shell.js'
import {
  bashOutcome,
  detectRegistry,
  processJob,
  processSources,
  renderJobRead,
  ringDelta,
} from './jobs.js'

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

/** Cordis FiberState.ACTIVE — the numeric value the compiled cordis compares. */
const FIBER_STATE_ACTIVE = 2

const BASE_DESCRIPTION = 'Execute a bash command in Git Bash on Windows and return stdout, stderr, and the exit code. '
  + 'Each call runs in a fresh shell; pass `workdir` instead of using `cd`. '
  + 'This is MSYS2 Git Bash, not WSL: Windows paths work and drives appear as /d/…. '
  + 'Non-zero exit codes are normal results, not tool errors. '
  + 'Long output is truncated to its tail (64 KiB per stream). '
  + 'Provide `description` before `command` in the arguments.'

const BACKGROUND_DESCRIPTION_HINT = ' '
  + 'Pass `run_in_background` to start a long command as a background job and collect it with `job_output` / `job_kill`; '
  + 'a foreground command that outlives `timeoutMs` keeps running as that job.'

/** Model-facing parameter schema (raw JSON Schema, like defineTool compiles to). */
function parameters(background, promote) {
  return {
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
        description: promote
          ? 'Timeout in milliseconds: default 120000, capped at 600000. On expiry the command keeps running as a background job and the result carries its job id.'
          : 'Timeout in milliseconds: default 120000, capped at 600000. On expiry the process tree is killed and the result carries timedOut: true.',
      },
      ...(background ? {
        run_in_background: {
          type: 'boolean',
          description: 'Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies.',
        },
      } : {}),
    },
    required: ['description', 'command'],
  }
}

/** The foreground result: the tool's long-standing output contract. */
const FOREGROUND_OUTPUT = {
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
    stopped: {
      type: 'string',
      description: 'Present when an outside kill (a job_kill, a session stop) ended a foreground command; the reason is not a command failure.',
    },
  },
}

/** Canonical output schema: foreground, background acknowledgement, or a promoted wait. */
const OUTPUT_SCHEMA = {
  oneOf: [
    FOREGROUND_OUTPUT,
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'jobId'],
      properties: {
        kind: { type: 'string', const: 'background' },
        jobId: { type: 'string' },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'jobId', 'timeoutMs', 'output'],
      properties: {
        kind: { type: 'string', const: 'promoted' },
        jobId: { type: 'string' },
        timeoutMs: { type: 'number' },
        output: { type: 'string' },
      },
    },
  ],
}

/** Validate raw model arguments; everything invalid fails the call loudly. */
function validateArgs(args) {
  if (typeof args !== 'object' || args === null) {
    throw new Error('invalid arguments: expected an object')
  }
  const { command, description, workdir, timeoutMs, run_in_background: runInBackground } = args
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
  if (runInBackground !== undefined && typeof runInBackground !== 'boolean') {
    throw new Error(`invalid run_in_background: expected a boolean, got ${JSON.stringify(runInBackground)}`)
  }
  return { command, description, workdir, timeoutMs, runInBackground }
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

/** Pure projection: stdout, optional [stderr] section, timeout/stopped lines, exit marker. */
function renderForeground(args, value) {
  const out = typeof value.stdout === 'string' ? value.stdout : ''
  const err = typeof value.stderr === 'string' ? value.stderr : ''
  const parts = []
  if (out !== '') parts.push(stripTrailingNewlines(out))
  if (err !== '') parts.push(`[stderr]\n${stripTrailingNewlines(err)}`)
  if (value.timedOut === true) parts.push(`[timed out after ${effectiveTimeoutMs(args)} ms]`)
  if (typeof value.stopped === 'string' && value.stopped !== '') parts.push(`[stopped: ${value.stopped}]`)
  const exitCode = typeof value.exitCode === 'number' ? value.exitCode : 0
  parts.push(`[exit code: ${exitCode}]`)
  return parts.join('\n')
}

/** Pure projection across the output union. */
function renderResult(args, value) {
  if (typeof value === 'object' && value !== null && value.kind === 'background') {
    return `started background job ${value.jobId}`
  }
  if (typeof value === 'object' && value !== null && value.kind === 'promoted') {
    const body = typeof value.output === 'string' && value.output.length > 0
      ? (value.output.endsWith('\n') ? value.output : `${value.output}\n`)
      : ''
    return `${body}[still running after ${value.timeoutMs}ms; moved to background job ${value.jobId}]`
  }
  return renderForeground(args, value)
}

/** The structured abort the foreground paths throw when the caller cancels the call. */
function abortError() {
  const error = new Error('tool call aborted')
  error.name = 'AbortError'
  return error
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} [config] - row config (`enableRunInBackground`, `promoteOnTimeout`).
 * The type import is comment-only; no @deepseek-ai package is loaded.
 */
export function apply(ctx, config = {}) {
  const backgroundEnabled = config.enableRunInBackground ?? true
  // Keeping a timed-out command needs the whole background surface: the
  // registry itself at execution time, plus the job tools to collect/stop it.
  const promoteOnTimeout = (config.promoteOnTimeout ?? true) && backgroundEnabled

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

  /**
   * One registration of the `bash` tool. With a registry, every call
   * registers its process as a job at its start; without one the tool is
   * foreground-only and the timeout kills the command.
   */
  const bashTool = (jobs) => {
    const background = jobs !== undefined
    const promote = background && promoteOnTimeout

    /** Register the command as a job; the process spawns inside the starter, after admission. */
    const startJob = (registry, shell, toolArgs, exec, spec) => {
      let handle
      let stopped
      let hooks
      const id = registry.start({
        kind: 'bash',
        label: toolArgs.command,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        ...(exec.agent?.id !== undefined ? { owner: exec.agent.id } : {}),
        output: processSources(() => handle),
        run: () => {
          const job = processJob(
            (signal) => {
              handle = startBash(shell.path, { ...spec, signal })
              return handle
            },
            started => bashOutcome(started.settlement),
          )
          hooks = job
          return {
            done: job.done,
            // A kill from outside this call (the human's, a parallel job_kill)
            // reaches the process here; its reason is what the model reads.
            cancel: (reason) => {
              stopped = reason
              job.cancel(reason)
            },
          }
        },
      })
      return { id, handle: () => handle, stopped: () => stopped, failure: () => hooks?.failure() }
    }

    /** Wait on a registered foreground command until it settles or the timeout passes. */
    const waitOnJob = async (registry, shell, attached, exec, spec) => {
      const owner = exec.agent?.id
      const timeoutMs = clampTimeoutMs(spec.timeoutMs)
      /**
       * Stop the job on this call's own account and stay on it until it
       * settles, so the settlement is awaited and no completion notice
       * follows a result this call already carries; the record then leaves
       * with the call, as the model never saw the id.
       */
      const stop = async (reason) => {
        registry.kill(attached.id, owner, reason)
        const settled = await registry.wait(attached.id, timeoutMs, owner)
        if (settled.status !== 'running' && settled.status !== 'stopping') registry.remove(attached.id, owner)
        return settled
      }
      let view
      try {
        view = await registry.wait(attached.id, timeoutMs, owner, exec.signal)
      } catch (error) {
        // A wait on the caller's own live job rejects for the caller's abort;
        // the model's call is over, so the command goes with it. Any other
        // rejection (an unknown/foreign job) is not ours to reclassify.
        if (exec.signal?.aborted) {
          await stop('tool call aborted')
          throw abortError()
        }
        throw error
      }
      if (view.status === 'running' || view.status === 'stopping') {
        const handle = attached.handle()
        if (handle === undefined) {
          // The wait expired while preparation still ran: nothing is running
          // to keep, so this is the deadline's preparation timeout.
          await stop('timed out during preparation')
          return {
            exitCode: 1,
            stdout: '',
            stderr: '',
            timedOut: true,
          }
        }
        // The wait timed out: the job keeps running. One consuming read seeds
        // the result with the output so far, so `job_output` continues exactly
        // where this result stops.
        const read = registry.read(attached.id, owner)
        const spillPaths = read.job?.output?.spillPaths ?? []
        const hasGap = read.chunks.some(chunk => chunk.channel !== 'log' && chunk.gapBefore === true)
        return {
          kind: 'promoted',
          jobId: attached.id,
          timeoutMs,
          output: renderJobRead(ringDelta(read.chunks), read.lossy, spillPaths, hasGap),
        }
      }
      // Settled while the call waited: the model never saw the id, so the
      // record leaves the registry with this result.
      registry.remove(attached.id, owner)
      const handle = attached.handle()
      if (handle === undefined) {
        const failure = attached.failure()
        throw failure === undefined ? new Error(view.detail ?? 'bash job failed') : failure.error
      }
      const settlement = handle.settlement
      if (settlement === null || settlement === undefined) {
        // A teardown-forced failure can settle the record before the handle's
        // done resolves; the terminal detail is the only thing left to report.
        throw new Error(view.detail ?? 'bash job failed')
      }
      if (settlement.status === 'failed' && settlement.error !== undefined) {
        throw new Error(`failed to run bash (${shell.path}): ${settlement.error.message}`)
      }
      const stopped = attached.stopped()
      return {
        exitCode: settlement.exitCode ?? 1,
        stdout: streamText(handle.stdout.tail(STREAM_LIMIT_BYTES)),
        stderr: streamText(handle.stderr.tail(STREAM_LIMIT_BYTES)),
        timedOut: false,
        ...(stopped !== undefined ? { stopped } : {}),
      }
    }

    return {
      name: 'bash',
      description: BASE_DESCRIPTION + (background ? BACKGROUND_DESCRIPTION_HINT : ''),
      parameters: parameters(background, promote),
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
        const spec = {
          command: toolArgs.command,
          cwd,
          timeoutMs: clampTimeoutMs(toolArgs.timeoutMs),
        }

        if (toolArgs.runInBackground === true) {
          if (!backgroundEnabled) {
            throw new Error('run_in_background is disabled for this deployment (enableRunInBackground: false)')
          }
          if (jobs === undefined) {
            throw new Error('background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs')
          }
          if (exec.signal?.aborted) throw abortError()
          return { kind: 'background', jobId: startJob(jobs, shell, toolArgs, exec, spec).id }
        }

        // A foreground call is a job the tool waits on, so the command is
        // visible and killable from the moment it starts and outlives the
        // wait when the timeout passes. Admission refused at the start (the
        // owner's job limit, no controller) runs the command under the
        // timeout kill instead, exactly as a composition without a registry.
        if (jobs !== undefined && promote) {
          let attached
          try {
            attached = startJob(jobs, shell, toolArgs, exec, spec)
          } catch (error) {
            try {
              ctx.logger?.warn(`bash: job registration refused, running in the foreground with the timeout kill instead: ${String(error)}`)
            } catch {
              /* diagnostics only */
            }
          }
          if (attached !== undefined) return waitOnJob(jobs, shell, attached, exec, spec)
        }

        return runBash(shell.path, {
          command: toolArgs.command,
          cwd,
          timeoutMs: clampTimeoutMs(toolArgs.timeoutMs),
          signal: exec.signal,
        })
      },
    }
  }

  // The background surface follows the registry. The foreground-only variant
  // registers now unless a registry is already composed, the job-backed
  // variant replaces it for as long as `ctx.jobs` is present, and the
  // foreground-only one returns when the registry unloads while this plugin
  // stays. Both registrations belong to this plugin's own fiber.
  if (!backgroundEnabled) {
    ctx.tools.register(bashTool(undefined))
    return
  }
  let foregroundOnly = detectRegistry(ctx) === undefined
    ? ctx.tools.register(bashTool(undefined))
    : undefined
  ctx.inject(['jobs'], (jobCtx) => {
    foregroundOnly?.()
    foregroundOnly = undefined
    // Re-check the shape here too: a partially-composed `jobs` must not yield
    // a tool that advertises a background surface it cannot serve.
    const unregister = ctx.tools.register(bashTool(detectRegistry(jobCtx)))
    jobCtx.effect(() => () => {
      unregister()
      if (ctx.fiber.state === FIBER_STATE_ACTIVE) {
        foregroundOnly = ctx.tools.register(bashTool(undefined))
      }
    })
  })
}
