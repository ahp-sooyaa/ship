import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { JobPhase, JobView } from '../types'

import { cleanOutput } from './parse'

const job = atom({ plugin: 'ship', key: 'job' } as const, null as JobView | null)

const OUTPUT_LIMIT = 20_000
const FLUSH_MS = 300

// The running child, so Stop can end it; a reload kills it with the module anyway.
let current: { stop: () => void } | null = null

// Single-quotes a value for sh, so any plugin path is safe in a -c string.
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

// A script bundled under this mod's skills/ folder, quoted for sh -c.
export function skillScript($: EngineInterface, script: string): string {
  return shQuote(`${$.plugin.root}/skills/${script}`)
}

// One of the bundled ship scripts, its arguments passed as-is.
export function scriptArgv($: EngineInterface, script: string, args: readonly string[]): string[] {
  return ['sh', '-c', `${skillScript($, script)} "$@"`, 'sh', ...args]
}

export type JobResult = { code: number | null; output: string; status: JobView['status']; job: JobView }

// Phases a job reports: each is reached when its marker first shows in the
// output; the first, with no marker, is reached at the start.
export type PhaseSpec = { phases: readonly (readonly [name: string, marker: string | null])[]; estimates?: JobView['estimates'] }

const TICK_MS = 1000

// Runs a script as the pane's one job, streaming its output into state.
// Resolves null when another job is still running.
export async function runJob(
  $: EngineInterface,
  title: string,
  argv: readonly string[],
  cwd: string,
  spec?: PhaseSpec,
): Promise<JobResult | null> {
  if ((await read($, job))?.status === 'running') {
    $.ui.toast('Another ship task is still running')
    return null
  }

  const startedAt = await $.clock.now()
  const id = String(startedAt)
  let phases = spec?.phases.map(([name, marker]) => ({ name, at: marker === null ? startedAt : null }))
  const started: JobView = { id, title, status: 'running', output: '', code: null, startedAt, tickAt: startedAt, phases, estimates: spec?.estimates ?? null }
  await update($, job, () => started)
  // a job with phases shows elapsed time, so it redraws while its output is quiet
  const tick = spec
    ? $.clock.every(TICK_MS, () => {
        void $.clock.now().then(now => update($, job, j => (j?.id === id && j.status === 'running' ? { ...j, tickAt: now } : j)))
      })
    : null

  // raw keeps escape sequences whole across chunks; output is what is drawn
  let raw = ''
  let output = ''
  let lastFlush = 0
  let status: JobView['status'] = 'failed'
  let code: number | null = null
  let isStopped = false
  const stream = $.process.spawn({ argv, cwd })
  current = {
    stop: () => {
      isStopped = true
      void stream.return(undefined as never)
    },
  }

  try {
    for await (const chunk of stream) {
      raw = (raw + chunk.text).slice(-OUTPUT_LIMIT)
      output = cleanOutput(raw)
      const now = await $.clock.now()
      const reached = spec ? markPhases(spec, phases!, output, now) : null
      if (reached) phases = reached
      if (reached || now - lastFlush > FLUSH_MS) {
        lastFlush = now
        const text = output
        const marked = phases
        await update($, job, j => (j?.id === id ? { ...j, output: text, phases: marked } : j))
      }
    }
    const ended = await stream.result
    code = ended.code
    status = ended.code === 0 ? 'ok' : 'failed'
  } catch (err) {
    status = isStopped ? 'stopped' : 'failed'
    if (!isStopped) output += cleanOutput(`\n${err instanceof Error ? err.message : String(err)}`)
  } finally {
    current = null
    tick?.cancel()
  }

  const endedAt = await $.clock.now()
  const final: JobView = { ...started, status, output, code, tickAt: endedAt, phases }
  await update($, job, () => final)

  return { code, output, status, job: final }
}

// The phases newly reached by this output, or null when none are.
function markPhases(spec: PhaseSpec, phases: JobPhase[], output: string, now: number): JobPhase[] | null {
  let isChanged = false
  const next = phases.map((p, i) => {
    const marker = spec.phases[i]?.[1]
    if (p.at !== null || !marker || !output.includes(marker)) return p
    isChanged = true
    return { ...p, at: now }
  })

  return isChanged ? next : null
}

export function stopJob() {
  current?.stop()
}

export async function clearJob($: EngineInterface) {
  if ((await read($, job))?.status !== 'running') await update($, job, () => null)
}

// What Claude gets when a job failed: the tail of its output and a brake.
export function failureQuestion(j: JobView): string {
  const tail = j.output.trim().split('\n').slice(-60).join('\n')

  return [
    `The ship mod ran "${j.title}" and it ${j.status}${j.code !== null ? ` (exit ${j.code})` : ''}. Last output:`,
    '```',
    tail,
    '```',
    "Explain what went wrong and what to do next. Don't rerun any deploy, upload or rollback without asking me.",
  ].join('\n')
}
