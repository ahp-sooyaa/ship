import type { FileStatus, HistoryRow, LiveDeploy, PackInfo, PlanView, SpfxCheck, UnpackedFile } from '../types'

// Matches the scripts the ship skills run; a command may cd first or chain.
const DEPLOY_SH = /deploy-site\/scripts\/deploy\.sh\s+(check|plan|apply|rollback)\s+([\w.-]+)([^;&|]*)/
const PACK_SH = /pack-deploy-changes\/scripts\/pack-changes\.sh\b/

export type DeployCommand = {
  action: 'check' | 'plan' | 'apply' | 'rollback'
  env: string
  planId: string | null
  isConfirmed: boolean
}

export function matchDeployCommand(command: string): DeployCommand | null {
  const m = DEPLOY_SH.exec(command)
  if (!m) return null

  const rest = m[3] ?? ''
  const plan = /--plan\s+([\w-]+)/.exec(rest)

  return {
    action: m[1] as DeployCommand['action'],
    env: m[2] ?? '',
    planId: plan?.[1] ?? null,
    isConfirmed: /--confirm\b/.test(rest),
  }
}

export const isPackCommand = (command: string) => PACK_SH.test(command)

export const isProduction = (env: string) => /prod/i.test(env)

// Whether a deploy.sh call changes the server and so needs the production guard.
export const isServerChange = (cmd: DeployCommand) =>
  cmd.action === 'apply' || (cmd.action === 'rollback' && cmd.isConfirmed)

// One deploy.log line: "<time>  <env>  apply|rollback  key=value ...".
export function parseLogLine(line: string): HistoryRow | null {
  const parts = line.trim().split(/\s{2,}/)
  const [at, env, kind, ...rest] = parts
  if (!at || !env || (kind !== 'apply' && kind !== 'rollback' && kind !== 'pack')) return null

  const text = rest.join('  ')
  const field = (key: string) => new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(text)?.[1] ?? null
  const num = (key: string) => Number(field(key) ?? 'NaN')
  const hasCounts = field('new') !== null
  const failed = /FAILED.*$/.exec(text)?.[0] ?? null

  return {
    at,
    env,
    kind,
    plan: field('plan'),
    files: [],
    counts: hasCounts ? { new: num('new'), overwrite: num('overwrite'), conflict: num('conflict') } : null,
    backup: kind === 'rollback' ? field('backup') : (field('backup')?.split('/').pop() ?? null),
    failure: failed ? failed.replace(/\s+backup=\S+$/, '') : null,
    stamp: field('stamp'),
  }
}

// deploy.sh unpacked: "path<TAB>same|changed|missing" per line.
export function parseUnpacked(text: string): UnpackedFile[] {
  return text
    .split('\n')
    .map(line => line.split('\t'))
    .filter(([path, local]) => path && (local === 'same' || local === 'changed' || local === 'missing'))
    .map(([path, local]) => ({ path: path ?? '', local: local as UnpackedFile['local'] }))
}

// The files of the pack at `stamp` in .deploy/packs.log ("epoch<TAB>path<TAB>sha1").
export function packFilesAt(text: string, stamp: string): string[] {
  return text
    .split('\n')
    .map(line => line.split('\t'))
    .filter(([at, path]) => at === stamp && path)
    .map(([, path]) => path ?? '')
}

export function parseLog(text: string, limit = 20): HistoryRow[] {
  return text
    .split('\n')
    .map(parseLogLine)
    .filter((row): row is HistoryRow => row !== null)
    .slice(-limit)
    .reverse()
}

const PLAN_MAX_AGE_S = 1800

type RawPlan = {
  id?: unknown
  env?: unknown
  base?: unknown
  created?: unknown
  applied?: unknown
  files?: { status?: unknown; local?: unknown }[]
}

// An unapplied plan still young enough for deploy.sh to apply; null otherwise.
export function parsePendingPlan(json: string, nowS: number): PlanView | null {
  let raw: RawPlan
  try {
    raw = JSON.parse(json) as RawPlan
  } catch {
    return null
  }
  if (raw.applied !== false || typeof raw.created !== 'number') return null
  if (nowS - raw.created > PLAN_MAX_AGE_S) return null

  return {
    id: String(raw.id),
    env: String(raw.env),
    base: String(raw.base ?? ''),
    created: raw.created,
    files: (raw.files ?? []).map(f => ({ status: String(f.status) as FileStatus, local: String(f.local) })),
  }
}

// "9 overwrite, 5 new": a plan's files by what they do on the server.
export function planBreakdown(json: string): string | null {
  try {
    const raw = JSON.parse(json) as RawPlan
    if (!Array.isArray(raw.files)) return null
    const n = (status: string) => raw.files?.filter(f => f.status === status).length ?? 0
    const parts = [
      n('CONFLICT') ? `${n('CONFLICT')} conflict` : '',
      n('OVERWRITE') ? `${n('OVERWRITE')} overwrite` : '',
      n('NEW') ? `${n('NEW')} new` : '',
    ].filter(Boolean)
    return parts.length ? parts.join(', ') : null
  } catch {
    return null
  }
}

export function planFileCount(json: string): number | null {
  try {
    const raw = JSON.parse(json) as RawPlan
    return Array.isArray(raw.files) ? raw.files.length : null
  } catch {
    return null
  }
}

// deploy.sh's progress log (and its live upload stream) as one view.
export function parseProgress(text: string, planId: string, env: string): LiveDeploy {
  const live: LiveDeploy = { planId, env, total: 0, phase: 'starting', uploaded: [], failure: null }
  for (const line of text.split('\n')) {
    const [tag, ...args] = line.trim().split(' ')
    const arg = args.join(' ')
    if (tag === '@@START') live.total = Number(arg) || 0
    else if (tag === '@@BACKUP') live.phase = 'backup'
    else if (tag === '@@BACKUP_OK') live.phase = 'upload'
    else if (tag === '@@OK') {
      live.phase = 'upload'
      live.uploaded.push(arg)
    } else if (tag === '@@DONE') live.phase = 'done'
    else if (tag === '@@FAILED') {
      live.phase = 'failed'
      live.failure = `failed after ${arg} uploads`
    }
  }

  return live
}

// The "--- handoff --- ... --- end ---" block pack-changes.sh prints.
export function parseHandoff(stdout: string): PackInfo | null {
  const block = /--- handoff ---\n([\s\S]*?)\n--- end ---/.exec(stdout)?.[1]
  if (!block) return null

  const info: PackInfo = { project: '', zip: null, packed: [], deleted: [], skipped: [] }
  let list: string[] | null = null
  for (const line of block.split('\n')) {
    if (line.startsWith('PROJECT: ')) info.project = line.slice(9).trim()
    else if (line.startsWith('ZIP: ')) {
      const zip = line.slice(5).trim()
      info.zip = zip.startsWith('(') ? null : zip
    } else if (line === 'PACKED:') list = info.packed
    else if (line === 'DELETED:') list = info.deleted
    else if (line === 'SKIPPED_SECRETS:') list = info.skipped
    else if (/^[A-Z_]+:$/.test(line)) list = null
    else if (list && line.trim() && line.trim() !== '(none)') list.push(line.trim().replace(/^-\s*/, ''))
  }

  return info
}

export function handoffNote(pack: PackInfo): string {
  const v = pack.version ?? 0
  const head = pack.task
    ? `${pack.project} · ${pack.task} · v${v}: ${pack.packed.length} file(s)${v > 1 ? (pack.isDelta ? `, only what changed since v${v - 1} (upload over it)` : `, full set (replaces v${v - 1})`) : ''}`
    : `${pack.project}: ${pack.packed.length} file(s)`
  const lines = [head]
  if (pack.task) lines.push('Approved on the dev server.')
  if (pack.zip) lines.push(`Zip: ${pack.zip.split('/').pop()}`)
  if (pack.packed.length) lines.push('', 'Files:', ...pack.packed.map(f => `- ${f}`))
  if (pack.deleted.length) lines.push('', 'Delete on server:', ...pack.deleted.map(f => `- ${f}`))
  if (pack.warnings?.length) lines.push('', 'Upload order (shared files):', ...pack.warnings.map(w => `- ${w}`))

  return lines.join('\n')
}

export function planFiles(json: string): string[] {
  try {
    const raw = JSON.parse(json) as RawPlan
    return (raw.files ?? []).map(f => String(f.local))
  } catch {
    return []
  }
}

// History rows under one heading per day, in the order given (newest first).
export function groupByDay<T extends { at: string }>(rows: T[]): { day: string; rows: T[] }[] {
  const groups: { day: string; rows: T[] }[] = []
  for (const row of rows) {
    const day = row.at.slice(0, 10)
    const last = groups[groups.length - 1]
    if (last?.day === day) last.rows.push(row)
    else groups.push({ day, rows: [row] })
  }

  return groups
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// "2026-10-27" as "Oct 27", or "Today" / "Yesterday" against today's date.
export function dayLabel(day: string, today: string, yesterday: string): string {
  if (day === today) return 'Today'
  if (day === yesterday) return 'Yesterday'
  const [, m, d] = day.split('-')

  return `${MONTHS[Number(m) - 1] ?? m} ${Number(d)}`
}

export const baseName = (path: string) => path.split('/').pop() ?? path

// "a.html, b.js +3 more" in at most `limit` names.
export function fileSummary(files: string[], limit: number): string {
  const shown = files.slice(0, limit).map(baseName).join(', ')

  return files.length > limit ? `${shown} +${files.length - limit} more` : shown
}

export function relativeTo(root: string, path: string): string | null {
  const base = root.endsWith('/') ? root : `${root}/`

  return path.startsWith(base) ? path.slice(base.length) : null
}

export function ago(fromS: number, nowS: number): string {
  const s = Math.max(0, nowS - fromS)
  if (s < 90) return 'just now'
  if (s < 5400) return `${Math.round(s / 60)}m ago`
  if (s < 129600) return `${Math.round(s / 3600)}h ago`

  return `${Math.round(s / 86400)}d ago`
}

// deploy-sppkg info's KEY=value lines: when the package was built, and what
// would stop a release before it starts.
export function parseSppkgInfo(text: string): SpfxCheck {
  const kv = new Map<string, string>()
  for (const line of text.split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim())
  }
  const problems: string[] = []
  if (kv.get('APP_CATALOG') === 'unset') problems.push('No app catalog is saved for this solution (deploy-sppkg set-catalog <url>).')
  const pnp = kv.get('PNP_POWERSHELL')
  if (pnp === 'no-pwsh') problems.push('PowerShell isn\'t installed: brew install powershell/tap/powershell')
  else if (pnp === 'not-installed') problems.push('PnP.PowerShell isn\'t installed: pwsh -c "Install-Module PnP.PowerShell -Scope CurrentUser"')
  if (kv.get('CLIENT_ID') === 'missing') problems.push('No Entra app ClientId for this tenant yet; the first upload needs deploy --bootstrap.')
  const pkg = /^(\d{4}-\d\d-\d\d \d\d:\d\d) (.+)$/.exec(kv.get('PACKAGE_STATE') ?? '')

  return { builtAt: pkg?.[1] ?? null, size: pkg?.[2] ?? null, problems }
}

// The files a shell command wrote: in the after snapshot ("path<TAB>mtime<TAB>size"
// lines), new or with another time or size than before.
export function touchedBetween(before: string, after: string): string[] {
  const seen = new Map<string, string>()
  for (const line of before.split('\n')) {
    const [path, ...rest] = line.split('\t')
    if (path) seen.set(path, rest.join('\t'))
  }
  const out: string[] = []
  for (const line of after.split('\n')) {
    const [path, ...rest] = line.split('\t')
    if (path && seen.get(path) !== rest.join('\t')) out.push(path)
  }

  return out
}

// Script output made safe to draw: terminal colour and cursor sequences
// (pwsh, npm and heft print them) removed, carriage returns turned into line
// breaks, and any other control character dropped. Tabs and newlines stay.
// A sequence cut off at the end of a chunk is dropped too; the rest of it
// arrives with the next chunk, which is cleaned with the whole output again.
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]|\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*)?$/g
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g

export function cleanOutput(text: string): string {
  return text.replace(ESCAPES, '').replace(/\r\n?/g, '\n').replace(CONTROLS, '')
}
