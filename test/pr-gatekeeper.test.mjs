import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CONFIG,
  GITHUB_SCRIPT_SHA,
  SAMPLES,
  evaluatePR,
  findClosingReferences,
  generatePack,
} from "../pr-gatekeeper.mjs";

const check = (result, id) => result.checks.find((c) => c.id === id);

const goodBody = (extra = "") => `## What does this PR do?

Fixes the thing.

Fixes #123

## Test plan

Ran \`npm test\` locally — all 48 tests pass, and I verified the fix in the browser.

## Checklist

- [x] I linked the issue this PR closes
- [x] I described how I tested this change
${extra}`;

const base = (over = {}) => ({
  title: "Fix the login redirect loop",
  body: goodBody(),
  labels: [],
  authorType: "human",
  prNumber: 124,
  isDraft: false,
  files: [{ path: "src/auth.js", additions: 20, deletions: 5 }],
  issueStates: { 123: "open" },
  ...over,
});

test("clean PR passes every gate", () => {
  const r = evaluatePR(base());
  assert.equal(r.verdict, "pass");
  assert.equal(check(r, "linked-issue").status, "pass");
  assert.equal(check(r, "test-proof").status, "pass");
  assert.equal(check(r, "checklist").status, "pass");
  assert.equal(check(r, "title").status, "pass");
});

test("built-in clean sample passes; messy sample fails with named reasons", () => {
  assert.equal(evaluatePR(SAMPLES.clean).verdict, "pass");
  const messy = evaluatePR(SAMPLES.messy);
  assert.equal(messy.verdict, "fail");
  assert.equal(check(messy, "linked-issue").status, "fail"); // keyword only inside a code fence
  assert.equal(check(messy, "test-proof").status, "fail"); // placeholder + bare ticked box
  assert.equal(check(messy, "title").status, "fail"); // GitHub default title
  assert.equal(check(messy, "size").status, "warn"); // advisory, never a hard fail
});

test("closing keyword only inside a code fence does not count", () => {
  const r = evaluatePR(base({ body: goodBody().replace("Fixes #123", "```\nFixes #123\n```") }));
  assert.equal(check(r, "linked-issue").status, "fail");
});

test("closing keyword in a blockquote or HTML comment does not count", () => {
  const quoted = evaluatePR(base({ body: goodBody().replace("Fixes #123", "> Fixes #123") }));
  assert.equal(check(quoted, "linked-issue").status, "fail");
  const commented = evaluatePR(base({ body: goodBody().replace("Fixes #123", "<!-- Fixes #123 -->") }));
  assert.equal(check(commented, "linked-issue").status, "fail");
});

test("cross-repo closing keyword passes", () => {
  const r = evaluatePR(base({ body: goodBody().replace("Fixes #123", "Closes octo-org/octo-repo#45"), issueStates: { 45: "open" } }));
  assert.equal(check(r, "linked-issue").status, "pass");
});

test("Fixes #<own PR number> does not count", () => {
  const r = evaluatePR(base({ body: goodBody().replace("Fixes #123", "Fixes #124") }));
  assert.equal(check(r, "linked-issue").status, "fail");
});

test("capitalised Resolves variant passes (trap: must not hard-fail)", () => {
  const r = evaluatePR(base({ body: goodBody().replace("Fixes #123", "Resolves #12"), issueStates: { 12: "open" } }));
  assert.equal(check(r, "linked-issue").status, "pass");
});

test("linked issue already closed fails when requireOpenIssue is on", () => {
  const r = evaluatePR(base({ issueStates: { 123: "closed" } }));
  assert.equal(check(r, "linked-issue").status, "fail");
  const off = evaluatePR(base({ issueStates: { 123: "closed" } }), { ...DEFAULT_CONFIG, requireOpenIssue: false });
  assert.equal(check(off, "linked-issue").status, "pass");
});

test("test-plan section with only template placeholder fails", () => {
  const body = goodBody().replace("Ran `npm test` locally — all 48 tests pass, and I verified the fix in the browser.", "<!-- Describe how you tested -->");
  const r = evaluatePR(base({ body }));
  assert.equal(check(r, "test-proof").status, "fail");
  assert.match(check(r, "test-proof").message, /no real proof/);
});

test("ticked checkboxes with an empty test section fail", () => {
  const body = goodBody().replace("Ran `npm test` locally — all 48 tests pass, and I verified the fix in the browser.", "- [x] tested\n- [x] works");
  const r = evaluatePR(base({ body }));
  assert.equal(check(r, "test-proof").status, "fail");
});

test("pasted command output block is valid proof (trap: must not hard-fail)", () => {
  const body = goodBody().replace("Ran `npm test` locally — all 48 tests pass, and I verified the fix in the browser.", "```\n$ npm test\n48 passing (1.2s)\n```");
  const r = evaluatePR(base({ body }));
  assert.equal(check(r, "test-proof").status, "pass");
});

test("N/A with a reason counts; bare N/A does not", () => {
  const withReason = evaluatePR(base({ body: goodBody().replace(/Ran.*browser\./, "N/A: config-only change, no behaviour affected") }));
  assert.equal(check(withReason, "test-proof").status, "pass");
  const bare = evaluatePR(base({ body: goodBody().replace(/Ran.*browser\./, "N/A") }));
  assert.equal(check(bare, "test-proof").status, "fail");
});

test("missing test section fails and names the heading to add", () => {
  const body = goodBody().replace(/## Test plan[\s\S]*?(?=## Checklist)/, "");
  const r = evaluatePR(base({ body }));
  assert.equal(check(r, "test-proof").status, "fail");
  assert.match(check(r, "test-proof").message, /Test plan/);
});

test("docs-only PR passes test-proof via a named exemption", () => {
  const body = goodBody().replace(/## Test plan[\s\S]*?(?=## Checklist)/, "");
  const r = evaluatePR(base({ body, files: [{ path: "docs/guide.md", additions: 10, deletions: 2 }, { path: "README.md", additions: 3, deletions: 1 }] }));
  const c = check(r, "test-proof");
  assert.equal(c.status, "pass");
  assert.equal(c.exempt, true);
  assert.ok(r.exemptions.some((e) => /Docs-only/.test(e)));
});

test("bot author passes test-proof via a named exemption", () => {
  const body = goodBody().replace(/## Test plan[\s\S]*?(?=## Checklist)/, "");
  const r = evaluatePR(base({ body, authorType: "bot", author: "dependabot[bot]" }));
  assert.equal(check(r, "test-proof").status, "pass");
  assert.ok(r.exemptions.some((e) => /Bot author/.test(e)));
});

test("skip label waives linked-issue and test-proof, visibly", () => {
  const r = evaluatePR(base({ body: "Tiny typo fix, no issue exists for this.", labels: ["no-issue"] }));
  assert.equal(check(r, "linked-issue").status, "pass");
  assert.equal(check(r, "linked-issue").exempt, true);
  assert.equal(check(r, "test-proof").exempt, true);
  assert.ok(r.exemptions.length >= 2);
});

test("unticked checklist item fails and names it", () => {
  const r = evaluatePR(base({ body: goodBody("- [ ] I updated the changelog\n") }));
  const c = check(r, "checklist");
  assert.equal(c.status, "fail");
  assert.match(c.message, /changelog/);
});

test("checklist item struck through with a reason passes (trap)", () => {
  const r = evaluatePR(base({ body: goodBody("- [ ] ~~I updated the changelog~~ no user-facing change\n") }));
  assert.equal(check(r, "checklist").status, "pass");
});

test("no checklist at all is advisory, never a hard fail", () => {
  const body = goodBody().replace(/## Checklist[\s\S]*$/, "");
  const r = evaluatePR(base({ body }));
  assert.equal(check(r, "checklist").status, "warn");
  assert.equal(r.verdict, "pass");
});

test("WIP title on a ready PR fails; on a draft it only warns", () => {
  const ready = evaluatePR(base({ title: "WIP: fix the login redirect loop" }));
  assert.equal(check(ready, "title").status, "fail");
  const draft = evaluatePR(base({ title: "WIP: fix the login redirect loop", isDraft: true }));
  assert.equal(check(draft, "title").status, "warn");
});

test("GitHub default titles and too-short titles fail", () => {
  assert.equal(check(evaluatePR(base({ title: "Update README.md" })), "title").status, "fail");
  assert.equal(check(evaluatePR(base({ title: "fix" })), "title").status, "fail");
});

test("size over threshold warns but never blocks", () => {
  const r = evaluatePR(base({ files: [{ path: "src/big.js", additions: 2000, deletions: 500 }] }));
  assert.equal(check(r, "size").status, "warn");
  assert.equal(r.verdict, "pass");
});

test("disabled checks are not evaluated", () => {
  const r = evaluatePR(base({ body: "nothing here" }), { ...DEFAULT_CONFIG, requireLinkedIssue: false, requireTestProof: false, requireChecklist: false, requireTitleSanity: false, sizeThreshold: 0 });
  assert.equal(r.checks.length, 0);
  assert.equal(r.verdict, "pass");
});

test("findClosingReferences ignores fences but keeps real refs", () => {
  const refs = findClosingReferences("Fixes #7\n\n```\nCloses #8\n```\n\nResolves other/repo#9");
  assert.deepEqual(refs.map((r) => r.number), [7, 9]);
});

// ---------- generated pack ----------

test("generated workflow is safe: no checkout, least privilege, pinned SHA", () => {
  const { workflow } = generatePack(DEFAULT_CONFIG);
  assert.match(workflow, /pull_request_target/);
  assert.match(workflow, /types: \[opened, edited, reopened, synchronize, labeled, unlabeled, ready_for_review\]/);
  assert.doesNotMatch(workflow, /uses: actions\/checkout/);
  assert.doesNotMatch(workflow, /^\s+contents: write/m);
  assert.match(workflow, /pull-requests: write/);
  assert.match(workflow, /issues: read/);
  assert.match(workflow, new RegExp("actions/github-script@" + GITHUB_SCRIPT_SHA + " # v7"));
  assert.match(workflow, /pwn request/);
  assert.match(workflow, /closingIssuesReferences/);
  assert.match(workflow, /<!-- pr-gatekeeper -->/);
  assert.match(workflow, /Fail open/);
});

test("generated workflow embeds the same config the simulator used", () => {
  const cfg = { ...DEFAULT_CONFIG, skipLabel: "skip-gate", sizeThreshold: 300 };
  const { workflow, template, setupNote } = generatePack(cfg);
  assert.match(workflow, /"skipLabel": "skip-gate"/);
  assert.match(workflow, /"sizeThreshold": 300/);
  assert.match(template, /"skip-gate" label/);
  assert.match(setupNote, /`skip-gate`/);
});

test("template asks for everything the gate enforces", () => {
  const { template } = generatePack(DEFAULT_CONFIG);
  assert.match(template, /Fixes #/);
  assert.match(template, /## Test plan/);
  for (const item of DEFAULT_CONFIG.checklistItems) {
    assert.ok(template.includes("- [ ] " + item), "template missing checklist item: " + item);
  }
});

test("turning a check off removes it from template, workflow config, and simulator together", () => {
  const cfg = { ...DEFAULT_CONFIG, requireTestProof: false };
  const { template, workflow } = generatePack(cfg);
  assert.doesNotMatch(template, /## Test plan/);
  assert.match(workflow, /"requireTestProof": false/);
  const r = evaluatePR(base({ body: "Fixes #1\n\n- [x] done thing here" }), cfg);
  assert.equal(check(r, "test-proof"), undefined);
});
