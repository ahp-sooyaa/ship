export type FileStatus = 'NEW' | 'OVERWRITE' | 'CONFLICT'

export type PlanView = {
  id: string
  env: string
  base: string
  created: number
  files: { status: FileStatus; local: string }[]
}

export type HistoryRow = {
  at: string
  env: string
  kind: 'apply' | 'rollback' | 'pack'
  plan: string | null
  files: string[]
  counts: { new: number; overwrite: number; conflict: number } | null
  backup: string | null
  failure: string | null
  // a pack's time in .deploy/packs.log, which lists its files
  stamp?: string | null
}

export type EnvStatus = {
  env: string
  deployedAt: number | null
  lastFiles: number | null
  // files a default plan would upload (deploy.sh pending); null when unknown
  pending: string[] | null
  rolledBack: string | null
}

// A file deployed to the first env but not packed since, and how the local
// copy compares with the deployed one (deploy.sh unpacked).
export type UnpackedFile = { path: string; local: 'same' | 'changed' | 'missing' }

export type DeployView = {
  loadedAt: number
  envs: string[]
  plan: PlanView | null
  history: HistoryRow[]
  status: EnvStatus[]
  // null when deploy.sh could not tell
  unpacked?: { env: string; files: UnpackedFile[] } | null
}

export type LiveDeploy = {
  planId: string
  env: string
  total: number
  phase: 'starting' | 'backup' | 'upload' | 'done' | 'failed'
  uploaded: string[]
  failure: string | null
}

export type PackInfo = {
  project: string
  zip: string | null
  packed: string[]
  deleted: string[]
  skipped: string[]
  // a task's pack: its name, version, and whether it holds only what changed since the last one
  task?: string | null
  version?: number | null
  isDelta?: boolean
  // files the pack could not include (no kept deploy copy, local file differs)
  missing?: string[]
  // shared-file warnings the person packed through; the note lists them
  warnings?: string[]
}

// One file as a deploy put it on the first env (the dev server): its content and when.
export type TaskFile = { sha1: string; plan: string; at: number }

// A zip handed off for a task: the version each file has after it (with the
// earlier packs), and the files this zip itself held.
export type TaskPack = { v: number; at: number; zip: string | null; files: Record<string, string>; included: string[]; isDelta: boolean }

export type Task = {
  id: string
  name: string
  created: number
  files: Record<string, TaskFile>
  // the content of each file the PM approved; null before the first approval
  approved: Record<string, string> | null
  approvedAt: number | null
  packs: TaskPack[]
  archived: boolean
  // what happened to it, for Activity
  events: TaskEvent[]
}

export type TaskEvent = { at: number; kind: 'started' | 'approved' | 'packed'; v?: number }

// .deploy/tasks.json: tasks on one branch, told apart by what each deploy was for.
export type TaskBook = {
  version: 1
  // the env deploys are recorded from (the first in config.json)
  env: string
  // the task each plan was made for, by the session that made it
  planTasks: Record<string, string>
  // the newest applied plan recorded, and before the first, the time deploys count from
  cursor: string | null
  since: number
  unassigned: Record<string, TaskFile>
  tasks: Task[]
}

// empty: no files yet; review: waiting for the PM; approved: ready to pack;
// packed: handed off as is; changed: packed before, changed since, waiting for the PM
export type TaskStatus = 'empty' | 'review' | 'approved' | 'packed' | 'changed'

export type TaskRow = {
  task: Task
  paths: string[]
  status: TaskStatus
  // files whose deployed content the PM has not approved
  unapproved: string[]
  // files whose deployed content differs from the last pack (all, before one)
  sincePack: string[]
  // the last pack's version, 0 before any
  version: number
  // other open tasks that deployed a newer copy of one of these files
  newer: { path: string; task: string; isPacked: boolean }[]
  // other open tasks that deployed an older copy first: on one branch this
  // task's copy most likely holds their edits too, approved or not
  older: { path: string; task: string; isApproved: boolean }[]
}

// A script the mod runs itself (dry run, apply, pack, SharePoint), streamed.
export type JobView = {
  id: string
  title: string
  status: 'running' | 'ok' | 'failed' | 'stopped'
  output: string
  code: number | null
  // when it started and, while running, the last tick (ms), so elapsed time redraws
  startedAt?: number
  tickAt?: number
  // named phases read from the output, each with when its line first appeared
  phases?: JobPhase[]
  // how long each phase took last time (ms), for an estimated bar
  estimates?: Record<string, number> | null
}

// deploy-sppkg's local preflight (info): no sign-in, run on each refresh.
export type SpfxCheck = {
  // "2026-11-03 14:20" and "39.5 MB", or null before the first build
  builtAt: string | null
  size: string | null
  problems: string[]
}

export type JobPhase = { name: string; at: number | null }

export type Screen = 'home' | 'review' | 'uploading' | 'packed' | 'release' | 'confirm' 

// A step that waits for a second click: production, conflicts, rollback, tenant upload.
export type Confirm = {
  kind: 'apply' | 'apply-pack' | 'rollback' | 'sppkg-deploy' | 'pack' | 'task-pack'
  env: string
  id: string
  text: string
  // extra script flags the confirmed step needs (rollback: --include-later)
  flags: string[]
  // listed under the text (a task pack's shared-file warnings)
  warnings?: { title: string; detail: string }[]
  // a title for the confirm screen; else the text alone
  title?: string
}

declare module 'claude-code' {
  interface PluginState {
    ship: {
      root: string | null
      branch: string | null
      spfx: string | null
      /** The folder holding config/package-solution.json: the repo root or a folder one level down. */
      spfxRoot: string | null
      spfxCheck: SpfxCheck | null
      changed: string[]
      skill: string | null
      deploy: DeployView | null
      live: LiveDeploy | null
      pack: PackInfo | null
      expanded: string | null
      showAll: boolean
      job: JobView | null
      confirm: Confirm | null
      // pending files left out of the next dry run / pack
      excluded: string[]
      // unpacked files left out of the next pack
      packExcluded: string[]
      // .deploy/tasks.json as last read; null without .deploy
      tasks: TaskBook | null
      // the task row whose files are listed
      taskOpen: string | null
      // this session's task (its id); a new session starts with none
      task: string | null
      // every file Claude edited in this session, kept after deploys
      sessionFiles: string[]
      // the pane's screen
      screen: Screen
      // the pane's home: the "Choose…" list of files in no task, all files of the task, all activity
      homeOpen: string[]
    }
  }
}
