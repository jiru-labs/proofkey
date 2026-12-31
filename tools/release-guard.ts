// What `npm run release` and `npm run submit` decide on, kept apart from the
// calls to git and the store so that tools/release-check.ts can hold it to it.

export interface TreeState {
  branch: string
  /** `git status --porcelain` */
  status: string
  /** `git ls-files -oi --exclude-standard public`: Vite copies these into dist/ too, and `status` does not show them. */
  ignoredInPublic: string
  head: string
  /** `origin/main`, just fetched. */
  remote: string
}

/**
 * Why this tree must not be shipped, or null. The package is built from the
 * files on disk, so an edit nobody committed, or a commit nobody pushed, would
 * reach the users while the tag on GitHub shows something else.
 */
export function treeProblem(tree: TreeState, mayDiffer: string[] = []): string | null {
  if (tree.branch !== 'main') return `the checkout is on ${tree.branch || 'no branch'}, not main`
  const changed = tree.status.split('\n').filter((line) => line && !mayDiffer.includes(line.slice(3)))
  if (changed.length > 0) return `there is uncommitted work: ${changed.map((line) => line.trim()).join(', ')}`
  const stray = tree.ignoredInPublic.split('\n').filter((file) => file && !file.startsWith('public/webllm/'))
  if (stray.length > 0) return `public/ has files git ignores, and they would be in the package: ${stray.join(', ')}`
  if (tree.head !== tree.remote) return 'HEAD is not what origin/main has (pull, or push first)'
  return null
}

export interface CwsDistributionChannel {
  deployPercentage?: number
  crxVersion?: string
}

export interface CwsItemRevisionStatus {
  state?: string
  distributionChannels?: CwsDistributionChannel[]
}

export interface CwsFetchStatusResponse {
  name?: string
  itemId?: string
  publishedItemRevisionStatus?: CwsItemRevisionStatus
  submittedItemRevisionStatus?: CwsItemRevisionStatus
  lastAsyncUploadState?: string
  takenDown?: boolean
  warned?: boolean
}

export function cwsEndpoints(publisherId: string, itemId: string): { status: string; upload: string; publish: string } {
  const base = `publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(itemId)}`
  return {
    status: `https://chromewebstore.googleapis.com/v2/${base}:fetchStatus`,
    upload: `https://chromewebstore.googleapis.com/upload/v2/${base}:upload`,
    publish: `https://chromewebstore.googleapis.com/v2/${base}:publish`,
  }
}

export function resolveCwsPublisherId(
  env: Record<string, string>,
  processEnv: Record<string, string | undefined> = process.env,
): string {
  return (env.CWS_PUBLISHER_ID || processEnv.CWS_PUBLISHER_ID || '').trim()
}

function formatRevision(rev?: CwsItemRevisionStatus): string {
  if (!rev) return '(none)'
  const channels = (rev.distributionChannels ?? [])
    .map((channel) => {
      if (channel.crxVersion && channel.deployPercentage !== undefined) {
        return `v${channel.crxVersion} (${channel.deployPercentage}%)`
      }
      if (channel.crxVersion) return `v${channel.crxVersion}`
      if (channel.deployPercentage !== undefined) return `${channel.deployPercentage}%`
      return ''
    })
    .filter(Boolean)
    .join(', ')
  return [rev.state ?? '(unknown)', channels].filter(Boolean).join('  ')
}

export function formatItemStatus(status: CwsFetchStatusResponse): string[] {
  const lines = [
    `item:        ${status.itemId ?? '(none)'}`,
    `published:   ${formatRevision(status.publishedItemRevisionStatus)}`,
    `submitted:   ${formatRevision(status.submittedItemRevisionStatus)}`,
  ]
  if (status.lastAsyncUploadState && status.lastAsyncUploadState !== 'NOT_FOUND') {
    lines.push(`last upload: ${status.lastAsyncUploadState}`)
  }
  if (status.takenDown) lines.push('  ! item is taken down')
  if (status.warned) lines.push('  ! policy warning active')
  return lines
}

const ACCEPTED_PUBLISH_STATES = new Set([
  'PENDING_REVIEW',
  'PUBLISHED',
  'PUBLISHED_TO_TESTERS',
  'STAGED',
])

/**
 * Whether the Chrome Web Store API v2 took a submission (`PublishItemResponse.state`).
 */
export function submissionTaken(httpOk: boolean, body: { state?: string } | null): boolean {
  return httpOk && typeof body?.state === 'string' && ACCEPTED_PUBLISH_STATES.has(body.state)
}

export type UploadOutcome = 'done' | 'processing' | 'refused'

/**
 * Interpret a Chrome Web Store API v2 `UploadItemPackageResponse`.
 * `null` is an answer that was not JSON (e.g. a proxy's error page).
 */
export function uploadOutcome(body: { uploadState?: string } | null, httpOk = true): UploadOutcome {
  if (!httpOk || !body) return 'refused'
  if (body.uploadState === 'SUCCEEDED') return 'done'
  return body.uploadState === 'IN_PROGRESS' ? 'processing' : 'refused'
}

/** The body as JSON, or null with what came instead printed. */
export async function readJson<T>(response: Response): Promise<T | null> {
  const text = await response.text()
  try {
    return JSON.parse(text) as T
  } catch {
    console.error(`HTTP ${response.status}, and not JSON: ${text.slice(0, 200)}`)
    return null
  }
}
