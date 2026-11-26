import type { EngineInterface } from 'claude-code'

import type { DeployView, EnvStatus, HistoryRow, LiveDeploy, PlanView, UnpackedFile } from '../types'
import { skillScript } from './jobs'
import { packFilesAt, parseLog, planBreakdown, parsePendingPlan, parseProgress, parseUnpacked, planFileCount, planFiles } from './parse'

const DEPLOY = 'deploy-site/scripts/deploy.sh'

async function readText($: EngineInterface, path: string): Promise<string | null> {
  try {
    return await $.fs.read(path)
  } catch {
    return null
  }
}

export const deployDir = (root: string) => `${root}/.deploy`

export async function readEnvs($: EngineInterface, root: string): Promise<string[] | null> {
  const text = await readText($, `${deployDir(root)}/config.json`)
  if (text === null) return null
  try {
    const config = JSON.parse(text) as { environments?: Record<string, unknown> }
    return Object.keys(config.environments ?? {})
  } catch {
    return []
  }
}

async function planNames($: EngineInterface, root: string): Promise<string[]> {
  try {
    const entries = await $.fs.list(`${deployDir(root)}/state`)
    // plan-<yyyymmdd-hhmmss>.json sorts by time
    return entries
      .filter(e => e.kind === 'file' && /^plan-.*\.json$/.test(e.name))
      .map(e => e.name)
      .sort()
      .reverse()
  } catch {
    return []
  }
}

async function pendingPlan($: EngineInterface, root: string, nowS: number): Promise<PlanView | null> {
  for (const name of (await planNames($, root)).slice(0, 5)) {
    const text = await readText($, `${deployDir(root)}/state/${name}`)
    const plan = text === null ? null : parsePendingPlan(text, nowS)
    if (plan) return plan
  }

  return null
}

// The files a default plan would upload, from deploy.sh itself (local only,
// no server access), so the pane and a dry run agree.
async function pendingFiles($: EngineInterface, root: string, env: string): Promise<string[] | null> {
  try {
    const out = await $.process.run(['sh', '-c', `${skillScript($, DEPLOY)} pending "$1"`, 'sh', env], { cwd: root, timeoutMs: 5000 })
    if (out.exitCode !== 0) return null

    return out.stdout.split('\n').map(l => l.trim()).filter(Boolean)
  } catch {
    return null
  }
}

// Deployed to env but not packed since (deploy.sh unpacked, local only).
async function unpackedFiles($: EngineInterface, root: string, env: string): Promise<UnpackedFile[] | null> {
  try {
    const out = await $.process.run(['sh', '-c', `${skillScript($, DEPLOY)} unpacked "$1"`, 'sh', env], { cwd: root, timeoutMs: 5000 })
    return out.exitCode === 0 ? parseUnpacked(out.stdout) : null
  } catch {
    return null
  }
}

async function envStatus($: EngineInterface, root: string, env: string): Promise<EnvStatus> {
  const text = await readText($, `${deployDir(root)}/state/${env}.json`)
  const status: EnvStatus = { env, deployedAt: null, lastFiles: null, pending: await pendingFiles($, root, env), rolledBack: null }
  if (text === null) return status
  try {
    const raw = JSON.parse(text) as { deployedAt?: number; planId?: string; rolledBack?: string }
    status.deployedAt = raw.deployedAt ?? null
    status.rolledBack = raw.rolledBack ?? null
    if (raw.planId) status.lastFiles = await loadPlanCount($, root, raw.planId)
  } catch {}

  return status
}

// Each apply row gets the files its plan uploaded, each pack row the files it packed.
async function withFiles($: EngineInterface, root: string, rows: HistoryRow[]): Promise<HistoryRow[]> {
  const packs = rows.some(r => r.kind === 'pack') ? ((await readText($, `${deployDir(root)}/packs.log`)) ?? '') : ''
  return Promise.all(
    rows.map(async row => {
      if (row.kind === 'pack') return { ...row, files: row.stamp ? packFilesAt(packs, row.stamp) : [] }
      if (row.kind !== 'apply' || !row.plan) return row
      const text = await readText($, `${deployDir(root)}/state/plan-${row.plan}.json`)

      return { ...row, files: text === null ? [] : planFiles(text) }
    }),
  )
}

export async function loadDeploy($: EngineInterface, root: string): Promise<DeployView | null> {
  const envs = await readEnvs($, root)
  if (envs === null) return null

  const nowS = Math.floor((await $.clock.now()) / 1000)
  const log = (await readText($, `${deployDir(root)}/deploy.log`)) ?? ''

  const first = envs[0]
  const unpacked = first ? await unpackedFiles($, root, first) : null

  return {
    loadedAt: nowS,
    envs,
    plan: await pendingPlan($, root, nowS),
    history: await withFiles($, root, parseLog(log)),
    status: await Promise.all(envs.map(env => envStatus($, root, env))),
    unpacked: first && unpacked ? { env: first, files: unpacked } : null,
  }
}

export async function loadPlanBreakdown($: EngineInterface, root: string, planId: string): Promise<string | null> {
  const text = await readText($, `${deployDir(root)}/state/plan-${planId}.json`)
  return text === null ? null : planBreakdown(text)
}

export async function loadPlanCount($: EngineInterface, root: string, planId: string): Promise<number | null> {
  const text = await readText($, `${deployDir(root)}/state/plan-${planId}.json`)
  return text === null ? null : planFileCount(text)
}

export async function loadLive($: EngineInterface, root: string, planId: string, env: string): Promise<LiveDeploy> {
  const base = `${deployDir(root)}/state/progress-${planId}.log`
  const text = ((await readText($, base)) ?? '') + ((await readText($, `${base}.up`)) ?? '')
  return parseProgress(text, planId, env)
}

export async function readSpfxVersion($: EngineInterface, root: string): Promise<string | null> {
  const text = await readText($, `${root}/config/package-solution.json`)
  if (text === null) return null
  try {
    const raw = JSON.parse(text) as { solution?: { version?: string } }
    return raw.solution?.version ?? null
  } catch {
    return null
  }
}

// The SPFx project folder: the repository root, or a folder one level down
// (a repo that keeps its SPFx solution in a subfolder, e.g. spfx-app/).
export async function findSpfxRoot($: EngineInterface, root: string): Promise<string | null> {
  if ((await readSpfxVersion($, root)) !== null) return root
  let entries: { name: string; kind: string }[]
  try {
    entries = await $.fs.list(root)
  } catch {
    return null
  }
  const dirs = entries
    .filter(e => e.kind === 'dir' && !e.name.startsWith('.') && e.name !== 'node_modules')
    .map(e => e.name)
    .sort()
  for (const name of dirs) {
    const dir = `${root}/${name}`
    if ((await readSpfxVersion($, dir)) !== null) return dir
  }
  return null
}
