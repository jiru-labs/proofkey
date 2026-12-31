// Submit the package already uploaded to the store for review.
//
//     npm run submit
//
// For when `npm run release` uploaded the package but the submit step was
// refused — a draft from `--draft`, or a publish condition the store failed on
// its side ("Privacy policy link is not reachable" on 2026-10-07, with the link
// answering 200). Uploads nothing and bumps nothing: `npm run status` shows
// which version the draft holds.
import { setDefaultResultOrder } from 'node:dns'
import { setDefaultAutoSelectFamily } from 'node:net'
import { readEnv, requireKeys } from './env.ts'
import { cwsEndpoints, readJson, resolveCwsPublisherId, submissionTaken } from './release-guard.ts'

setDefaultAutoSelectFamily(false)
setDefaultResultOrder('ipv4first')

const env = readEnv()
requireKeys(env, ['CWS_CLIENT_ID', 'CWS_CLIENT_SECRET', 'CWS_REFRESH_TOKEN', 'CWS_ITEM_ID'])
const publisherId = resolveCwsPublisherId(env)
if (!publisherId) {
  console.error('.env is missing a value for: CWS_PUBLISHER_ID (find it in the Chrome Web Store Developer Dashboard URL or Account page)')
  process.exit(1)
}

const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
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
  process.exit(1)
}

const urls = cwsEndpoints(publisherId, env.CWS_ITEM_ID)
const publishResponse = await fetch(urls.publish, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${tokenBody.access_token}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }),
})
const publish = await readJson<{ name?: string; itemId?: string; state?: string }>(publishResponse)
if (!publish || !submissionTaken(publishResponse.ok, publish)) {
  console.error('Publish rejected:', JSON.stringify(publish, null, 2))
  process.exit(1)
}
console.log(`state: ${publish.state}`)
console.log('\nThe draft is with the reviewers.')
