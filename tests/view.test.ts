import { expect, test } from 'claude-code/testing'

import type { DeployView, TaskBook } from '../types'

import { addTask, approve, editTask, emptyBook, recordPack, syncBook, tagPlan } from '../hooks/tasks'
import { activity, bandState, homeCard, logTime, sessionRow } from '../hooks/view'
import type { BandInput } from '../hooks/view'

const view = (pending: string[], unpacked: string[] = []): DeployView => ({
  loadedAt: 0,
  envs: ['staging', 'production'],
  plan: null,
  history: [],
  status: [
    { env: 'staging', deployedAt: 1, lastFiles: 1, pending, rolledBack: null },
    { env: 'production', deployedAt: 1, lastFiles: 1, pending: [], rolledBack: null },
  ],
  unpacked: { env: 'staging', files: unpacked.map(path => ({ path, local: 'same' as const })) },
})

const input = (over: Partial<BandInput>): BandInput => ({
  view: view([]),
  book: null,
  taskId: null,
  sessionFiles: [],
  job: null,
  live: null,
  spfx: null,
  spfxCheck: null,
  nowMs: 0,
  ...over,
})

const plan = (id: string, at: number, files: [string, string][]) => ({ id, env: 'staging', created: at, files: files.map(([local, sha1]) => ({ local, sha1 })) })

// TASK-142 started by this session, with one deploy tagged to it.
function oneTask(): { book: TaskBook; id: string } {
  let book = addTask(emptyBook('staging', 0), 'TASK-142 banner', 1, 'a')
  book = tagPlan(book, '20261104-100000', 'a')
  book = syncBook(book, [plan('20261104-100000', 10, [['header.php', 'h1'], ['style.css', 's1']])])
  return { book, id: 'a' }
}

test('band: changed, waiting for PM, approved, changed since pack', () => {
  const { book, id } = oneTask()
  let s = bandState(input({ book, taskId: id, view: view(['hero.js']), sessionFiles: ['hero.js'] }))
  expect([s?.kind, s?.subject, s?.sentence, s?.action?.label]).toEqual(['changed', 'TASK-142 banner', '1 file not on staging', 'Deploy to staging'])

  s = bandState(input({ book, taskId: id }))
  expect([s?.kind, s?.sentence, s?.action?.do]).toEqual(['review', 'On staging, waiting for PM', 'approve'])

  let b = editTask(book, id, t => approve(t, 20))
  s = bandState(input({ book: b, taskId: id }))
  expect([s?.kind, s?.sentence, s?.action?.label]).toEqual(['approved', 'Approved, ready to pack v1', 'Pack v1'])

  b = editTask(b, id, t => {
    recordPack(t, ['header.php', 'style.css'], null, false, 30)
  })
  expect(bandState(input({ book: b, taskId: id }))?.kind).toBe('packed')
  b = syncBook(b, [plan('20261104-110000', 40, [['style.css', 's2']])])
  s = bandState(input({ book: b, taskId: id }))
  expect([s?.kind, s?.sentence]).toEqual(['changed-since-pack', '1 changed since v1, waiting for PM'])
  b = editTask(b, id, t => approve(t, 50))
  s = bandState(input({ book: b, taskId: id }))
  expect([s?.action?.label, s?.action?.isDelta]).toEqual(['Pack v2', true])
})

test('band: another session\'s edits are not this one\'s to deploy', () => {
  const { book, id } = oneTask()
  const s = bandState(input({ book, taskId: id, view: view(['theirs.css']), sessionFiles: ['mine.css'] }))
  expect(s?.kind).toBe('review')
})

test('band: shared files never pack from the band', () => {
  let book = addTask(emptyBook('staging', 0), 'TASK-150', 1, 'b')
  book = tagPlan(book, 'p1', 'b')
  book = syncBook(book, [plan('p1', 10, [['style.css', 's1']])])
  book = addTask(book, 'TASK-142', 2, 'a')
  book = tagPlan(book, 'p2', 'a')
  book = syncBook(book, [plan('p2', 20, [['style.css', 's2']])])
  book = editTask(book, 'a', t => approve(t, 30))
  const s = bandState(input({ book, taskId: 'a' }))
  expect([s?.kind, s?.sentence, s?.warnTail, s?.isSentenceWarn, s?.action?.do]).toEqual(['approved-warnings', 'Approved', '1 shared-file warning', undefined, 'review-warnings'])
})

test('band: no task, simple project, running, Claude uploading, SharePoint', () => {
  const { book } = oneTask()
  const loose = syncBook(book, [plan('20261104-120000', 60, [['footer.php', 'f1'], ['nav.css', 'n1']])])
  // a new session: no task, and the untagged deploy went to no task
  let s = bandState(input({ book: loose, taskId: null }))
  expect([s?.kind, s?.sentence, s?.isSentenceWarn, s?.action?.label]).toEqual(['no-task', '2 deployed files in no task', true, 'Pick a task'])

  s = bandState(input({ view: view([], ['a.php', 'b.php', 'c.php', 'd.php']) }))
  expect([s?.kind, s?.subject, s?.action?.label]).toEqual(['simple-unpacked', '4 files on staging, not packed', 'Pack 4 files'])

  const live = { planId: 'p', env: 'staging', total: 6, phase: 'upload' as const, uploaded: ['1', '2', '3', '4'], failure: null }
  s = bandState(input({ live, job: { id: '1', title: 'Deploy to staging', status: 'running', output: '', code: null, startedAt: 0, tickAt: 12_000 } }))
  expect([s?.kind, s?.progress?.text, s?.action?.do]).toEqual(['deploying', '4 / 6 · 0:12', 'stop'])
  s = bandState(input({ live }))
  expect([s?.kind, s?.subject, s?.action]).toEqual(['claude-uploading', 'Claude is uploading to staging', null])

  s = bandState(input({ view: null, spfx: '1.4.2', spfxCheck: { builtAt: '2026-11-04 14:20', size: null, problems: [] } }))
  expect([s?.subject, s?.sentence, s?.action?.label]).toEqual(['SharePoint v1.4.2', 'built 2026-11-04 14:20', 'Release to SharePoint'])
  expect(bandState(input({ view: null }))).toBeNull()
})

test('home card steps follow the task, restarting after a pack', () => {
  const { book, id } = oneTask()
  let b = editTask(book, id, t => {
    approve(t, 20)
    recordPack(t, ['header.php', 'style.css'], null, false, 30)
  })
  b = syncBook(b, [plan('20261104-110000', 40, [['style.css', 's2']])])
  const card = homeCard(sessionRow(b, id)!, 'staging', 'Mon')
  expect(card.steps.map(s => `${s.state}:${s.label}`)).toEqual(['done:✓ On staging', 'current:PM review', 'todo:Pack v2'])
  expect(card.note).toBe('Packed v1 Mon · 1 file changed since')
  expect(card.title).toBe('Waiting for the PM')
})

test('activity merges deploys and task events, newest first, one row per task pack', () => {
  const { book, id } = oneTask()
  const b = editTask(book, id, t => {
    approve(t, logTime('2026-11-04T12:30:00+0700'))
    recordPack(t, ['header.php'], '/d/x-v1.zip', false, logTime('2026-11-04T13:00:00+0700'))
  })
  const rows = activity(
    [
      { at: '2026-11-04T13:00:01+0700', env: '-', kind: 'pack', plan: null, files: ['header.php'], counts: null, backup: null, failure: null, stamp: String(logTime('2026-11-04T13:00:00+0700')) },
      { at: '2026-11-04T12:10:00+0700', env: 'staging', kind: 'apply', plan: 'p', files: ['a', 'b', 'c', 'd'], counts: null, backup: 'p', failure: null },
    ],
    b,
    'proj',
  )
  expect(rows.slice(0, 3).map(r => r.text)).toEqual(['Packed TASK-142 banner v1 · 1 file', 'PM approved TASK-142 banner', 'Deployed 4 files to staging'])
  expect(rows[0]?.note).toContain('Zip: x-v1.zip')
  expect(rows[2]?.rollback).toEqual({ env: 'staging', backup: 'p' })
})
