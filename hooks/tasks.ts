import type { EngineInterface } from 'claude-code'

import type { Task, TaskBook, TaskEvent, TaskFile, TaskPack, TaskRow, TaskStatus } from '../types'

// Tasks on one branch, told apart by what each deploy was for. The book lives
// in .deploy/tasks.json (never packed), written only by this mod.

export const tasksPath = (root: string) => `${root}/.deploy/tasks.json`

const WEEK_S = 7 * 86400

const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

export function emptyBook(env: string, since: number): TaskBook {
  return { version: 1, env, planTasks: {}, cursor: null, since, unassigned: {}, tasks: [] }
}

export function parseBook(text: string, env: string, since: number): TaskBook {
  try {
    const raw = JSON.parse(text) as Partial<TaskBook>
    if (raw.version !== 1 || !Array.isArray(raw.tasks)) return emptyBook(env, since)
    return {
      version: 1,
      env: typeof raw.env === 'string' ? raw.env : env,
      planTasks: raw.planTasks && typeof raw.planTasks === 'object' ? raw.planTasks : {},
      cursor: typeof raw.cursor === 'string' ? raw.cursor : null,
      since: typeof raw.since === 'number' ? raw.since : since,
      unassigned: raw.unassigned && typeof raw.unassigned === 'object' ? raw.unassigned : {},
      tasks: raw.tasks.map(t => ({
        id: String(t.id),
        name: String(t.name),
        created: Number(t.created) || 0,
        files: t.files && typeof t.files === 'object' ? t.files : {},
        approved: t.approved && typeof t.approved === 'object' ? t.approved : null,
        approvedAt: typeof t.approvedAt === 'number' ? t.approvedAt : null,
        packs: Array.isArray(t.packs) ? t.packs : [],
        archived: t.archived === true,
        events: Array.isArray(t.events) ? t.events : [],
      })),
    }
  } catch {
    return emptyBook(env, since)
  }
}

export type AppliedPlan = { id: string; env: string; created: number; files: { local: string; sha1: string }[] }

export function parseAppliedPlan(json: string): AppliedPlan | null {
  try {
    const raw = JSON.parse(json) as { id?: unknown; env?: unknown; created?: unknown; applied?: unknown; files?: { local?: unknown; sha1?: unknown }[] }
    if (raw.applied !== true || typeof raw.id !== 'string' || typeof raw.env !== 'string') return null
    const files = (raw.files ?? []).flatMap(f => (typeof f.local === 'string' && typeof f.sha1 === 'string' ? [{ local: f.local, sha1: f.sha1 }] : []))

    return { id: raw.id, env: raw.env, created: Number(raw.created) || 0, files }
  } catch {
    return null
  }
}

const isNew = (book: TaskBook, p: AppliedPlan) => (book.cursor === null ? p.created > book.since : p.id > book.cursor)

// Records the applied plans the book has not seen. Each file goes to the task
// the plan was made for; with none (a deploy from a terminal), to the one open
// task that already holds the file, else unassigned.
export function syncBook(book: TaskBook, plans: AppliedPlan[]): TaskBook {
  const fresh = plans.filter(p => p.env === book.env && isNew(book, p)).sort((a, b) => (a.id < b.id ? -1 : 1))
  if (fresh.length === 0) return book

  const next = copy(book)
  const open = next.tasks.filter(t => !t.archived)
  for (const plan of fresh) {
    const active = open.find(t => t.id === next.planTasks[plan.id]) ?? null
    for (const f of plan.files) {
      const entry: TaskFile = { sha1: f.sha1, plan: plan.id, at: plan.created }
      const holders = open.filter(t => t.files[f.local])
      const target = active ?? (holders.length === 1 ? holders[0] : null)
      if (target) {
        target.files[f.local] = entry
        delete next.unassigned[f.local]
      } else {
        next.unassigned[f.local] = entry
      }
    }
    next.cursor = plan.id
  }

  return next
}

export function taskRow(book: TaskBook, t: Task): TaskRow {
  const paths = Object.keys(t.files).sort()
  const last = t.packs[t.packs.length - 1] ?? null
  const unapproved = paths.filter(p => t.approved?.[p] !== t.files[p]!.sha1)
  const sincePack = last ? paths.filter(p => last.files[p] !== t.files[p]!.sha1) : paths
  let status: TaskStatus
  if (paths.length === 0) status = 'empty'
  else if (unapproved.length) status = last ? 'changed' : 'review'
  else status = last && sincePack.length === 0 ? 'packed' : 'approved'

  const newer = paths.flatMap(p =>
    book.tasks
      .filter(o => o.id !== t.id && !o.archived && o.files[p] && o.files[p]!.at > t.files[p]!.at)
      .map(o => ({ path: p, task: o.name, isPacked: o.packs.some(k => k.files[p] === o.files[p]!.sha1) })),
  )

  const older = paths.flatMap(p =>
    book.tasks
      .filter(o => o.id !== t.id && !o.archived && o.files[p] && o.files[p]!.at < t.files[p]!.at)
      .map(o => ({ path: p, task: o.name, isApproved: o.approved?.[p] === o.files[p]!.sha1 })),
  )

  return { task: t, paths, status, unapproved, sincePack, version: last?.v ?? 0, newer, older }
}

export const openRows = (book: TaskBook) => book.tasks.filter(t => !t.archived).map(t => taskRow(book, t))

export const STATUS_TEXT: Record<TaskStatus, string> = {
  empty: 'no deploys yet',
  review: 'waiting for PM',
  approved: 'approved',
  packed: 'packed',
  changed: 'changed since pack · waiting for PM',
}

export function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'task'
  )
}

export const newTaskId = (name: string, now: number) => `${slug(name)}-${now.toString(36)}`

export function addTask(book: TaskBook, name: string, now: number, id = newTaskId(name, now)): TaskBook {
  const next = copy(book)
  next.tasks.push({
    id,
    name: name.trim(),
    created: now,
    files: {},
    approved: null,
    approvedAt: null,
    packs: [],
    archived: false,
    events: [{ at: now, kind: 'started' }],
  })

  return next
}

// The plan a session made counts toward its task when deployed.
export function tagPlan(book: TaskBook, planId: string, taskId: string | null): TaskBook {
  if (!taskId || book.planTasks[planId] === taskId) return book
  const next = copy(book)
  next.planTasks[planId] = taskId

  return next
}

const event = (t: Task, e: TaskEvent) => {
  t.events = [...(t.events ?? []), e]
}

// The task a name points at: exact (any case), else the one whose name starts with it.
export function findTask(book: TaskBook, name: string): Task | null {
  const q = name.trim().toLowerCase()
  const open = book.tasks.filter(t => !t.archived)
  return open.find(t => t.name.toLowerCase() === q) ?? (open.filter(t => t.name.toLowerCase().startsWith(q)).length === 1 ? open.find(t => t.name.toLowerCase().startsWith(q))! : null)
}

export function editTask(book: TaskBook, id: string, fn: (t: Task, book: TaskBook) => void): TaskBook {
  const next = copy(book)
  const t = next.tasks.find(x => x.id === id)
  if (t) fn(t, next)

  return next
}

export function approve(t: Task, now: number) {
  t.approved = Object.fromEntries(Object.entries(t.files).map(([p, f]) => [p, f.sha1]))
  t.approvedAt = now
  event(t, { at: now, kind: 'approved' })
}

export function assign(book: TaskBook, path: string, id: string): TaskBook {
  const next = copy(book)
  const entry = next.unassigned[path]
  const t = next.tasks.find(x => x.id === id)
  if (!entry || !t) return book
  t.files[path] = entry
  delete next.unassigned[path]

  return next
}

export function unassign(book: TaskBook, id: string, path: string): TaskBook {
  const next = copy(book)
  const t = next.tasks.find(x => x.id === id)
  const entry = t?.files[path]
  if (!t || !entry) return book
  delete t.files[path]
  if (t.approved) delete t.approved[path]
  const cur = next.unassigned[path]
  if (!cur || cur.at < entry.at) next.unassigned[path] = entry

  return next
}

export type ShareWarning = { title: string; detail: string }

const base = (p: string) => p.split('/').pop() ?? p
const list = (names: string[]) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)

// What may go wrong on live with these files of a task: another task deployed a
// file first and is not approved (this copy most likely carries its edits), or
// another task already handed off a newer copy (this one would undo it).
export function shareWarnings(row: TaskRow, paths: string[] = row.paths): ShareWarning[] {
  const out: ShareWarning[] = []
  for (const p of paths) {
    const by = [...new Set(row.older.filter(o => o.path === p && !o.isApproved).map(o => o.task))]
    if (by.length) {
      out.push({
        title: `${base(p)} likely includes unapproved edits from ${list(by)}`,
        detail: `${list(by)} deployed it first and ${by.length === 1 ? "isn't" : "aren't"} approved. On one branch, this task's copy probably carries those edits.`,
      })
    }
  }
  for (const p of paths) {
    const by = [...new Set(row.newer.filter(n => n.path === p && n.isPacked).map(n => n.task))]
    if (by.length) out.push({ title: `A newer copy of ${base(p)} was already packed for ${list(by)}`, detail: "This zip's older copy would undo it if uploaded after." })
  }

  return out
}

// The row as it was before the last pack: what a redo of that pack works from.
export const withoutLastPack = (book: TaskBook, t: Task): TaskRow => taskRow(book, { ...t, packs: t.packs.slice(0, -1) })

// The files a pack holds: what changed since the last pack, or all of them.
export const packPaths = (row: TaskRow, isDelta: boolean) => (isDelta && row.version > 0 ? row.sincePack : row.paths)

export const manifestText = (t: Task, paths: string[]) => paths.map(p => `${p}\t${t.files[p]!.sha1}`).join('\n') + '\n'

// replaceLast: a redo of the last pack (the full set instead), keeping its version.
export function recordPack(t: Task, packed: string[], zip: string | null, isDelta: boolean, now: number, replaceLast = false): TaskPack {
  if (replaceLast) t.packs = t.packs.slice(0, -1)
  const last = t.packs[t.packs.length - 1]
  const pack: TaskPack = {
    v: (last?.v ?? 0) + 1,
    at: now,
    zip,
    files: { ...(last?.files ?? {}), ...Object.fromEntries(packed.flatMap(p => (t.files[p] ? [[p, t.files[p]!.sha1]] : []))) },
    included: packed,
    isDelta,
  }
  t.packs.push(pack)
  event(t, { at: now, kind: 'packed', v: pack.v })

  return pack
}

export const zipName = (project: string, t: Task, v: number) => `${project}-${slug(t.name)}-v${v}`

// ---------------------------------------------------------------- disk

async function readText($: EngineInterface, path: string): Promise<string | null> {
  try {
    return await $.fs.read(path)
  } catch {
    return null
  }
}

// Deploys after the newest pack count toward tasks; with no pack record, the last week's.
async function firstSince($: EngineInterface, root: string, nowS: number): Promise<number> {
  const log = (await readText($, `${root}/.deploy/packs.log`)) ?? ''
  const stamps = log
    .split('\n')
    .map(l => Number(l.split('\t')[0]))
    .filter(n => Number.isFinite(n) && n > 0)

  return stamps.length ? Math.max(...stamps) : nowS - WEEK_S
}

export async function loadBook($: EngineInterface, root: string, env: string): Promise<TaskBook> {
  const nowS = Math.floor((await $.clock.now()) / 1000)
  const text = await readText($, tasksPath(root))
  if (text !== null) return parseBook(text, env, nowS - WEEK_S)

  return emptyBook(env, await firstSince($, root, nowS))
}

export async function saveBook($: EngineInterface, root: string, book: TaskBook) {
  await $.fs.write(tasksPath(root), `${JSON.stringify(book, null, 2)}\n`)
}

async function appliedPlans($: EngineInterface, root: string, book: TaskBook): Promise<AppliedPlan[]> {
  let names: string[] = []
  try {
    names = (await $.fs.list(`${root}/.deploy/state`)).filter(e => e.kind === 'file' && /^plan-.*\.json$/.test(e.name)).map(e => e.name)
  } catch {
    return []
  }
  // plan-<id>.json: only ids past the cursor can be new
  const fresh = book.cursor === null ? names : names.filter(n => n.slice(5, -5) > book.cursor!)
  const plans = await Promise.all(fresh.map(async n => {
    const text = await readText($, `${root}/.deploy/state/${n}`)
    return text === null ? null : parseAppliedPlan(text)
  }))

  return plans.filter((p): p is AppliedPlan => p !== null)
}

// Reads the book and records new deploys; writes only when something changed
// (or the book is new and has something in it).
export async function refreshBook($: EngineInterface, root: string, env: string): Promise<TaskBook> {
  const exists = (await readText($, tasksPath(root))) !== null
  const book = await loadBook($, root, env)
  const next = syncBook(book, await appliedPlans($, root, book))
  if (next !== book && (exists || next.tasks.length || Object.keys(next.unassigned).length)) await saveBook($, root, next)

  return next
}
