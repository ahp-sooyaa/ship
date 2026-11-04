import type { EngineInterface } from 'claude-code'

function run($: EngineInterface, args: string[]) {
  return $.process.run(['git', ...args], { timeoutMs: 3000 })
}

export async function repoRoot($: EngineInterface): Promise<string | null> {
  try {
    const top = await run($, ['rev-parse', '--show-toplevel'])
    return top.exitCode === 0 ? top.stdout.trim() : null
  } catch {
    return null
  }
}

export type Branch = { name: string; isDirty: boolean }

// The branch name (or short SHA when detached) and whether there are
// uncommitted changes; null outside a git repository.
export async function readBranch($: EngineInterface): Promise<Branch | null> {
  try {
    const head = await run($, ['rev-parse', '--abbrev-ref', 'HEAD'])
    if (head.exitCode !== 0) return null

    let name = head.stdout.trim()
    if (name === 'HEAD') {
      const sha = await run($, ['rev-parse', '--short', 'HEAD'])
      name = sha.exitCode === 0 ? `(${sha.stdout.trim()})` : '(detached)'
    }

    const status = await run($, ['status', '--porcelain', '--untracked-files=normal'])

    return { name, isDirty: status.exitCode === 0 && status.stdout.trim() !== '' }
  } catch {
    return null
  }
}

export const branchLabel = (b: Branch) => `${b.name}${b.isDirty ? '*' : ''}`

// Every changed or untracked file with its modified time and size, so a
// snapshot before and after a shell command shows which files it touched.
export async function changedStamps($: EngineInterface, dir: string): Promise<string | null> {
  try {
    const out = await $.process.run(['sh', '-c', "git ls-files -mo --exclude-standard -z | xargs -0 stat -f '%N\t%Fm\t%z' 2>/dev/null"], { cwd: dir, timeoutMs: 4000 })
    return out.stdout
  } catch {
    return null
  }
}
