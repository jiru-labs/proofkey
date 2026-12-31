// Ship a new version to the Chrome Web Store.
//
//     npm run release -- 0.1.1          bump, verify, build, zip, upload, publish
//     npm run release -- 0.1.1 --dry    everything up to the zip; nothing leaves the machine
//     npm run release -- 0.1.1 --draft  upload but do not submit for review
//
// The store rejects a package whose version is not strictly greater than the
// published one, so the bump is the first thing checked and the first thing done.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { setDefaultResultOrder } from 'node:dns'
import { setDefaultAutoSelectFamily } from 'node:net'
import { existsSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readEnv, requireKeys } from './env.ts'
import { cwsEndpoints, readJson, resolveCwsPublisherId, submissionTaken, treeProblem, uploadOutcome } from './release-guard.ts'

// Node's happy-eyeballs tries IPv6 first and gives each family 250 ms; on a host
// whose IPv6 route is slow, fetch then dies with ETIMEDOUT halfway through a
// release (seen from ct/108). IPv4 first, one family at a time.
setDefaultAutoSelectFamily(false)
setDefaultResultOrder('ipv4first')

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const MANIFEST = `${ROOT}/public/manifest.json`
const PACKAGE = `${ROOT}/package.json`
const LOCK = `${ROOT}/package-lock.json`

const args = process.argv.slice(2)
const dry = args.includes('--dry')
const draft = args.includes('--draft')
const version = args.find((a) => !a.startsWith('-'))

if (!version) {
  console.error('Usage: npm run release -- <version> [--dry] [--draft]')
  process.exit(1)
}
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`"${version}" is not a three-part version, which is what the store expects.`)
  process.exit(1)
}

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'))
const current: string = manifest.version

const rank = (v: string) => v.split('.').map(Number)
const isGreater = (a: string, b: string) => {
  const [x, y] = [rank(a), rank(b)]
  for (let i = 0; i < 3; i++) {
    if (x[i]! !== y[i]!) return x[i]! > y[i]!
  }
  return false
}
if (!isGreater(version, current)) {
  console.error(`Version must climb: ${current} is already in the manifest, ${version} is not higher.`)
  process.exit(1)
}

const step = (msg: string) => console.log(`\n\x1b[1m${msg}\x1b[0m`)
const run = (cmd: string, cmdArgs: string[]) =>
  execFileSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' })

// The package is built from the files on disk, and the tag from the commit.
// --dry sends nothing, so it may be tried on work in progress.
const git = (...gitArgs: string[]) => execFileSync('git', gitArgs, { cwd: ROOT, encoding: 'utf8' })
const checkTree = (mayDiffer: string[] = []): string | null =>
  treeProblem({
    branch: git('branch', '--show-current').trim(),
    status: git('status', '--porcelain'),
    ignoredInPublic: git('ls-files', '-oi', '--exclude-standard', 'public'),
    head: git('rev-parse', 'HEAD').trim(),
    remote: git('rev-parse', 'origin/main').trim(),
  }, mayDiffer)
if (!dry) {
  git('fetch', '--quiet', 'origin', 'main')
  const problem = checkTree()
  if (problem) {
    console.error(`Not releasing: ${problem}.`)
    process.exit(1)
  }
}

const originals = new Map<string, string>()
step(`Bumping ${current} -> ${version}`)
// The lock carries the version twice, at the top and under packages[""]: its
// first two "version" fields, before any dependency's. Every file is checked
// before any is written, so a lock that has drifted stops the release with the
// tree untouched instead of half-bumped.
const bumped = new Map<string, string>()
for (const [file, times] of [[MANIFEST, 1], [PACKAGE, 1], [LOCK, 2]] as const) {
  const raw = readFileSync(file, 'utf8')
  originals.set(file, raw)
  // Textual replace, not JSON.stringify — it keeps the file's own formatting.
  let seen = 0
  let done = 0
  const next = raw.replace(/("version":\s*)"([^"]+)"/g, (field, key: string, old: string) => {
    if (seen++ >= times || old !== current) return field
    done++
    return `${key}"${version}"`
  })
  if (done !== times) {
    console.error(`Expected ${times} version field(s) reading ${current} at the top of ${file}, found ${done}`)
    process.exit(1)
  }
  bumped.set(file, next)
}
for (const [file, next] of bumped) writeFileSync(file, next)

// Leave the tree as we found it, so a failed release is not a half-bumped
// repo. Every exit after the bump goes through here: a rejected upload used to
// leave the manifest reading a version that had shipped nowhere, which is the
// state this whole dance exists to avoid.
const rollBack = (why: string): never => {
  for (const [file, raw] of originals) writeFileSync(file, raw)
  console.error(`\n${why} — rolled the version back to ${current}.`)
  process.exit(1)
}

step('Making sure the in-browser model library is in public/')
try {
  run('node', ['tools/fetch-webllm-lib.mjs'])
} catch {
  rollBack('could not fetch the in-browser model library')
}

step('Running the full verify suite')
try {
  run('npm', ['run', 'verify'])
} catch {
  rollBack('verify failed, and nothing was sent')
}

// The in-browser model's compiled WebGPU library has to be inside the package:
// MV3 forbids code fetched at run time. It is not in git, so a fresh checkout
// builds without it and the connection it backs could never load. Check the
// bytes that are about to ship, not the ones in public/.
if (readFileSync(`${ROOT}/src/core/presets.ts`, 'utf8').includes("id: 'in-browser'")) {
  const model = readFileSync(`${ROOT}/src/core/providers/inBrowserModel.ts`, 'utf8')
  const lib = model.match(/IN_BROWSER_MODEL_LIB = '([^']+)'/)?.[1]
  const pinned = model.match(/IN_BROWSER_MODEL_LIB_SHA256 =\s*'([0-9a-f]{64})'/)?.[1]
  const shipped = lib && existsSync(`${ROOT}/dist/${lib}`)
    ? createHash('sha256').update(readFileSync(`${ROOT}/dist/${lib}`)).digest('hex')
    : null
  if (!lib || !pinned || shipped !== pinned) {
    rollBack(
      shipped
        ? `dist/${lib} does not match the pinned SHA-256; not shipping it`
        : 'dist/ lacks the in-browser model library, so that connection could not load (node tools/fetch-webllm-lib.mjs, then release again)',
    )
  }
}

// Verify takes minutes, and somebody may have been writing meanwhile.
if (!dry) {
  const problem = checkTree(['public/manifest.json', 'package.json', 'package-lock.json'])
  if (problem) rollBack(`the tree changed while verify ran: ${problem}`)
}

step('Packaging dist/')
const zipPath = `${ROOT}/proofkey-${version}.zip`
rmSync(zipPath, { force: true })
// Python's zipfile rather than zip(1), which a fresh machine may lack. Paths
// are relative to dist/, so manifest.json sits at the root as the store wants,
// and dotfiles go in like any other file.
execFileSync('python3', ['-c', `
import os, sys, zipfile
root, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for folder, dirs, files in os.walk(root):
        dirs.sort()
        for name in sorted(files):
            path = os.path.join(folder, name)
            z.write(path, os.path.relpath(path, root))
`, `${ROOT}/dist`, zipPath], { stdio: 'inherit' })
const bytes = statSync(zipPath).size
console.log(`${zipPath}  (${(bytes / 1024).toFixed(1)} KiB)`)

if (dry) {
  // Put the version back: a dry run that leaves the tree bumped would make the
  // real release refuse the same number as "not higher".
  for (const [file, raw] of originals) writeFileSync(file, raw)
  step('--dry: stopping before upload. Nothing was sent to Google.')
  console.log(`The zip holds ${version}; the working tree is back at ${current}.`)
  process.exit(0)
}

const env = readEnv()
const publisherId = resolveCwsPublisherId(env)
const missing = ['CWS_CLIENT_ID', 'CWS_CLIENT_SECRET', 'CWS_REFRESH_TOKEN', 'CWS_ITEM_ID'].filter((k) => !env[k])
if (!publisherId) missing.push('CWS_PUBLISHER_ID')
if (missing.length > 0) {
  rollBack(`missing ${missing.join(', ')} in .env`)
}
requireKeys(env, ['CWS_CLIENT_ID', 'CWS_CLIENT_SECRET', 'CWS_REFRESH_TOKEN', 'CWS_ITEM_ID'])

// A network error throws instead of returning a response, and an uncaught throw
// would skip rollBack and leave the version bumped.
const send = (what: string, url: string, init: RequestInit): Promise<Response> =>
  fetch(url, init).catch((e: unknown) => rollBack(`network error while ${what} (${String(e)})`))

step('Getting an access token')
const tokenResponse = await send('getting the access token', 'https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    client_id: env.CWS_CLIENT_ID,
    client_secret: env.CWS_CLIENT_SECRET,
    refresh_token: env.CWS_REFRESH_TOKEN,
    grant_type: 'refresh_token',
  }),
})
const tokenBody = await readJson<{ access_token?: string }>(tokenResponse)
if (!tokenResponse.ok || !tokenBody?.access_token) {
  console.error('Could not refresh the access token:', JSON.stringify(tokenBody, null, 2))
  console.error('\nIf this says invalid_grant, the refresh token was revoked. Re-run: npm run token')
  rollBack('could not refresh the Chrome Web Store access token')
}
const accessToken = tokenBody!.access_token
const auth = { Authorization: `Bearer ${accessToken}` }
const urls = cwsEndpoints(publisherId, env.CWS_ITEM_ID)

step('Uploading the package')
const uploadResponse = await send(
  'uploading the package',
  urls.upload,
  {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/zip' },
    body: readFileSync(zipPath),
  },
)
const upload = await readJson<{ name?: string; itemId?: string; crxVersion?: string; uploadState?: string }>(uploadResponse)
const outcome = uploadOutcome(upload, uploadResponse.ok)
if (outcome === 'processing') {
  // Neither in nor out: rolled back, the number could turn out to be taken.
  console.error(`The store is still processing the ${version} package. The version stays bumped.`)
  console.error('When `npm run status` shows the upload succeeded, submit it with: npm run submit')
  process.exit(1)
}
if (outcome === 'refused') {
  console.error('Upload rejected:', JSON.stringify(upload, null, 2))
  // The store refuses a package while one is already in review. Unlike a listing
  // edit, a package does not fold into the pending submission: wait for the
  // public listing to show the version in review, then run this again.
  rollBack('the store refused the upload')
}
console.log(`uploadState: ${upload?.uploadState}`)

if (draft) {
  step('--draft: uploaded but not submitted. Submit from the dashboard when ready.')
  process.exit(0)
}

step('Submitting for review')
const publishResponse = await fetch(urls.publish, {
  method: 'POST',
  headers: { ...auth, 'content-type': 'application/json' },
  body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }),
}).catch((e: unknown) => {
  console.error(`Network error while submitting (${String(e)}).`)
  return null
})
const publish = publishResponse && (await readJson<{ name?: string; itemId?: string; state?: string }>(publishResponse))
if (!publish || !submissionTaken(publishResponse.ok, publish)) {
  console.error('Publish rejected:', JSON.stringify(publish, null, 2))
  // The package is uploaded but unsubmitted at this point, which is exactly the
  // --draft state, so the version stays bumped and only the submit is retried.
  console.error(`\nThe ${version} package is uploaded as a draft. Submit it with: npm run submit`)
  process.exit(1)
}
console.log(`state: ${publish.state}`)

step(`v${version} is with the reviewers.`)
console.log('It goes live automatically once it passes. Commit the version bump and tag:')
console.log(`  git commit -am "Release v${version}" && git tag v${version}`)
