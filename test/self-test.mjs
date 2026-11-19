/**
 * dsh-git-bash self-test — `node test/self-test.mjs`, zero dependencies.
 *
 * Covers the acceptance list: resolves real Git Bash (MSYS), rejects WSL
 * bash, runs echo, passes exit codes through, times out by killing, honors
 * workdir — plus stderr separation, UTF-8 decoding, tail truncation, and
 * the workdir existence guard. The background half drives the tool through
 * a fake `ctx.jobs` registry: `run_in_background` returns an id, a
 * foreground command that outlives its timeout is promoted and keeps
 * running with readable output, and a composition without a registry stays
 * foreground-only. The foreground-job lifecycle is covered too: finishing
 * inside the timeout returns the foreground contract and drops the record,
 * an external kill reports `stopped` with its reason, a caller abort rejects
 * with AbortError and cleans up, a refused admission falls back to the
 * timeout kill, `enableRunInBackground:false` hides the parameter, job-path
 * reads keep stdout and `[stderr]` apart, an evicted ring head surfaces the
 * dropped-output notice, a multi-byte character split across writes is held
 * back and delivered whole, and a producer-side gap raises the same notice.
 */

import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { dirname, join as joinPath, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  STREAM_LIMIT_BYTES,
  StreamWindow,
  candidateBashPaths,
  probeBash,
  resolveShell,
  runBash,
  startBash,
} from '../lib/shell.js'
import { processSources, renderJobRead, ringDelta } from '../lib/jobs.js'
import { apply } from '../lib/index.js'

const root = resolvePath(dirname(fileURLToPath(import.meta.url)), '..')

// An env view that can shadow variables WITHOUT losing PATH: a plain
// {...process.env} spread is case-sensitive while this machine's env block
// stores the raw casing `Path`, so the spread silently drops PATH and the
// PATH-based detection chain never runs. A prototype view keeps the live
// case-insensitive process.env lookups and lets tests shadow DSH_BASH_PATH.
function envView(overrides = {}) {
  const view = Object.create(process.env)
  Object.assign(view, overrides)
  return view
}

const plainEnv = envView({ DSH_BASH_PATH: undefined })

let passed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures.push(name)
    console.error(`  FAIL ${name}`)
    console.error(`       ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log(`node ${process.version} — dsh-git-bash self-test in ${root}`)
console.log(`candidates (default chain): ${candidateBashPaths(plainEnv).join(' ; ')}`)

// ---------------------------------------------------------------- resolve

let shell
await test('resolveShell() finds Git Bash reporting msys (never WSL)', async () => {
  shell = await resolveShell(plainEnv)
  assert.match(shell.uname, /msys/i, `uname -o must report Msys, got: ${shell.uname}`)
  assert.match(shell.version, /^GNU bash/, `--version must identify bash, got: ${shell.version}`)
  const path = shell.path.toLowerCase()
  assert.ok(path.endsWith('bash.exe'), `resolved path must be bash.exe, got: ${shell.path}`)
  assert.ok(!path.includes('system32'), `must not resolve to WSL bash (System32), got: ${shell.path}`)
  assert.ok(path.includes('git'), `expected a Git for Windows install, got: ${shell.path}`)
  console.log(`       resolved: ${shell.path}`)
  console.log(`       version : ${shell.version}`)
  console.log(`       uname -o: ${shell.uname}`)
})

await test('the WSL bash probe is rejected outright', async () => {
  const probe = await probeBash('C:\\Windows\\System32\\bash.exe')
  assert.equal(probe.ok, false, `WSL bash must fail the probe, got: ${JSON.stringify(probe)}`)
  console.log(`       reason: ${probe.reason}`)
})

await test('a DSH_BASH_PATH pointing at WSL is skipped, never selected', async () => {
  const result = await resolveShell(envView({ DSH_BASH_PATH: 'C:\\Windows\\System32\\bash.exe' }))
  assert.ok(
    !result.path.toLowerCase().includes('system32'),
    `WSL bash must never be selected, got: ${result.path}`,
  )
  assert.match(result.uname, /msys/i)
})

await test('resolveShell() honors DSH_BASH_PATH first', async () => {
  const again = await resolveShell(envView({ DSH_BASH_PATH: shell.path }))
  assert.equal(again.path.toLowerCase(), shell.path.toLowerCase())
})

await test('timeout constants match the tool contract', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 120000)
  assert.equal(MAX_TIMEOUT_MS, 600000)
})

// ---------------------------------------------------------------- execute

await test('echo runs in Git Bash and returns stdout', async () => {
  const result = await runBash(shell.path, { command: 'echo hello', cwd: root, timeoutMs: 30000 })
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout.trim(), 'hello')
  assert.equal(result.timedOut, false)
})

await test('stderr is captured separately from stdout', async () => {
  const result = await runBash(shell.path, { command: 'echo oops 1>&2; echo fine', cwd: root })
  assert.equal(result.exitCode, 0)
  assert.match(result.stderr, /oops/)
  assert.doesNotMatch(result.stdout, /oops/)
  assert.match(result.stdout, /fine/)
})

await test('output decodes as UTF-8', async () => {
  const result = await runBash(shell.path, { command: "printf '中文-ok\\n'", cwd: root })
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout, /中文-ok/)
})

await test('non-zero exit codes are normal results, not errors', async () => {
  const result = await runBash(shell.path, { command: 'exit 42', cwd: root })
  assert.equal(result.exitCode, 42)
  assert.equal(result.timedOut, false)
})

await test('workdir decides the process working directory', async () => {
  const result = await runBash(shell.path, { command: 'pwd', cwd: root })
  assert.equal(result.exitCode, 0)
  const printed = result.stdout.trim()
  assert.ok(
    printed.endsWith('dsh-git-bash'),
    `pwd should run inside the plugin root, got: ${printed}`,
  )
})

await test('a missing workdir fails fast with a clear error', async () => {
  const missing = joinPath(tmpdir(), `dsh-git-bash-missing-${Date.now()}`)
  await assert.rejects(
    () => runBash(shell.path, { command: 'pwd', cwd: missing }),
    /does not exist|not a directory/,
  )
})

await test('overflowing stdout keeps the tail with a truncation notice', async () => {
  const result = await runBash(shell.path, {
    command: 'for i in $(seq 1 30000); do echo "line $i"; done',
    cwd: root,
    timeoutMs: 60000,
  })
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout, /\[truncated: kept the last \d+ of \d+ bytes\]/)
  assert.match(result.stdout, /line 30000/, 'the kept tail must contain the final lines')
  const bytes = Buffer.byteLength(result.stdout, 'utf8')
  assert.ok(bytes <= 70 * 1024, `stdout must stay near the 64 KiB cap, got ${bytes} bytes`)
})

await test('timeout kills the process and marks timedOut', async () => {
  const startedAt = Date.now()
  const result = await runBash(shell.path, { command: 'sleep 15', cwd: root, timeoutMs: 800 })
  const elapsed = Date.now() - startedAt
  assert.equal(result.timedOut, true)
  assert.notEqual(result.exitCode, 0)
  assert.ok(elapsed < 10000, `should settle shortly after the 800 ms timeout, took ${elapsed} ms`)
})

// ------------------------------------------------------- background jobs

/**
 * A minimal in-process stand-in for `ctx.jobs`, faithful where the tool
 * touches it: `start` admits and runs the starter, `wait` bounds a wait and
 * reports `running` on expiry, `read` consumes the pumped ring, `kill`
 * forwards to the producer's cancel, `remove` drops the record.
 */
class FakeRegistry {
  constructor({ ringLimitBytes = Number.POSITIVE_INFINITY } = {}) {
    this.jobs = new Map()
    this.sequence = 0
    // Retention of the pumped ring. Infinity (the default) keeps every chunk,
    // which is what the whole-suite reads assume; a finite bound evicts whole
    // head chunks so a read can report that bytes were dropped unread.
    this.ringLimitBytes = ringLimitBytes
  }

  start(spec) {
    const id = `bash-${String(++this.sequence).padStart(16, '0')}`
    const job = {
      id,
      kind: spec.kind,
      label: spec.label,
      owner: spec.owner,
      status: 'running',
      detail: undefined,
      chunks: [],
      total: 0,
      retainedBytes: 0,
      evictedBytes: 0,
      modelCursor: 0,
      sources: spec.output ?? [],
      pumpCursors: (spec.output ?? []).map(() => 0),
      spillPaths: [],
      cancel: null,
      done: null,
    }
    const hooks = spec.run({
      id,
      append: (text, options) => this.append(job, text, options),
      updateProgress: () => {},
    })
    job.cancel = hooks.cancel
    job.done = hooks.done
    this.jobs.set(id, job)
    job.done.then((outcome) => {
      job.status = outcome.status
      job.detail = outcome.detail
    }).catch(() => {
      job.status = 'failed'
    })
    job.pump = setInterval(() => this.drain(job), 10)
    job.pump.unref?.()
    return id
  }

  append(job, text, options = {}) {
    if (text.length === 0) return
    const bytes = Buffer.byteLength(text, 'utf8')
    job.chunks.push({
      at: job.total,
      text,
      bytes,
      ...(options.channel !== undefined ? { channel: options.channel } : {}),
      ...(options.gapBefore !== undefined ? { gapBefore: options.gapBefore } : {}),
    })
    job.total += bytes
    job.retainedBytes += bytes
    while (job.chunks.length > 0 && job.retainedBytes > this.ringLimitBytes) {
      const head = job.chunks.shift()
      job.retainedBytes -= head.bytes
      job.evictedBytes += head.bytes
    }
  }

  drain(job) {
    job.sources.forEach((source, index) => {
      const read = source.read(job.pumpCursors[index])
      job.pumpCursors[index] = read.nextOffset
      if (read.text.length > 0) {
        this.append(job, read.text, { channel: source.channel, gapBefore: read.lossy })
      }
    })
  }

  get(id) {
    const job = this.jobs.get(id)
    if (job === undefined) throw new Error(`unknown job: ${id}`)
    return job
  }

  view(job) {
    return {
      id: job.id,
      kind: job.kind,
      label: job.label,
      status: job.status,
      detail: job.detail,
      output: { total: job.total, earliest: job.evictedBytes, spillPaths: job.spillPaths },
    }
  }

  async wait(id, timeoutMs, caller, signal) {
    const job = this.get(id)
    const deadline = Date.now() + timeoutMs
    while (job.status === 'running' || job.status === 'stopping') {
      if (signal?.aborted) {
        const error = new Error('tool call aborted')
        error.name = 'AbortError'
        throw error
      }
      if (Date.now() >= deadline) return this.view(job)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return this.view(job)
  }

  read(id, caller) {
    const job = this.get(id)
    // Bytes before the model cursor that the ring evicted are lost to this
    // reader; that is what `lossy` reports (the chunks themselves stay tail-only).
    const lossy = job.evictedBytes > job.modelCursor
    const chunks = job.chunks
      .filter(chunk => chunk.at >= job.modelCursor)
      .map(chunk => ({
        at: chunk.at,
        text: chunk.text,
        ...(chunk.channel !== undefined ? { channel: chunk.channel } : {}),
        ...(chunk.gapBefore !== undefined ? { gapBefore: chunk.gapBefore } : {}),
      }))
    job.modelCursor = job.total
    return { chunks, lossy, job: this.view(job), result: undefined }
  }

  kill(id, caller, reason) {
    const job = this.get(id)
    if (job.status !== 'running' && job.status !== 'stopping') return 'already-finished'
    job.status = 'stopping'
    try {
      job.cancel?.(reason)
    } catch {
      /* the producer contract says cancel eventually settles done */
    }
    job.done.then((outcome) => {
      job.status = outcome.status
      job.detail = outcome.detail
    }).catch(() => {
      job.status = 'failed'
    })
    return 'requested'
  }

  remove(id, caller) {
    this.jobs.delete(id)
  }
}

/** A plugin context with just enough surface for `apply`. */
function fakeCtx({ jobs } = {}) {
  const registered = []
  const ctx = {
    logger: { error() {}, warn() {} },
    get(name) {
      return name === 'jobs' ? jobs : undefined
    },
    inject(deps, callback) {
      if (deps.includes('jobs') && jobs !== undefined) {
        // The real injected context is a cordis Context: it exposes `get`.
        callback({ jobs, get: name => (name === 'jobs' ? jobs : undefined), effect() {} })
      }
    },
    fiber: { state: 2 },
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {
          const index = registered.indexOf(definition)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
  }
  ctx.registered = registered
  return ctx
}

function makeExec(overrides = {}) {
  return {
    callId: 'call-1',
    rootCallId: 'root-1',
    agent: { id: 'session-1' },
    signal: new AbortController().signal,
    ...overrides,
  }
}

/**
 * Poll a predicate until it holds. The kill/abort tests must observe a state
 * the tool reaches on its own schedule, so they wait for it instead of sleeping
 * for a fixed interval that could be too short (flaky) or too long (slow).
 */
async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/**
 * Wrap `registry.start` so a test learns the id while `execute()` is still
 * pending, without racing the tool's own synchronous admission.
 */
function captureJobId(registry) {
  const state = { id: undefined }
  const realStart = registry.start.bind(registry)
  registry.start = spec => {
    state.id = realStart(spec)
    return state.id
  }
  return state
}

await test('run_in_background returns a job id at once and job_output can read it', async () => {
  const registry = new FakeRegistry()
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')
  assert.ok(tool, 'the bash tool must be registered')
  assert.ok(tool.parameters.properties.run_in_background, 'run_in_background must be advertised with a registry')

  const startedAt = Date.now()
  const value = await tool.execute({
    description: 'Run a background command',
    command: 'echo bg-start; sleep 1; echo bg-end',
    run_in_background: true,
  }, makeExec())
  assert.equal(value.kind, 'background')
  assert.match(value.jobId, /^bash-/, `expected a bash job id, got ${value.jobId}`)
  assert.ok(Date.now() - startedAt < 1000, 'the acknowledgement must return immediately')

  const view = await registry.wait(value.jobId, 15000, 'session-1')
  assert.equal(view.status, 'completed', `job should complete, got ${JSON.stringify(view)}`)
  const read = registry.read(value.jobId, 'session-1')
  const text = read.chunks.map(chunk => chunk.text).join('')
  assert.match(text, /bg-start/, `pumped stdout must carry the first line, got ${JSON.stringify(text)}`)
  assert.match(text, /bg-end/, `pumped stdout must carry the last line, got ${JSON.stringify(text)}`)
})

await test('a foreground command that outlives its timeout is promoted and keeps running', async () => {
  const registry = new FakeRegistry()
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')

  const startedAt = Date.now()
  const value = await tool.execute({
    description: 'Run a long command',
    command: 'echo promoted-start; sleep 2; echo promoted-end',
    timeoutMs: 600,
  }, makeExec())
  const elapsed = Date.now() - startedAt
  assert.equal(value.kind, 'promoted', `expected a promoted result, got ${JSON.stringify(value)}`)
  assert.match(value.jobId, /^bash-/)
  assert.ok(elapsed < 2500, `promotion should return near the 600 ms timeout, took ${elapsed} ms`)
  assert.match(value.output, /promoted-start/, `the seeded output must carry the first line, got ${JSON.stringify(value.output)}`)

  // The process was NOT killed: the job is still running after the wait expired.
  assert.equal(registry.get(value.jobId).status, 'running')
  const view = await registry.wait(value.jobId, 15000, 'session-1')
  assert.equal(view.status, 'completed')
  const read = registry.read(value.jobId, 'session-1')
  const text = read.chunks.map(chunk => chunk.text).join('')
  assert.match(text, /promoted-end/, `the job must finish and its tail must be readable, got ${JSON.stringify(text)}`)
})

await test('a promoted foreground call renders the still-running marker', async () => {
  const registry = new FakeRegistry()
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')
  const value = await tool.execute({
    description: 'Run a long command',
    command: 'sleep 2',
    timeoutMs: 400,
  }, makeExec())
  const text = tool.output.render({ timeoutMs: 400 }, value)[0].text
  assert.match(text, /\[still running after 400ms; moved to background job bash-/)
})

await test('without a registry the tool stays foreground-only and still times out', async () => {
  const ctx = fakeCtx({ jobs: undefined })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')
  assert.equal(tool.parameters.properties.run_in_background, undefined, 'run_in_background must be hidden without a registry')

  const startedAt = Date.now()
  const value = await tool.execute({
    description: 'Run a sleep',
    command: 'echo fg; sleep 5',
    timeoutMs: 500,
  }, makeExec())
  const elapsed = Date.now() - startedAt
  assert.equal(value.timedOut, true, 'the foreground timeout must still kill')
  assert.ok(elapsed < 3000, `the kill should settle near the timeout, took ${elapsed} ms`)
  assert.match(value.stdout, /fg/)
})

await test('promoteOnTimeout:false keeps the foreground deadline kill with a registry present', async () => {
  const registry = new FakeRegistry()
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx, { promoteOnTimeout: false })
  const tool = ctx.registered.find(definition => definition.name === 'bash')
  const value = await tool.execute({
    description: 'Run a sleep',
    command: 'sleep 5',
    timeoutMs: 400,
  }, makeExec())
  assert.equal(value.timedOut, true)
  assert.equal(value.kind, undefined, 'a deadline-killed call must not produce a job handle')
  assert.equal(registry.jobs.size, 0, 'no job may be left behind')
})

await test('a foreground job that finishes inside its timeout returns the foreground contract', async () => {
  const registry = new FakeRegistry()
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')

  const args = {
    description: 'Run a quick command',
    command: 'echo job-out; echo job-err 1>&2',
    timeoutMs: 15000,
  }
  const value = await tool.execute(args, makeExec())

  assert.equal(value.kind, undefined, 'a settled foreground job must not answer with a job handle')
  assert.equal(value.exitCode, 0)
  assert.match(value.stdout, /job-out/)
  assert.match(value.stderr, /job-err/)
  assert.doesNotMatch(value.stdout, /job-err/, 'the stderr channel must stay out of stdout')
  assert.equal(value.timedOut, false)
  assert.equal(registry.jobs.size, 0, 'the settled record must leave the registry with the call')

  const text = tool.output.render(args, value)[0].text
  assert.ok(
    text.endsWith('[exit code: 0]'),
    `rendered text must end with the exit marker, got ${JSON.stringify(text)}`,
  )
  assert.match(text, /\[stderr\]\njob-err/)
})

await test('an external kill during a foreground wait reports stopped with its reason', async () => {
  const registry = new FakeRegistry()
  const started = captureJobId(registry)
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')

  const pending = tool.execute({
    description: 'Run a long command',
    command: 'sleep 5',
    timeoutMs: 5000,
  }, makeExec())

  await waitFor(() => started.id !== undefined, 'the job id to be registered')
  assert.equal(registry.get(started.id).status, 'running', 'the command must still be running when killed')
  registry.kill(started.id, 'session-1', 'human job_kill')

  const value = await pending
  assert.equal(value.stopped, 'human job_kill', `expected the kill reason on the result, got ${JSON.stringify(value)}`)
  assert.equal(value.timedOut, false, 'an external kill is not a timeout')
  assert.equal(registry.jobs.size, 0, 'the killed record must leave the registry with the call')

  const text = tool.output.render({ timeoutMs: 5000 }, value)[0].text
  assert.match(text, /\[stopped: human job_kill\]/)
})

await test('aborting the caller signal during a foreground wait rejects with AbortError and cleans up', async () => {
  const registry = new FakeRegistry()
  const started = captureJobId(registry)
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')
  const controller = new AbortController()

  const pending = tool.execute({
    description: 'Run a long command',
    command: 'sleep 5',
    timeoutMs: 5000,
  }, makeExec({ signal: controller.signal }))

  await waitFor(() => started.id !== undefined, 'the job id to be registered')
  controller.abort()

  const failure = await pending.then(() => null, error => error)
  assert.ok(failure instanceof Error, 'the aborted call must reject, not resolve')
  assert.equal(failure.name, 'AbortError')
  assert.equal(failure.message, 'tool call aborted')
  assert.equal(registry.jobs.size, 0, 'the aborted job must be stopped and removed')
})

await test('a registry that refuses start falls back to the foreground timeout kill', async () => {
  const registry = new FakeRegistry()
  let admissions = 0
  const realStart = registry.start.bind(registry)
  registry.start = spec => {
    admissions += 1
    if (admissions === 1) throw new Error('job limit reached')
    return realStart(spec)
  }
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')

  const startedAt = Date.now()
  const value = await tool.execute({
    description: 'Run a sleep',
    command: 'echo fallback; sleep 3',
    timeoutMs: 400,
  }, makeExec())
  const elapsed = Date.now() - startedAt

  assert.equal(admissions, 1, 'the refused admission must not be retried as a job')
  assert.equal(value.kind, undefined)
  assert.equal(value.timedOut, true, 'the foreground deadline must still kill')
  assert.match(value.stdout, /fallback/)
  assert.equal(registry.jobs.size, 0, 'no job may be left behind by the refused admission')
  assert.ok(elapsed < 2000, `the fallback kill should settle near the timeout, took ${elapsed} ms`)
})

await test('enableRunInBackground:false hides run_in_background and rejects a forced call', async () => {
  const registry = new FakeRegistry()
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx, { enableRunInBackground: false })
  const tool = ctx.registered.find(definition => definition.name === 'bash')

  assert.equal(
    tool.parameters.properties.run_in_background,
    undefined,
    'run_in_background must not be advertised when the background surface is disabled',
  )

  const failure = await tool.execute({
    description: 'Try a background command',
    command: 'echo nope',
    run_in_background: true,
  }, makeExec()).then(() => null, error => error)

  assert.ok(failure instanceof Error, 'a forced background call must be rejected')
  assert.match(failure.message, /run_in_background is disabled for this deployment/)
  assert.equal(registry.jobs.size, 0, 'a rejected background call must not register a job')
})

await test('the job path keeps stdout and [stderr] separate when a command writes both', async () => {
  const registry = new FakeRegistry()
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')

  const value = await tool.execute({
    description: 'Write to both streams',
    command: 'echo out-one; echo err-one 1>&2; sleep 0.2; echo out-two; echo err-two 1>&2',
    run_in_background: true,
  }, makeExec())
  assert.equal(value.kind, 'background')

  await waitFor(() => {
    const job = registry.get(value.jobId)
    return job.status !== 'running' && job.status !== 'stopping'
  }, 'the two-stream job to settle')
  registry.drain(registry.get(value.jobId))
  const read = registry.read(value.jobId, 'session-1')

  assert.ok(read.chunks.some(chunk => chunk.channel === 'stdout'), 'stdout must be pumped under its own channel')
  assert.ok(read.chunks.some(chunk => chunk.channel === 'stderr'), 'stderr must be pumped under its own channel')

  const delta = ringDelta(read.chunks)
  const separator = delta.indexOf('[stderr]')
  assert.ok(separator > 0, `expected a [stderr] section after stdout, got ${JSON.stringify(delta)}`)
  const stdoutPart = delta.slice(0, separator)
  const stderrPart = delta.slice(separator)
  assert.match(stdoutPart, /out-one/)
  assert.match(stdoutPart, /out-two/)
  assert.doesNotMatch(stdoutPart, /err-one|err-two/, 'stderr text must not leak into the stdout section')
  assert.match(stderrPart, /err-one/)
  assert.match(stderrPart, /err-two/)
})

await test('a lossy registry read surfaces the dropped-output notice', async () => {
  const registry = new FakeRegistry({ ringLimitBytes: 96 })
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')

  const value = await tool.execute({
    description: 'Fill the output ring',
    command: 'for i in $(seq 1 40); do echo "filler-$i"; done',
    run_in_background: true,
  }, makeExec())

  await waitFor(() => {
    const job = registry.get(value.jobId)
    return job.status !== 'running' && job.status !== 'stopping'
  }, 'the fill job to settle')
  registry.drain(registry.get(value.jobId))
  const read = registry.read(value.jobId, 'session-1')

  assert.equal(read.lossy, true, 'the fake ring must report bytes evicted before the model cursor')
  const text = renderJobRead(ringDelta(read.chunks), read.lossy, read.job?.output?.spillPaths ?? [])
  assert.match(text, /some output was dropped from memory/, `expected the dropped-output notice, got ${JSON.stringify(text)}`)
})

await test('startBash exposes byte-offset readers for the job pump', async () => {
  const handle = startBash(shell.path, {
    command: 'printf abc; printf def 1>&2; sleep 0.2; printf ghi',
    cwd: root,
  })
  const settlement = await handle.done
  assert.equal(settlement.status, 'completed')
  assert.equal(settlement.exitCode, 0)

  const out = handle.observed.stdout.readFrom(0)
  assert.equal(out.text, 'abcghi')
  assert.equal(out.nextOffset, 6)
  assert.equal(out.lossy, false)
  const tail = handle.observed.stdout.readFrom(3)
  assert.equal(tail.text, 'ghi')
  assert.equal(tail.lossy, false)
  const err = handle.observed.stderr.readFrom(0)
  assert.equal(err.text, 'def')

  // Before the spawn the source answers empty without moving the cursor.
  const sources = processSources(() => undefined)
  const early = sources[0].read(7)
  assert.deepEqual(early, { text: '', nextOffset: 7, lossy: false })
})

await test('the 64 KiB tail contract still holds on a job-backed handle', async () => {
  const handle = startBash(shell.path, {
    command: 'for i in $(seq 1 30000); do echo "line $i"; done',
    cwd: root,
  })
  await handle.done
  const capture = handle.stdout.tail(STREAM_LIMIT_BYTES)
  assert.equal(capture.truncated, true)
  assert.match(capture.text, /line 30000/)
  assert.ok(capture.keptBytes <= STREAM_LIMIT_BYTES)
})

await test('a UTF-8 character split across writes is held back and delivered whole', async () => {
  const handle = startBash(shell.path, {
    command: "printf '\\xe4\\xb8'; sleep 0.4; printf '\\xad\\n'",
    cwd: root,
  })
  await waitFor(() => handle.stdout.total >= 2, 'the leading half of the character')
  const early = handle.observed.stdout.readFrom(0)
  assert.equal(early.text, '', `a partial sequence must not decode, got ${JSON.stringify(early.text)}`)
  assert.equal(early.nextOffset, 0, 'the cursor must not advance past a partial sequence')

  await handle.done
  const full = handle.observed.stdout.readFrom(0)
  assert.equal(full.text, '中\n')
  assert.equal(full.nextOffset, 4)
})

await test('the background channel keeps a split CJK character whole', async () => {
  const registry = new FakeRegistry()
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')

  const value = await tool.execute({
    description: 'Split a CJK character across writes',
    command: "printf '\\xe4\\xb8'; sleep 0.3; printf '\\xad\\n'",
    run_in_background: true,
  }, makeExec())
  assert.equal(value.kind, 'background')

  await waitFor(() => {
    const job = registry.get(value.jobId)
    return job.status !== 'running' && job.status !== 'stopping'
  }, 'the split-character job to settle')
  registry.drain(registry.get(value.jobId))
  const read = registry.read(value.jobId, 'session-1')
  const text = ringDelta(read.chunks)
  assert.equal(text.trim(), '中', `expected the split character whole, got ${JSON.stringify(text)}`)
})

await test('a bounded window never decodes from a continuation byte', () => {
  // Deterministic PRNG so a failure is reproducible.
  let state = 0x12345678
  const random = () => {
    state |= 0
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
  const window = new StreamWindow(8)
  const text = '中文-ok😀'.repeat(40)
  const bytes = Buffer.from(text, 'utf8')
  const chunks = []
  let cursor = 0
  let offset = 0
  while (offset < bytes.length) {
    const size = 1 + Math.floor(random() * 7)
    window.push(bytes.subarray(offset, offset + size))
    offset += size
    const read = window.readFrom(cursor)
    assert.ok(read.nextOffset >= cursor, 'the cursor must never move backwards')
    assert.ok(read.nextOffset <= window.total, 'the cursor must stay within the stream')
    assert.doesNotMatch(read.text, /�/, `delivered text must be whole UTF-8, got ${JSON.stringify(read.text)}`)
    chunks.push(read.text)
    cursor = read.nextOffset
  }
  window.seal()
  const tail = window.readFrom(cursor)
  assert.doesNotMatch(tail.text, /�/)
  assert.equal(tail.nextOffset, window.total, 'the sealed read must reach the end of the stream')
  chunks.push(tail.text)
  assert.ok(
    chunks.every(chunk => chunk === '' || text.includes(chunk)),
    'each delivered chunk must be a contiguous slice of the source',
  )
})

await test('a trailing incomplete UTF-8 sequence is flushed at stream end', async () => {
  const handle = startBash(shell.path, {
    command: "printf 'ok\\n\\xe4\\xb8'",
    cwd: root,
  })
  await handle.done
  const read = handle.observed.stdout.readFrom(0)
  assert.equal(read.text, 'ok\n�', `expected the truncated sequence to surface, got ${JSON.stringify(read.text)}`)
  assert.equal(read.nextOffset, handle.stdout.total)
})

await test('a producer-side gap surfaces the dropped-output notice', () => {
  const delta = ringDelta([{ channel: 'stdout', text: 'abc', gapBefore: true }])
  assert.match(renderJobRead(delta, false, [], true), /some output was dropped from memory/)
  assert.doesNotMatch(renderJobRead(delta, false, [], false), /dropped from memory/)
})

await test('a non-abort wait rejection is not reclassified as a caller abort', async () => {
  const registry = new FakeRegistry()
  const ctx = fakeCtx({ jobs: registry })
  apply(ctx)
  const tool = ctx.registered.find(definition => definition.name === 'bash')
  const realWait = registry.wait.bind(registry)
  registry.wait = () => { throw new Error('JOB_FOREIGN_SESSION') }

  const failure = await tool.execute({
    description: 'Run a command',
    command: 'sleep 1',
    timeoutMs: 5000,
  }, makeExec()).then(() => null, error => error)

  assert.ok(failure instanceof Error, 'the call must reject')
  assert.match(failure.message, /JOB_FOREIGN_SESSION/)
  assert.notEqual(failure.name, 'AbortError', 'only a caller abort may become AbortError')
  registry.wait = realWait
})

await test('runBash still treats a non-positive timeout as an immediate deadline', async () => {
  const startedAt = Date.now()
  const result = await runBash(shell.path, { command: 'sleep 1', cwd: root, timeoutMs: 0 })
  assert.equal(result.timedOut, true, 'a zero timeout must still expire')
  assert.ok(Date.now() - startedAt < 1000, 'the immediate deadline should settle at once')
})

// ---------------------------------------------------------------- summary

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.error(`failed: ${failures.join(', ')}`)
  process.exitCode = 1
}
