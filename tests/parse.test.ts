import { expect, test } from 'claude-code/testing'

import {
  cleanOutput,
  dayLabel,
  fileSummary,
  groupByDay,
  handoffNote,
  isServerChange,
  matchDeployCommand,
  packFilesAt,
  parseHandoff,
  parseLog,
  parseLogLine,
  parsePendingPlan,
  parseProgress,
  parseUnpacked,
  relativeTo,
  parseSppkgInfo,
  touchedBetween,
} from '../hooks/parse'

const LOG = [
  '2026-10-22T16:14:27+0700  staging  apply  plan=20261022-161402  commit=9f260b3+uncommitted  new=1 overwrite=1 conflict=0  backup=.deploy/backups/staging/20261022-161402',
  '2026-10-23T10:00:00+0700  production  apply  plan=20261023-095900  FAILED after 2/5 uploads  backup=.deploy/backups/production/20261023-095900',
  '2026-10-23T11:00:00+0700  production  rollback  backup=20261023-095900  restored=2',
  'garbage line',
].join('\n')

test('deploy.log lines parse into history rows, newest first', async () => {
  const rows = parseLog(LOG)
  expect(rows.length).toBe(3)
  expect(rows[0]?.kind).toBe('rollback')
  expect(rows[0]?.backup).toBe('20261023-095900')

  const failed = rows[1]
  expect(failed?.failure).toBe('FAILED after 2/5 uploads')
  expect(failed?.backup).toBe('20261023-095900')

  const ok = parseLogLine(LOG.split('\n')[0] ?? '')
  expect(ok?.files).toEqual([])
  expect(ok?.counts).toEqual({ new: 1, overwrite: 1, conflict: 0 })
  expect(ok?.backup).toBe('20261022-161402')
  expect(ok?.failure).toBe(null)
})

test('only a fresh unapplied plan is pending', async () => {
  const plan = {
    id: '20261027-142219',
    env: 'staging',
    created: 1000,
    base: 'changes since last staging deploy',
    applied: false,
    files: [{ status: 'OVERWRITE', local: 'a.html', remote: '/x/a.html' }],
  }
  const pending = parsePendingPlan(JSON.stringify(plan), 1100)
  expect(pending?.files).toEqual([{ status: 'OVERWRITE', local: 'a.html' }])
  expect(parsePendingPlan(JSON.stringify(plan), 1000 + 1801)).toBe(null)
  expect(parsePendingPlan(JSON.stringify({ ...plan, applied: true }), 1100)).toBe(null)
  expect(parsePendingPlan('not json', 1100)).toBe(null)
})

test('deploy.sh commands are recognised, rollback previews are not server changes', async () => {
  const apply = matchDeployCommand('cd /p && ~/.claude/skills/deploy-site/scripts/deploy.sh apply production --plan 20261027-142219')
  expect(apply).toEqual({ action: 'apply', env: 'production', planId: '20261027-142219', isConfirmed: false })
  expect(apply && isServerChange(apply)).toBe(true)

  const preview = matchDeployCommand('~/.claude/skills/deploy-site/scripts/deploy.sh rollback production 20261023-095900')
  expect(preview && isServerChange(preview)).toBe(false)

  const restore = matchDeployCommand('~/.claude/skills/deploy-site/scripts/deploy.sh rollback production 20261023-095900 --confirm')
  expect(restore && isServerChange(restore)).toBe(true)

  expect(matchDeployCommand('git status')).toBe(null)
})

test('the progress log reads as a live deploy', async () => {
  const live = parseProgress('@@START 3\n@@BACKUP\n@@BACKUP_OK\n@@OK /a\n@@OK /b\n', 'p1', 'staging')
  expect(live.total).toBe(3)
  expect(live.phase).toBe('upload')
  expect(live.uploaded).toEqual(['/a', '/b'])

  expect(parseProgress('@@START 3\n@@OK /a\n@@FAILED 1/3\n', 'p1', 'staging').phase).toBe('failed')
  expect(parseProgress('@@START 1\n@@OK /a\n@@DONE\n', 'p1', 'staging').phase).toBe('done')
})

test('the pack handoff block parses and makes a note', async () => {
  const out = [
    'Created: /Users/me/Downloads/site-changes-1.zip',
    '--- handoff ---',
    'PROJECT: site',
    'ZIP: /Users/me/Downloads/site-changes-1.zip',
    'PACKED:',
    'a.html',
    'js/b.js',
    'DELETED:',
    '(none)',
    'SKIPPED_SECRETS:',
    '.env',
    '--- end ---',
  ].join('\n')
  const pack = parseHandoff(out)
  expect(pack?.packed).toEqual(['a.html', 'js/b.js'])
  expect(pack?.deleted).toEqual([])
  expect(pack?.skipped).toEqual(['.env'])
  expect(pack && handoffNote(pack)).toBe('site: 2 file(s)\nZip: site-changes-1.zip\n\nFiles:\n- a.html\n- js/b.js')
  expect(parseHandoff('no block')).toBe(null)
})

test('paths outside the repo are not counted', async () => {
  expect(relativeTo('/r/site', '/r/site/a/b.php')).toBe('a/b.php')
  expect(relativeTo('/r/site', '/r/site-other/x')).toBe(null)
})

test('history groups by local day with friendly labels', async () => {
  const rows = parseLog(LOG)
  const groups = groupByDay(rows)
  expect(groups.map(g => [g.day, g.rows.length])).toEqual([['2026-10-23', 2], ['2026-10-22', 1]])
  expect(dayLabel('2026-10-23', '2026-10-23', '2026-10-22')).toBe('Today')
  expect(dayLabel('2026-10-22', '2026-10-23', '2026-10-22')).toBe('Yesterday')
  expect(dayLabel('2026-10-07', '2026-10-23', '2026-10-22')).toBe('Oct 7')
})

test('file summaries show base names and a remainder', async () => {
  expect(fileSummary(['a/b/one.html', 'two.js', 'x/three.css'], 2)).toBe('one.html, two.js +1 more')
  expect(fileSummary(['one.html'], 2)).toBe('one.html')
})

test('pack lines, the pack record and deploy.sh unpacked parse', async () => {
  const row = parseLogLine('2026-11-03T12:00:00+0700  -  pack  stamp=1793685600  files=2  zip=x.zip')
  expect(row?.kind).toBe('pack')
  expect(row?.stamp).toBe('1793685600')

  const record = '1793680000\told.html\taa\n1793685600\ta.html\tbb\n1793685600\tb.js\tcc\n'
  expect(packFilesAt(record, '1793685600')).toEqual(['a.html', 'b.js'])

  expect(parseUnpacked('a.html\tsame\nb.js\tchanged\nnoise\n')).toEqual([
    { path: 'a.html', local: 'same' },
    { path: 'b.js', local: 'changed' },
  ])
})

test('the SharePoint preflight keeps the build time and what would stop a release', () => {
  const ok = parseSppkgInfo('VERSION=1.0.0.37\nPACKAGE_STATE=2026-11-03 14:20 39.5 MB\nAPP_CATALOG=https://t/sites/apps\nPNP_POWERSHELL=2.12.0\nCLIENT_ID=cached\n')
  expect(ok).toEqual({ builtAt: '2026-11-03 14:20', size: '39.5 MB', problems: [] })
  const bad = parseSppkgInfo('PACKAGE_STATE=missing\nAPP_CATALOG=unset\nPNP_POWERSHELL=not-installed\nCLIENT_ID=missing\n')
  expect(bad.builtAt).toBe(null)
  expect(bad.problems.length).toBe(3)
})

test('a shell command touched the files new or changed in the after snapshot', () => {
  const before = 'test.html\t100.1\t536\nother.css\t90.0\t12\n'
  const after = 'test.html\t200.5\t600\nother.css\t90.0\t12\ntest3.html\t201.0\t290\n'
  expect(touchedBetween(before, after)).toEqual(['test.html', 'test3.html'])
  expect(touchedBetween(after, after)).toEqual([])
})

test('script output drops colour codes and control characters before it is drawn', () => {
  const pwsh = '\x1b[32;1mTitle             : \x1b[0mspfx-genai-portal\r\n\x1b[32;1mDeployed          : \x1b[0mTrue\n'
  expect(cleanOutput(pwsh)).toBe('Title             : spfx-genai-portal\nDeployed          : True\n')
  // progress redraws, a terminal title (OSC), bell and backspace
  expect(cleanOutput('50%\r100%\x1b]0;title\x07 done\x07\x08')).toBe('50%\n100% done')
  // a sequence cut off at the end of a chunk leaves nothing behind
  expect(cleanOutput('Uploading \x1b[3')).toBe('Uploading ')
  expect(cleanOutput('tabs\tand\nnewlines stay')).toBe('tabs\tand\nnewlines stay')
  // eslint-disable-next-line no-control-regex
  expect(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(cleanOutput('\x1b[1m\x1b[?25lA\x1bM\x9b2KB\x00'))).toBe(false)
})
