import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { LiveDeploy, PackInfo, TaskBook } from '../types'

import { openPane, refreshAll, refreshBranch, refreshDeploy, refreshIfMoved } from './actions'
import { drawBand } from './band'
import { loadLive } from './deploy'
import { createTask, setSessionTask, tagSessionPlan } from './flows'
import { confirmProduction } from './guard'
import { changedStamps } from './git'
import { drawPane } from './pane'
import { refreshNow, refreshSoon, startWatch } from './watch'
import { isPackCommand, isProduction, isServerChange, matchDeployCommand, parseHandoff, relativeTo, touchedBetween } from './parse'
import { PANE, SHIP_SKILLS } from './state'
import { STATUS_TEXT, findTask, openRows } from './tasks'

const branch = atom({ plugin: 'ship', key: 'branch' } as const, null as string | null)
const changed = atom({ plugin: 'ship', key: 'changed' } as const, [] as string[])
const live = atom({ plugin: 'ship', key: 'live' } as const, null as LiveDeploy | null)
const pack = atom({ plugin: 'ship', key: 'pack' } as const, null as PackInfo | null)
const root = atom({ plugin: 'ship', key: 'root' } as const, null as string | null)
const skill = atom({ plugin: 'ship', key: 'skill' } as const, null as string | null)
const tasks = atom({ plugin: 'ship', key: 'tasks' } as const, null as TaskBook | null)
const sessionTask = atom({ plugin: 'ship', key: 'task' } as const, null as string | null)
const sessionFiles = atom({ plugin: 'ship', key: 'sessionFiles' } as const, [] as string[])

const field = (e: unknown, key: string) => {
  const value = (e as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

const stdoutOf = (ran: unknown) => {
  const result = (ran as { result?: { stdout?: unknown } }).result
  return typeof result?.stdout === 'string' ? result.stdout : ''
}

const succeeded = (ran: unknown) => {
  const r = ran as { deny?: unknown; isError?: unknown }
  return r.deny === undefined && r.isError !== true
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    // register first, so a slow or failing refresh never loses the command
    await $.command.register({ name: 'deploys', description: 'Open the Deploys pane (dry run, live deploy, history)' })
    await $.command.register({
      name: 'ship-task',
      description: "Pick this session's task, which its deploys count toward (creates it if new); no name lists tasks, \"none\" clears",
      argumentHint: '[task name | none]',
    })
    await refreshAll($).catch(() => undefined)
    startWatch($)

    return result
  })

  // The desktop app may move a new session into its project folder after
  // session.start; /cd and worktree moves land here too.
  on('classic.CwdChanged', async ($, e, next) => {
    const result = await next(e)
    void refreshAll($)

    return result
  }).catch(($, e, next) => next(e))

  // A surface attaching (the desktop opening the session) re-checks the folder.
  on('session.attach', async ($, e, next) => {
    const result = await next(e)
    void refreshIfMoved($)

    return result
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'deploys' }, async $ => {
    await refreshAll($)
    await openPane($)

    return { text: 'Deploys pane opened.' }
  })

  on('command.run', { command: 'ship-task' }, async ($, e) => {
    await refreshDeploy($)
    const book = await read($, tasks)
    if (!book) return { text: 'No .deploy/config.json in this repository.' }
    const name = e.args.trim()
    const mine = await read($, sessionTask)
    if (!name) {
      const rows = openRows(book)
      const lines = rows.map(r => `${r.task.id === mine ? '▸' : ' '} ${r.task.name} — ${STATUS_TEXT[r.status]} · ${r.paths.length} file(s)${r.version ? ` · last pack v${r.version}` : ''}`)
      const loose = Object.keys(book.unassigned).length
      return { text: [rows.length ? lines.join('\n') : 'No tasks yet. /ship-task <name> starts one.', loose ? `${loose} deployed file(s) not in a task.` : ''].filter(Boolean).join('\n') }
    }
    if (name.toLowerCase() === 'none') {
      await setSessionTask($, null)
      return { text: "This session's deploys are not counted toward a task." }
    }
    const found = findTask(book, name)
    if (found) {
      await setSessionTask($, found.id)
      return { text: `This session's deploys count toward ${found.name}.` }
    }
    await createTask($, name)
    return { text: `Started task ${name}; this session's deploys count toward it.` }
  })

  // Each message sent picks up changes made outside the session.
  on('prompt.submit', async ($, e, next) => {
    void refreshIfMoved($).then(() => refreshNow($)).catch(() => undefined)

    return next(e)
  })

  // Bundled in this mod, the skills may arrive namespaced (ship:deploy-sppkg).
  on('skill.prompt', { skill: [...SHIP_SKILLS, ...SHIP_SKILLS.map(s => `ship:${s}`)] }, async ($, e, next) => {
    await update($, skill, () => e.skill.replace(/^ship:/, ''))

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const ran = await read($, skill)
    if (ran !== null) await update($, skill, () => null)
    // a release may have bumped the package version
    if (ran === 'deploy-sppkg') void refreshAll($)
    // every turn: Claude may have changed files through the shell, or deployed
    void refreshNow($).catch(() => undefined)

    return next(e)
  })

  // Files Claude edits count toward the next "since last" ship.
  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const ran = await next(e)
    const dir = await read($, root)
    const path = field(e, 'file_path') || field(e, 'notebook_path')
    const rel = dir && path ? relativeTo(dir, path) : null
    if (rel && succeeded(ran)) {
      await update($, changed, list => (list.includes(rel) ? list : [...list, rel]))
      await update($, sessionFiles, list => (list.includes(rel) ? list : [...list, rel]))
      refreshSoon($)
    }

    return ran
  }).catch(($, e, next) => next(e))

  // Production guard: deploy.sh apply / rollback --confirm on a prod env waits
  // for the person's click; a failure here refuses rather than lets it through.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const cmd = matchDeployCommand(field(e, 'command'))
    if (cmd && isServerChange(cmd) && isProduction(cmd.env)) {
      const denied = await confirmProduction($, cmd)
      if (denied) return { deny: denied }
    }

    return next(e)
  }).catch(($, e, next) => {
    const cmd = matchDeployCommand(field(e, 'command'))
    const isGuarded = cmd !== null && isServerChange(cmd) && isProduction(cmd.env)

    return next.called || !isGuarded ? next(e) : { deny: 'ship: the production check failed, so the deploy was not run.' }
  })

  // Deploy and pack scripts: open the pane, follow an apply live, keep the pack.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const command = field(e, 'command')
    const cmd = matchDeployCommand(command)
    const dir = await read($, root)

    if (cmd && cmd.action !== 'check') void openPane($)
    // files the command writes (cat > x, sed -i, cp) are this session's too
    const before = dir && !cmd && !isPackCommand(command) ? await changedStamps($, dir) : null
    // Claude's deploy counts toward this session's task, as one from the pane does
    if (cmd?.action === 'apply' && cmd.planId) await tagSessionPlan($, cmd.planId)

    const follow = cmd?.action === 'apply' && cmd.planId && dir ? { planId: cmd.planId, env: cmd.env } : null
    const timer = follow && dir
      ? $.clock.every(1000, () => {
          void loadLive($, dir, follow.planId, follow.env).then(view => update($, live, () => view))
        })
      : null

    const ran = await next(e)
    timer?.cancel()
    if (before !== null && dir) {
      const after = await changedStamps($, dir)
      const touched = after === null ? [] : touchedBetween(before, after)
      if (touched.length) {
        await update($, sessionFiles, list => [...list, ...touched.filter(f => !list.includes(f))])
        refreshSoon($)
      }
    }
    const planned = cmd?.action === 'plan' ? /Plan ID:\s*(\S+)/.exec(stdoutOf(ran))?.[1] : undefined
    if (planned) await tagSessionPlan($, planned)

    if (follow && dir) {
      const view = await loadLive($, dir, follow.planId, follow.env)
      await update($, live, () => view)
      if (view.phase === 'done') await update($, changed, () => [])
    }
    if (cmd) await refreshDeploy($)

    if (isPackCommand(command) && succeeded(ran)) {
      const info = parseHandoff(stdoutOf(ran))
      if (info) {
        await update($, pack, () => info)
        await update($, changed, () => [])
        $.ui.toast(`Packed ${info.packed.length} file(s)`)
      }
      await refreshDeploy($)
    }
    void refreshBranch($)

    return ran
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const label = await read($, branch)
    if (label === null) return next(e)

    return next({ ...e, props: { ...e.props, modes: [...e.props.modes, `⎇ ${label}`] } })
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const tree = await drawBand($, e)

    return tree ?? next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => drawPane($, e))
}
