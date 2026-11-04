import { expect, mock, test } from 'claude-code/testing'

import type { DeployView } from '../types'

import { addTask, approve, editTask, emptyBook, syncBook, tagPlan } from '../hooks/tasks'

const VIEW: DeployView = {
  loadedAt: 1793085913,
  envs: ['staging'],
  plan: null,
  status: [{ env: 'staging', deployedAt: 1793085913, lastFiles: 2, pending: ['a/about.html'], rolledBack: null }],
  history: [
    {
      at: '2026-10-27T14:25:13+0700',
      env: 'staging',
      kind: 'apply',
      plan: '20261027-142219',
      files: ['hk-zh/articles/forum-2025.html', 'js/stories-data.js'],
      counts: { new: 0, overwrite: 2, conflict: 0 },
      backup: '20261027-142219',
      failure: null,
    },
    {
      at: '2026-10-23T14:51:52+0700',
      env: 'staging',
      kind: 'apply',
      plan: '20261023-145046',
      files: ['index.html'],
      counts: { new: 0, overwrite: 1, conflict: 0 },
      backup: '20261023-145046',
      failure: null,
    },
  ],
}

const PANE = {
  plugin: 'ship',
  component: 'Pane',
  requestId: 'ship-deploys',
  props: {
    title: 'Deploys',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const memOf = (seed: Record<string, unknown>) =>
  new Map<string, { value: unknown; version: number }>(Object.entries(seed).map(([k, value]) => [`ship.${k}`, { value, version: 1 }]))

test('an SPFx repo gets the SharePoint card with Release and Bump & release', async ($, on) => {
  const mem = memOf({ spfx: '1.0.0.37' })
  on('state.get', (_, e) => ({ value: mem.get(`${e.plugin}.${e.key}`) ?? { value: undefined, version: 0 } }))
  mock.clock(on, { now: 1793100000000 })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'v1.0.0.37' })).toBeDefined()
  const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key)
  expect(keys).toContain('sppkg-release')
  expect(keys).toContain('sppkg-bump-release')
  expect(await ui.find({ type: 'Text', text: /No \.deploy/ })).toBeUndefined()
  await ui.unmount()
})

test('with no deploy baseline the server row says uncommitted files', async ($, on) => {
  const view: DeployView = { ...VIEW, status: [{ ...VIEW.status[0]!, deployedAt: null, lastFiles: null }], history: [] }
  const mem = memOf({ deploy: view })
  on('state.get', (_, e) => ({ value: mem.get(`${e.plugin}.${e.key}`) ?? { value: undefined, version: 0 } }))
  mock.clock(on, { now: 1793100000000 })

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: '1 uncommitted file' })).toBeDefined()
    await ui.unmount()
  }
})

test('home shows this session\'s task with its next step, the other tasks, and files in no task', async ($, on) => {
  let book = addTask(emptyBook('staging', 0), 'TASK-142 banner', 1, 'a')
  book = tagPlan(book, '20261104-100000', 'a')
  book = syncBook(book, [{ id: '20261104-100000', env: 'staging', created: 10, files: [{ local: 'a.html', sha1: 'a1' }] }])
  book = addTask(book, 'TASK-150 footer', 2, 'b')
  book = tagPlan(book, '20261104-110000', 'b')
  book = syncBook(book, [{ id: '20261104-110000', env: 'staging', created: 20, files: [{ local: 'f.html', sha1: 'f1' }] }])
  book = editTask(book, 'a', t => approve(t, 30))
  book = syncBook(book, [{ id: '20261104-120000', env: 'staging', created: 40, files: [{ local: 'x.js', sha1: 'x1' }] }])

  const mem = memOf({ deploy: VIEW, tasks: book, task: 'a' })
  on('state.get', (_, e) => ({ value: mem.get(`${e.plugin}.${e.key}`) ?? { value: undefined, version: 0 } }))
  mock.clock(on, { now: 1793100000000 })

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key)
    expect(keys).toContain('pack-a')
    expect(keys).toContain('unapprove-a')
    expect(keys).toContain('loose-all')
    expect(keys).not.toContain('approve-b')
    expect(await ui.find({ type: 'Text', text: 'Approved, ready to pack v1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'TASK-150 footer' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /1 deployed file is in no task/ })).toBeDefined()
    expect(await ui.find({ type: 'Select', key: 'session-task' })).toBeDefined()
    if (surface === 'desktop') {
      // the desktop drops an Svg with no alt: the step bars must carry one
      const svgs = await ui.findAll({ type: 'Svg' })
      expect(svgs.length).toBeGreaterThan(3)
      expect(svgs.filter(s => !String((s.props as { alt?: unknown }).alt ?? '').trim()).length).toBe(0)
    }
    await ui.unmount()
  }
})
