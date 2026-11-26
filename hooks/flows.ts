import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { Confirm, DeployView, LiveDeploy, PackInfo, PlanView, Screen, TaskBook } from '../types'

import { SPPKG, ask, refreshAll, refreshDeploy } from './actions'
import { loadLive } from './deploy'
import { runJob, scriptArgv } from './jobs'
import { isProduction, parseHandoff } from './parse'
import {
  addTask,
  approve,
  assign,
  editTask,
  loadBook,
  manifestText,
  newTaskId,
  packPaths,
  recordPack,
  saveBook,
  shareWarnings,
  tagPlan,
  taskRow,
  unassign,
  withoutLastPack,
  zipName,
} from './tasks'

const root = atom({ plugin: 'ship', key: 'root' } as const, null as string | null)
const spfxRoot = atom({ plugin: 'ship', key: 'spfxRoot' } as const, null as string | null)
const deploy = atom({ plugin: 'ship', key: 'deploy' } as const, null as DeployView | null)
const live = atom({ plugin: 'ship', key: 'live' } as const, null as LiveDeploy | null)
const pack = atom({ plugin: 'ship', key: 'pack' } as const, null as PackInfo | null)
const changed = atom({ plugin: 'ship', key: 'changed' } as const, [] as string[])
const confirm = atom({ plugin: 'ship', key: 'confirm' } as const, null as Confirm | null)
const excluded = atom({ plugin: 'ship', key: 'excluded' } as const, [] as string[])
const packExcluded = atom({ plugin: 'ship', key: 'packExcluded' } as const, [] as string[])
const tasks = atom({ plugin: 'ship', key: 'tasks' } as const, null as TaskBook | null)
const sessionTask = atom({ plugin: 'ship', key: 'task' } as const, null as string | null)
const screen = atom({ plugin: 'ship', key: 'screen' } as const, 'home' as Screen)
const sessionFiles = atom({ plugin: 'ship', key: 'sessionFiles' } as const, [] as string[])

const DEPLOY = 'deploy-site/scripts/deploy.sh'
const PACK = 'pack-deploy-changes/scripts/pack-changes.sh'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// The pending files of an env the person left ticked; null when unknown.
export async function selectedFiles($: EngineInterface, env: string): Promise<{ files: string[]; isAll: boolean } | null> {
  const view = await read($, deploy)
  const pending = view?.status.find(s => s.env === env)?.pending
  if (!pending) return null
  const out = await read($, excluded)
  const files = pending.filter(f => !out.includes(f))

  return { files, isAll: files.length === pending.length }
}

export async function toggleFile($: EngineInterface, path: string) {
  await update($, excluded, list => (list.includes(path) ? list.filter(f => f !== path) : [...list, path]))
}

export async function togglePackFile($: EngineInterface, path: string) {
  await update($, packExcluded, list => (list.includes(path) ? list.filter(f => f !== path) : [...list, path]))
}

export async function showScreen($: EngineInterface, to: Screen) {
  if ((await read($, screen)) !== to) await update($, screen, () => to)
}

// The pending files this session changed: what the band's Deploy reviews.
export async function sessionPending($: EngineInterface, env: string): Promise<{ mine: string[]; elsewhere: string[] } | null> {
  const pending = (await read($, deploy))?.status.find(s => s.env === env)?.pending
  if (!pending) return null
  const own = await read($, sessionFiles)

  return { mine: pending.filter(f => own.includes(f)), elsewhere: pending.filter(f => !own.includes(f)) }
}

// The band's Deploy: a dry run of only what this session changed (all pending
// files when it changed none of them); Choose which files on the review adds the rest.
export async function dryRunSession($: EngineInterface, env: string) {
  const split = await sessionPending($, env)
  const files = split && split.mine.length ? split.mine : null
  await update($, excluded, () => (files && split ? split.elsewhere : []))
  await dryRun($, env)
}

// deploy.sh plan: the review screen shows the result from .deploy/state. The
// plan counts toward this session's task once it is deployed.
export async function dryRun($: EngineInterface, env: string) {
  const dir = await read($, root)
  if (!dir) return
  const pick = await selectedFiles($, env)
  if (pick && pick.files.length === 0) {
    $.ui.toast('No files selected')
    return
  }

  await update($, confirm, () => null)
  await showScreen($, 'review')
  const args = ['plan', env, ...(pick && !pick.isAll ? ['--only', ...pick.files] : [])]
  const ran = await runJob($, `Dry run · ${env}`, scriptArgv($, DEPLOY, args), dir)
  const planId = ran ? /Plan ID:\s*(\S+)/.exec(ran.output)?.[1] : undefined
  if (planId) await tagSessionPlan($, planId)
  await refreshDeploy($)
  if (ran?.status === 'ok' && /Nothing to upload/.test(ran.output)) $.ui.toast(`Nothing to upload to ${env}`)
}

// A plan that overwrites server edits, or goes to production, waits for a second click.
export async function requestApply($: EngineInterface, plan: PlanView, withPack: boolean) {
  const conflicts = plan.files.filter(f => f.status === 'CONFLICT').length
  if (!isProduction(plan.env) && conflicts === 0) {
    await apply($, plan, withPack)
    return
  }

  const reasons = [
    isProduction(plan.env) ? `This deploys to ${plan.env}.` : '',
    conflicts ? `${plural(conflicts, 'file')} changed on the server will be overwritten (backed up first).` : '',
  ].filter(Boolean)
  await update($, confirm, (): Confirm => ({
    kind: withPack ? 'apply-pack' : 'apply',
    env: plan.env,
    id: plan.id,
    text: `${reasons.join(' ')} Upload ${plural(plan.files.length, 'file')}?`,
    flags: [],
  }))
}

export async function apply($: EngineInterface, plan: PlanView, withPack: boolean) {
  const dir = await read($, root)
  if (!dir) return
  await update($, confirm, () => null)

  await showScreen($, 'uploading')
  const follow = () => void loadLive($, dir, plan.id, plan.env).then(view => update($, live, () => view))
  const timer = $.clock.every(1000, follow)
  const ran = await runJob($, `Deploy to ${plan.env}`, scriptArgv($, DEPLOY, ['apply', plan.env, '--plan', plan.id]), dir)
  timer.cancel()

  const view = await loadLive($, dir, plan.id, plan.env)
  await update($, live, () => view)
  await refreshDeploy($)
  if (ran?.status !== 'ok') return

  await update($, changed, () => [])
  await showScreen($, 'home')
  if (withPack) await packFiles($, plan.files.map(f => f.local))
}

// pack-changes.sh: the given files, or with none given every working-tree change.
export async function packFiles($: EngineInterface, files: string[] | null) {
  const dir = await read($, root)
  if (!dir) return
  const args = files && files.length ? ['--only', ...files] : []
  const ran = await runJob($, 'Pack', scriptArgv($, PACK, args), dir)
  if (ran?.status !== 'ok') return

  const info = parseHandoff(ran.output)
  // pack-changes.sh recorded the pack in .deploy, so the unpacked list shrinks
  await refreshDeploy($)
  if (!info) return
  await update($, pack, () => info)
  await update($, changed, () => [])
  await update($, packExcluded, () => [])
  await showScreen($, 'packed')
  $.ui.toast(`Packed ${plural(info.packed.length, 'file')}`)
}

// Pack: the ticked files deployed but not packed since, where .deploy can tell;
// else every working-tree change. Files edited since their deploy wait for a
// second click, since the pack would not match the server.
export async function packSelected($: EngineInterface, isChecked = false) {
  await update($, confirm, () => null)
  const unpacked = (await read($, deploy))?.unpacked
  if (!unpacked) return packFiles($, null)

  const out = await read($, packExcluded)
  const files = unpacked.files.filter(f => !out.includes(f.path))
  if (files.length === 0) {
    $.ui.toast('No files selected')
    return
  }
  const changedSince = files.filter(f => f.local === 'changed').length
  const missing = files.filter(f => f.local === 'missing').length
  if (!isChecked && (changedSince || missing)) {
    await update($, confirm, (): Confirm => ({
      kind: 'pack',
      env: unpacked.env,
      id: '',
      text: [
        changedSince ? `${plural(changedSince, 'file')} changed since ${changedSince === 1 ? 'it was' : 'they were'} deployed to ${unpacked.env}, so the pack won't match the server.` : '',
        missing ? `${plural(missing, 'file')} no longer exist${missing === 1 ? 's' : ''} locally and will be listed as deleted.` : '',
        `Pack ${plural(files.length, 'file')} anyway?`,
      ]
        .filter(Boolean)
        .join(' '),
      flags: [],
    }))
    return
  }
  await packFiles($, files.map(f => f.path))
}

// Rollback without --confirm only shows what it would restore.
export async function rollbackPreview($: EngineInterface, env: string, backup: string) {
  const dir = await read($, root)
  if (!dir) return
  const ran = await runJob($, `Rollback preview · ${env}`, scriptArgv($, DEPLOY, ['rollback', env, backup]), dir)
  if (ran?.status !== 'ok') return

  const count = /Restores (\d+) file/.exec(ran.output)?.[1]
  // deploy.sh refuses --confirm when later deploys or rollbacks changed the same files
  const later = ran.output.split('\n').some(l => l.startsWith('LATER CHANGES'))
  await update($, confirm, (): Confirm => ({
    kind: 'rollback',
    env,
    id: backup,
    text: [
      later ? '⚠ Later deploys or rollbacks changed some of these files (see the output above); restoring replaces those newer versions.' : '',
      `Restore ${count ? plural(Number(count), 'file') : 'the backed-up files'} on ${env} from backup ${backup}?`,
      'The current server copies are backed up first, so this can be undone. New files from that deploy stay.',
    ]
      .filter(Boolean)
      .join(' '),
    flags: later ? ['--include-later'] : [],
  }))
}

export async function rollbackConfirm($: EngineInterface, env: string, backup: string, flags: string[]) {
  const dir = await read($, root)
  if (!dir) return
  await update($, confirm, () => null)
  await runJob($, `Rollback · ${env}`, scriptArgv($, DEPLOY, ['rollback', env, backup, '--confirm', ...flags]), dir)
  await refreshDeploy($)
}

// A release from the band runs at once: build, then upload over whatever is
// in the catalog under any version. A bump edits the solution's version, so
// it waits for a second click.
export async function sppkgRequestBump($: EngineInterface, version: string) {
  const next = version.replace(/(\d+)$/, n => String(Number(n) + 1))
  const text = `Bump to v${next}, build and upload it to the SharePoint app catalog? This edits config/package-solution.json: commit it so the team shares the number.`
  await update($, confirm, (): Confirm => ({ kind: 'sppkg-deploy', env: 'app catalog', id: next, text, flags: ['--bump'] }))
}

export async function sppkgRelease($: EngineInterface, flags: string[]) {
  // the SPFx project may sit in a subfolder of the repository
  const dir = (await read($, spfxRoot)) ?? (await read($, root))
  if (!dir) return
  await update($, confirm, () => null)
  const key = `${PHASE_KEY}:${dir}`
  const stored = await $.store.get(key)
  const estimates = stored && typeof stored === 'object' ? (stored as Record<string, number>) : null
  await showScreen($, 'release')
  const ran = await runJob($, 'Release to app catalog', scriptArgv($, SPPKG, ['release', '--yes', ...flags]), dir, {
    phases: RELEASE_PHASES,
    estimates,
  })
  // remember how long building and uploading took, for next time's estimates
  if (ran?.status === 'ok') {
    const took: Record<string, number> = { ...estimates }
    const phases = ran.job.phases ?? []
    phases.forEach((p, i) => {
      const end = phases[i + 1]?.at
      if (TIMED.has(p.name) && p.at !== null && end && end > p.at) took[p.name] = end - p.at
    })
    await $.store.set(key, took)
  }
  await refreshAll($)
}

// The release's phases, read from deploy-sppkg's output. Add-PnPApp sends the
// package in one call and reports nothing until it is published, so the
// upload has no real percentage: only time, and last time's length.
export const RELEASE_PHASES = [
  ['Preparing', null],
  ['Building', 'Building '],
  ['Signing in', 'Connecting to '],
  ['Uploading & publishing', 'Uploading and publishing '],
  ['Done', 'SPPKG_DEPLOY_RESULT'],
] as const
const TIMED = new Set(['Building', 'Uploading & publishing'])
const PHASE_KEY = 'sppkg-phase-ms'

export async function confirmYes($: EngineInterface) {
  const c = await read($, confirm)
  if (!c) return
  if (c.kind === 'rollback') return rollbackConfirm($, c.env, c.id, c.flags)
  if (c.kind === 'sppkg-deploy') return sppkgRelease($, c.flags)
  if (c.kind === 'pack') return packSelected($, true)
  if (c.kind === 'task-pack') return packTask($, c.id, c.flags.includes('--delta'), true, c.flags.includes('--redo'))

  const plan = (await read($, deploy))?.plan
  if (plan?.id !== c.id) {
    await update($, confirm, () => null)
    $.ui.toast('That plan changed; run the dry run again')
    return
  }
  await apply($, plan, c.kind === 'apply-pack')
}

export async function confirmNo($: EngineInterface) {
  await update($, confirm, () => null)
}

// Judgment calls go to Claude, which reads the plan and diffs but applies nothing.
export function askAboutPlan($: EngineInterface, plan: PlanView) {
  ask(
    $,
    [
      `Review deploy plan ${plan.id} for ${plan.env} (.deploy/state/plan-${plan.id}.json).`,
      'Check any CONFLICT files (edited on the server after the last deploy), whether a selected file has uncommitted edits that are not mine,',
      'and whether a selected file depends on a changed file that is not in the plan. Use git diff. Do not apply or change anything.',
    ].join(' '),
  )
}

// ---------------------------------------------------------------- tasks

// Reads .deploy/tasks.json fresh (another session may have written it), changes
// it, writes it back and redraws.
export async function changeBook($: EngineInterface, fn: (book: TaskBook, nowS: number) => TaskBook): Promise<TaskBook | null> {
  const dir = await read($, root)
  const env = (await read($, deploy))?.envs[0]
  if (!dir || !env) {
    $.ui.toast('No .deploy/config.json in this repository')
    return null
  }
  const nowS = Math.floor((await $.clock.now()) / 1000)
  const next = fn(await loadBook($, dir, env), nowS)
  await saveBook($, dir, next)
  await update($, tasks, () => next)

  return next
}

// The plan this session made counts toward its task (none: the deploy is
// recorded as in no task, or with the one task that holds a file).
export async function tagSessionPlan($: EngineInterface, planId: string) {
  const id = await read($, sessionTask)
  const book = await read($, tasks)
  if (!id || !book || book.planTasks[planId] === id) return
  await changeBook($, b => tagPlan(b, planId, id))
}

export async function createTask($: EngineInterface, name: string) {
  if (!name.trim()) return
  const nowS = Math.floor((await $.clock.now()) / 1000)
  const id = newTaskId(name, nowS)
  const book = await changeBook($, b => addTask(b, name, nowS, id))
  if (!book) return
  await update($, sessionTask, () => id)
  $.ui.toast(`This session's deploys now count toward ${name.trim()}`)
}

export async function setSessionTask($: EngineInterface, id: string | null) {
  await update($, sessionTask, () => id)
}

export async function approveTask($: EngineInterface, id: string) {
  await changeBook($, (b, now) => editTask(b, id, t => approve(t, now)))
}

export async function unapproveTask($: EngineInterface, id: string) {
  await changeBook($, b =>
    editTask(b, id, t => {
      t.approved = null
      t.approvedAt = null
    }),
  )
}

export async function archiveTask($: EngineInterface, id: string) {
  await changeBook($, b =>
    editTask(b, id, t => {
      t.archived = true
    }),
  )
  if ((await read($, sessionTask)) === id) await update($, sessionTask, () => null)
  await showScreen($, 'home')
}

export async function assignFile($: EngineInterface, path: string, id: string) {
  await changeBook($, b => assign(b, path, id))
}

export async function assignAll($: EngineInterface, id: string) {
  await changeBook($, b => Object.keys(b.unassigned).reduce((acc, p) => assign(acc, p, id), b))
}

export async function unassignFile($: EngineInterface, id: string, path: string) {
  await changeBook($, b => unassign(b, id, path))
}

// Packs a task as the dev server has it: each file's deployed copy, not the
// working tree, so other tasks' edits to a shared file stay out. isDelta packs
// only what changed since the task's last zip; isRedo packs the last version
// again (the full set instead) and replaces it.
export async function packTask($: EngineInterface, id: string, isDelta: boolean, isChecked = false, isRedo = false) {
  await update($, confirm, () => null)
  const dir = await read($, root)
  const env = (await read($, deploy))?.envs[0]
  if (!dir || !env) return
  const book = await loadBook($, dir, env)
  const t = book.tasks.find(x => x.id === id)
  if (!t) return
  const redo = isRedo && t.packs.length > 0
  const row = redo ? withoutLastPack(book, t) : taskRow(book, t)
  const delta = isDelta && !redo && row.version > 0
  const paths = packPaths(row, delta)
  if (paths.length === 0) {
    $.ui.toast('Nothing changed since the last pack')
    return
  }

  const version = row.version + 1
  const warnings = shareWarnings(row, paths)
  if (warnings.length && !isChecked) {
    await update($, confirm, (): Confirm => ({
      kind: 'task-pack',
      env,
      id,
      title: `Pack ${t.name} v${version} anyway?`,
      text: `${plural(paths.length, 'file')}. ${warnings.length === 1 ? 'One of them' : 'Some of them'} may not be what you mean to hand off:`,
      warnings,
      flags: [...(delta ? ['--delta'] : []), ...(redo ? ['--redo'] : [])],
    }))
    return
  }

  const project = dir.split('/').pop() ?? 'project'
  const manifest = `${dir}/.deploy/state/pack-${t.id}.tsv`
  await $.fs.write(manifest, manifestText(t, paths))
  const ran = await runJob($, `Pack ${t.name} v${version}`, scriptArgv($, PACK, ['--manifest', manifest, '--name', zipName(project, t, version)]), dir)
  if (ran?.status !== 'ok') return
  const info = parseHandoff(ran.output)
  if (!info || info.packed.length === 0) {
    $.ui.toast('Nothing was packed: the deployed copies were not kept. Deploy the files again, then pack.')
    return
  }
  const missing = paths.filter(p => !info.packed.includes(p))

  const nowS = Math.floor((await $.clock.now()) / 1000)
  await changeBook($, b =>
    editTask(b, id, x => {
      recordPack(x, info.packed, info.zip, delta, nowS, redo)
    }),
  )
  const notes = warnings.map(w => `${w.title}. ${w.detail}`)
  await update($, pack, (): PackInfo => ({ ...info, task: t.name, version, isDelta: delta, missing, warnings: notes }))
  await refreshDeploy($)
  await showScreen($, 'packed')
}

// The pane's home lists that open and close: the files in no task, a task's
// files, all activity, the new-task field, the review's file picks.
const homeOpen = atom({ plugin: 'ship', key: 'homeOpen' } as const, [] as string[])

export async function toggleOpen($: EngineInterface, key: string, isOpen?: boolean) {
  await update($, homeOpen, list => {
    const has = list.includes(key)
    const want = isOpen ?? !has
    return want === has ? list : want ? [...list, key] : list.filter(k => k !== key)
  })
}
