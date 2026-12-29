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

/**
 * Whether the store took a submission. API v1 answers a refusal with HTTP 200
 * and the reason in `status`, so the code alone says nothing.
 */
export function submissionTaken(httpOk: boolean, body: { status?: string[] } | null): boolean {
  return httpOk && (body?.status ?? []).some((status) => status === 'OK' || status === 'ITEM_PENDING_REVIEW')
}

export type UploadOutcome = 'done' | 'processing' | 'refused'

/** `null` is an answer that was not JSON: a proxy's error page. */
export function uploadOutcome(body: { uploadState?: string } | null): UploadOutcome {
  if (body?.uploadState === 'SUCCESS') return 'done'
  return body?.uploadState === 'IN_PROGRESS' ? 'processing' : 'refused'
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
