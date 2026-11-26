import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { DeployView, SpfxCheck, TaskBook } from '../types'

import { findSpfxRoot, loadDeploy, readSpfxVersion } from './deploy'
import { branchLabel, readBranch, repoRoot } from './git'
import { scriptArgv } from './jobs'
import { parseSppkgInfo } from './parse'
import { PANE } from './state'
import { refreshBook } from './tasks'

const branch = atom({ plugin: 'ship', key: 'branch' } as const, null as string | null)
const deploy = atom({ plugin: 'ship', key: 'deploy' } as const, null as DeployView | null)
const root = atom({ plugin: 'ship', key: 'root' } as const, null as string | null)
const spfx = atom({ plugin: 'ship', key: 'spfx' } as const, null as string | null)
const spfxRoot = atom({ plugin: 'ship', key: 'spfxRoot' } as const, null as string | null)
const spfxCheck = atom({ plugin: 'ship', key: 'spfxCheck' } as const, null as SpfxCheck | null)
const tasks = atom({ plugin: 'ship', key: 'tasks' } as const, null as TaskBook | null)

export const SPPKG = 'deploy-sppkg/scripts/deploy-sppkg.sh'

export async function refreshBranch($: EngineInterface) {
  const b = await readBranch($)
  const next = b ? branchLabel(b) : null
  if ((await read($, branch)) !== next) await update($, branch, () => next)
}

export async function refreshDeploy($: EngineInterface) {
  const dir = await read($, root)
  const view = dir ? await loadDeploy($, dir) : null
  await update($, deploy, () => view)
  // deploys to the first env (the dev server) are what tasks are made of
  const env = view?.envs[0]
  const book = dir && env ? await refreshBook($, dir, env).catch(() => null) : null
  await update($, tasks, () => book)
}

export async function refreshAll($: EngineInterface) {
  const dir = await repoRoot($)
  await update($, root, () => dir)
  const spfxDir = dir ? await findSpfxRoot($, dir) : null
  await update($, spfxRoot, () => spfxDir)
  const version = spfxDir ? await readSpfxVersion($, spfxDir) : null
  await update($, spfx, () => version)
  await Promise.all([refreshBranch($), refreshDeploy($), spfxDir && version ? refreshSpfxCheck($, spfxDir) : update($, spfxCheck, () => null)])
}

// A new session can start before the host moves it into the project folder
// (or move later via /cd or a worktree), so the root read at session.start may
// be stale or null. Re-read everything when the repository root has changed.
export async function refreshIfMoved($: EngineInterface) {
  const dir = await repoRoot($)
  if (dir !== (await read($, root))) await refreshAll($)
  else await refreshBranch($)
}

// The SharePoint preflight runs by itself: deploy-sppkg info reads local
// files and the installed PnP version, and never signs in.
async function refreshSpfxCheck($: EngineInterface, dir: string) {
  let check: SpfxCheck | null = null
  try {
    const out = await $.process.run(scriptArgv($, SPPKG, ['info']), { cwd: dir, timeoutMs: 15_000 })
    check = out.exitCode === 0 ? parseSppkgInfo(out.stdout) : { builtAt: null, size: null, problems: [out.stderr.trim() || 'Preflight failed'] }
  } catch {
    check = null
  }
  await update($, spfxCheck, () => check)
}

export function openPane($: EngineInterface) {
  return $.ui.open({ id: PANE, title: 'Deploys' })
}

export function ask($: EngineInterface, text: string) {
  void $.prompt.submit({ text, asUser: true }).catch(() => $.ui.toast('Could not send that request'))
}
