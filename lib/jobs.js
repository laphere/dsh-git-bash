/**
 * Generic background-job adaptation for the bash tool's own spawn handle.
 *
 * The job registry is reached only through `ctx.get('jobs')` at runtime —
 * this module never imports `@deepseek-ai/*` (the profile's node_modules can
 * hold broken links, so an import would crash at load). When no registry is
 * composed, {@link detectRegistry} returns undefined and the tool stays
 * foreground-only.
 *
 * The shapes here mirror the registry contract: a pull source answers
 * `read(fromByte)` with `{ text, nextOffset, lossy }`, and a job settles with
 * `{ status, detail }`.
 */

/**
 * Defensive registry detection: undefined when no usable `ctx.jobs` is
 * composed. Never throws — a missing or partially-shaped service degrades to
 * the foreground-only tool rather than failing the plugin.
 */
export function detectRegistry(ctx) {
  try {
    if (typeof ctx?.get !== 'function') return undefined
    const jobs = ctx.get('jobs')
    if (jobs === null || jobs === undefined) return undefined
    if (typeof jobs.start !== 'function'
      || typeof jobs.wait !== 'function'
      || typeof jobs.read !== 'function'
      || typeof jobs.kill !== 'function'
      || typeof jobs.remove !== 'function') {
      return undefined
    }
    return jobs
  } catch {
    return undefined
  }
}

/**
 * The process's non-consuming stream readers as registry pull sources. They
 * bind lazily because the process spawns inside the starter, after the
 * registry admitted the job; a read before the spawn yields nothing, and the
 * pump keeps the model's consuming cursor untouched.
 * @param {() => object | undefined} getHandle - the started handle, once the starter spawned it.
 * @returns {{ channel: string, read: (fromByte: number) => object }[]} one source per stream, stdout first.
 */
export function processSources(getHandle) {
  const source = channel => ({
    channel,
    read: fromByte => {
      const handle = getHandle()
      if (handle === undefined) return { text: '', nextOffset: fromByte, lossy: false }
      return handle.observed[channel].readFrom(fromByte)
    },
  })
  return [source('stdout'), source('stderr')]
}

/**
 * Map a settled bash handle onto the generic job-outcome vocabulary:
 * `killed` stays `killed` (detail: the signal when one is known), a spawn
 * failure is `failed`, and everything else is `completed` with the exit code
 * as detail. A nonzero command exit is reported, not failed, exactly like the
 * foreground rendering.
 * @param {{ status: string, exitCode?: number | null, signal?: string | null, error?: unknown }} settlement
 */
export function bashOutcome(settlement) {
  if (settlement.status === 'failed') {
    const detail = settlement.error instanceof Error ? settlement.error.message : String(settlement.error)
    return { status: 'failed', detail }
  }
  if (settlement.status === 'killed') {
    return {
      status: 'killed',
      detail: settlement.signal ? `signal: ${settlement.signal}` : 'killed before exit',
    }
  }
  return { status: 'completed', detail: `exit code: ${settlement.exitCode ?? 0}` }
}

/**
 * Adapt the synchronous bash start into job hooks: `done` resolves after the
 * process settles, `cancel(reason)` kills it. A preparation failure before
 * the handle exists is kept so a caller can rethrow the original error.
 * @param {(signal: AbortSignal) => object} start - starts the process with job-owned cancellation.
 * @param {(handle: object) => object} outcome - projects the settled handle into the job outcome.
 */
export function processJob(start, outcome) {
  const controller = new AbortController()
  let handle
  let failure
  const done = (async () => {
    try {
      handle = await start(controller.signal)
      try {
        if (controller.signal.aborted) handle.cancel('aborted')
      } finally {
        await handle.done
      }
      return outcome(handle)
    } catch (error) {
      const killed = controller.signal.aborted && handle === undefined
      if (!killed) failure = { error }
      return {
        status: killed ? 'killed' : 'failed',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  })()
  return {
    cancel: (reason) => {
      if (controller.signal.aborted) return
      controller.abort(reason)
      if (handle !== undefined) handle.cancel(reason)
    },
    done,
    failure: () => failure,
  }
}

/**
 * The ring chunks of one consuming registry read as the shell tools render a
 * process read: stdout chunks in order, then every stderr chunk in one
 * `[stderr]` section, so the output a foreground call hands over when it
 * stops waiting reads exactly like the `job_output` reads that follow it.
 * @param {readonly { channel?: string, text: string }[]} chunks
 */
export function ringDelta(chunks) {
  const visible = chunks.filter(chunk => chunk.channel !== 'log')
  const out = visible.filter(chunk => chunk.channel !== 'stderr').map(chunk => chunk.text).join('')
  const err = visible.filter(chunk => chunk.channel === 'stderr').map(chunk => chunk.text).join('')
  const separator = out.length > 0 && !out.endsWith('\n') ? '\n' : ''
  return out + (err.length > 0 ? `${separator}[stderr]\n${err}` : '')
}

/**
 * Append the dropped-output notice when the model cursor fell behind the
 * ring's retention, or when a model-visible chunk carries a producer-side gap.
 * @param {string} delta - the read's chunks as rendered text.
 * @param {boolean} lossy - whether bytes before the delta were evicted unread.
 * @param {readonly string[]} spillPaths - the complete-stream files the job advertises.
 * @param {boolean} hasGap - whether any visible chunk was appended after a producer-side gap.
 */
export function renderJobRead(delta, lossy, spillPaths, hasGap = false) {
  if (!lossy && !hasGap) return delta
  const notice = `[some output was dropped from memory; full output: ${spillPaths.length > 0 ? spillPaths.join(', ') : '(unavailable)'}]`
  return `${delta}${delta.length > 0 && !delta.endsWith('\n') ? '\n' : ''}${notice}`
}
