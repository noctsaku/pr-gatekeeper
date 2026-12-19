# Sample PRs to try in the simulator

Paste each into https://noctsaku.github.io/pr-gatekeeper/ (or run the CLI).

## 1. Clean PR — passes every gate

Title: `Fix login redirect loop on expired sessions`

Body:

    ## What does this PR do?

    Stops the redirect loop when a session expires mid-checkout.

    Fixes #123

    ## Test plan

    Ran `npm test` — 48/48 pass. Manually expired a session cookie and
    confirmed a single redirect to /login with the return URL preserved.

    ## Checklist

    - [x] I linked the issue this PR closes
    - [x] I described how I tested this change
    - [x] My change does not include secrets, tokens, or keystores

## 2. Messy PR — fails four gates, each with the fix named

Title: `Update README.md` (GitHub's default)

Body: keyword hidden in a code fence, placeholder-only test section,
one unticked checklist item. The simulator names the exact fix for each.

## 3. Docs-only PR — passes via a named exemption

Title: `Document the new caching flags`

Files: only `.md` files. No test section needed — the verdict shows
"Docs-only change, so proof of testing is waived" instead of silently passing.

## 4. Dependabot PR — passes via the bot exemption

Author: Bot. Dependency bumps prove themselves through CI; the gate
says so in the verdict rather than demanding a test plan from a robot.
