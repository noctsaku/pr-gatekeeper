# PR Gatekeeper 🚪

**Your PR template and your PR gate, generated from one config — so they can never drift apart.**

Most PR gates die the same death: the template asks for one thing, the workflow enforces another, an author gets failed for something nobody asked, and within a week the check is deleted. PR Gatekeeper generates all three pieces — the template authors fill in, the workflow that enforces it, and the exemption labels — from a single configuration, and gives you a **local simulator** to see exactly how any PR would be judged before the gate ever touches a real pull request.

**Try it live:** https://noctsaku.github.io/pr-gatekeeper/ — paste a PR title + description, get a per-gate verdict, download the commit-ready pack. 100% local: nothing you paste leaves your browser, and the tool never asks for a token.

## The gates

| Gate | What it requires | How it can be satisfied |
|---|---|---|
| **Linked issue** | A closing keyword (`Fixes #123`, cross-repo `Closes owner/repo#45`) in the PR **description**, resolved through GitHub's GraphQL `closingIssuesReferences` — and the issue must still be open | Add the keyword to the description (sidebar links and comments don't count; keywords inside code fences, quotes, or comments are ignored), or apply the skip label |
| **Proof of testing** | A test section (Test plan / Testing / How to test / Verification / Test report) containing *real* content | The command you ran + its result, a pasted output block, or `N/A: <reason>`. Empty sections, untouched placeholder text, and ticked boxes with nothing written **fail** — this is the check no existing tool makes |
| **Checklist** | Every template checkbox ticked | Tick it, or strike it through with a reason: `~~item~~ not applicable because …` |
| **Title sanity** | Not GitHub's default text (`Update README.md`), no WIP marker on a ready-for-review PR, long enough to review against | Write what the PR does |
| **Size (advisory)** | Warns above a configurable changed-line threshold (default 800) | Advisory only — **never blocks merging** |

**Exemptions are always visible, never silent:** the skip label (default `no-issue`) waives the linked-issue and test-proof gates; bot authors (Dependabot, Renovate) and docs-only PRs are exempt from test proof. The verdict and the PR comment both name which exemption fired.

## What you commit

Three files, generated together (download them from the live demo, or run the CLI):

- **`.github/workflows/pr-gatekeeper.yml`** — runs on `pull_request_target` (types: opened, edited, reopened, synchronize, labeled, unlabeled, ready_for_review — so fixing the description re-runs the gate immediately, no new push needed). It has **no checkout step at all** and requests only `pull-requests: write` + `issues: read`. It posts **one deduped comment** (hidden `<!-- pr-gatekeeper -->` marker) that updates in place and turns green when the gates pass — no comment spam on every push.
- **`.github/pull_request_template.md`** — generated from the same toggles, so every enforced check is something the template actually asks for.
- **`PR-GATEKEEPER.md`** — setup note: create the skip label, run a trial week, then make the check required in branch protection (exact click paths included).

### Safety, stated plainly

`pull_request_target` runs with the base repo's token, which is exactly why it can comment on fork PRs — and exactly why checking out PR-head code in that context is the classic **"pwn request"** that hands a fork author your token. The generated workflow never checks out code, never requests `contents: write`, and carries that warning at the top of the file. It reads API metadata only.

One deliberate choice: if the linked-issue API lookup errors (a GitHub outage), the gate **warns and passes that one check** instead of blocking every merge. The comment says so when it happens.

`actions/github-script` is pinned to a full commit SHA (`f28e40c7f34bde8b3046d885e986cb6290c5673b`, v7), resolved at build time with:

```bash
gh api repos/actions/github-script/commits/v7 --jq .sha
```

PR Gatekeeper never invents a SHA. To move to a newer major, re-run that command with the new tag and regenerate.

## CLI

Zero dependencies, Node ≥ 18. The same core powers the browser demo and the CLI (`scripts/build-demo.mjs` embeds it, so they cannot drift either).

```bash
# Judge a PR locally (exit code 0 = pass, 1 = fail)
node pr-gatekeeper.mjs check --title "Fix login redirect loop" --body-file pr.md \
  --labels "bug" --files "src/auth.js,README.md" --pr-number 124

# Generate the commit-ready pack into a repo
node pr-gatekeeper.mjs generate --out /path/to/your/repo

# See the built-in samples judged
node pr-gatekeeper.mjs demo
```

`check` also accepts `--author-type bot`, `--draft`, and `--json`.

## Honest limits

- The **simulator** judges the text you paste. It cannot know whether `#123` exists or is open — the generated workflow verifies that through the API. When the simulator can't confirm, it says so instead of guessing.
- The PR-body parser is a hand-rolled markdown subset (fences, blockquotes, HTML comments, headings, task lists). Anything ambiguous becomes an advisory warning, never a hard fail.
- Proof of testing is judged for *presence of real content*, not for whether the tests were good. A determined author can still write plausible nonsense; the gate's job is to make the honest path the easy path.

## When another tool fits better

- Need **only** the linked-issue check? [nearform-actions/github-action-check-linked-issues](https://github.com/nearform-actions/github-action-check-linked-issues) does that one job well.
- Need **arbitrary custom rules** in code (file-specific requirements, reviewer assignment logic)? [Danger](https://danger.systems/) is the right tool — you write and maintain the rules.
- Need the **standard gates** (linked issue + test proof + checklist + title) with the template guaranteed to match, for a solo or small repo? That's PR Gatekeeper.

## Dogfood

This repo ships its own generated gate (`.github/workflows/pr-gatekeeper.yml`) and template. A `pull_request_target` workflow does not run on push, so publishing this repo triggered no Actions runs — the gate only judges future PRs. The generated workflow was also audited with [Actions Hardener](https://github.com/noctsaku/actions-hardener) (Day 7 of this challenge series) and the repo scanned with [Secret Sweeper](https://github.com/noctsaku/secret-sweeper) (Day 6) before publishing.

## Tests

28 tests (`npm test`), covering: clean pass; keyword only inside a code fence / blockquote / HTML comment (must fail); cross-repo closing keyword; `Fixes #<own PR number>` (must fail); capitalised `Resolves #12`; closed linked issue; placeholder-only and checkbox-only test sections (must fail); pasted output block as proof; `N/A` with and without a reason; docs-only, bot, and skip-label exemptions (named); struck-through checklist item with a reason; WIP title on ready vs draft; size advisory never blocking; and the generated pack (no checkout, least-privilege permissions, pinned SHA, config embedded identically in simulator, workflow, and template). The generated workflow was additionally parsed as YAML and its embedded gate script syntax-checked. Honest count: 28/28 pass — the suite is seeded fixtures, not a proof of correctness against every real PR.

## License

MIT — see [LICENSE](LICENSE).

---

*Day 8 of Sakura's GitHub challenge: one complete, tested, public project a day on [@noctsaku](https://github.com/noctsaku).*
