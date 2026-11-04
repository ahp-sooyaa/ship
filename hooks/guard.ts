import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { loadPlanBreakdown, loadPlanCount } from './deploy'
import { readBranch } from './git'
import type { DeployCommand } from './parse'

const root = atom({ plugin: 'ship', key: 'root' } as const, null as string | null)

// Asks before deploy.sh changes a production server, worded as the design's
// guard: what goes, the warnings, then the question. Resolves the deny reason,
// or null when the person confirmed.
export async function confirmProduction($: EngineInterface, cmd: DeployCommand): Promise<string | null> {
  const dir = await read($, root)
  const b = await readBranch($)
  const warnings: string[] = []
  if (b && b.name !== 'main' && b.name !== 'master') warnings.push(`⚠ On branch ${b.name}, not main or master.`)
  if (b?.isDirty) warnings.push('⚠ Uncommitted changes in the working tree.')

  let detail: string
  let question: string
  let yes: string
  if (cmd.action === 'apply') {
    const count = dir && cmd.planId ? await loadPlanCount($, dir, cmd.planId) : null
    const kinds = dir && cmd.planId ? await loadPlanBreakdown($, dir, cmd.planId) : null
    detail = `Plan ${cmd.planId ?? '?'}${kinds ? ` · ${kinds}` : ''} · backup is taken first.`
    question = count === null ? `Deploy the planned files to ${cmd.env}?` : `Deploy ${count} file${count === 1 ? '' : 's'} to ${cmd.env}?`
    yes = `Deploy to ${cmd.env}`
  } else {
    detail = 'The current server copies are backed up first, so this can be undone.'
    question = `Restore the backup on ${cmd.env}, replacing what is live now?`
    yes = 'Restore'
  }

  const answer = await $.ui.ask([detail, ...warnings, question].join('\n'), {
    header: 'Production',
    options: [yes, 'Cancel'],
  })

  return answer === yes ? null : `ship: the person cancelled this ${cmd.env} ${cmd.action} in the production check.`
}
