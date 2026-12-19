# PR Gatekeeper — setup
Generated together with `.github/workflows/pr-gatekeeper.yml` and
`.github/pull_request_template.md` from one configuration, so the
template always asks for exactly what the gate enforces.
## 1. Commit the two files
- `.github/workflows/pr-gatekeeper.yml`
- `.github/pull_request_template.md`
The workflow runs on `pull_request_target` only — committing it does
not trigger any run on push.
## 2. Create the skip label
Repo → Issues → Labels → New label: name `no-issue`, any colour.
Apply it to PRs that genuinely have no issue (typo fixes, dependency
bumps). The gate names the exemption in its comment — never a silent pass.
## 3. Trial week, then make it required
Run the gate as advisory for about a week. When the messages feel fair,
make it required: Repo → Settings → Branches → Branch protection rule
for your main branch → "Require status checks to pass" → add
**PR Gatekeeper**.
## What the gate checks
- **Linked issue** — a closing keyword (`Fixes #123`) in the description, resolved via the GitHub API, and the issue must still be open.
- **Proof of testing** — a "Test plan" section with real content (command + result, output block, or `N/A: <reason>`). Bot authors and docs-only PRs are exempt, visibly.
- **Checklist** — every template checkbox ticked, or struck through with a reason.
- **Title** — not GitHub's default text, no WIP marker on a ready PR, long enough to review against.
- **Size** — advisory only above 800 changed lines; never blocks.
## Safety notes
- The workflow never checks out PR code and requests only
  `pull-requests: write` + `issues: read`. Keep it that way — see the
  pwn-request warning at the top of the workflow file.
- If GitHub's API is down, the linked-issue check warns and passes
  (fail-open) instead of blocking every merge.
- One comment per PR, updated in place. No comment spam on new pushes.
To change any gate, regenerate all three files with PR Gatekeeper
(https://github.com/noctsaku/pr-gatekeeper) instead of editing one file.
