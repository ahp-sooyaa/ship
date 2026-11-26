import { atom, read } from 'claude-code'
import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import type { Confirm, DeployView, FileStatus, JobPhase, JobView, LiveDeploy, PackInfo, PlanView, Screen, SpfxCheck, TaskBook, TaskRow } from '../types'

import { ask, refreshAll } from './actions'
import {
  approveTask,
  archiveTask,
  askAboutPlan,
  assignAll,
  assignFile,
  confirmNo,
  confirmYes,
  createTask,
  dryRun,
  dryRunSession,
  packSelected,
  packTask,
  requestApply,
  rollbackPreview,
  setSessionTask,
  showScreen,
  sppkgRelease,
  sppkgRequestBump,
  toggleFile,
  toggleOpen,
  togglePackFile,
  unapproveTask,
} from './flows'
import { clearJob, failureQuestion, stopJob } from './jobs'
import { ago, cleanOutput, handoffNote, isProduction } from './parse'
import { packPaths, shareWarnings } from './tasks'
import { card, checkLine, errorBox, icon, label, link, lookOf, mark, pill, progressBar, steps, warnBox } from './ui'
import type { Look } from './ui'
import { activity, homeCard, nextPack, otherRows, pendingSplit, sessionRow } from './view'
import type { ActivityItem, Mark } from './view'

const root = atom({ plugin: 'ship', key: 'root' } as const, null as string | null)
const branch = atom({ plugin: 'ship', key: 'branch' } as const, null as string | null)
const deploy = atom({ plugin: 'ship', key: 'deploy' } as const, null as DeployView | null)
const live = atom({ plugin: 'ship', key: 'live' } as const, null as LiveDeploy | null)
const pack = atom({ plugin: 'ship', key: 'pack' } as const, null as PackInfo | null)
const spfx = atom({ plugin: 'ship', key: 'spfx' } as const, null as string | null)
const spfxCheck = atom({ plugin: 'ship', key: 'spfxCheck' } as const, null as SpfxCheck | null)
const job = atom({ plugin: 'ship', key: 'job' } as const, null as JobView | null)
const confirm = atom({ plugin: 'ship', key: 'confirm' } as const, null as Confirm | null)
const excluded = atom({ plugin: 'ship', key: 'excluded' } as const, [] as string[])
const packExcluded = atom({ plugin: 'ship', key: 'packExcluded' } as const, [] as string[])
const tasks = atom({ plugin: 'ship', key: 'tasks' } as const, null as TaskBook | null)
const sessionTask = atom({ plugin: 'ship', key: 'task' } as const, null as string | null)
const sessionFiles = atom({ plugin: 'ship', key: 'sessionFiles' } as const, [] as string[])
const screen = atom({ plugin: 'ship', key: 'screen' } as const, 'home' as Screen)
const homeOpen = atom({ plugin: 'ship', key: 'homeOpen' } as const, [] as string[])

const NONE = '__none__'
const NEW = '__new__'
const FEW = 3
const ACTIVITY = 5
const OUTPUT_LINES = 14

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// "12:10" today, "Mon" this week, "Oct 28" before
const when = (atS: number, nowMs: number) => {
  const d = new Date(atS * 1000)
  const now = new Date(nowMs)
  if (d.toDateString() === now.toDateString()) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (nowMs - d.getTime() < 6 * 86_400_000) return WEEKDAY[d.getDay()] ?? ''
  return `${MONTH[d.getMonth()]} ${d.getDate()}`
}


type Ctx = {
  look: Look
  view: DeployView | null
  book: TaskBook | null
  taskId: string | null
  sessionFiles: string[]
  open: string[]
  job: JobView | null
  isBusy: boolean
  nowMs: number
}

// The pane: a header, then one screen. A confirm waiting for its second click
// is the screen until it is answered.
export async function drawPane($: EngineInterface, e: RenderInput<'Pane'>): Promise<RenderElement> {
  const look = lookOf($, e)
  const { Box, Button, Text } = look.ui
  const current = await read($, job)
  const pending = await read($, confirm)
  const at: Screen = pending ? 'confirm' : await read($, screen)
  const ctx: Ctx = {
    look,
    view: await read($, deploy),
    book: await read($, tasks),
    taskId: await read($, sessionTask),
    sessionFiles: await read($, sessionFiles),
    open: await read($, homeOpen),
    job: current,
    isBusy: current?.status === 'running',
    nowMs: await $.clock.now(),
  }
  const branchName = await read($, branch)

  const head = (
    <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap="sm">
      <Box flexDirection="row" alignItems="center" gap="sm">
        <Text weight="semibold">Ship</Text>
        {branchName && (
          <Text dimColor mono size="footnote">
            {branchName}
          </Text>
        )}
      </Box>
      {at === 'home' ? (
        <Button key="refresh" label="Refresh" plain dimColor onPress={() => void refreshAll($)} />
      ) : at !== 'confirm' && !ctx.isBusy ? (
        link(look, "back", "Back", () => void goHome($))
      ) : null}
    </Box>
  )

  let body: RenderElement[]
  if (at === 'confirm' && pending) body = await confirmScreen($, ctx, pending)
  else if (at === 'review') body = reviewScreen($, ctx, await read($, excluded))
  else if (at === 'uploading') body = uploadingScreen($, ctx, await read($, live))
  else if (at === 'packed') body = packedScreen($, ctx, await read($, pack))
  else if (at === 'release') body = releaseScreen($, ctx, await read($, spfx))
  else body = await homeScreen($, ctx, await read($, spfx), await read($, spfxCheck), await read($, pack), await read($, packExcluded))

  return (
    <Box flexDirection="column" gap="lg">
      {head}
      {body}
    </Box>
  )
}

async function goHome($: EngineInterface) {
  await clearJob($)
  await showScreen($, 'home')
}

// ---------------------------------------------------------------- home

async function homeScreen(
  $: EngineInterface,
  ctx: Ctx,
  version: string | null,
  check: SpfxCheck | null,
  last: PackInfo | null,
  packOut: string[],
): Promise<RenderElement[]> {
  const { look, view, book } = ctx
  const { Text } = look.ui
  const out: RenderElement[] = []

  // a script the mod ran from home that did not end well (a pack, a dry run)
  if (ctx.job && ctx.job.status !== 'ok') out.push(jobCard($, ctx, ctx.job))

  if (view) {
    if (book && book.tasks.length > 0) out.push(...taskHome($, ctx, book))
    else out.push(...simpleHome($, ctx, packOut))
    out.push(serversSection($, ctx, view))
  }
  if (version) out.push(...sharePointSection($, ctx, version, check))
  if (view) {
    const project = (await read($, root))?.split('/').pop() ?? 'project'
    out.push(activitySection($, ctx, activity(view.history, book, project), last))
  }
  if (!view && !version) out.push(<Text dimColor>No .deploy/config.json in this repository.</Text>)

  return out
}

function pickerSection($: EngineInterface, ctx: Ctx, book: TaskBook, rows: TaskRow[]): RenderElement {
  const { look } = ctx
  const { Box, Button, Text } = look.ui
  const fields = 'Input' in look.ui && 'Select' in look.ui ? look.ui : null
  const isNew = ctx.open.includes('new-task')
  const current = rows.find(r => r.task.id === ctx.taskId)
  const value = isNew ? NEW : current ? current.task.id : NONE

  return (
    <Box flexDirection="column" rowGap="sm">
      {label(look, 'This session is working on')}
      {fields ? (
        <fields.Select
          key="session-task"
          value={value}
          options={[...rows.map(r => ({ value: r.task.id, label: r.task.name })), { value: NONE, label: 'No task' }, { value: NEW, label: 'New task…' }]}
          onSelect={(v: string) => void pickTask($, v)}
        />
      ) : (
        <Text weight="semibold">{current?.task.name ?? 'No task'}</Text>
      )}
      {isNew && fields && (
        <Box flexDirection="column" rowGap="xs">
          <fields.Input
            key={`task-name-${book.tasks.length}`}
            label="Task name"
            placeholder="TASK-150 footer links"
            value=""
            autoFocus
            // the field draws its own Start button (and Enter does the same)
            submitLabel="Start"
            onSubmit={(v: string) => void startTask($, v)}
          />
          <Text dimColor size="footnote">
            Starts it for this session only.
          </Text>
        </Box>
      )}
      {!isNew && (
        <Text dimColor size="footnote">
          {rows.length
            ? 'Deploys from this session count toward it. Other sessions pick their own.'
            : `No tasks yet. Start one, and every deploy to ${book.env} from this session counts toward it.`}
        </Text>
      )}
    </Box>
  )
}

async function pickTask($: EngineInterface, v: string) {
  if (v === NEW) {
    await toggleOpen($, 'new-task', true)
    return
  }
  await toggleOpen($, 'new-task', false)
  await setSessionTask($, v === NONE ? null : v)
}

async function startTask($: EngineInterface, name: string) {
  if (!name.trim()) return
  await createTask($, name)
  await toggleOpen($, 'new-task', false)
}

function taskHome($: EngineInterface, ctx: Ctx, book: TaskBook): RenderElement[] {
  const { look } = ctx
  const { Box, Text } = look.ui
  const row = sessionRow(book, ctx.taskId)
  const out: RenderElement[] = [pickerSection($, ctx, book, otherRows(book, null))]
  if (row) out.push(taskCard($, ctx, book, row))
  out.push(...looseBox($, ctx, book, row))

  const others = otherRows(book, ctx.taskId)
  if (others.length) {
    out.push(
      <Box flexDirection="column" rowGap="sm">
        {label(look, 'Other tasks')}
        {card(look, others.map(r => otherRow($, ctx, r)))}
        <Text dimColor size="footnote">
          Pick one above to work on it in this session.
        </Text>
      </Box>,
    )
  }

  return out
}

const rowMark = (r: TaskRow): Mark => (r.status === 'approved' ? 'ok' : r.status === 'review' || r.status === 'changed' ? 'warn' : 'ring')

function rowPill(look: Look, r: TaskRow): RenderElement {
  if (r.status === 'approved') return pill(look, 'approved', 'ok')
  if (r.status === 'review' || r.status === 'changed') return pill(look, 'waiting for PM', 'warn')
  if (r.status === 'packed') return pill(look, `packed v${r.version}`)

  return pill(look, 'nothing deployed')
}

function otherRow($: EngineInterface, ctx: Ctx, r: TaskRow): RenderElement {
  const { look } = ctx
  const { Box, Button, Text } = look.ui

  return (
    <Box flexDirection="row" alignItems="center" gap="sm">
      {mark(look, rowMark(r))}
      <Box flexGrow={1} flexShrink={1}>
        <Text weight="medium">{r.task.name}</Text>
      </Box>
      {rowPill(look, r)}
      {(r.status === 'packed' || r.status === 'empty') && !ctx.isBusy && (
        link(look, `archive-${r.task.id}`, r.status === 'empty' ? 'Remove' : 'Archive', () => void archiveTask($, r.task.id))
      )}
    </Box>
  )
}

// This session's task: where it is, why, and the one thing to do.
function taskCard($: EngineInterface, ctx: Ctx, book: TaskBook, row: TaskRow): RenderElement {
  const { look, view } = ctx
  const { Box, Button, Text } = look.ui
  const env = book.env
  const t = row.task
  const last = t.packs[t.packs.length - 1]
  const c = homeCard(row, env, last ? when(last.at, ctx.nowMs) : null)
  const { v, isDelta } = nextPack(row)
  const warnings = row.status === 'packed' || row.status === 'empty' ? [] : shareWarnings(row, packPaths(row, isDelta))
  const { mine } = pendingSplit(view, ctx.sessionFiles)
  const isAll = ctx.open.includes('task-files')
  const changedSince = new Set(row.version > 0 ? row.sincePack : [])
  const listed = row.version > 0 ? [...row.paths].sort((a, b) => Number(changedSince.has(b)) - Number(changedSince.has(a))) : row.paths
  const shown = isAll ? listed : listed.slice(0, FEW)

  const files = (
    <Box flexDirection="column" rowGap="xs">
      {shown.map(p => (
        <Box flexDirection="row" alignItems="center" gap="xs">
          {row.version > 0 && (changedSince.has(p) ? pill(look, 'changed', 'warn') : pill(look, `in v${row.version}`))}
          <Text mono size="footnote" wrap="truncate-start" dimColor={row.version > 0 && !changedSince.has(p)}>
            {p}
          </Text>
        </Box>
      ))}
      {listed.length > FEW && (
        link(look, "task-files-more", isAll ? 'Show fewer' : `+${listed.length - FEW} more`, () => void toggleOpen($, 'task-files'))
      )}
    </Box>
  )

  const actions: RenderElement[] = []
  if (!ctx.isBusy) {
    if (row.status === 'review' || row.status === 'changed') {
      actions.push(<Button key={`approve-${t.id}`} label="PM approved" variant="primary" onPress={() => void approveTask($, t.id)} />)
      if (mine.length) actions.push(link(look, "deploy-more", "Deploy more changes", () => void dryRunSession($, env)))
    } else if (row.status === 'approved') {
      const more = warnings.length ? '…' : ''
      if (isDelta) {
        actions.push(
          <Button key={`pack-${t.id}`} label={`Pack v${v} · ${plural(row.sincePack.length, 'changed file')}${more}`} variant="primary" onPress={() => void packTask($, t.id, true)} />,
          <Button key={`pack-full-${t.id}`} label={`Pack v${v} · full set, ${plural(row.paths.length, 'file')}${more}`} variant="secondary" onPress={() => void packTask($, t.id, false)} />,
        )
      } else {
        actions.push(<Button key={`pack-${t.id}`} label={`Pack v1${more}`} variant="primary" onPress={() => void packTask($, t.id, false)} />)
      }
      actions.push(<Box flexGrow={1} />, link(look, `unapprove-${t.id}`, "Undo approval", () => void unapproveTask($, t.id)))
    } else if (row.status === 'empty' && mine.length) {
      actions.push(<Button key="deploy-first" label={`Deploy to ${env}`} variant="primary" onPress={() => void dryRunSession($, env)} />)
    } else if (row.status === 'packed') {
      actions.push(link(look, `archive-${t.id}`, `Archive ${t.name}`, () => void archiveTask($, t.id)))
    }
  }

  return card(look, [
    ...(c.note ? [pill(look, c.note)] : []),
    steps(look, c.steps),
    <Box flexDirection="column" rowGap="xs">
      <Text weight="semibold" size="heading">
        {c.title}
      </Text>
      <Text dimColor size="footnote">
        {c.sentence}
      </Text>
    </Box>,
    ...(warnings.length ? [warnBox(look, warnings)] : []),
    ...(row.paths.length ? [files] : []),
    ...(actions.length
      ? [
          <Box flexDirection="row" alignItems="center" gap="sm" flexWrap="wrap">
            {actions}
          </Box>,
        ]
      : []),
  ])
}

// Deployed files no task holds: from a session with no task, or a terminal.
function looseBox($: EngineInterface, ctx: Ctx, book: TaskBook, row: TaskRow | null): RenderElement[] {
  const { look } = ctx
  const { Box, Button, Text } = look.ui
  const loose = Object.keys(book.unassigned).sort()
  if (!loose.length) return []
  const fields = 'Select' in look.ui ? look.ui : null
  const isChoosing = ctx.open.includes('loose')
  const rows = otherRows(book, null)
  const them = loose.length === 1 ? 'it' : loose.length === 2 ? 'both' : 'all'

  const head = (
    <Box flexDirection="row" alignItems="center" gap="sm" flexWrap="wrap">
      <Box flexGrow={1}>
        <Text color="warning" size="footnote" weight="semibold">
          {plural(loose.length, 'deployed file')} {loose.length === 1 ? 'is' : 'are'} in no task
        </Text>
      </Box>
      {row && !ctx.isBusy && link(look, "loose-all", `Add ${them} to ${row.task.name}`, () => void assignAll($, row.task.id), 'warn')}
      {rows.length > 0 && fields && link(look, "loose-choose", isChoosing ? 'Done' : 'Choose…', () => void toggleOpen($, 'loose'), 'warn')}
    </Box>
  )
  const list =
    isChoosing && fields
      ? loose.map(p => (
          <fields.Select
            key={`assign-${p}`}
            label={p}
            value={NONE}
            options={[{ value: NONE, label: 'add to…' }, ...rows.map(r => ({ value: r.task.id, label: r.task.name }))]}
            onSelect={(v: string) => {
              if (v !== NONE) void assignFile($, p, v)
            }}
          />
        ))
      : loose.slice(0, FEW + 1).map(p => (
          <Text mono size="footnote" dimColor wrap="truncate-start">
            {p}
          </Text>
        ))

  return [
    warnBox(look, [], [
      head,
      <Text dimColor size="footnote">
        {row ? 'Deployed while no task was picked.' : 'Deployed while this session had no task. Start or pick a task, then add them to it.'}
      </Text>,
      ...list,
      ...(!isChoosing && loose.length > FEW + 1 ? [<Text dimColor size="footnote">…and {loose.length - FEW - 1} more</Text>] : []),
    ]),
  ]
}

// No task ever started here: pack what is on the first env, and offer tasks.
function simpleHome($: EngineInterface, ctx: Ctx, packOut: string[]): RenderElement[] {
  const { look, view } = ctx
  const { Box, Button, Text } = look.ui
  const env = view?.envs[0] ?? 'the server'
  const unpacked = view?.unpacked?.files ?? []
  const isChoosing = ctx.open.includes('pack-choose')
  const picked = unpacked.filter(f => !packOut.includes(f.path))
  const out: RenderElement[] = []

  if (unpacked.length) {
    out.push(
      card(look, [
        <Box flexDirection="column" rowGap="xs">
          <Text weight="semibold" size="heading">
            {plural(unpacked.length, 'file')} not packed yet
          </Text>
          <Text dimColor size="footnote">
            Deployed to {env} since the last pack.
          </Text>
        </Box>,
        <Box flexDirection="column" rowGap="xs">
          {isChoosing
            ? unpacked.map(f =>
                pickRow($, ctx, `packpick-${f.path}`, f.path, packOut.includes(f.path), () => void togglePackFile($, f.path), f.local === 'changed' ? 'edited since deploy' : f.local === 'missing' ? 'deleted locally' : undefined),
              )
            : unpacked.map(f => (
                <Text mono size="footnote" wrap="truncate-start">
                  {f.path}
                </Text>
              ))}
        </Box>,
        ...(!ctx.isBusy
          ? [
              <Box flexDirection="row" alignItems="center" gap="sm">
                <Button key="pack-unpacked" label={`Pack ${plural(picked.length, 'file')}`} variant="primary" onPress={() => void packSelected($)} />
                {link(look, "pack-choose", isChoosing ? 'Done choosing' : 'Choose files', () => void toggleOpen($, 'pack-choose'))}
              </Box>,
            ]
          : []),
      ]),
    )
  } else {
    out.push(checkLine(look, `Everything deployed to ${env} is packed`))
  }

  const fields = 'Input' in look.ui ? look.ui : null
  out.push(
    card(
      look,
      [
        <Text weight="semibold">Handing off work for more than one ticket?</Text>,
        <Text dimColor size="footnote">
          Start a task and each deploy counts toward it. The PM approves it on {env}, and each pack gets a version.
        </Text>,
        ctx.open.includes('new-task') && fields ? (
          <fields.Input key="simple-task-name" label="Task name" placeholder="TASK-142 banner" value="" autoFocus submitLabel="Start" onSubmit={(v: string) => void startTask($, v)} />
        ) : (
          <Button key="start-task" label="Start a task" variant="secondary" onPress={() => void toggleOpen($, 'new-task', true)} />
        ),
      ],
      'invite',
    ),
  )

  return out
}

function pickRow($: EngineInterface, ctx: Ctx, key: string, path: string, isOut: boolean, onPress: () => void, note?: string): RenderElement {
  const { look } = ctx
  const { Box, Button, Text } = look.ui
  if (look.desk) {
    return (
      <Box flexDirection="row" alignItems="center" gap="xs">
        {icon(look, isOut ? 'unchecked' : 'checked', isOut ? 'not selected' : 'selected', 16)}
        <Button key={key} plain label={path} dimColor={isOut} onPress={onPress} />
        {note && (
          <Text color="warning" size="footnote">
            · {note}
          </Text>
        )}
      </Box>
    )
  }

  return (
    <Button key={key} plain label={path} dimColor={isOut} onPress={onPress}>
      <Text mono size="footnote">
        {isOut ? '☐' : '☑'} {path}
      </Text>
      {note && (
        <Text color="warning" size="footnote">
          {' '}
          · {note}
        </Text>
      )}
    </Button>
  )
}

function serversSection($: EngineInterface, ctx: Ctx, view: DeployView): RenderElement {
  const { look } = ctx
  const { Box, Button, Text } = look.ui
  const nowS = Math.floor(ctx.nowMs / 1000)

  return (
    <Box flexDirection="column" rowGap="sm">
      {label(look, 'Servers')}
      {card(
        look,
        view.status.map((s, i) => {
          const n = s.pending?.length ?? 0
          const state =
            s.pending === null
              ? "couldn't check"
              : n
                ? s.deployedAt
                  ? `${plural(n, 'file')} behind`
                  : plural(n, 'uncommitted file')
                : `up to date${s.deployedAt ? ` · ${ago(s.deployedAt, nowS)}` : ''}`
          return (
            <Box flexDirection="row" alignItems="center" gap="sm">
              <Box flexDirection="row" alignItems="center" gap="xs" flexGrow={1}>
                <Text weight="medium">{s.env}</Text>
                {isProduction(s.env) && icon(look, 'shield', 'production', 13)}
              </Box>
              <Text dimColor size="footnote">
                {state}
              </Text>
              {n > 0 && !ctx.isBusy && (
                <Button key={`env-deploy-${s.env}`} label="Deploy…" variant="secondary" onPress={() => void (i === 0 ? dryRunSession($, s.env) : dryRun($, s.env))} />
              )}
            </Box>
          )
        }),
      )}
    </Box>
  )
}

function activitySection($: EngineInterface, ctx: Ctx, items: ActivityItem[], last: PackInfo | null): RenderElement {
  const { look } = ctx
  const { Box, Button, Text } = look.ui
  const isAll = ctx.open.includes('activity')
  const shown = isAll ? items : items.slice(0, ACTIVITY)

  return (
    <Box flexDirection="column" rowGap="sm">
      <Box flexDirection="row" alignItems="center" justifyContent="space-between">
        {label(look, 'Activity')}
        {items.length > ACTIVITY && link(look, "activity-all", isAll ? 'Show fewer' : 'See all', () => void toggleOpen($, 'activity'))}
      </Box>
      {items.length === 0 && (
        <Text dimColor size="footnote">
          Nothing deployed yet.
        </Text>
      )}
      {shown.map((it, i) => (
        <Box flexDirection="row" alignItems="center" gap="sm">
          <Text dimColor mono size="footnote" tabular>
            {when(it.at, ctx.nowMs).padEnd(6)}
          </Text>
          <Box flexGrow={1} flexShrink={1}>
            <Text size="footnote" color={it.isError ? 'error' : undefined} dimColor={it.isDim}>
              {it.text}
            </Text>
          </Box>
          {it.rollback && !ctx.isBusy && (
            link(look, `undo-${it.rollback.backup}-${i}`, "Undo…", () => void rollbackPreview($, it.rollback!.env, it.rollback!.backup))
          )}
          {it.note && (
            // the newest pack's note has its warnings and missing files; older ones are rebuilt
            link(look, `note-${it.at}-${i}`, 'Copy note', press => void $.ui.copy({ text: i === 0 && last ? handoffNote(last) : it.note!, surface: press.surface }))
          )}
        </Box>
      ))}
    </Box>
  )
}

function sharePointSection($: EngineInterface, ctx: Ctx, version: string, check: SpfxCheck | null): RenderElement[] {
  const { look } = ctx
  const { Box, Button, Text } = look.ui
  const next = version.replace(/(\d+)$/, n => String(Number(n) + 1))
  const built = check?.builtAt ? `Last built ${check.builtAt}${check.size ? ` · ${check.size}` : ''}` : check ? 'Not built yet' : null

  return [
    card(look, [
      <Box flexDirection="row" alignItems="center" justifyContent="space-between">
        <Text weight="semibold" size="heading">
          SharePoint package
        </Text>
        <Text dimColor mono size="footnote">
          v{version}
        </Text>
      </Box>,
      ...(built ? [<Text dimColor size="footnote">{built}</Text>] : []),
      ...(check?.problems.length ? [warnBox(look, check.problems.map(p => ({ title: p })))] : []),
      ...(!ctx.isBusy ? [<Button key="sppkg-release" label="Release to SharePoint" variant="primary" onPress={() => void sppkgRelease($, [])} />] : []),
      <Text dimColor size="footnote">
        Keeps v{version}: the app catalog replaces the package in place.
      </Text>,
    ]),
    ...(!ctx.isBusy
      ? [
          <Box flexDirection="column" rowGap="xs">
            <Button key="sppkg-bump-release" label={`Bump to v${next} & release…`} variant="secondary" onPress={() => void sppkgRequestBump($, version)} />
            <Text dimColor size="footnote">
              Only for a release others should see as new.
            </Text>
          </Box>,
        ]
      : []),
  ]
}

// ---------------------------------------------------------------- review

const TAG: Record<FileStatus, { text: string; tone: 'err' | 'mute' | 'ok' }> = {
  CONFLICT: { text: 'conflict', tone: 'err' },
  OVERWRITE: { text: 'update', tone: 'mute' },
  NEW: { text: 'new', tone: 'ok' },
}

function reviewScreen($: EngineInterface, ctx: Ctx, out: string[]): RenderElement[] {
  const { Text } = ctx.look.ui
  const plan = ctx.view?.plan ?? null
  // the dry run is running, failed, or found nothing to upload
  if (!plan || ctx.isBusy) return ctx.job ? [jobCard($, ctx, ctx.job)] : [<Text dimColor>No dry run yet.</Text>]

  return [planCard($, ctx, plan, out)]
}

function planCard($: EngineInterface, ctx: Ctx, plan: PlanView, out: string[]): RenderElement {
  const { look, view, book } = ctx
  const { Box, Button, Text } = look.ui
  const conflicts = plan.files.filter(f => f.status === 'CONFLICT')
  const ordered = [...conflicts, ...plan.files.filter(f => f.status !== 'CONFLICT')]
  const isAll = ctx.open.includes('plan-files')
  const shown = isAll ? ordered : ordered.slice(0, 4)
  const isFirstEnv = view?.envs[0] === plan.env
  const task = isFirstEnv ? sessionRow(book, ctx.taskId)?.task.name ?? null : null
  const isChoosing = ctx.open.includes('choose')
  const pending = view?.status.find(s => s.env === plan.env)?.pending ?? []
  const own = new Set(ctx.sessionFiles)
  const elsewhere = isFirstEnv ? pending.filter(f => !own.has(f) && out.includes(f)).length : 0
  const forWhom = task ? `For ${task} · ` : isFirstEnv && book?.tasks.length ? 'For no task · ' : ''

  return card(look, [
    <Box flexDirection="column" rowGap="xs">
      <Text weight="semibold" size="heading">
        Upload {plural(plan.files.length, 'file')} to {plan.env}?
      </Text>
      <Text dimColor size="footnote">
        {forWhom}a backup is taken first
      </Text>
    </Box>,
    ...conflicts
      .slice(0, 2)
      .map(f => errorBox(look, `${f.local.split('/').pop()} was edited on the server`, "Uploading replaces that edit. Ask Claude to compare first if you're unsure.")),
    <Box flexDirection="column" rowGap="xs">
      {shown.map(f => (
        <Box flexDirection="row" alignItems="center" gap="xs">
          {pill(look, TAG[f.status].text, TAG[f.status].tone)}
          <Text mono size="footnote" wrap="truncate-start">
            {f.local}
          </Text>
        </Box>
      ))}
      {ordered.length > 4 && (
        link(look, "plan-files-more", isAll ? 'Show fewer' : `+${ordered.length - 4} more`, () => void toggleOpen($, 'plan-files'))
      )}
    </Box>,
    ...(elsewhere
      ? [
          <Text dimColor size="footnote">
            +{plural(elsewhere, 'file')} changed elsewhere, not in this upload
          </Text>,
        ]
      : []),
    ...(ctx.isBusy
      ? []
      : [
          <Box flexDirection="row" alignItems="center" gap="sm" flexWrap="wrap">
            <Button key="apply" label={`Upload ${plural(plan.files.length, 'file')}`} variant="primary" onPress={() => void requestApply($, plan, false)} />
            <Button key="plan-ask" label="Ask Claude to compare" variant="secondary" onPress={() => askAboutPlan($, plan)} />
          </Box>,
          link(look, "choose", isChoosing ? 'Hide files' : 'Choose which files', () => void toggleOpen($, 'choose')),
        ]),
    ...(isChoosing && !ctx.isBusy
      ? [
          <Box flexDirection="column" rowGap="xs">
            {pending.map(f => pickRow($, ctx, `pick-${plan.env}-${f}`, f, out.includes(f), () => void toggleFile($, f), isFirstEnv && !own.has(f) ? 'changed elsewhere' : undefined))}
            <Button key="replan" label="Dry run again" variant="secondary" onPress={() => void dryRun($, plan.env)} />
          </Box>,
        ]
      : []),
  ])
}

// ---------------------------------------------------------------- running

function uploadingScreen($: EngineInterface, ctx: Ctx, running: LiveDeploy | null): RenderElement[] {
  const { look, job: j } = ctx
  const { Box, Button, Text } = look.ui
  if (!running) return j ? [jobCard($, ctx, j)] : []
  const isFailed = running.phase === 'failed'
  const elapsed = j?.startedAt !== undefined ? clock((j.tickAt ?? ctx.nowMs) - j.startedAt) : ''
  const showLog = ctx.open.includes('log')
  const title = isFailed ? `Upload to ${running.env} failed` : running.phase === 'done' ? `Uploaded to ${running.env}` : `Uploading to ${running.env}`

  return [
    card(look, [
      <Box flexDirection="row" alignItems="center" justifyContent="space-between">
        <Text weight="semibold" size="heading" color={isFailed ? 'error' : undefined}>
          {title}
        </Text>
        <Text dimColor mono size="footnote" tabular>
          {running.uploaded.length} / {running.total || '?'}
          {elapsed ? ` · ${elapsed}` : ''}
        </Text>
      </Box>,
      progressBar(look, running.uploaded.length, running.total),
      ...(isFailed && running.failure ? [errorBox(look, running.failure, 'The backup was taken first: Undo… in Activity restores it.')] : []),
      <Box flexDirection="column" rowGap="xs">
        {running.uploaded.slice(-6).map(p => (
          <Box flexDirection="row" alignItems="center" gap="xs">
            {look.desk ? icon(look, 'check', 'uploaded') : <Text color="success">✓</Text>}
            <Text mono size="footnote" wrap="truncate-start">
              {p}
            </Text>
          </Box>
        ))}
      </Box>,
      <Box flexDirection="row" alignItems="center" gap="sm">
        {ctx.isBusy && <Button key="job-stop" label="Stop" variant="secondary" onPress={() => stopJob()} />}
        {isFailed && j && <Button key="job-ask" label="Ask Claude" variant="secondary" onPress={() => ask($, failureQuestion(j))} />}
        {j && link(look, "log", showLog ? 'Hide log' : 'Show log', () => void toggleOpen($, 'log'))}
      </Box>,
      ...(showLog && j ? [outputWell($, ctx, j)] : []),
    ]),
  ]
}

function releaseScreen($: EngineInterface, ctx: Ctx, version: string | null): RenderElement[] {
  const { look, job: j } = ctx
  const { Text } = look.ui
  if (!j) return []
  const title = version ? (j.status === 'running' ? `Releasing v${version}` : j.status === 'ok' ? `Released v${version}` : `Release of v${version} ${j.status}`) : undefined

  return [
    jobCard($, ctx, j, title),
    ...(version
      ? [
          <Text dimColor size="footnote">
            Keeps v{version}. To release as a new version, use Bump & release under the package card.
          </Text>,
        ]
      : []),
  ]
}

// A script the mod runs, or last ran: its phases or the tail of its output.
function jobCard($: EngineInterface, ctx: Ctx, j: JobView, title?: string): RenderElement {
  const { look } = ctx
  const { Box, Button, Text } = look.ui
  const head = title ?? (j.status === 'running' ? `${j.title}…` : j.status === 'ok' ? j.title : j.status === 'stopped' ? `${j.title} stopped` : `${j.title} failed`)
  const color = j.status === 'running' ? undefined : j.status === 'ok' ? 'success' : 'error'
  const showLog = !j.phases || ctx.open.includes('log') || j.status === 'failed'
  const elapsed = j.startedAt !== undefined ? clock((j.tickAt ?? ctx.nowMs) - j.startedAt) : ''

  return card(look, [
    <Box flexDirection="row" alignItems="center" justifyContent="space-between">
      <Text weight="semibold" size="heading" color={color}>
        {head}
      </Text>
      {j.phases && (
        <Text dimColor mono size="footnote" tabular>
          {elapsed}
        </Text>
      )}
    </Box>,
    ...(j.phases ? phaseList($, ctx, j, j.phases) : []),
    ...(showLog ? [outputWell($, ctx, j)] : []),
    <Box flexDirection="row" alignItems="center" gap="sm">
      {j.status === 'running' && <Button key="job-stop" label="Stop" variant="secondary" onPress={() => stopJob()} />}
      {(j.status === 'failed' || j.status === 'stopped') && <Button key="job-ask" label="Ask Claude" variant="secondary" onPress={() => ask($, failureQuestion(j))} />}
      {j.phases && j.status !== 'failed' && link(look, "log", ctx.open.includes('log') ? 'Hide log' : 'Show log', () => void toggleOpen($, 'log'))}
      {j.status !== 'running' && link(look, "job-close", "Close", () => void goHome($))}
    </Box>,
  ])
}

function outputWell($: EngineInterface, ctx: Ctx, j: JobView): RenderElement {
  const { look } = ctx
  const { Box, Text } = look.ui
  // cleaned again here: output saved before the job cleaned it may hold colour codes
  const lines = cleanOutput(j.output).replace(/\s+$/, '').split('\n').slice(-OUTPUT_LINES).filter(l => l.trim())
  const isError = (l: string) => /error|failed|fatal|^\s*!/i.test(l)
  const well = 'rgba(0, 0, 0, 0.28)'

  return (
    <Box
      flexDirection="column"
      paddingX={look.desk ? 'sm' : 0}
      paddingY={look.desk ? 'xs' : 0}
      borderStyle={look.desk ? 'round' : undefined}
      borderColor={look.desk ? well : undefined}
      backgroundColor={look.desk ? well : undefined}
    >
      {lines.length ? (
        lines.map(l => (
          <Text mono size="footnote" wrap="truncate-end" color={isError(l) ? 'error' : undefined} dimColor={!isError(l)}>
            {l}
          </Text>
        ))
      ) : (
        <Text dimColor mono size="footnote">
          …
        </Text>
      )}
    </Box>
  )
}

// A job's phases: done ones with how long they took, the current one with its
// time and, when there is last time's length, an estimated bar.
function phaseList($: EngineInterface, ctx: Ctx, j: JobView, phases: JobPhase[]): RenderElement[] {
  const { look } = ctx
  const { Box, Text } = look.ui
  const now = j.tickAt ?? j.startedAt ?? 0
  const at = phases.reduce((last, p, i) => (p.at !== null ? i : last), -1)
  const rows: RenderElement[] = []
  phases.forEach((p, i) => {
    const isLast = i === phases.length - 1
    const isCurrent = i === at && !(isLast && p.at !== null)
    const isDone = p.at !== null && !isCurrent
    const isFailed = isCurrent && j.status !== 'running'
    const ends = phases[i + 1]?.at ?? now
    const est = j.estimates?.[p.name]
    const took = p.at !== null && !isLast ? clock(ends - p.at) : ''
    const time = isCurrent && !isFailed && est && p.at !== null ? `${clock(now - p.at)} of ~${clock(est)}` : took
    const glyph = isFailed ? '✗' : isDone ? '✓' : isCurrent ? '●' : '○'
    const color = isFailed ? 'error' : isDone ? 'success' : isCurrent ? 'warning' : undefined
    rows.push(
      <Box flexDirection="row" alignItems="center" gap="sm">
        <Text color={color} dimColor={!color}>
          {glyph}
        </Text>
        <Box flexGrow={1}>
          <Text size="footnote" dimColor={!isCurrent && !isDone} weight={isCurrent ? 'semibold' : undefined}>
            {p.name}
          </Text>
        </Box>
        {time && (
          <Text mono size="footnote" tabular color={isCurrent ? 'warning' : undefined} dimColor={!isCurrent}>
            {time}
          </Text>
        )}
      </Box>,
    )
    if (isCurrent && !isFailed && est && p.at !== null) rows.push(progressBar(look, Math.min(now - p.at, est * 0.95), est))
  })
  if (j.status === 'running' && /upload/i.test(phases[at]?.name ?? '')) {
    rows.push(
      <Text dimColor size="caption">
        SharePoint reports no upload progress: the time is last run's length.
      </Text>,
    )
  }

  return rows
}

// ---------------------------------------------------------------- packed

function packedScreen($: EngineInterface, ctx: Ctx, last: PackInfo | null): RenderElement[] {
  const { look, book } = ctx
  const { Box, Button, Text } = look.ui
  if (!last) return ctx.job ? [jobCard($, ctx, ctx.job)] : []
  const zip = last.zip
  const v = last.version ?? null
  const t = last.task ? book?.tasks.find(x => x.name === last.task && !x.archived) : undefined
  const title = last.task ? `${last.task} v${v ?? 1} is ready` : `${plural(last.packed.length, 'file')} packed`
  const sentence = last.task
    ? last.isDelta
      ? `${plural(last.packed.length, 'file')} changed since v${(v ?? 2) - 1}, exactly as the PM approved them.`
      : `${plural(last.packed.length, 'file')}, exactly as the PM approved them.`
    : 'Ready to hand off.'

  return [
    card(look, [
      <Box flexDirection="row" alignItems="center" gap="sm">
        {icon(look, 'check', 'ready', 14)}
        <Text weight="semibold" size="heading">
          {look.desk ? '' : '✓ '}
          {title}
        </Text>
      </Box>,
      <Text dimColor size="footnote">
        {sentence}
      </Text>,
      <Box flexDirection="column" rowGap="xs">
        {last.packed.slice(0, 8).map(p => (
          <Text mono size="footnote" wrap="truncate-start">
            {p}
          </Text>
        ))}
        {last.packed.length > 8 && (
          <Text dimColor size="footnote">
            …and {last.packed.length - 8} more
          </Text>
        )}
      </Box>,
      ...(last.warnings?.length ? [warnBox(look, [{ title: 'The note lists the shared files, so your colleague knows the upload order.' }])] : []),
      ...(last.missing?.length
        ? [warnBox(look, [{ title: `Left out: ${last.missing.join(', ')}`, detail: 'No copy was kept from its deploy and the local file has changed since. Deploy it again, then redo the pack.' }])]
        : []),
      ...(zip
        ? [
            <Text dimColor mono size="footnote" wrap="truncate-start">
              {zip.split('/').pop()}
            </Text>,
          ]
        : []),
      <Box flexDirection="row" alignItems="center" gap="sm" flexWrap="wrap">
        <Button key="copy-note" label="Copy handoff note" variant="primary" onPress={press => void $.ui.copy({ text: handoffNote(last), surface: press.surface })} />
        {zip && <Button key="reveal" label="Reveal in Finder" variant="secondary" onPress={() => void $.process.run(['open', '-R', zip])} />}
      </Box>,
      ...(t && last.isDelta && !ctx.isBusy
        ? [link(look, "redo-full", `Redo v${v} with the full set (replaces this zip)`, () => void packTask($, t.id, false, false, true))]
        : []),
    ]),
    ...(t && !ctx.isBusy
      ? [
          <Box flexDirection="row" alignItems="center" gap="sm">
            <Box flexGrow={1}>
              <Text dimColor size="footnote">
                Task finished?
              </Text>
            </Box>
            {link(look, "archive-packed", `Archive ${t.name}`, () => void archiveTask($, t.id))}
          </Box>,
        ]
      : []),
  ]
}

// ---------------------------------------------------------------- confirm

const YES: Record<Confirm['kind'], string> = {
  apply: 'Upload',
  'apply-pack': 'Upload and pack',
  rollback: 'Restore',
  'sppkg-deploy': 'Bump & release',
  pack: 'Pack anyway',
  'task-pack': 'Pack anyway',
}

async function confirmScreen($: EngineInterface, ctx: Ctx, c: Confirm): Promise<RenderElement[]> {
  const { look } = ctx
  const { Box, Button, Text } = look.ui
  const title =
    c.title ??
    (c.kind === 'sppkg-deploy'
      ? `Bump to v${c.id} and release?`
      : c.kind === 'rollback'
        ? `Restore ${c.env} from backup ${c.id}?`
        : c.kind === 'apply' || c.kind === 'apply-pack'
          ? `Upload to ${c.env}?`
          : 'Pack anyway?')
  const extra: RenderElement[] = []
  if (c.kind === 'sppkg-deploy') {
    const dir = await read($, root)
    const stored = dir ? await $.store.get(`sppkg-phase-ms:${dir}`) : null
    const est = stored && typeof stored === 'object' ? Object.values(stored as Record<string, number>).reduce((a, b) => a + b, 0) : 0
    extra.push(
      <Text size="footnote" dimColor>
        Bump → Build → Sign in → Upload & publish
      </Text>,
      <Text dimColor size="footnote">
        {est ? `Last time this took about ${clock(est)}. ` : ''}Signing in may open your browser.
      </Text>,
    )
  }

  return [
    card(
      look,
      [
        <Text weight="semibold" size="heading">
          {title}
        </Text>,
        <Text dimColor size="footnote">
          {c.kind === 'sppkg-deploy' ? 'This edits config/package-solution.json. Commit it afterwards so the team shares the number.' : c.text}
        </Text>,
        ...(c.warnings?.length ? [warnBox(look, c.warnings)] : []),
        ...(c.kind === 'task-pack' && c.warnings?.length
          ? [
              <Text dimColor size="footnote">
                The handoff note will list them, so your colleague knows the upload order.
              </Text>,
            ]
          : []),
        ...extra,
        <Box flexDirection="row" alignItems="center" gap="sm">
          <Button key={`confirm-yes-${c.kind}`} label={YES[c.kind]} variant="primary" onPress={() => void confirmYes($)} />
          <Button key="confirm-no" label="Cancel" variant="secondary" onPress={() => void confirmNo($)} />
        </Box>,
      ],
      'warn',
    ),
  ]
}
