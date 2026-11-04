import { atom, read } from 'claude-code'
import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import type { DeployView, JobView, LiveDeploy, SpfxCheck, TaskBook } from '../types'

import { openPane } from './actions'
import { approveTask, dryRunSession, packSelected, packTask, showScreen, sppkgRelease } from './flows'
import { stopJob } from './jobs'
import { lookOf, mark, progressBar } from './ui'
import { bandState } from './view'
import type { BandState } from './view'

const deploy = atom({ plugin: 'ship', key: 'deploy' } as const, null as DeployView | null)
const tasks = atom({ plugin: 'ship', key: 'tasks' } as const, null as TaskBook | null)
const sessionTask = atom({ plugin: 'ship', key: 'task' } as const, null as string | null)
const sessionFiles = atom({ plugin: 'ship', key: 'sessionFiles' } as const, [] as string[])
const job = atom({ plugin: 'ship', key: 'job' } as const, null as JobView | null)
const live = atom({ plugin: 'ship', key: 'live' } as const, null as LiveDeploy | null)
const spfx = atom({ plugin: 'ship', key: 'spfx' } as const, null as string | null)
const spfxCheck = atom({ plugin: 'ship', key: 'spfxCheck' } as const, null as SpfxCheck | null)

// Pressing the band's one button.
function act($: EngineInterface, s: BandState) {
  const a = s.action
  if (!a) return
  switch (a.do) {
    case 'deploy': {
      void openPane($)
      void read($, deploy).then(v => {
        const env = v?.envs[0]
        if (env) void dryRunSession($, env)
      })
      return
    }
    case 'approve':
      if (a.taskId) void approveTask($, a.taskId)
      return
    case 'pack':
      void openPane($)
      if (a.taskId) void packTask($, a.taskId, a.isDelta ?? false)
      return
    case 'pack-legacy':
      void openPane($)
      void packSelected($)
      return
    case 'release':
      void openPane($)
      void sppkgRelease($, [])
      return
    case 'stop':
      stopJob()
      return
    default:
      void showScreen($, 'home')
      void openPane($)
  }
}

// The row above the prompt: where this session's task is, and the one thing to
// do next. Ship opens the pane. Null when there is nothing to show.
export async function drawBand($: EngineInterface, e: RenderInput<'AbovePrompt'>): Promise<RenderElement | null> {
  const s = bandState({
    view: await read($, deploy),
    book: await read($, tasks),
    taskId: await read($, sessionTask),
    sessionFiles: await read($, sessionFiles),
    job: await read($, job),
    live: await read($, live),
    spfx: await read($, spfx),
    spfxCheck: await read($, spfxCheck),
    nowMs: await $.clock.now(),
  })
  if (!s) return null

  const look = lookOf($, e)
  const { Box, Button, Text } = look.ui
  // Claude's turn holds the next step; stopping a script the mod runs never waits
  const showAction = s.action !== null && (!e.props.isWorking || s.action.do === 'stop')
  const dot = look.desk ? null : <Text dimColor>·</Text>

  return (
    <Box flexDirection="row" alignItems="center" gap="sm" flexWrap="wrap">
      {mark(look, s.mark)}
      <Text weight="semibold">{s.subject}</Text>
      {s.sentence && dot}
      {s.sentence && (
        <Text color={s.isSentenceWarn ? 'warning' : undefined} dimColor={!s.isSentenceWarn}>
          {s.sentence}
          {s.warnTail && <Text dimColor> · </Text>}
          {s.warnTail && <Text color="warning">{s.warnTail}</Text>}
        </Text>
      )}
      {s.progress && progressBar(look, s.progress.done, s.progress.total, 120)}
      {s.progress && (
        <Text dimColor mono tabular>
          {s.progress.text}
        </Text>
      )}
      <Box flexGrow={1} />
      <Box flexDirection="row" alignItems="center" gap="xs">
        {showAction && s.action && (
          <Button key={`band-${s.action.do}`} label={s.action.label} variant={s.action.do === 'stop' ? 'secondary' : 'primary'} onPress={() => act($, s)} />
        )}
        <Button key="band-ship" label="Ship" plain dimColor onPress={() => void openPane($)} />
      </Box>
    </Box>
  )
}
