# Security policy

ProofKey is a browser extension that holds the user's own API keys and sends
their text to the provider they chose. A flaw that could expose a key, send
text anywhere else, or let a web page drive the extension is the kind of report
this policy is for.

## Reporting a vulnerability

Report it privately through GitHub:
**[Report a vulnerability](https://github.com/jiru-labs/proofkey/security/advisories/new)**
(the repository's *Security* tab → *Report a vulnerability*). Please do not
open a public issue for it.

Include what you can: the version (`chrome://extensions` shows it), the browser,
the steps or a page that reproduces it, and what an attacker gains. Never send a
real API key; a made-up one shows the problem just as well.

## What to expect

- An answer in the private advisory, where the fix is discussed.
- A fix in the next release when the report holds up. The Chrome Web Store and
  Edge Add-ons review every release, so it reaches users a few days after that.
- Credit in the release notes if you want it.

## Supported versions

Only the latest version on the Chrome Web Store and Microsoft Edge Add-ons gets
fixes. Browsers update extensions on their own, so that is the one users have.
