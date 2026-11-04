import { expect, test } from 'claude-code/testing'

import type { TaskBook } from '../types'

import { handoffNote } from '../hooks/parse'
import {
  addTask,
  approve,
  assign,
  editTask,
  emptyBook,
  findTask,
  manifestText,
  packPaths,
  parseAppliedPlan,
  parseBook,
  recordPack,
  syncBook,
  tagPlan,
  taskRow,
  unassign,
  withoutLastPack,
} from '../hooks/tasks'
import type { AppliedPlan } from '../hooks/tasks'

const plan = (id: string, created: number, files: [string, string][], env = 'staging'): AppliedPlan => ({
  id,
  env,
  created,
  files: files.map(([local, sha1]) => ({ local, sha1 })),
})

const row = (book: TaskBook, name: string) => taskRow(book, book.tasks.find(t => t.name === name)!)

test('a deploy goes to the task its plan was made for, else to the one task holding the file, else unassigned', () => {
  let book = emptyBook('staging', 100)
  // before the baseline: already handed off
  book = syncBook(book, [plan('20261101-090000', 50, [['old.html', 'o1']])])
  expect(Object.keys(book.unassigned)).toEqual([])

  book = syncBook(book, [plan('20261101-100000', 200, [['loose.css', 'l1']])])
  expect(Object.keys(book.unassigned)).toEqual(['loose.css'])
  expect(book.cursor).toBe('20261101-100000')

  book = addTask(book, 'TASK-142 banner', 300)
  const a = book.tasks[0]!.id
  book = tagPlan(book, '20261101-110000', a)
  book = syncBook(book, [plan('20261101-110000', 400, [['banner.html', 'b1'], ['site.css', 's1']])])
  expect(Object.keys(book.tasks[0]!.files).sort()).toEqual(['banner.html', 'site.css'])

  // the next plan id is past the cursor; one already seen is not recorded twice
  book = syncBook(book, [plan('20261101-110000', 400, [['banner.html', 'b1']])])
  expect(book.tasks[0]!.files['banner.html']!.sha1).toBe('b1')

  // a plan no session tagged (a terminal deploy): a file only TASK-142 holds still counts toward it
  book = syncBook(book, [plan('20261101-120000', 500, [['banner.html', 'b2'], ['new.js', 'n1']])])
  expect(book.tasks[0]!.files['banner.html']!.sha1).toBe('b2')
  expect(Object.keys(book.unassigned).sort()).toEqual(['loose.css', 'new.js'])

  // other envs are not the dev server
  book = syncBook(book, [plan('20261101-130000', 600, [['banner.html', 'b3']], 'production')])
  expect(book.tasks[0]!.files['banner.html']!.sha1).toBe('b2')

  // two sessions: each plan counts toward the task of the session that made it
  book = addTask(book, 'TASK-150 footer', 700, 'b')
  book = tagPlan(book, '20261101-140000', 'b')
  book = tagPlan(book, '20261101-150000', a)
  book = syncBook(book, [plan('20261101-140000', 800, [['footer.php', 'f1']]), plan('20261101-150000', 900, [['hero.js', 'h1']])])
  expect(Object.keys(book.tasks[1]!.files)).toEqual(['footer.php'])
  expect(book.tasks[0]!.files['hero.js']!.sha1).toBe('h1')

  book = assign(book, 'new.js', a)
  expect(Object.keys(book.unassigned)).toEqual(['loose.css'])
  book = unassign(book, a, 'new.js')
  expect(Object.keys(book.unassigned).sort()).toEqual(['loose.css', 'new.js'])
})

test('a task goes review, approved, packed, then back to review when the client asks for a change', () => {
  let book = addTask(emptyBook('staging', 0), 'TASK-142 banner', 1)
  const id = book.tasks[0]!.id
  book = tagPlan(tagPlan(book, '20261102-100000', id), '20261102-110000', id)
  book = syncBook(book, [plan('20261102-100000', 10, [['a.html', 'a1'], ['b.css', 'b1']])])
  expect(row(book, 'TASK-142 banner').status).toBe('review')

  book = editTask(book, id, t => approve(t, 20))
  expect(row(book, 'TASK-142 banner').status).toBe('approved')
  expect(packPaths(row(book, 'TASK-142 banner'), true)).toEqual(['a.html', 'b.css'])

  book = editTask(book, id, t => {
    recordPack(t, ['a.html', 'b.css'], '/x/v1.zip', false, 30)
  })
  let r = row(book, 'TASK-142 banner')
  expect(r.status).toBe('packed')
  expect(r.version).toBe(1)

  // client change: one file redeployed
  book = syncBook(book, [plan('20261102-110000', 40, [['b.css', 'b2']])])
  r = row(book, 'TASK-142 banner')
  expect(r.status).toBe('changed')
  expect(r.unapproved).toEqual(['b.css'])
  expect(r.sincePack).toEqual(['b.css'])

  book = editTask(book, id, t => approve(t, 50))
  r = row(book, 'TASK-142 banner')
  expect(r.status).toBe('approved')
  expect(packPaths(r, true)).toEqual(['b.css'])
  expect(packPaths(r, false)).toEqual(['a.html', 'b.css'])
  expect(manifestText(book.tasks[0]!, ['b.css'])).toBe('b.css\tb2\n')

  book = editTask(book, id, t => {
    recordPack(t, ['b.css'], '/x/v2.zip', true, 60)
  })
  r = row(book, 'TASK-142 banner')
  expect(r.status).toBe('packed')
  expect(r.version).toBe(2)
  expect(book.tasks[0]!.packs[1]!.files).toEqual({ 'a.html': 'a1', 'b.css': 'b2' })
})

test('a shared file: the later task holds the newer copy, and a packed newer copy is flagged', () => {
  let book = addTask(emptyBook('staging', 0), 'A', 1, 'A')
  book = tagPlan(book, '20261103-100000', 'A')
  book = syncBook(book, [plan('20261103-100000', 10, [['site.css', 's1']])])
  book = addTask(book, 'B', 2, 'B')
  book = tagPlan(book, '20261103-110000', 'B')
  book = syncBook(book, [plan('20261103-110000', 20, [['site.css', 's2']])])

  expect(row(book, 'A').newer).toEqual([{ path: 'site.css', task: 'B', isPacked: false }])
  expect(row(book, 'B').newer).toEqual([])
  // B's copy was made on top of A's unapproved edits
  expect(row(book, 'B').older).toEqual([{ path: 'site.css', task: 'A', isApproved: false }])
  book = editTask(book, book.tasks[0]!.id, t => approve(t, 25))
  expect(row(book, 'B').older[0]!.isApproved).toBe(true)
  expect(book.tasks[0]!.files['site.css']!.sha1).toBe('s1')

  const b = book.tasks[1]!.id
  book = editTask(book, b, t => {
    approve(t, 30)
    recordPack(t, ['site.css'], null, false, 31)
  })
  expect(row(book, 'A').newer[0]!.isPacked).toBe(true)
})

test('the book and plans parse defensively, and names find tasks', () => {
  expect(parseBook('nope', 'dev', 5)).toEqual(emptyBook('dev', 5))
  const book = addTask(addTask(emptyBook('dev', 0), 'TASK-142 banner', 1), 'TASK-150 footer', 2)
  expect(parseBook(JSON.stringify(book), 'dev', 0)).toEqual(book)
  expect(findTask(book, 'task-150 footer')?.name).toBe('TASK-150 footer')
  expect(findTask(book, 'TASK-14')?.name).toBe('TASK-142 banner')
  expect(findTask(book, 'TASK-1')).toBeNull()

  expect(parseAppliedPlan(JSON.stringify({ id: 'x', env: 'dev', created: 3, applied: false, files: [] }))).toBeNull()
  expect(parseAppliedPlan(JSON.stringify({ id: 'x', env: 'dev', created: 3, applied: true, files: [{ local: 'a', sha1: 'h' }, { local: 1 }] }))).toEqual(
    plan('x', 3, [['a', 'h']], 'dev'),
  )
})

test('a task handoff note says which version and what it replaces', () => {
  const note = handoffNote({ project: 'site', zip: '/d/site-task-142-v2.zip', packed: ['b.css'], deleted: [], skipped: [], task: 'TASK-142', version: 2, isDelta: true })
  expect(note.split('\n')[0]).toBe('site · TASK-142 · v2: 1 file(s), only what changed since v1 (upload over it)')
  expect(note).toContain('Zip: site-task-142-v2.zip')
})

test('task events record start, approval and packs; a redo replaces the last pack', () => {
  let book = addTask(emptyBook('staging', 0), 'T', 1, 't')
  book = tagPlan(book, 'p1', 't')
  book = syncBook(book, [plan('p1', 10, [['a.html', 'a1'], ['b.css', 'b1']])])
  book = editTask(book, 't', t => {
    approve(t, 20)
    recordPack(t, ['a.html', 'b.css'], null, false, 30)
  })
  book = tagPlan(book, 'p2', 't')
  book = syncBook(book, [plan('p2', 40, [['b.css', 'b2']])])
  book = editTask(book, 't', t => {
    approve(t, 50)
    recordPack(t, ['b.css'], null, true, 60)
  })
  // the redo works from before v2 and packs v2 again, full
  const before = withoutLastPack(book, book.tasks[0]!)
  expect([before.version, before.sincePack]).toEqual([1, ['b.css']])
  book = editTask(book, 't', t => {
    recordPack(t, ['a.html', 'b.css'], null, false, 70, true)
  })
  const t = book.tasks[0]!
  expect(t.packs.map(p => [p.v, p.isDelta, p.included.length])).toEqual([
    [1, false, 2],
    [2, false, 2],
  ])
  expect(t.events.map(e => e.kind + (e.v ? e.v : ''))).toEqual(['started', 'approved', 'packed1', 'approved', 'packed2', 'packed2'])
})

test('a task handoff note lists the shared files for the upload order', () => {
  const note = handoffNote({ project: 'p', zip: null, packed: ['s.css'], deleted: [], skipped: [], task: 'T', version: 1, warnings: ['s.css likely includes unapproved edits from U. …'] })
  expect(note).toContain('Upload order (shared files):\n- s.css likely includes unapproved edits from U.')
})
