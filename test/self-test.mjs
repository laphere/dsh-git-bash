/**
 * dsh-git-bash self-test — `node test/self-test.mjs`, zero dependencies.
 *
 * Covers the acceptance list: resolves real Git Bash (MSYS), rejects WSL
 * bash, runs echo, passes exit codes through, times out by killing, honors
 * workdir — plus stderr separation, UTF-8 decoding, tail truncation, and
 * the workdir existence guard.
 */

import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { dirname, join as joinPath, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  candidateBashPaths,
  probeBash,
  resolveShell,
  runBash,
} from '../lib/shell.js'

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

// ---------------------------------------------------------------- summary

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.error(`failed: ${failures.join(', ')}`)
  process.exitCode = 1
}
