export type StageId =
  | 'enhance'
  | 'implement'
  | 'pr'
  | 'review'
  | 'address'
  | 'verify'
  | 'acceptance'
  | 'risk'
  | 'proof'

export type StageStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

export type Tier = 'S' | 'M' | 'L'

export type Risk = 'low' | 'medium' | 'high'

export type Met = 'yes' | 'partial' | 'no'

export type Backend = 'claude' | 'codex' | 'opencode' | 'custom'

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type Tracker = 'jira' | 'github' | 'linear' | 'text' | 'pr'

export type MergeMethod = 'squash' | 'merge' | 'rebase'

export type Ambition = 'minimal' | 'open'

export type StageModel = { backend: Backend; model?: string; effort?: Effort }

export type StageLink = { label: string; href: string }

export type Criterion = { text: string; met: Met; evidence?: string }

export type Stage = {
  id: StageId
  status: StageStatus
  startedAt?: number
  finishedAt?: number
  summary?: string
  /** What the stage did, one line each, for a developer skimming the pane */
  did: string[]
  /** Warnings a developer should see before trusting the stage */
  flags: string[]
  /** Decisions and findings */
  notes: string[]
  criteria: Criterion[]
  links: StageLink[]
  confidence?: number
  /** Counts restarts: 2 after the stage ran once and was started again; absent means 1 */
  attempt?: number
  /** The PR head commit a done review, acceptance or proof judged */
  headSha?: string
}

export type PrCheckStatus = 'queued' | 'in_progress' | 'completed' | 'pending'

export type PrCheck = {
  name: string
  status: PrCheckStatus
  /** success, failure, cancelled, skipped, neutral, timed_out, action_required, error (lower case) */
  conclusion?: string
  url?: string
  /** GitHub Actions run id parsed from the details url, when the check is a workflow run */
  runId?: string
}

export type PrReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'

export type PrReview = { author: string; state: PrReviewState; submittedAt?: string }

export type PrComment = {
  id: string
  author: string
  body: string
  createdAt: string
  url: string
  diffHunk?: string
}

export type PrThread = {
  id: string
  path: string
  line: number | null
  isResolved: boolean
  isOutdated: boolean
  comments: PrComment[]
}

export type PrCounts = {
  additions: number
  deletions: number
  changedFiles: number
  checksPassed: number
  checksFailed: number
  checksPending: number
  threadsOpen: number
  threadsTotal: number
}

export type PrStateName = 'OPEN' | 'CLOSED' | 'MERGED'

export type Mergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'

export type ReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | ''

export type PrSnapshot = {
  number: number
  url: string
  title: string
  state: PrStateName
  isDraft: boolean
  baseRefName: string
  headRefName: string
  mergeable: Mergeable
  /** gh's mergeStateStatus: CLEAN, HAS_HOOKS, BLOCKED, BEHIND, DIRTY, UNSTABLE, UNKNOWN, DRAFT */
  mergeState: string
  reviewDecision: ReviewDecision
  labels: string[]
  checks: PrCheck[]
  reviews: PrReview[]
  threads: PrThread[]
  counts: PrCounts
  /** headRefOid; absent when gh did not return it */
  headSha?: string
  /** The PR's commit oids, oldest first, the last 100 */
  commitShas: string[]
  fetchedAt: number
}

/** What a run keeps of the PR in the store: no threads, no hunks */
export type PrSummary = Pick<
  PrSnapshot,
  'number' | 'url' | 'title' | 'state' | 'isDraft' | 'mergeable' | 'mergeState' | 'reviewDecision' | 'counts' | 'headSha' | 'fetchedAt'
> & { failing: string[] }

export type PrState = { snapshot?: PrSnapshot; error?: string; fetchedAt: number; isFetching?: boolean }

export type Harnesses = { gh: string | null; codex: string | null; opencode: string | null; checkedAt: number }

/** A repository as parsed from `git remote get-url origin` */
export type RepoRef = { host: string; slug: string }

export type PrRef = RepoRef & { number: number }

export type PipelineRun = {
  /** `${slug}#${branch}`, or `unknown#${branch}` when the checkout has no origin */
  key: string
  branch: string
  /** owner/name */
  repo?: string
  host?: string
  cwd?: string
  ticket?: string
  ticketUrl?: string
  tracker?: Tracker
  title?: string
  prUrl?: string
  tier?: Tier
  risk?: Risk
  models?: Partial<Record<StageId, StageModel>>
  pr?: PrSummary
  /** Absolute criteria directory, set by the profile action */
  criteriaDir?: string
  /** The repo profile's merge method, set by the profile action; the pane's Merge button prefers it */
  mergeMethod?: MergeMethod
  /** The repo profile's label map, set by the profile action; review-post swaps the AI labels from it */
  labels?: ProfileLabels
  /** The guarded files the branch already changed at a profile call before implement started; unset means none */
  guardedAtStart?: string[]
  /** The base ref the last profile read resolved; the push ledger line measures the branch against it */
  baseRef?: string
  /** This run's last stage, given on start; it beats the plugin setting and the profile */
  until?: StageId
  /** This run's ambition, given on start; it beats the plugin setting and the profile */
  ambition?: Ambition
  /** The repo profile's until as the last profile read found it; the stop falls back to it */
  profileUntil?: StageId
  /** Guarded paths a person allowed through guard-allow; "*" allows an unknown guard */
  guardAllowed?: string[]
  /** Fix pushes recorded through ci-fix, by normalised check name */
  ciFixes?: Record<string, number>
  /** Review thread ids the ledger already counted, seeded at review-post; capped */
  ledgerThreads?: string[]
  /** The verdict of the last AI review review-post closed; the ready gate reads it */
  reviewVerdict?: ReviewVerdict
  /** The round of the last AI review review-post closed */
  reviewRound?: number
  /** The PR head a successful `labels` ready judged; a later push from another HEAD takes the ready label off */
  readyHead?: string
  /** Set when the PR was first seen MERGED; the run closes itself five minutes later */
  mergedAt?: number
  /** Closed runs leave the pane's run lists; status still returns them */
  closedAt?: number
  /** A PR followed without a pipeline run; `start` turns it into a run */
  prOnly?: true
  stages: Stage[]
  /** Set by the first start or stage write */
  startedAt?: number
  updatedAt: number
  /** When a session last wrote this run to the store; the newer copy wins when sessions merge */
  savedAt?: number
}

export type Runs = Record<string, PipelineRun>

/** The run key of the branch checked out in the session's cwd (null when detached), and when it was last read */
export type CwdLook = { key: string | null; at: number }

/** The thread whose reply box is open, on which run, and since when */
export type ReplyBox = { key: string; threadId: string; openedAt: number }

/** The plugin's userConfig, as `register(on, options)` receives it */
export type PipelineOptions = {
  reviewer: Backend
  review_model: string
  review_command: string
  review_effort: Effort
  tracker: Tracker | 'auto'
  merge_method: MergeMethod
  /** The last stage a run does; `profile` follows the repo's `.pr-pipeline.json` */
  until: StageId | 'profile'
  ambition: Ambition | 'profile'
}

export type PipelineSettingsPatch = Partial<PipelineOptions>

/** A pick the pane wrote, shown while the live option still holds `from`, the value it replaced */
export type PendingSetting = { value: string; from: string; at: number }

export type PendingSettings = Partial<Record<keyof PipelineOptions, PendingSetting>>

declare module 'claude-code' {
  interface PluginState {
    'pr-pipeline': {
      runs: Runs
      selectedKey: string | null
      openStage: StageId | null
      pr: Record<string, PrState>
      openThreads: Record<string, boolean>
      /** The open reply box; its run's refresh holds for up to ten minutes */
      replying: ReplyBox | null
      /** Reply drafts by thread id */
      drafts: Record<string, string>
      /** Run key of the PR action in flight (merge, rerun, reply, resolve) */
      prBusy: string | null
      harnesses: Harnesses | null
      repos: Record<string, RepoRef | null>
      settingsOpen: boolean
      /** Settings picks waiting for the reloaded options to carry them */
      settingsPending: PendingSettings
      showResolved: boolean
      /** Run keys this session recorded to, opened a PR for or found a PR for; kept in the store under `session:<id>` */
      sessionKeys: string[]
      /** The cwd branch's run key at the last look; its run belongs to the session too */
      cwdLook: CwdLook | null
      /** Whether the pane lists other sessions' open runs */
      showOtherRuns: boolean
      /** Set when the person opened the pane with a bare /pipeline; the pane then stays open with no run */
      openedByPerson: boolean
      /** Whether this session's gh takes `--attach` on comments; null before the first probe */
      ghAttach: boolean | null
    }
  }
}

/** How much a status, pr or profile answer carries */
export type Detail = 'summary' | 'threads' | 'full' | 'guard'

export type PipelineAction =
  | 'start' | 'stage' | 'link' | 'unlink' | 'status' | 'pr' | 'pr-reply' | 'pr-resolve' | 'settings' | 'profile' | 'close'
  | 'batch' | 'strip' | 'review-prepare' | 'review-post' | 'guard-allow' | 'ci-fix'
  | 'pr-create' | 'labels' | 'comment' | 'sync' | 'ledger'

/** The state label a `labels` call sets */
export type LabelState = 'review' | 'verified' | 'ready' | 'needsWork'

export type CriterionInput = { criterion: string; met: Met; evidence?: string }

export type ReviewVerdict = 'lgtm' | 'changes_requested'

export type FindingCounts = { high?: number; medium?: number; low?: number }

export type ProfileLabels = {
  typeBug: string | null
  typeFeature: string | null
  stateReview: string | null
  aiChangesRequested: string | null
  aiLgtm: string | null
  aiVerified: string | null
  readyToMerge: string | null
  needsWork: string | null
}

export type ProfileSibling = { name: string; path: string; contracts?: boolean }

/** `profiles/pr-pipeline.schema.json`, every field filled */
export type RepoProfile = {
  tracker: Tracker | 'auto'
  branchPattern: string
  titlePrefix: string
  linkLine: string
  prBody: 'visual-pr' | 'plain'
  /** `minimal` asks every stage for the smallest change that meets the criteria; `open` leaves the size to the run */
  ambition: Ambition
  /** The last stage a run does; `proof` runs the whole pipeline */
  until: StageId
  labels: ProfileLabels
  lint: string
  test: string
  e2e: string | null
  /** Skill the stage-1 definition gate runs for a user-facing ticket with no design; null uses the built-in design pass */
  design: string | null
  /** Skill the stage-1 definition gate runs for a ticket without a product definition; null uses the built-in product exploration */
  product: string | null
  e2ePolicy: 'auto' | 'always' | 'never'
  securityAgent: string | null
  threatModel: string | null
  siblings: ProfileSibling[]
  rules: string[]
  criteriaDir: string
  mergeMethod: MergeMethod
}

/** The pipeline tool this mod registers, so `e.tool === "mcp__pr-pipeline__pipeline"` narrows. */
export type PipelineToolInput = {
  action: PipelineAction
  branch?: string
  repo?: string
  ticket?: string
  /** start: drop another ticket's unfinished run on the same branch */
  replace?: boolean
  /** start: this run's last stage */
  until?: StageId
  /** start: this run's ambition */
  ambition?: Ambition
  ticketUrl?: string
  tracker?: Tracker
  title?: string
  prUrl?: string
  tier?: Tier
  risk?: Risk
  stage?: StageId
  status?: StageStatus
  summary?: string
  did?: string | string[]
  flag?: string | string[]
  note?: string | string[]
  criterion?: string
  met?: Met
  evidence?: string
  confidence?: number
  label?: string
  href?: string
  backend?: Backend
  model?: string
  effort?: Effort
  /** pr: bypass the 15 s debounce */
  fresh?: boolean
  /** pr-reply, pr-resolve */
  threadId?: string
  body?: string
  /** pr-reply: resolve the thread after replying */
  resolve?: boolean
  /** status, pr: summary (default) or full; pr: threads; profile: guard */
  detail?: Detail
  /** settings: fields to write through $.config.set */
  set?: PipelineSettingsPatch
  /** profile: write a discovered profile as .pr-pipeline.json */
  save?: boolean
  /** stage: the commit a done review, acceptance or proof judged; defaults to the PR head */
  sha?: string
  /** stage: criteria applied in order, as that many single criterion calls */
  criteria?: CriterionInput[]
  /** stage: links attached in order, as that many link calls */
  links?: StageLink[]
  /** batch: tool inputs run in order; each inherits the outer branch */
  calls?: PipelineToolInput[]
  /** review-prepare: delta mode, the commit the review starts after */
  since?: string
  /** review-post */
  verdict?: ReviewVerdict
  /** review-post: the review's score, 1 to 5 */
  score?: number
  /** review-post: findings held back from the review */
  held?: number
  /** review-post: posted findings by severity */
  findings?: FindingCounts
  /** review-post: post past the three-review round cap, or when the reviews cannot be listed */
  override?: boolean
  /** guard-allow: guarded paths to let through the push guard; "*" allows an unknown guard */
  paths?: string[]
  /** guard-allow: why the change is allowed */
  reason?: string
  /** ci-fix: the failing check a fix push is for; counted trimmed and case-insensitively */
  check?: string
  /** pr-create: picks the type label */
  type?: 'bug' | 'feature'
  /** pr-create: the body file inside the criteria dir; defaults to pr-body.md */
  bodyFile?: string
  /** pr-create: open the PR as a draft */
  draft?: boolean
  /** labels: the state label to set */
  state?: LabelState
  /** comment: where the comment goes */
  target?: 'pr' | 'issue'
  /** comment: the body file inside the criteria dir */
  file?: string
  /** comment: files inside the criteria dir to attach */
  attach?: string[]
}

declare module 'claude-code' {
  interface McpToolInputs {
    'mcp__pr-pipeline__pipeline': PipelineToolInput
  }
}
