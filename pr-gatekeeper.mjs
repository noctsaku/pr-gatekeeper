#!/usr/bin/env node
// PR Gatekeeper — one config generates the PR template, the gate workflow,
// and the local simulator verdict, so what authors are asked for and what is
// enforced can never drift apart.
//
// CLI:
//   node pr-gatekeeper.mjs check --title "..." --body-file pr.md \
//        [--labels "bug,no-issue"] [--files "src/a.js,README.md"] \
//        [--author-type human|bot] [--pr-number 42] [--draft] [--json]
//   node pr-gatekeeper.mjs generate [--out <dir>]   (writes .github/ files)
//   node pr-gatekeeper.mjs demo                     (runs the built-in sample)
//
// 100% local. Zero dependencies. No token is ever asked for or used: the
// simulator judges only the text you paste, exactly like the generated
// workflow judges API metadata (the workflow additionally resolves linked
// issues through GitHub's GraphQL API).

// === PR GATEKEEPER CORE START ===

const GITHUB_SCRIPT_SHA = "f28e40c7f34bde8b3046d885e986cb6290c5673b"; // actions/github-script v7, resolved 2026-12-20 via: gh api repos/actions/github-script/commits/v7 --jq .sha

const DEFAULT_CONFIG = {
  requireLinkedIssue: true,
  requireTestProof: true,
  requireChecklist: true,
  requireTitleSanity: true,
  requireOpenIssue: true,
  botExemptFromTestProof: true,
  docsOnlyExemptFromTestProof: true,
  skipLabel: "no-issue",
  testProofHeadings: ["Test plan", "Testing", "How to test", "Verification", "Test report"],
  sizeThreshold: 800, // additions+deletions; advisory only. 0 disables.
  checklistItems: [
    "I linked the issue this PR closes (or explained why there is none)",
    "I described how I tested this change",
    "My change does not include secrets, tokens, or keystores",
  ],
};

const CLOSING_KEYWORDS = ["close", "closes", "closed", "fix", "fixes", "fixed", "resolve", "resolves", "resolved"];

// ---------- markdown-subset helpers ----------

// Remove fenced code blocks (``` or ~~~), returning the remaining text.
// Fence contents are returned separately because a pasted command-output
// block inside a test-plan section IS valid proof of testing.
function splitFences(text) {
  const lines = String(text || "").split(/\r?\n/);
  const outside = [];
  const fences = []; // { startLine, content }
  let inFence = false;
  let fenceMarker = "";
  let current = null;
  lines.forEach((line, i) => {
    const m = line.match(/^\s*(```+|~~~+)/);
    if (m) {
      if (!inFence) {
        inFence = true;
        fenceMarker = m[1][0];
        current = { startLine: i, content: [] };
        outside.push("");
      } else if (m[1][0] === fenceMarker) {
        inFence = false;
        fences.push({ startLine: current.startLine, content: current.content.join("\n") });
        current = null;
        outside.push("");
      } else if (current) {
        current.content.push(line);
        outside.push("");
      }
      return;
    }
    if (inFence) {
      current.content.push(line);
      outside.push("");
    } else {
      outside.push(line);
    }
  });
  if (inFence && current) fences.push({ startLine: current.startLine, content: current.content.join("\n") });
  return { outside: outside.join("\n"), fences };
}

function stripHtmlComments(text) {
  return String(text || "").replace(/<!--[\s\S]*?-->/g, "");
}

function stripBlockquotes(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((l) => !/^\s*>/.test(l))
    .join("\n");
}

function stripInlineCode(text) {
  return String(text || "").replace(/`[^`\n]*`/g, " ");
}

// Text that counts for closing keywords: no fences, no quotes, no comments,
// no inline code (a keyword quoted from the template must not pass the gate).
function keywordSearchText(body) {
  const { outside } = splitFences(body);
  return stripInlineCode(stripBlockquotes(stripHtmlComments(outside)));
}

function findClosingReferences(body) {
  const text = keywordSearchText(body);
  const refs = [];
  const re = new RegExp(
    "\\b(" + CLOSING_KEYWORDS.join("|") + ")\\s*:?\\s+(?:([\\w.-]+)\\/([\\w.-]+))?#(\\d+)\\b",
    "gi"
  );
  let m;
  while ((m = re.exec(text)) !== null) {
    refs.push({
      keyword: m[1],
      owner: m[2] || null,
      repo: m[3] || null,
      number: parseInt(m[4], 10),
      raw: m[0],
    });
  }
  return refs;
}

// ---------- sections ----------

function findSection(body, headings) {
  const lines = String(body || "").split(/\r?\n/);
  const wanted = headings.map((h) => h.toLowerCase());
  let start = -1;
  let startLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const hm = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    const bm = line.match(/^\s*\*\*(.+?)\*\*:?\s*$/);
    const title = hm ? hm[2] : bm ? bm[1] : null;
    if (title && wanted.includes(title.trim().toLowerCase().replace(/:$/, ""))) {
      start = i;
      startLevel = hm ? hm[1].length : 2;
      break;
    }
  }
  if (start === -1) return null;
  const content = [];
  for (let i = start + 1; i < lines.length; i++) {
    const hm = lines[i].match(/^(#{1,6})\s+/);
    if (hm && hm[1].length <= startLevel) break;
    content.push(lines[i]);
  }
  return { heading: lines[start].trim(), text: content.join("\n"), startLine: start };
}

const PLACEHOLDER_PATTERNS = [
  /describe how you tested/i,
  /how (did|do) you test/i,
  /replace (this|with)/i,
  /^\s*(todo|tbd|xxx+|n\/a\s*$)/i,
  /e\.g\./i,
  /^\s*[-*]\s*$/,
  /^\s*[-*]\s*\[[ xX]\]\s*$/,
  /^\s*\[[ xX]\]\s*$/,
  /^\s*\(.*\)\s*$/,
];

function meaningfulTestLines(sectionText) {
  const noComments = stripHtmlComments(sectionText);
  const { outside, fences } = splitFences(noComments);
  const lines = outside.split(/\r?\n/);
  const real = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // A ticked checkbox with words after it can be real proof; bare boxes cannot.
    const withoutBox = line.replace(/^[-*]\s*\[[ xX]\]\s*/, "").trim();
    if (!withoutBox) continue;
    if (PLACEHOLDER_PATTERNS.some((p) => p.test(line))) continue;
    // "N/A: docs only, no behaviour change" counts when a reason follows.
    const na = withoutBox.match(/^n\/a\b[:\-—]?\s*(.*)$/i);
    if (na) {
      if (na[1].trim().length >= 8) real.push(withoutBox);
      continue;
    }
    if (/^(tested|works|done|ok|passed|yes)\.?$/i.test(withoutBox)) continue;
    if (withoutBox.length >= 12) real.push(withoutBox);
  }
  // A pasted command / output block inside the section is real proof.
  const fenceProof = fences.some((f) => f.content.trim().length >= 10);
  return { lines: real, fenceProof };
}

// ---------- checklist ----------

function parseChecklist(body) {
  const { outside } = splitFences(body);
  const text = stripHtmlComments(outside);
  const items = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]\s*\[([ xX])\]\s*(.*)$/);
    if (!m) continue;
    const ticked = m[1].toLowerCase() === "x";
    const rawText = m[2].trim();
    // Struck through with a reason: ~~item~~ because ... counts as handled.
    const struck = rawText.match(/^~~(.+?)~~\s*(.*)$/);
    const struckWithReason = Boolean(struck && struck[2].trim().length >= 3);
    items.push({
      text: struck ? struck[1].trim() : rawText,
      ticked,
      struckWithReason,
      satisfied: ticked || struckWithReason,
    });
  }
  return items;
}

// ---------- file classification ----------

const DOCS_RE = /(^|\/)(docs?\/|.*\.(md|mdx|txt|rst|adoc)$|LICENSE|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT)/i;

function isDocsOnly(files) {
  if (!files || files.length === 0) return false;
  return files.every((f) => DOCS_RE.test(typeof f === "string" ? f : f.path || ""));
}

function totalSize(files) {
  if (!files) return 0;
  return files.reduce((sum, f) => {
    if (typeof f === "string") return sum;
    return sum + (Number(f.additions) || 0) + (Number(f.deletions) || 0);
  }, 0);
}

// ---------- the gate ----------

function evaluatePR(pr, config) {
  const cfg = Object.assign({}, DEFAULT_CONFIG, config || {});
  const labels = (pr.labels || []).map((l) => String(l).trim().toLowerCase());
  const hasSkipLabel = labels.includes(String(cfg.skipLabel).toLowerCase());
  const isBot = pr.authorType === "bot" || /\[bot\]$/i.test(pr.author || "");
  const docsOnly = isDocsOnly(pr.files);
  const checks = [];
  const exemptions = [];

  // 1) Linked issue
  if (cfg.requireLinkedIssue) {
    if (hasSkipLabel) {
      exemptions.push(`Skip label "${cfg.skipLabel}" is present, so the linked-issue check is waived.`);
      checks.push({ id: "linked-issue", name: "Linked issue", status: "pass", exempt: true, message: `Waived by the "${cfg.skipLabel}" label. Remove the label if an issue should be linked.` });
    } else {
      const refs = findClosingReferences(pr.body).filter(
        (r) => !(r.owner === null && pr.prNumber != null && r.number === Number(pr.prNumber))
      );
      if (refs.length === 0) {
        checks.push({ id: "linked-issue", name: "Linked issue", status: "fail", message: "No closing keyword found in the description. Add `Fixes #<issue>` (or Closes/Resolves) to the PR description — sidebar links and comments do not count, and keywords inside code blocks are ignored." });
      } else if (cfg.requireOpenIssue && pr.issueStates) {
        const open = refs.filter((r) => pr.issueStates[r.number] === "open");
        const known = refs.filter((r) => pr.issueStates[r.number] != null);
        if (open.length > 0) {
          checks.push({ id: "linked-issue", name: "Linked issue", status: "pass", message: `Linked open issue: ${open.map((r) => "#" + r.number).join(", ")}.` });
        } else if (known.length > 0) {
          checks.push({ id: "linked-issue", name: "Linked issue", status: "fail", message: `The linked issue (${known.map((r) => "#" + r.number).join(", ")}) is already closed. Link the open issue this PR actually fixes, or apply the "${cfg.skipLabel}" label.` });
        } else {
          checks.push({ id: "linked-issue", name: "Linked issue", status: "warn", message: `Closing keyword found (${refs.map((r) => r.raw).join(", ")}); the workflow will confirm the issue exists and is open via the GitHub API.` });
        }
      } else {
        checks.push({ id: "linked-issue", name: "Linked issue", status: "pass", message: `Closing keyword found: ${refs.map((r) => r.raw).join(", ")}. The workflow confirms the issue is open via the GitHub API.` });
      }
    }
  }

  // 2) Proof of testing
  if (cfg.requireTestProof) {
    if (hasSkipLabel) {
      exemptions.push(`Skip label "${cfg.skipLabel}" is present, so proof of testing is waived.`);
      checks.push({ id: "test-proof", name: "Proof of testing", status: "pass", exempt: true, message: `Waived by the "${cfg.skipLabel}" label.` });
    } else if (isBot && cfg.botExemptFromTestProof) {
      exemptions.push("Bot author (e.g. Dependabot/Renovate), so proof of testing is waived.");
      checks.push({ id: "test-proof", name: "Proof of testing", status: "pass", exempt: true, message: "Waived for bot authors — CI results are the proof for dependency bumps." });
    } else if (docsOnly && cfg.docsOnlyExemptFromTestProof) {
      exemptions.push("Docs-only change, so proof of testing is waived.");
      checks.push({ id: "test-proof", name: "Proof of testing", status: "pass", exempt: true, message: "Waived: every changed file is documentation." });
    } else {
      const section = findSection(pr.body, cfg.testProofHeadings);
      if (!section) {
        checks.push({ id: "test-proof", name: "Proof of testing", status: "fail", message: `No test section found. Add a "## ${cfg.testProofHeadings[0]}" section describing what you ran and what you saw (a pasted command + output works).` });
      } else {
        const { lines, fenceProof } = meaningfulTestLines(section.text);
        if (lines.length > 0 || fenceProof) {
          checks.push({ id: "test-proof", name: "Proof of testing", status: "pass", message: fenceProof && lines.length === 0 ? "Test section contains a pasted command/output block." : `Test section has real content: "${lines[0].slice(0, 80)}${lines[0].length > 80 ? "…" : ""}"` });
        } else {
          checks.push({ id: "test-proof", name: "Proof of testing", status: "fail", message: `The "${section.heading.replace(/^#+\s*/, "")}" section exists but holds no real proof yet (empty, placeholder text, or ticked boxes with nothing written). Write the command you ran and its result, or "N/A: <reason>".` });
        }
      }
    }
  }

  // 3) Checklist
  if (cfg.requireChecklist) {
    const items = parseChecklist(pr.body);
    if (items.length === 0) {
      checks.push({ id: "checklist", name: "Checklist", status: "warn", message: "No checklist found in the description. The generated PR template includes one — starting from the template keeps this check meaningful." });
    } else {
      const open = items.filter((i) => !i.satisfied);
      if (open.length === 0) {
        checks.push({ id: "checklist", name: "Checklist", status: "pass", message: `All ${items.length} checklist item(s) ticked or struck through with a reason.` });
      } else {
        checks.push({ id: "checklist", name: "Checklist", status: "fail", message: `Unticked checklist item(s): ${open.map((i) => `"${i.text}"`).join("; ")}. Tick each one, or strike it through with a reason like ~~item~~ not applicable because …` });
      }
    }
  }

  // 4) Title sanity
  if (cfg.requireTitleSanity) {
    const title = String(pr.title || "").trim();
    const defaultTitle = /^(update|create|delete|rename)\s+\S+\.\w+$/i.test(title) || /^(add files via upload|initial commit|create \S+)$/i.test(title);
    const wip = /\bwip\b|\[draft\]|do not merge|dnm\b/i.test(title);
    if (!title || title.length < 10) {
      checks.push({ id: "title", name: "Title", status: "fail", message: "The title is too short to review against. Say what changed and why, e.g. \"Fix login redirect loop on expired sessions\"." });
    } else if (defaultTitle) {
      checks.push({ id: "title", name: "Title", status: "fail", message: `"${title}" is GitHub's default title. Replace it with what this PR actually does.` });
    } else if (wip && !pr.isDraft) {
      checks.push({ id: "title", name: "Title", status: "fail", message: "The title still carries a WIP/DNM marker but the PR is marked ready for review. Remove the marker, or convert the PR back to draft." });
    } else if (wip && pr.isDraft) {
      checks.push({ id: "title", name: "Title", status: "warn", message: "WIP marker on a draft PR — fine for now; the gate will require removing it before review." });
    } else {
      checks.push({ id: "title", name: "Title", status: "pass", message: "Title describes the change." });
    }
  }

  // 5) Size (advisory only, never a hard fail)
  if (cfg.sizeThreshold > 0) {
    const size = totalSize(pr.files);
    if (size > cfg.sizeThreshold) {
      checks.push({ id: "size", name: "Size (advisory)", status: "warn", message: `This PR changes ${size} lines (threshold ${cfg.sizeThreshold}). Advisory only — consider splitting it so review stays sharp. This never blocks merging.` });
    } else if (size > 0) {
      checks.push({ id: "size", name: "Size (advisory)", status: "pass", message: `${size} changed lines, within the ${cfg.sizeThreshold}-line advisory threshold.` });
    }
  }

  const failed = checks.filter((c) => c.status === "fail");
  return {
    verdict: failed.length === 0 ? "pass" : "fail",
    checks,
    exemptions,
    failedCount: failed.length,
  };
}

// ---------- generators (same config → workflow + template + setup note) ----------

function gateScript(cfg) {
  const embedded = JSON.stringify({
    requireLinkedIssue: cfg.requireLinkedIssue,
    requireTestProof: cfg.requireTestProof,
    requireChecklist: cfg.requireChecklist,
    requireTitleSanity: cfg.requireTitleSanity,
    requireOpenIssue: cfg.requireOpenIssue,
    botExemptFromTestProof: cfg.botExemptFromTestProof,
    docsOnlyExemptFromTestProof: cfg.docsOnlyExemptFromTestProof,
    skipLabel: cfg.skipLabel,
    testProofHeadings: cfg.testProofHeadings,
    sizeThreshold: cfg.sizeThreshold,
  }, null, 2);
  return [
    "const CFG = " + embedded + ";",
    "const MARKER = '<!-- pr-gatekeeper -->';",
    "const pr = context.payload.pull_request;",
    "const body = pr.body || '';",
    "const labels = (pr.labels || []).map(l => l.name.toLowerCase());",
    "const hasSkip = labels.includes(CFG.skipLabel.toLowerCase());",
    "const isBot = pr.user.type === 'Bot' || /\\[bot\\]$/.test(pr.user.login);",
    "const failures = [];",
    "const notes = [];",
    "",
    "// Files (names only) for the docs-only exemption + size advisory.",
    "let files = [];",
    "try {",
    "  files = await github.paginate(github.rest.pulls.listFiles, { owner: context.repo.owner, repo: context.repo.repo, pull_number: pr.number, per_page: 100 });",
    "} catch (e) { notes.push('Could not list changed files (' + e.message + '); size/docs checks skipped.'); }",
    "const docsOnly = files.length > 0 && files.every(f => /(^|\\/)(docs?\\/|.*\\.(md|mdx|txt|rst|adoc)$|LICENSE|CHANGELOG)/i.test(f.filename));",
    "",
    "// 1) Linked issue — resolved through the API, never a body regex alone.",
    "//    closingIssuesReferences only counts closing keywords in the description,",
    "//    so code-fence examples and sidebar links cannot fake a pass.",
    "if (CFG.requireLinkedIssue && !hasSkip) {",
    "  try {",
    "    const q = `query($o:String!,$r:String!,$n:Int!){ repository(owner:$o,name:$r){ pullRequest(number:$n){ closingIssuesReferences(first:10){ nodes{ number state } } } } }`;",
    "    const res = await github.graphql(q, { o: context.repo.owner, r: context.repo.repo, n: pr.number });",
    "    const nodes = res.repository.pullRequest.closingIssuesReferences.nodes;",
    "    if (nodes.length === 0) failures.push('No linked issue. Add `Fixes #<issue>` to the PR **description** — sidebar links and comments do not count.');",
    "    else if (CFG.requireOpenIssue && !nodes.some(i => i.state === 'OPEN')) failures.push('The linked issue is already closed. Link the open issue this PR fixes, or apply the `' + CFG.skipLabel + '` label.');",
    "  } catch (e) {",
    "    // Fail open: a GitHub API outage must not block every merge.",
    "    notes.push('Linked-issue lookup failed (' + e.message + '); passing this check for now — re-run when the API recovers.');",
    "  }",
    "}",
    "",
    "// 2) Proof of testing — the section must contain real content.",
    "if (CFG.requireTestProof && !hasSkip && !(isBot && CFG.botExemptFromTestProof) && !(docsOnly && CFG.docsOnlyExemptFromTestProof)) {",
    "  const lines = body.split(/\\r?\\n/);",
    "  const wanted = CFG.testProofHeadings.map(h => h.toLowerCase());",
    "  let start = -1, level = 2;",
    "  for (let i = 0; i < lines.length; i++) { const m = lines[i].match(/^(#{1,6})\\s+(.+?)\\s*#*\\s*$/); if (m && wanted.includes(m[2].trim().toLowerCase())) { start = i; level = m[1].length; break; } }",
    "  if (start === -1) failures.push('No test section. Add a `## ' + CFG.testProofHeadings[0] + '` section saying what you ran and what you saw.');",
    "  else {",
    "    const section = [];",
    "    for (let i = start + 1; i < lines.length; i++) { const m = lines[i].match(/^(#{1,6})\\s+/); if (m && m[1].length <= level) break; section.push(lines[i]); }",
    "    const text = section.join('\\n').replace(/<!--[\\s\\S]*?-->/g, '');",
    "    const hasFence = /```[\\s\\S]{10,}?```/.test(text);",
    "    const real = text.split(/\\r?\\n/).map(l => l.trim().replace(/^[-*]\\s*\\[[ xX]\\]\\s*/, '')).filter(l => l.length >= 12 && !/^(tested|works|done|ok|passed|yes)\\.?$/i.test(l) && !/describe how you tested|replace (this|with)/i.test(l));",
    "    if (!hasFence && real.length === 0) failures.push('The test section exists but holds no real proof yet. Write the command you ran and its result, or `N/A: <reason>`.');",
    "  }",
    "}",
    "",
    "// 3) Checklist completeness.",
    "if (CFG.requireChecklist) {",
    "  const items = [...body.replace(/```[\\s\\S]*?```/g, '').matchAll(/^\\s*[-*]\\s*\\[([ xX])\\]\\s*(.*)$/gm)];",
    "  const open = items.filter(m => m[1].toLowerCase() !== 'x' && !/^~~.+~~\\s*\\S/.test(m[2].trim()));",
    "  if (open.length) failures.push('Unticked checklist item(s): ' + open.map(m => '\"' + m[2].trim() + '\"').join('; ') + '. Tick each, or strike through with a reason.');",
    "}",
    "",
    "// 4) Title sanity.",
    "if (CFG.requireTitleSanity) {",
    "  const t = (pr.title || '').trim();",
    "  if (t.length < 10) failures.push('The title is too short to review against. Say what changed and why.');",
    "  else if (/^(update|create|delete|rename)\\s+\\S+\\.\\w+$/i.test(t)) failures.push('\"' + t + '\" is GitHub default title text. Replace it with what this PR does.');",
    "  else if (/\\bwip\\b|do not merge/i.test(t) && !pr.draft) failures.push('Title still says WIP but the PR is ready for review. Remove the marker or convert back to draft.');",
    "}",
    "",
    "// 5) Size advisory (never blocks).",
    "if (CFG.sizeThreshold > 0) {",
    "  const size = files.reduce((s, f) => s + f.additions + f.deletions, 0);",
    "  if (size > CFG.sizeThreshold) notes.push('Advisory: ' + size + ' changed lines (threshold ' + CFG.sizeThreshold + '). Consider splitting — this never blocks merging.');",
    "}",
    "",
    "// One deduped comment, updated in place — never a fresh comment per push.",
    "const ok = failures.length === 0;",
    "const commentBody = MARKER + '\\n## PR Gatekeeper: ' + (ok ? '✅ ready for review' : '🚧 not ready yet') + '\\n\\n' +",
    "  (ok ? 'All enabled gates pass.' : failures.map(f => '- ❌ ' + f).join('\\n')) +",
    "  (notes.length ? '\\n\\n' + notes.map(n => '- ℹ️ ' + n).join('\\n') : '') +",
    "  '\\n\\n_Fix the items above and this comment updates itself. Exemptions: `' + CFG.skipLabel + '` label, bot authors, docs-only changes._';",
    "try {",
    "  const comments = await github.paginate(github.rest.issues.listComments, { owner: context.repo.owner, repo: context.repo.repo, issue_number: pr.number });",
    "  const mine = comments.find(c => c.body && c.body.includes(MARKER));",
    "  if (mine) await github.rest.issues.updateComment({ owner: context.repo.owner, repo: context.repo.repo, comment_id: mine.id, body: commentBody });",
    "  else await github.rest.issues.createComment({ owner: context.repo.owner, repo: context.repo.repo, issue_number: pr.number, body: commentBody });",
    "} catch (e) { core.warning('Could not post the gate comment: ' + e.message); }",
    "",
    "if (!ok) core.setFailed('PR Gatekeeper: ' + failures.length + ' gate(s) not met yet — see the PR comment.');",
  ].join("\n");
}

function generateWorkflow(config) {
  const cfg = Object.assign({}, DEFAULT_CONFIG, config || {});
  const script = gateScript(cfg).split("\n").map((l) => (l ? "            " + l : "")).join("\n");
  return [
    "# PR Gatekeeper — generated by https://github.com/noctsaku/pr-gatekeeper",
    "# Regenerate from the tool instead of editing by hand, so this gate and",
    "# .github/pull_request_template.md always ask for the same things.",
    "#",
    "# SECURITY (read before changing): this workflow uses pull_request_target",
    "# ONLY so it can comment on fork PRs. It must NEVER check out PR-head code",
    "# and must never request contents: write — checking out untrusted fork code",
    "# in a pull_request_target job is the classic \"pwn request\" and hands the",
    "# fork author this repo's token. The gate reads API metadata only.",
    "#",
    "# Fail-open choice: if the linked-issue API lookup errors (GitHub outage),",
    "# the gate warns and passes that one check instead of blocking every merge.",
    "",
    "name: PR Gatekeeper",
    "",
    "on:",
    "  pull_request_target:",
    "    types: [opened, edited, reopened, synchronize, labeled, unlabeled, ready_for_review]",
    "",
    "# Least privilege: no top-level grants; the one job gets only what it uses.",
    "permissions: {}",
    "",
    "jobs:",
    "  gatekeeper:",
    "    name: PR Gatekeeper",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 10",
    "    permissions:",
    "      pull-requests: write # post/update the single gate comment",
    "      issues: read # resolve linked issues",
    "    steps:",
    "      # No actions/checkout step on purpose (see the security note above).",
    "      - name: Run the gate",
    "        uses: actions/github-script@" + GITHUB_SCRIPT_SHA + " # v7",
    "        with:",
    "          script: |",
    script,
    "",
  ].join("\n");
}

function generateTemplate(config) {
  const cfg = Object.assign({}, DEFAULT_CONFIG, config || {});
  const parts = ["## What does this PR do?", "", "<!-- One or two sentences. Link the issue below with a closing keyword. -->", ""];
  if (cfg.requireLinkedIssue) {
    parts.push("Fixes #<!-- issue number -->", "");
    parts.push(`<!-- No issue for this change? Apply the "${cfg.skipLabel}" label and say why here. Sidebar links do not count — the keyword must be in this description. -->`, "");
  }
  if (cfg.requireTestProof) {
    parts.push("## " + cfg.testProofHeadings[0], "");
    parts.push("<!-- Describe how you tested: the command you ran and what you saw. A pasted output block counts. \"N/A: <reason>\" is fine for docs-only changes. Empty sections fail the gate. -->", "");
  }
  if (cfg.requireChecklist) {
    parts.push("## Checklist", "");
    for (const item of cfg.checklistItems) parts.push("- [ ] " + item);
    parts.push("", "<!-- Strike an item through with a reason if it truly does not apply: ~~item~~ reason. -->", "");
  }
  return parts.join("\n");
}

function generateSetupNote(config) {
  const cfg = Object.assign({}, DEFAULT_CONFIG, config || {});
  return [
    "# PR Gatekeeper — setup",
    "",
    "Generated together with `.github/workflows/pr-gatekeeper.yml` and",
    "`.github/pull_request_template.md` from one configuration, so the",
    "template always asks for exactly what the gate enforces.",
    "",
    "## 1. Commit the two files",
    "",
    "- `.github/workflows/pr-gatekeeper.yml`",
    "- `.github/pull_request_template.md`",
    "",
    "The workflow runs on `pull_request_target` only — committing it does",
    "not trigger any run on push.",
    "",
    "## 2. Create the skip label",
    "",
    `Repo → Issues → Labels → New label: name \`${cfg.skipLabel}\`, any colour.`,
    "Apply it to PRs that genuinely have no issue (typo fixes, dependency",
    "bumps). The gate names the exemption in its comment — never a silent pass.",
    "",
    "## 3. Trial week, then make it required",
    "",
    "Run the gate as advisory for about a week. When the messages feel fair,",
    "make it required: Repo → Settings → Branches → Branch protection rule",
    "for your main branch → \"Require status checks to pass\" → add",
    "**PR Gatekeeper**.",
    "",
    "## What the gate checks",
    "",
    cfg.requireLinkedIssue ? "- **Linked issue** — a closing keyword (`Fixes #123`) in the description, resolved via the GitHub API" + (cfg.requireOpenIssue ? ", and the issue must still be open." : ".") : "",
    cfg.requireTestProof ? `- **Proof of testing** — a "${cfg.testProofHeadings[0]}" section with real content (command + result, output block, or \`N/A: <reason>\`). Bot authors and docs-only PRs are exempt, visibly.` : "",
    cfg.requireChecklist ? "- **Checklist** — every template checkbox ticked, or struck through with a reason." : "",
    cfg.requireTitleSanity ? "- **Title** — not GitHub's default text, no WIP marker on a ready PR, long enough to review against." : "",
    cfg.sizeThreshold > 0 ? `- **Size** — advisory only above ${cfg.sizeThreshold} changed lines; never blocks.` : "",
    "",
    "## Safety notes",
    "",
    "- The workflow never checks out PR code and requests only",
    "  `pull-requests: write` + `issues: read`. Keep it that way — see the",
    "  pwn-request warning at the top of the workflow file.",
    "- If GitHub's API is down, the linked-issue check warns and passes",
    "  (fail-open) instead of blocking every merge.",
    "- One comment per PR, updated in place. No comment spam on new pushes.",
    "",
    "To change any gate, regenerate all three files with PR Gatekeeper",
    "(https://github.com/noctsaku/pr-gatekeeper) instead of editing one file.",
    "",
  ].filter((l) => l !== "").join("\n") + "\n";
}

function generatePack(config) {
  return {
    workflow: generateWorkflow(config),
    template: generateTemplate(config),
    setupNote: generateSetupNote(config),
  };
}

// Built-in sample PRs for the demo + CLI.
const SAMPLES = {
  clean: {
    title: "Fix login redirect loop on expired sessions",
    body: "## What does this PR do?\n\nStops the redirect loop when a session expires mid-checkout.\n\nFixes #123\n\n## Test plan\n\nRan `npm test` — 48/48 pass. Manually expired a session cookie and confirmed a single redirect to /login with the return URL preserved.\n\n## Checklist\n\n- [x] I linked the issue this PR closes\n- [x] I described how I tested this change\n- [x] My change does not include secrets, tokens, or keystores\n",
    labels: [], authorType: "human", prNumber: 124, isDraft: false,
    files: [{ path: "src/auth/session.js", additions: 34, deletions: 12 }],
    issueStates: { 123: "open" },
  },
  messy: {
    title: "Update README.md",
    body: "Some changes.\n\n```\nFixes #55\n```\n\n## Test plan\n\n<!-- Describe how you tested -->\n\n- [x] tested\n\n## Checklist\n\n- [ ] I linked the issue this PR closes\n- [x] I described how I tested this change\n",
    labels: [], authorType: "human", prNumber: 56, isDraft: false,
    files: [{ path: "src/payments.js", additions: 900, deletions: 400 }],
  },
};

// === PR GATEKEEPER CORE END ===

// ---------- CLI (Node only; the browser demo embeds the core above) ----------

const isMain = typeof process !== "undefined" && process.argv && process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href;

if (isMain) {
  const { readFileSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const args = process.argv.slice(2);
  const cmd = args[0] || "demo";
  const flag = (name, dflt) => {
    const i = args.indexOf("--" + name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
  };
  const has = (name) => args.includes("--" + name);

  if (cmd === "check") {
    const body = has("body-file") ? readFileSync(flag("body-file"), "utf8") : flag("body", "");
    const files = flag("files", "") ? flag("files", "").split(",").map((p) => ({ path: p.trim(), additions: 0, deletions: 0 })) : [];
    const pr = {
      title: flag("title", ""),
      body,
      labels: flag("labels", "") ? flag("labels", "").split(",").map((s) => s.trim()) : [],
      authorType: flag("author-type", "human"),
      prNumber: flag("pr-number", "") ? parseInt(flag("pr-number", ""), 10) : null,
      isDraft: has("draft"),
      files,
    };
    const result = evaluatePR(pr, DEFAULT_CONFIG);
    if (has("json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("PR Gatekeeper verdict: " + (result.verdict === "pass" ? "✅ PASS" : "🚧 FAIL (" + result.failedCount + " gate(s))"));
      for (const c of result.checks) {
        const icon = c.status === "pass" ? "✅" : c.status === "warn" ? "ℹ️ " : "❌";
        console.log(icon + " " + c.name + ": " + c.message);
      }
      for (const e of result.exemptions) console.log("   exemption: " + e);
    }
    process.exit(result.verdict === "pass" ? 0 : 1);
  } else if (cmd === "generate") {
    const out = flag("out", ".");
    const pack = generatePack(DEFAULT_CONFIG);
    mkdirSync(join(out, ".github", "workflows"), { recursive: true });
    writeFileSync(join(out, ".github", "workflows", "pr-gatekeeper.yml"), pack.workflow);
    writeFileSync(join(out, ".github", "pull_request_template.md"), pack.template);
    writeFileSync(join(out, "PR-GATEKEEPER.md"), pack.setupNote);
    console.log("Wrote .github/workflows/pr-gatekeeper.yml, .github/pull_request_template.md, PR-GATEKEEPER.md under " + out);
  } else if (cmd === "demo") {
    for (const [name, pr] of Object.entries(SAMPLES)) {
      const r = evaluatePR(pr, DEFAULT_CONFIG);
      console.log("\n=== sample: " + name + " → " + r.verdict.toUpperCase() + " ===");
      for (const c of r.checks) console.log((c.status === "pass" ? "✅" : c.status === "warn" ? "ℹ️ " : "❌") + " " + c.name + ": " + c.message);
    }
  } else {
    console.log("Usage: pr-gatekeeper.mjs [check|generate|demo] — see the header comment.");
    process.exit(2);
  }
}

export { DEFAULT_CONFIG, GITHUB_SCRIPT_SHA, SAMPLES, evaluatePR, findClosingReferences, parseChecklist, generatePack, generateWorkflow, generateTemplate, generateSetupNote };
