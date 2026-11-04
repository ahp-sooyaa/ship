import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import type { DeployView, PlanView, TaskBook } from '../types'

import { addTask, approve, editTask, emptyBook, recordPack, syncBook, tagPlan } from '../hooks/tasks'

const PENDING_VIEW: DeployView = {
  loadedAt: 0,
  envs: ['staging'],
  plan: null,
  history: [],
  status: [{ env: 'staging', deployedAt: null, lastFiles: null, pending: ['a.html', 'b.js'], rolledBack: null }],
}

const PANE = {
  plugin: 'ship',
  component: 'Pane',
  requestId: 'ship-deploys',
  surface: 'desktop',
  props: { title: 'Deploys', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

// The world beneath the plugin: its state in memory, a process.spawn that
// records argv and exits 0, and quiet answers for what the flows read.
function world(on: On, seed: Record<string, unknown>, stdout = 'Plan ID: 20990101-000000\n') {
  const mem = new Map<string, { value: unknown; version: number }>(
    Object.entries(seed).map(([k, value]) => [`ship.${k}`, { value, version: 1 }]),
  )
  on('state.get', (_, e) => ({ value: mem.get(`${e.plugin}.${e.key}`) ?? { value: undefined, version: 0 } }))
  on('state.set', (_, e) => {
    const k = `${e.plugin}.${e.key}`
    const version = (mem.get(k)?.version ?? 0) + 1
    mem.set(k, { value: e.value, version })
    return { value: { isSet: true as const, version } }
  })
  const spawned: string[][] = []
  on('process.spawn', async function* (_, e) {
    spawned.push([...e.argv])
    yield { stream: 'stdout' as const, text: stdout }
    return { value: { code: 0, signal: null } }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  // a disk in memory: tasks.json and pack manifests the flows write
  const files = new Map<string, string>(Object.entries((seed.files as Record<string, string> | undefined) ?? {}))
  on('fs.read', (_, e) => (files.has(e.path) ? { value: files.get(e.path)! } : { deny: 'ENOENT' }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  const store = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  mock.clock(on, { now: 1_000 })

  return { mem, spawned, files }
}

const state = (mem: Map<string, { value: unknown }>, key: string) =>
  mem.get(`ship.${key}`)?.value as Record<string, unknown> | undefined



const plan = (env: string, status: 'NEW' | 'CONFLICT'): PlanView => ({
  id: 'p1',
  env,
  base: '',
  created: 0,
  files: [{ status, local: 'a.html' }],
})

const BAND = {
  plugin: 'ship',
  component: 'AbovePrompt',
  surface: 'desktop',
  props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

const DEPLOYED: DeployView = {
  ...PENDING_VIEW,
  status: [{ env: 'staging', deployedAt: 1, lastFiles: 2, pending: [], rolledBack: null }],
  unpacked: { env: 'staging', files: [{ path: 'a.html', local: 'same' }, { path: 'b.js', local: 'same' }] },
}

// A book on disk with one task, TASK-142, that this session picked.
function withTask(): { book: TaskBook; files: Record<string, string> } {
  const book = addTask(emptyBook('staging', 0), 'TASK-142', 1, 't142')
  return { book, files: { '/repo/.deploy/tasks.json': JSON.stringify(book) } }
}

test("the band's Deploy reviews only this session's files, and the plan counts toward its task", async ($, on) => {
  const { book, files } = withTask()
  const w = world(on, { root: '/repo', deploy: PENDING_VIEW, tasks: book, task: 't142', sessionFiles: ['a.html'], files })
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: '1 file not on staging' })).toBeDefined()
  await band.press({ key: 'band-deploy' })
  await band.unmount()

  expect(w.spawned[0]?.slice(-5)).toEqual(['sh', 'plan', 'staging', '--only', 'a.html'])
  expect(state(w.mem, 'screen')).toBe('review')
  expect(JSON.parse(w.files.get('/repo/.deploy/tasks.json')!).planTasks).toEqual({ '20990101-000000': 't142' })
})

for (const [name, p] of [
  ['production', plan('production', 'NEW')],
  ['a conflict', plan('staging', 'CONFLICT')],
] as const) {
  test(`${name} waits for a second click on its own screen`, async ($, on) => {
    const w = world(on, { root: '/repo', deploy: { ...PENDING_VIEW, plan: p }, screen: 'review' })
    let ui = await $.ui.mount(PANE)
    await ui.press({ key: 'apply' })
    await ui.unmount()
    expect(w.spawned.length).toBe(0)
    expect(state(w.mem, 'confirm')?.kind).toBe('apply')

    ui = await $.ui.mount(PANE)
    expect(await ui.find({ type: 'Button', key: 'confirm-yes-apply' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'apply' })).toBeUndefined()
    await ui.unmount()
  })
}

test('a clean staging plan uploads at once and goes to the uploading screen', async ($, on) => {
  const w = world(on, { root: '/repo', deploy: { ...PENDING_VIEW, plan: plan('staging', 'NEW') }, screen: 'review' })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'apply' })
  await ui.unmount()

  expect(w.spawned[0]?.slice(-5)).toEqual(['sh', 'apply', 'staging', '--plan', 'p1'])
  // it ended: back home
  expect(state(w.mem, 'screen')).toBe('home')
})

test('Undo… in Activity previews the rollback, and the confirm passes --include-later', async ($, on) => {
  const w = world(
    on,
    {
      root: '/repo',
      deploy: {
        ...PENDING_VIEW,
        history: [
          { at: '2026-11-03T10:26:17+0700', env: 'staging', kind: 'apply', plan: 'X2', files: ['a.txt'], counts: { new: 0, overwrite: 1, conflict: 0 }, backup: 'X2', failure: null },
        ],
      },
    },
    'Restores 1 file(s):\n  /srv/a.txt\nLATER CHANGES to these files (deploys or rollbacks after X2); ...\n  X3: a.txt\n',
  )
  let ui = await $.ui.mount(PANE)
  await ui.press({ key: 'undo-X2-0' })
  await ui.unmount()
  expect(state(w.mem, 'confirm')?.flags).toEqual(['--include-later'])

  ui = await $.ui.mount(PANE)
  await ui.press({ key: 'confirm-yes-rollback' })
  await ui.unmount()
  expect(w.spawned.at(-1)?.slice(-6)).toEqual(['sh', 'rollback', 'staging', 'X2', '--confirm', '--include-later'])
})

test('a simple deploy project packs what is on staging, from the band', async ($, on) => {
  const w = world(on, { root: '/repo', branch: 'main', deploy: DEPLOYED })
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Text', text: '2 files on staging, not packed' })).toBeDefined()
  await ui.press({ key: 'band-pack-legacy' })
  await ui.unmount()
  expect(w.spawned[0]?.slice(-4)).toEqual(['sh', '--only', 'a.html', 'b.js'])
})

test('Pack passes only the ticked files, and the packed screen follows', async ($, on) => {
  const w = world(on, { root: '/repo', deploy: DEPLOYED, packExcluded: ['b.js'] }, '--- handoff ---\nPROJECT: repo\nZIP: /d/repo.zip\nPACKED:\na.html\nDELETED:\n(none)\nSKIPPED_SECRETS:\n(none)\n--- end ---\n')
  let ui = await $.ui.mount(PANE)
  await ui.press({ key: 'pack-unpacked' })
  await ui.unmount()
  expect(w.spawned[0]?.slice(-3)).toEqual(['sh', '--only', 'a.html'])
  expect(state(w.mem, 'screen')).toBe('packed')

  ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Button', key: 'copy-note' })).toBeDefined()
  await ui.unmount()
})

test('a task pack with a shared file asks first, then packs the deployed copies with the warnings in the note', async ($, on) => {
  let book = addTask(emptyBook('staging', 0), 'TASK-150', 1, 'b')
  book = tagPlan(book, 'p1', 'b')
  book = syncBook(book, [{ id: 'p1', env: 'staging', created: 10, files: [{ local: 'style.css', sha1: 's1' }] }])
  book = addTask(book, 'TASK-142', 2, 'a')
  book = tagPlan(book, 'p2', 'a')
  book = syncBook(book, [{ id: 'p2', env: 'staging', created: 20, files: [{ local: 'style.css', sha1: 's2' }] }])
  book = editTask(book, 'a', t => approve(t, 30))
  const handoff = '--- handoff ---\nPROJECT: repo\nZIP: /d/repo-task-142-v1.zip\nPACKED:\nstyle.css\nDELETED:\n(none)\nSKIPPED_SECRETS:\n(none)\n--- end ---\n'
  const w = world(on, { root: '/repo', deploy: DEPLOYED, tasks: book, task: 'a', files: { '/repo/.deploy/tasks.json': JSON.stringify(book) } }, handoff)

  let ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /style\.css likely includes unapproved edits from TASK-150/ })).toBeDefined()
  await ui.press({ key: 'pack-a' })
  await ui.unmount()
  expect(w.spawned.length).toBe(0)

  ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: 'Pack TASK-142 v1 anyway?' })).toBeDefined()
  await ui.press({ key: 'confirm-yes-task-pack' })
  await ui.unmount()
  expect(w.spawned[0]).toContain('--manifest')
  expect(w.files.get('/repo/.deploy/state/pack-a.tsv')).toBe('style.css\ts2\n')
  const packed = state(w.mem, 'pack') as { warnings?: string[]; version?: number }
  expect(packed.version).toBe(1)
  expect(packed.warnings?.[0]).toContain('unapproved edits from TASK-150')
  expect(state(w.mem, 'screen')).toBe('packed')
})

function screenWorld() {
  let book = addTask(emptyBook('staging', 0), 'TASK-142 banner', 1, 'a')
  book = tagPlan(book, 'p1', 'a')
  book = syncBook(book, [{ id: 'p1', env: 'staging', created: 10, files: [{ local: 'a.html', sha1: 'a1' }] }])
  book = syncBook(book, [{ id: 'p2', env: 'staging', created: 20, files: [{ local: 'loose.css', sha1: 'l1' }] }])
  const view: DeployView = {
    ...DEPLOYED,
    envs: ['staging', 'production'],
    plan: { id: 'p9', env: 'staging', base: '', created: 0, files: [{ status: 'CONFLICT', local: 'a.html' }, { status: 'NEW', local: 'b.js' }] },
    status: [
      { env: 'staging', deployedAt: 1, lastFiles: 2, pending: ['a.html'], rolledBack: null },
      { env: 'production', deployedAt: 1, lastFiles: 2, pending: ['a.html', 'b.js'], rolledBack: null },
    ],
    history: [{ at: '2026-11-03T09:00:00+0700', env: 'staging', kind: 'apply', plan: 'X1', files: ['a.html'], counts: null, backup: 'X1', failure: null }],
  }
  const seeds: [string, Record<string, unknown>, RegExp][] = [
    ['home', { screen: 'home' }, /This session is working on|THIS SESSION IS WORKING ON/],
    ['review', { screen: 'review' }, /Upload 2 files to staging\?/],
    ['uploading', { screen: 'uploading', live: { planId: 'p9', env: 'staging', total: 4, phase: 'upload', uploaded: ['a.html'], failure: null } }, /Uploading to staging/],
    ['packed', { screen: 'packed', pack: { project: 'repo', zip: '/d/repo-task-142-banner-v2.zip', packed: ['a.html'], deleted: [], skipped: [], task: 'TASK-142 banner', version: 2, isDelta: true } }, /TASK-142 banner v2 is ready/],
    ['release', { screen: 'release', spfx: '1.4.2', job: { id: 'j', title: 'Release to app catalog', status: 'running', output: '', code: null, startedAt: 0, tickAt: 5000, phases: [{ name: 'Preparing', at: 0 }, { name: 'Done', at: null }] } }, /Releasing v1\.4\.2/],
    ['confirm', { confirm: { kind: 'task-pack', env: 'staging', id: 'a', title: 'Pack TASK-142 banner v1 anyway?', text: '1 file.', warnings: [{ title: 'w', detail: 'd' }], flags: [] } }, /Pack TASK-142 banner v1 anyway\?/],
  ]
  return { book, view, seeds }
}

for (const [name, , text] of screenWorld().seeds) {
  test(`the ${name} screen draws on desktop and in the terminal`, async ($, on) => {
    const { book, view, seeds } = screenWorld()
    const seed = seeds.find(s => s[0] === name)![1]
    world(on, { root: '/repo', branch: 'main', deploy: view, tasks: book, task: 'a', ...seed })
    for (const surface of ['desktop', 'terminal'] as const) {
      const pane = await $.ui.mount({ ...PANE, surface })
      expect([surface, (await pane.find({ type: 'Text', text })) !== undefined]).toEqual([surface, true])
      await pane.unmount()
      const band = await $.ui.mount({ ...BAND, surface })
      expect(await band.find({ type: 'Button', key: 'band-ship' })).toBeDefined()
      await band.unmount()
    }
  })
}

test('Release to SharePoint in the band builds and uploads at once, marking its phases', async ($, on) => {
  const w = world(on, { root: '/repo', branch: 'main', spfx: '1.0.0.37' }, 'Building x 1.0.0.37: npm run build\nConnecting to https://t/sites/apps ...\nUploading and publishing x.sppkg ...\n\nSPPKG_DEPLOY_RESULT\n')
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: 'SharePoint v1.0.0.37' })).toBeDefined()
  await band.press({ key: 'band-release' })
  await band.unmount()
  const j = state(w.mem, 'job') as { status: string; phases: { name: string; at: number | null }[] }
  expect(j.status).toBe('ok')
  expect(j.phases.map(p => p.at !== null)).toEqual([true, true, true, true, true])
  expect(w.spawned[0]?.slice(-3)).toEqual(['sh', 'release', '--yes'])
  expect(state(w.mem, 'screen')).toBe('release')
})

test('Bump & release asks on its own screen with the next version, then passes --bump', async ($, on) => {
  const w = world(on, { root: '/repo', spfx: '1.0.0.37' })
  let pane = await $.ui.mount(PANE)
  await pane.press({ key: 'sppkg-bump-release' })
  await pane.unmount()
  expect(w.spawned.length).toBe(0)
  expect(state(w.mem, 'confirm')?.id).toBe('1.0.0.38')

  pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: 'Bump to v1.0.0.38 and release?' })).toBeDefined()
  await pane.press({ key: 'confirm-yes-sppkg-deploy' })
  await pane.unmount()
  expect(w.spawned[0]?.slice(-4)).toEqual(['sh', 'release', '--yes', '--bump'])
})
