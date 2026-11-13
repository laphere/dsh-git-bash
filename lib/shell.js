/**
 * Git Bash resolution and execution for the `bash` tool.
 *
 * Detection mirrors Claude Code's chain: DSH_BASH_PATH ->
 * C:\Program Files\Git\bin\bash.exe -> C:\Program Files (x86)\Git\bin\bash.exe ->
 * every `git` found on PATH+PATHEXT via <gitdir>\..\..\bin\bash.exe.
 *
 * Every candidate is probed before use. Identity signal: `uname -o` must
 * report "Msys" — WSL's C:\Windows\System32\bash.exe reports GNU/Linux and
 * a standalone Cygwin reports Cygwin, so both are rejected. When `uname` is
 * unavailable the `--version` host triplet is the fallback: pc-msys
 * (Git for Windows bash <= 5.2) and pc-cygwin (Git for Windows bash 5.3+ —
 * measured 2026-11-13 on this machine: GNU bash 5.3.15(2)-release
 * (x86_64-pc-cygwin) inside git 2.56.1.windows.1, uname -o = Msys) count as
 * Git Bash; anything linux-gnu is rejected.
 *
 * Zero third-party dependencies - node: builtins only.
 */

import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'

/** Default per-call timeout in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 120000

/** Hard per-call timeout cap in milliseconds. */
export const MAX_TIMEOUT_MS = 600000

/** Per-stream capture limit in bytes; the tail is kept on overflow. */
export const STREAM_LIMIT_BYTES = 64 * 1024

/** Grace period between the soft kill and `taskkill /T /F`. */
export const KILL_GRACE_MS = 2000

/** Upper bound for the `bash --version` probe. */
const PROBE_TIMEOUT_MS = 10000

const DSH_BASH_PATH_HINT = 'Set DSH_BASH_PATH to the full path of a Git Bash bash.exe '
  + '(for example D:\\Program Files\\Git\\bin\\bash.exe). WSL bash '
  + '(C:\\Windows\\System32\\bash.exe, uname -o reports GNU/Linux) and standalone '
  + 'Cygwin bash (uname -o reports Cygwin) are rejected.'

/** The first line of a possibly multi-line string, or the whole string. */
function firstLine(text) {
  const index = text.indexOf('\n')
  return index === -1 ? text : text.slice(0, index)
}

/** Whether a path exists and is a directory. */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Read one env value case-insensitively. `process.env` itself resolves
 * case-insensitively on Windows (the raw casing here is often `Path`, not
 * `PATH`), but a plain `{...process.env}` copy is case-sensitive and would
 * lose PATH entirely — accept both forms.
 */
function envValue(env, name) {
  const direct = env[name]
  if (typeof direct === 'string') return direct
  const lower = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) {
      const value = env[key]
      if (typeof value === 'string') return value
    }
  }
  return undefined
}

/**
 * Locate every `git` executable on PATH using PATHEXT (first match per
 * directory wins, like `where git`). Returns absolute-ish joined paths.
 */
function findGitOnPath(env) {
  const pathVar = envValue(env, 'PATH') ?? ''
  const pathExtRaw = envValue(env, 'PATHEXT') ?? ''
  const extensions = pathExtRaw.split(';').map(ext => ext.trim()).filter(ext => ext !== '')
  if (extensions.length === 0) extensions.push('.COM', '.EXE', '.BAT', '.CMD')
  extensions.push('')
  const found = []
  const seenDirs = new Set()
  for (const dirRaw of pathVar.split(';')) {
    const dir = dirRaw.trim()
    if (dir === '') continue
    const dirKey = dir.toLowerCase()
    if (seenDirs.has(dirKey)) continue
    seenDirs.add(dirKey)
    for (const ext of extensions) {
      const gitPath = join(dir, `git${ext}`)
      if (existsSync(gitPath)) {
        found.push(gitPath)
        break
      }
    }
  }
  return found
}

/**
 * Candidate bash.exe paths in detection order, de-duplicated
 * case-insensitively. Exposed for tests and diagnostics.
 */
export function candidateBashPaths(env = process.env) {
  const candidates = []
  const explicit = envValue(env, 'DSH_BASH_PATH')
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(explicit.trim())
  candidates.push('C:\\Program Files\\Git\\bin\\bash.exe')
  candidates.push('C:\\Program Files (x86)\\Git\\bin\\bash.exe')
  for (const gitPath of findGitOnPath(env)) {
    candidates.push(resolvePath(gitPath, '..', '..', 'bin', 'bash.exe'))
  }
  const seen = new Set()
  return candidates.filter(path => {
    const key = path.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Spawn one probe command and collect { code, output }; a spawn failure
 * settles as code -1 with the error message as output. Never throws.
 */
function capture(bashPath, args) {
  return new Promise(resolveCapture => {
    let settled = false
    let output = ''
    const child = spawn(bashPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* already gone; the close handler reports it */
      }
    }, PROBE_TIMEOUT_MS)
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveCapture(result)
    }
    child.stdout.on('data', chunk => { output += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { output += chunk.toString('utf8') })
    child.on('error', error => finish({ code: -1, output: `spawn failed: ${error.message}` }))
    child.on('close', code => finish({ code: typeof code === 'number' ? code : -1, output }))
  })
}

/**
 * Probe one candidate: it must exist, run `--version` to exit 0, and
 * identify as Git Bash (MSYS2). Never throws; returns { ok, reason } or
 * { ok, version, uname }. Exported for tests and diagnostics.
 */
export async function probeBash(bashPath) {
  if (!existsSync(bashPath)) {
    return { ok: false, reason: 'file not found' }
  }
  const versionProbe = await capture(bashPath, ['--version'])
  const version = firstLine(versionProbe.output.trim())
  if (versionProbe.code !== 0) {
    return { ok: false, reason: `--version exited with ${versionProbe.code}: ${version || versionProbe.output.trim()}` }
  }
  if (/linux-gnu/i.test(version)) {
    return { ok: false, reason: `Linux-side bash (WSL?): ${version}` }
  }
  const unameProbe = await capture(bashPath, ['-c', 'uname -o'])
  const uname = unameProbe.output.trim()
  if (unameProbe.code === 0 && uname !== '') {
    if (/msys/i.test(uname)) return { ok: true, version, uname }
    return { ok: false, reason: `uname -o is "${uname}", not Msys (Git Bash): ${version}` }
  }
  // `uname` unavailable in this spawn layout: fall back to the version
  // triplet. pc-msys = Git for Windows bash <= 5.2; pc-cygwin = its bash
  // 5.3+ build triplet. Anything else is not recognizable as Git Bash.
  if (/pc-(msys|cygwin)/i.test(version)) return { ok: true, version, uname: '(unavailable)' }
  return { ok: false, reason: `unrecognized bash: ${version}` }
}

/**
 * Resolve the Git Bash executable once. Throws a single actionable error
 * when no candidate passes the probe.
 *
 * @returns {Promise<{ path: string, version: string, uname: string }>}
 */
export async function resolveShell(env = process.env) {
  const attempts = []
  for (const candidate of candidateBashPaths(env)) {
    const probe = await probeBash(candidate)
    if (probe.ok) return { path: candidate, version: probe.version, uname: probe.uname }
    attempts.push(`${candidate} — ${probe.reason}`)
  }
  const tried = attempts.length > 0 ? `\n  Tried:\n    - ${attempts.join('\n    - ')}` : '\n  Tried: (no candidates found)'
  throw new Error(`dsh-git-bash: no usable Git Bash (MSYS) bash.exe found.${tried}\n  ${DSH_BASH_PATH_HINT}`)
}

/** Clamp a requested timeout to (0, MAX_TIMEOUT_MS]; invalid values throw. */
export function clampTimeoutMs(value) {
  if (value === undefined) return DEFAULT_TIMEOUT_MS
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`invalid timeoutMs: expected a positive number, got ${JSON.stringify(value)}`)
  }
  return Math.min(Math.max(Math.floor(value), 1), MAX_TIMEOUT_MS)
}

/** Rolling byte capture that keeps at most `limit` tail bytes. */
class TailCapture {
  constructor(limit) {
    this.limit = limit
    this.total = 0
    this.kept = 0
    this.chunks = []
  }

  push(chunk) {
    this.total += chunk.length
    this.chunks.push(chunk)
    this.kept += chunk.length
    // Compact with hysteresis so many small chunks cannot thrash.
    if (this.kept > this.limit + 32768) {
      const merged = Buffer.concat(this.chunks)
      this.chunks = [merged.subarray(merged.length - this.limit)]
      this.kept = this.limit
    }
  }

  finish() {
    let buffer = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks)
    if (buffer.length > this.limit) buffer = buffer.subarray(buffer.length - this.limit)
    return {
      text: buffer.toString('utf8'),
      truncated: this.total > this.limit,
      totalBytes: this.total,
      keptBytes: buffer.length,
    }
  }
}

/**
 * Decode one finished capture into the model-facing stream text, prefixing
 * the truncation notice when only the tail was kept.
 */
export function streamText(capture) {
  if (!capture.truncated) return capture.text
  return `[truncated: kept the last ${capture.keptBytes} of ${capture.totalBytes} bytes]\n${capture.text}`
}

/** The structured abort thrown when the caller's signal cancelled the call. */
function abortError() {
  const error = new Error('tool call aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Run `bashPath --noprofile --norc -c <command>` in a fresh process.
 *
 * Non-zero exit codes are normal results; only launch and pre-condition
 * failures reject. On timeout the tree is killed (soft kill, then
 * `taskkill /T /F` after the grace period) and the result is marked
 * `timedOut`. An aborted `signal` kills the same way and rejects with an
 * AbortError once the process has settled.
 *
 * @param {string} bashPath - resolved Git Bash executable.
 * @param {{ command: string, cwd?: string, timeoutMs?: number, signal?: AbortSignal, env?: object }} options
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, timedOut: boolean }>}
 */
export async function runBash(bashPath, options) {
  const {
    command,
    cwd,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    env = process.env,
  } = options
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new Error('invalid command: expected a non-empty string')
  }
  if (cwd !== undefined && !isDirectory(cwd)) {
    throw new Error(`workdir does not exist or is not a directory: ${cwd}`)
  }
  if (signal?.aborted) throw abortError()

  return new Promise((resolveRun, rejectRun) => {
    const childEnv = {
      ...env,
      TERM: 'dumb',
      NO_COLOR: '1',
      PAGER: 'cat',
      GIT_PAGER: 'cat',
    }
    const stdout = new TailCapture(STREAM_LIMIT_BYTES)
    const stderr = new TailCapture(STREAM_LIMIT_BYTES)
    let timedOut = false
    let killStarted = false
    let completed = false
    let timeoutTimer
    let graceTimer

    let child
    try {
      child = spawn(bashPath, ['--noprofile', '--norc', '-c', command], {
        cwd,
        env: childEnv,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      rejectRun(new Error(`failed to start bash (${bashPath}): ${error.message}`))
      return
    }

    const clearTimers = () => {
      clearTimeout(timeoutTimer)
      clearTimeout(graceTimer)
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    function onAbort() {
      killTree()
    }

    /** Settle exactly once with the assembled result or the abort error. */
    const settleNormal = (code) => {
      if (completed) return
      completed = true
      clearTimers()
      if (signal !== undefined && signal.aborted) {
        rejectRun(abortError())
        return
      }
      resolveRun({
        exitCode: typeof code === 'number' ? code : 1,
        stdout: streamText(stdout.finish()),
        stderr: streamText(stderr.finish()),
        timedOut,
      })
    }

    /**
     * After a kill, an orphaned grandchild may still hold the stdio pipes,
     * which would delay `close` until it exits. `exit` plus a short flush
     * window settles the call on the killed bash instead.
     */
    const settleAfterKill = () => {
      setTimeout(() => settleNormal(child.exitCode), 30)
    }

    /** Kill the process tree: soft kill first, taskkill /T /F if it survives. */
    const killTree = () => {
      if (killStarted) return
      killStarted = true
      const alreadyDead = child.exitCode !== null || child.signalCode !== null
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      if (alreadyDead) {
        settleAfterKill()
        return
      }
      if (process.platform === 'win32' && child.pid !== undefined) {
        graceTimer = setTimeout(() => {
          if (child.exitCode !== null || child.signalCode !== null) return
          try {
            const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
              windowsHide: true,
              stdio: 'ignore',
            })
            killer.on('error', () => { /* best effort */ })
            killer.unref()
          } catch {
            /* best effort */
          }
        }, KILL_GRACE_MS)
      }
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeoutMs)
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', error => {
      if (completed) return
      completed = true
      clearTimers()
      rejectRun(new Error(`failed to run bash (${bashPath}): ${error.message}`))
    })
    child.on('exit', () => {
      if (killStarted) settleAfterKill()
    })
    child.on('close', code => settleNormal(code))
  })
}
