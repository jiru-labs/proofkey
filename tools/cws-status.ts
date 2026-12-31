// What does the store currently think of our item?
//
//     npm run status
//
// Read-only. Also the cheapest way to prove the credentials in .env still work
// without uploading anything.
import { setDefaultResultOrder } from 'node:dns'
import { setDefaultAutoSelectFamily } from 'node:net'
import { readEnv, requireKeys } from './env.ts'
import {
  cwsEndpoints,
  formatItemStatus,
  readJson,
  resolveCwsPublisherId,
  type CwsFetchStatusResponse,
} from './release-guard.ts'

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
const tokenBody = await readJson<{ access_token?: string; error?: string }>(tokenResponse)
if (!tokenResponse.ok || !tokenBody?.access_token) {
  console.error('Could not refresh the access token:', JSON.stringify(tokenBody, null, 2))
  console.error('\nIf this says invalid_grant, the token was revoked. Re-run: npm run token')
  process.exit(1)
}
console.log('credentials: ok')

const urls = cwsEndpoints(publisherId, env.CWS_ITEM_ID)
const itemResponse = await fetch(urls.status, {
  headers: { Authorization: `Bearer ${tokenBody.access_token}` },
})
const item = await readJson<CwsFetchStatusResponse>(itemResponse)
if (!itemResponse.ok || !item) {
  console.error('Item lookup failed:', JSON.stringify(item, null, 2))
  process.exit(1)
}

for (const line of formatItemStatus(item)) {
  console.log(line)
}
