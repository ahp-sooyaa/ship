import type { DeployView, HistoryRow, JobView, LiveDeploy, SpfxCheck, TaskBook, TaskPack, TaskRow } from '../types'

import { openRows, packPaths, shareWarnings, taskRow } from './tasks'

// What the band and the pane's home show, worked out from state alone, so each
// design state can be tested without drawing.

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export type Mark = 'ring' | 'warn' | 'ok' | 'alert'

export type BandDo =
  | 'deploy'
  | 'approve'
  | 'pack'
  | 'pack-legacy'
  | 'review-warnings'
  | 'pick-task'
  | 'release'
  | 'stop'

export type BandState = {
  kind:
    | 'changed'
    | 'changed-elsewhere'
    | 'review'
    | 'approved'
    | 'approved-warnings'
    | 'changed-since-pack'
    | 'packed'
    | 'empty'
    | 'no-task'
    | 'deploying'
    | 'claude-uploading'
    | 'running'
    | 'simple-unpacked'
    | 'simple-changed'
    | 'up-to-date'
    | 'sharepoint'
  mark: Mark
  subject: string
  sentence: string | null
  isSentenceWarn?: boolean
  // drawn after the sentence in the warning color ("Approved · 1 shared-file warning")
  warnTail?: string
  progress?: { done: number; total: number; text: string } | null
  action: { do: BandDo; label: string; taskId?: string; isDelta?: boolean } | null
}

export type BandInput = {
  view: DeployView | null
  book: TaskBook | null
  taskId: string | null
  sessionFiles: string[]
  job: JobView | null
  live: LiveDeploy | null
  spfx: string | null
  spfxCheck: SpfxCheck | null
  nowMs: number
}

const isUploading = (live: LiveDeploy | null) => live !== null && (live.phase === 'starting' || live.phase === 'backup' || live.phase === 'upload')

const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export const sessionRow = (book: TaskBook | null, taskId: string | null): TaskRow | null => {
  const t = book && taskId ? book.tasks.find(x => x.id === taskId && !x.archived) : undefined
  return book && t ? taskRow(book, t) : null
}

// The pending files of the first env, split by who changed them.
export function pendingSplit(view: DeployView | null, sessionFiles: string[]) {
  const env = view?.envs[0] ?? null
  const pending = (env && view?.status.find(s => s.env === env)?.pending) || []
  return { env, mine: pending.filter(f => sessionFiles.includes(f)), elsewhere: pending.filter(f => !sessionFiles.includes(f)) }
}

// The version a task's next pack gets, and whether it holds only what changed.
export const nextPack = (row: TaskRow) => ({ v: row.version + 1, isDelta: row.version > 0 })

export function bandState(i: BandInput): BandState | null {
  const elapsed = i.job?.startedAt !== undefined ? clock((i.job.tickAt ?? i.nowMs) - i.job.startedAt) : ''

  // running: progress replaces the next step
  if (i.job?.status === 'running') {
    if (isUploading(i.live) && i.live) {
      return {
        kind: 'deploying',
        mark: 'warn',
        subject: `Deploying to ${i.live.env}`,
        sentence: null,
        progress: { done: i.live.uploaded.length, total: i.live.total, text: `${i.live.uploaded.length} / ${i.live.total || '?'} · ${elapsed}` },
        action: { do: 'stop', label: 'Stop' },
      }
    }
    return { kind: 'running', mark: 'warn', subject: `${i.job.title}…`, sentence: elapsed || null, action: { do: 'stop', label: 'Stop' } }
  }
  if (isUploading(i.live) && i.live) {
    return {
      kind: 'claude-uploading',
      mark: 'warn',
      subject: `Claude is uploading to ${i.live.env}`,
      sentence: null,
      progress: { done: i.live.uploaded.length, total: i.live.total, text: `${i.live.uploaded.length} / ${i.live.total || '?'}` },
      action: null,
    }
  }

  if (!i.view) {
    if (!i.spfx) return null
    const built = i.spfxCheck?.builtAt ? `built ${i.spfxCheck.builtAt}` : i.spfxCheck ? 'not built yet' : null
    return { kind: 'sharepoint', mark: 'ring', subject: `SharePoint v${i.spfx}`, sentence: built, action: { do: 'release', label: 'Release to SharePoint' } }
  }

  const { env, mine, elsewhere } = pendingSplit(i.view, i.sessionFiles)
  const where = env ?? 'the server'
  const loose = i.book ? Object.keys(i.book.unassigned).length : 0
  const hasTasks = (i.book?.tasks.length ?? 0) > 0

  // a simple deploy project: no task ever started here
  if (!hasTasks) {
    if (mine.length) return { kind: 'simple-changed', mark: 'ring', subject: plural(mine.length, 'file') + ` not on ${where}`, sentence: null, action: { do: 'deploy', label: `Deploy to ${where}` } }
    const unpacked = i.view.unpacked?.files.length ?? 0
    if (unpacked) return { kind: 'simple-unpacked', mark: 'ok', subject: `${plural(unpacked, 'file')} on ${where}, not packed`, sentence: null, action: { do: 'pack-legacy', label: `Pack ${plural(unpacked, 'file')}` } }
    if (elsewhere.length) return { kind: 'changed-elsewhere', mark: 'ring', subject: `${plural(elsewhere.length, 'file')} not on ${where}`, sentence: 'changed outside this session', action: { do: 'deploy', label: 'Review & deploy' } }
    return { kind: 'up-to-date', mark: 'ok', subject: `Up to date on ${where}`, sentence: null, action: null }
  }

  const row = sessionRow(i.book, i.taskId)
  if (!row) {
    const sentence = loose ? `${plural(loose, 'deployed file')} in no task` : mine.length ? `${plural(mine.length, 'file')} not on ${where}` : null
    return { kind: 'no-task', mark: 'ring', subject: 'No task for this session', sentence, isSentenceWarn: loose > 0, action: { do: 'pick-task', label: 'Pick a task' } }
  }

  const name = row.task.name
  if (mine.length) return { kind: 'changed', mark: 'ring', subject: name, sentence: `${plural(mine.length, 'file')} not on ${where}`, action: { do: 'deploy', label: `Deploy to ${where}` } }

  const id = row.task.id
  switch (row.status) {
    case 'review':
      return { kind: 'review', mark: 'warn', subject: name, sentence: `On ${where}, waiting for PM`, action: { do: 'approve', label: 'PM approved', taskId: id } }
    case 'changed':
      return { kind: 'changed-since-pack', mark: 'warn', subject: name, sentence: `${row.sincePack.length} changed since v${row.version}, waiting for PM`, action: { do: 'approve', label: 'PM approved', taskId: id } }
    case 'approved': {
      const { v, isDelta } = nextPack(row)
      const warnings = shareWarnings(row, packPaths(row, isDelta))
      if (warnings.length) {
        return {
          kind: 'approved-warnings',
          mark: 'alert',
          subject: name,
          sentence: 'Approved',
          warnTail: plural(warnings.length, 'shared-file warning'),
          action: { do: 'review-warnings', label: 'Review warnings' },
        }
      }
      return { kind: 'approved', mark: 'ok', subject: name, sentence: `Approved, ready to pack v${v}`, action: { do: 'pack', label: `Pack v${v}`, taskId: id, isDelta } }
    }
    case 'packed':
      return { kind: 'packed', mark: 'ring', subject: name, sentence: `Packed v${row.version}${elsewhere.length ? ` · ${plural(elsewhere.length, 'file')} changed outside this session` : ''}`, action: null }
    default:
      return { kind: 'empty', mark: 'ring', subject: name, sentence: `Nothing deployed yet${elsewhere.length ? ` · ${plural(elsewhere.length, 'file')} changed outside this session` : ''}`, action: null }
  }
}

// ---------------------------------------------------------------- home card

export type Step = { label: string; state: 'done' | 'current' | 'todo' }

export type HomeCard = {
  steps: Step[]
  title: string
  sentence: string
  // "Packed v2 Mon · 2 files changed since", once packed before
  note: string | null
}

export function homeCard(row: TaskRow, env: string, packedOn: string | null): HomeCard {
  const { v } = nextPack(row)
  const on = `On ${env}`
  const n = row.paths.length
  const note = row.version > 0 && row.status !== 'packed' ? `Packed v${row.version}${packedOn ? ` ${packedOn}` : ''} · ${plural(row.sincePack.length, 'file')} changed since` : null
  switch (row.status) {
    case 'empty':
      return {
        steps: [{ label: on, state: 'todo' }, { label: 'PM review', state: 'todo' }, { label: 'Pack v1', state: 'todo' }],
        title: 'Nothing deployed yet',
        sentence: `Deploy from this session and the files count toward ${row.task.name}.`,
        note: null,
      }
    case 'review':
    case 'changed':
      return {
        steps: [{ label: `✓ ${on}`, state: 'done' }, { label: 'PM review', state: 'current' }, { label: `Pack v${v}`, state: 'todo' }],
        title: 'Waiting for the PM',
        sentence:
          row.status === 'changed'
            ? `The change is on ${env}. Once the PM signs off, v${v} can be packed.`
            : `${plural(n, 'file')} ${n === 1 ? 'is' : 'are'} on ${env}. Once the PM signs off, mark it here and the pack will hold exactly these copies.`,
        note,
      }
    case 'approved':
      return {
        steps: [{ label: `✓ ${on}`, state: 'done' }, { label: '✓ PM review', state: 'done' }, { label: `Pack v${v}`, state: 'current' }],
        title: `Approved, ready to pack v${v}`,
        sentence:
          row.version > 0
            ? `Changes only goes on top of v${row.version}. The full set stands on its own, for someone who never got v${row.version}.`
            : `${plural(n, 'file')}, exactly as the PM saw them on ${env}.`,
        note,
      }
    default:
      return {
        steps: [{ label: `✓ ${on}`, state: 'done' }, { label: '✓ PM review', state: 'done' }, { label: `✓ Packed v${row.version}`, state: 'done' }],
        title: `Packed v${row.version}`,
        sentence: 'Handed off. Nothing changed since.',
        note: null,
      }
  }
}

// ---------------------------------------------------------------- activity

export type ActivityItem = {
  at: number
  text: string
  isDim?: boolean
  isError?: boolean
  // Undo… on a deploy with a backup; Copy note on a pack
  rollback?: { env: string; backup: string } | null
  note?: string | null
}

// deploy.log's "2026-11-03T10:00:00+0700" to epoch seconds.
export function logTime(at: string): number {
  const ms = Date.parse(at.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0
}

export function packNote(project: string, task: string, p: TaskPack): string {
  const head = `${project} · ${task} · v${p.v}: ${plural(p.included.length, 'file')}${p.v > 1 ? (p.isDelta ? `, only what changed since v${p.v - 1} (upload over it)` : `, full set (replaces v${p.v - 1})`) : ''}`
  return [head, 'Approved on the dev server.', ...(p.zip ? [`Zip: ${p.zip.split('/').pop()}`] : []), '', 'Files:', ...p.included.map(f => `- ${f}`)].join('\n')
}

// deploy.log rows and task events, newest first. A task pack also writes a
// deploy.log pack line: the task's event stands for it.
export function activity(history: HistoryRow[], book: TaskBook | null, project: string): ActivityItem[] {
  const items: ActivityItem[] = []
  const taskPacks = new Set<number>()
  for (const t of book?.tasks ?? []) {
    for (const ev of t.events ?? []) {
      if (ev.kind === 'started') items.push({ at: ev.at, text: `Started ${t.name}`, isDim: true })
      else if (ev.kind === 'approved') items.push({ at: ev.at, text: `PM approved ${t.name}` })
      else {
        const p = t.packs.find(k => k.v === ev.v && Math.abs(k.at - ev.at) < 5) ?? t.packs.find(k => k.v === ev.v)
        taskPacks.add(ev.at)
        items.push({ at: ev.at, text: `Packed ${t.name} v${ev.v ?? '?'}${p ? ` · ${plural(p.included.length, 'file')}` : ''}`, note: p ? packNote(project, t.name, p) : null })
      }
    }
  }
  for (const row of history) {
    const at = logTime(row.at)
    const count = row.files.length || (row.counts ? row.counts.new + row.counts.overwrite + row.counts.conflict : 0)
    if (row.kind === 'pack') {
      const stamp = Number(row.stamp)
      if ([...taskPacks].some(t => Math.abs(t - (stamp || at)) < 60)) continue
      items.push({ at, text: `Packed ${plural(count, 'file')}`, note: [`${project}: ${plural(count, 'file')}`, '', 'Files:', ...row.files.map(f => `- ${f}`)].join('\n') })
    } else if (row.kind === 'rollback') {
      items.push({ at, text: `Restored ${row.env} backup ${row.backup ?? ''}`.trim(), isDim: true })
    } else if (row.failure) {
      items.push({ at, text: `Deploy to ${row.env} failed`, isError: true, rollback: row.backup ? { env: row.env, backup: row.backup } : null })
    } else {
      items.push({ at, text: `Deployed ${plural(count, 'file')} to ${row.env}`, rollback: row.backup ? { env: row.env, backup: row.backup } : null })
    }
  }

  return items.sort((a, b) => b.at - a.at)
}

// The other open tasks, for the home list.
export const otherRows = (book: TaskBook, taskId: string | null) => openRows(book).filter(r => r.task.id !== taskId)
