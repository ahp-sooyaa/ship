import { atom, read } from 'claude-code'
import type { EngineInterface, Timer } from 'claude-code'

import { refreshBranch, refreshDeploy } from './actions'

const root = atom({ plugin: 'ship', key: 'root' } as const, null as string | null)

// A cheap fingerprint of what the pane shows: changed files with their sizes and
// times, and .deploy (tasks, logs, plans). A change means a full refresh.
const FINGERPRINT = [
  '{ git status --porcelain=v1 -uall 2>/dev/null',
  "git ls-files -mo --exclude-standard -z 2>/dev/null | xargs -0 stat -f '%N %m %z' 2>/dev/null",
  'ls -lT .deploy .deploy/state 2>/dev/null; } | shasum',
].join('; ')

const WATCH_MS = 5000
const SETTLE_MS = 1500

// Module state: a reload starts it over, and session.start starts the watch again.
let isRefreshing = false
let isQueued = false
let soon: Timer | null = null
let watch: Timer | null = null
let lastPrint: string | null = null

// One refresh at a time; a request while one runs asks for one more after it.
export async function refreshNow($: EngineInterface) {
  if (isRefreshing) {
    isQueued = true
    return
  }
  isRefreshing = true
  try {
    do {
      isQueued = false
      await refreshDeploy($)
      await refreshBranch($)
    } while (isQueued)
  } finally {
    isRefreshing = false
  }
}

// Edits come in bursts: refresh once they settle.
export function refreshSoon($: EngineInterface) {
  soon?.cancel()
  soon = $.clock.after(SETTLE_MS, () => void refreshNow($).catch(() => undefined))
}

async function checkChanged($: EngineInterface) {
  if (isRefreshing) return
  const dir = await read($, root)
  if (!dir) return
  let print: string
  try {
    print = (await $.process.run(['sh', '-c', FINGERPRINT], { cwd: dir, timeoutMs: 4000 })).stdout
  } catch {
    return
  }
  const prev = lastPrint
  lastPrint = print
  if (prev !== null && prev !== print) await refreshNow($)
}

// Changes made outside Claude's edit tools (shell commands, your editor, another
// session's deploy or approval) show within a few seconds.
export function startWatch($: EngineInterface) {
  watch?.cancel()
  lastPrint = null
  watch = $.clock.every(WATCH_MS, () => void checkChanged($).catch(() => undefined))
}
