// Plain-code checks that need no model: handoff citations, Position A/B quotes, the evidence list,
// and the verdict's fields. Each returns data; the runner decides what to do with it.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const norm = (text) => String(text).replace(/\s+/g, " ").trim();
export const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
// Windows tools often start a file with a byte-order mark; it would hide the first heading.
const read = (file) => readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

// A path in a document may be absolute, relative to the judged repository, or relative to the
// judgement folder. Returns the first that exists, or null.
export function resolveFile(p, { repo, dir, cwd }) {
  const clean = p.trim().replace(/^`|`$/g, "");
  if (!clean) return null;
  if (path.isAbsolute(clean)) return isFile(clean) ? clean : null;
  for (const base of [repo, cwd, dir].filter(Boolean)) {
    const full = path.resolve(base, clean);
    if (isFile(full)) return full;
  }
  return null;
}

function resolveDir(p, { repo, dir, cwd }) {
  const clean = p.trim().replace(/^`|`$/g, "");
  if (!clean) return null;
  const isDir = (x) => {
    try {
      return statSync(x).isDirectory();
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(clean)) return isDir(clean) ? clean : null;
  return [repo, cwd, dir].filter(Boolean).map((b) => path.resolve(b, clean)).find(isDir) || null;
}

// "src/a.ts:12-30", "src/a.ts:L12", "src/a.ts#L12-L30" or a bare path. Windows drive letters keep
// their colon because only digits may follow the separator.
// Several ranges are allowed after a colon ("src/a.ts:5-6, 17-18"); start and end span all of them.
export function splitLines(ref) {
  const text = ref.trim();
  const hash = /^(.*?)#L(\d+)(?:-L?(\d+))?$/.exec(text);
  if (hash) return { file: hash[1], start: Number(hash[2]), end: Number(hash[3] || hash[2]), ranges: [[Number(hash[2]), Number(hash[3] || hash[2])]] };
  const m = /^(.*?):((?:L?\d+(?:\s*-\s*L?\d+)?)(?:\s*,\s*L?\d+(?:\s*-\s*L?\d+)?)*)$/.exec(text);
  if (!m) return { file: text, start: null, end: null, ranges: [] };
  const ranges = m[2].split(/\s*,\s*/).map((r) => {
    const [a, b] = r.replace(/L/g, "").split(/\s*-\s*/).map(Number);
    return [a, b || a];
  });
  return { file: m[1], start: Math.min(...ranges.map((r) => r[0])), end: Math.max(...ranges.map((r) => r[1])), ranges };
}

function lineCount(file) {
  const text = read(file);
  return text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
}

// ---- Handoff ---------------------------------------------------------------------------------

const FIELD = /^\s*[-*]\s*(source|found|ruled out|how|derived|steps|check)\s*:\s*(.*)$/i;

// Items are `### Title` headings with `- Source:`, `- Found:`, `- Ruled out:`, `- How:` lines.
// `- Check:` lines are written by the runner, never by a member.
export function parseHandoff(text) {
  const lines = String(text).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const head = [];
  const items = [];
  let cur = null;
  for (const line of lines) {
    if (/^###\s+/.test(line)) {
      cur = { title: line.replace(/^###\s+/, "").trim(), lines: [], sources: [], ruledOut: false, how: false, derived: false, steps: false, check: null };
      items.push(cur);
      continue;
    }
    if (!cur) {
      head.push(line);
      continue;
    }
    const f = FIELD.exec(line);
    if (f && f[1].toLowerCase() === "check") {
      cur.check = f[2].trim();
      continue;
    }
    cur.lines.push(line);
    if (!f) continue;
    const key = f[1].toLowerCase();
    if (key === "source") cur.sources.push(...f[2].split(/\s*;\s*/).map((s) => s.trim()).filter(Boolean));
    if (key === "ruled out" && f[2].trim()) cur.ruledOut = true;
    if (key === "how" && f[2].trim()) cur.how = true;
    if (key === "derived" && f[2].trim()) cur.derived = true;
    // Steps may start on the next lines ("- Steps:" then "  1. ..."), so the field alone counts.
    if (key === "steps") cur.steps = true;
  }
  for (const item of items) {
    while (item.lines.length && !item.lines[item.lines.length - 1].trim()) item.lines.pop();
    item.key = norm([item.title, ...item.lines].join("\n"));
  }
  return { head: head.join("\n").trimEnd(), items };
}

export function renderHandoff({ head, items }) {
  const parts = [head || "# Handoff"];
  for (const item of items) {
    parts.push([`### ${item.title}`, ...item.lines, ...(item.check ? [`- Check: ${item.check}`] : [])].join("\n"));
  }
  return parts.join("\n\n") + "\n";
}

// The free check: every item cites something real, and "ruled out" says how.
// In research mode (ctx.research) two more rules hold: a web page counts only with its saved copy
// cited beside it, and an experiment output must be one the runner recorded, unchanged since.
export function checkCitations(item, ctx) {
  if (!item.sources.length) return "no source cited";
  if (item.ruledOut && !item.how) return 'says "ruled out" without a "How:" line';
  // A Derived note is the members' own reasoning: its sources are the premises, and the steps
  // that connect them must be written out so a checker can follow each one.
  if (item.derived && !item.steps) return 'says "Derived" without a "Steps:" line giving the reasoning';
  let url = false;
  let saved = false;
  for (const raw of item.sources) {
    // A note in parentheses after the path ("src/ (searched for push)") is not part of it.
    const src = raw.replace(/^`|`$/g, "").replace(/\s*\([^()]*\)\s*$/, "").replace(/^`|`$/g, "");
    if (/^https?:\/\//i.test(src)) {
      url = true;
      if (ctx.research) {
        const weak = notCredible(src);
        if (weak) return `${weak} is not a credible source: use papers, official documentation or the project's own repository`;
      }
      continue;
    }
    if (/^cmd\s*:/i.test(src)) continue;
    const { file, start, ranges } = splitLines(src);
    // A folder is a fair source for a search ("searched src/ for X"), but it has no lines.
    if (!start && resolveDir(file, ctx)) continue;
    const full = resolveFile(file, ctx);
    if (!full) return `cited file not found: ${file}`;
    if (start) {
      const n = lineCount(full);
      for (const [a, b] of ranges) if (a < 1 || b < a || b > n) return `cited lines ${a}-${b} are outside ${path.basename(full)} (${n} lines)`;
    }
    saved = true;
    if (ctx.research) {
      const problem = checkRunFile(full, ctx);
      if (problem) return problem;
    }
  }
  if (ctx.research && url && !saved) return "a web page is cited without its saved copy: save the page in the work folder and cite that file too";
  return null;
}

// Sites research members may never rest a claim on: forums, social media and user-written blog
// platforms. The checker judges everything else (for example a tool maker's own blog, also out).
const NOT_CREDIBLE = ["reddit.com", "quora.com", "medium.com", "stackoverflow.com", "stackexchange.com", "x.com", "twitter.com", "facebook.com", "instagram.com", "tiktok.com", "threads.net", "substack.com", "dev.to", "hashnode.com", "blog.naver.com", "tistory.com", "velog.io", "brunch.co.kr", "dcinside.com", "namu.wiki"];

export function notCredible(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
  return NOT_CREDIBLE.some((d) => host === d || host.endsWith(`.${d}`)) ? host : null;
}

// metrics.md starts with a block of fields. `targets:` lists the target metrics in the user's
// order, separated by ";" ("f1-score >= 90; accuracy >= 95"), or says "none" when there is
// nothing to measure. Returns { ok, targets: [{ name, op, value }] } or { ok: false, problem }.
export function parseMetrics(text) {
  const { hasFrontmatter, fields } = parseVerdict(text || "");
  if (!hasFrontmatter || !fields.targets) return { ok: false, problem: 'metrics.md must start with a --- block holding a targets: line ("targets: f1-score >= 90; accuracy >= 95", or "targets: none")' };
  if (/^none$/i.test(fields.targets)) return { ok: true, targets: [] };
  const targets = [];
  for (const part of fields.targets.split(/\s*;\s*/).filter(Boolean)) {
    const m = /^([A-Za-z][\w .-]*?)\s*(>=|<=|>|<|=)\s*(-?\d+(?:\.\d+)?)\s*%?$/.exec(part.trim());
    if (!m) return { ok: false, problem: `the target "${part}" must look like "f1-score >= 90"` };
    targets.push({ name: slug(m[1]), op: m[2], value: Number(m[3]) });
  }
  return { ok: true, targets };
}

export const slug = (text, max = 40) => String(text || "").toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, max);

// An output under work/<seat>/runs/ is trusted only if runs.jsonl (written by `exp`) lists it with
// the same fingerprint, so an output a member typed or edited is caught.
export function checkRunFile(full, { dir, ledger }) {
  const rel = path.relative(dir, full).split(path.sep).join("/");
  if (!/^work\/[^/]+\/runs\//.test(rel)) return null;
  const entry = (ledger || []).find((e) => e.file === rel);
  if (!entry) return `${rel} was not recorded by the runner: run experiments through "committee.mjs exp"`;
  if (entry.sha256 !== sha256(full)) return `${rel} changed after the runner recorded it`;
  return null;
}

export function readLedger(file) {
  const text = readIfExists(file);
  if (!text) return [];
  return text.split("\n").filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

// ---- Quotes ----------------------------------------------------------------------------------

// Blockquote paragraphs under `## Position A` and `## Position B`.
export function positionQuotes(doc) {
  const out = { A: [], B: [] };
  let side = null;
  let level = 0;
  let block = [];
  const flush = () => {
    if (side && block.length) {
      for (const para of block.join("\n").split(/\n\s*\n/)) if (norm(para)) out[side].push(norm(para));
    }
    block = [];
  };
  for (const line of String(doc).replace(/\r\n/g, "\n").split("\n")) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      const p = /^Position\s+([AB])\b/i.exec(h[2]);
      if (p) {
        side = p[1].toUpperCase();
        level = h[1].length;
      } else if (side && h[1].length <= level) side = null;
      continue;
    }
    if (/^\s*>/.test(line)) block.push(line.replace(/^\s*>\s?/, ""));
    else flush();
  }
  flush();
  return out;
}

// Each quote must appear word for word in one seat's evidence, A all from one seat and B all from
// the other. Returns a list of plain-language problems; empty means the quotes are real.
export function checkQuotes(doc, evidence, round) {
  const q = positionQuotes(doc);
  const problems = [];
  if (!q.A.length || !q.B.length) {
    problems.push(`document.md needs a "## Position A" and a "## Position B" section, each with the member's words as "> " quotes`);
    return problems;
  }
  const hay = { c1: norm(evidence.c1), c2: norm(evidence.c2) };
  const owner = {};
  for (const side of ["A", "B"]) {
    const seats = new Set();
    q[side].forEach((quote, i) => {
      const found = ["c1", "c2"].filter((s) => hay[s].includes(quote));
      if (!found.length) problems.push(`Position ${side} quote ${i + 1} ("${quote.slice(0, 60)}${quote.length > 60 ? "…" : ""}") is not word for word in either member's round ${round} evidence`);
      else if (found.length === 1) seats.add(found[0]);
    });
    if (seats.size > 1) problems.push(`Position ${side} quotes come from both members; each position must quote one member only`);
    owner[side] = [...seats][0];
  }
  if (owner.A && owner.A === owner.B) problems.push("Position A and Position B quote the same member; they must quote different members");
  return problems;
}

// ---- Evidence list ---------------------------------------------------------------------------

// Paths listed under `## Evidence` in round 1's document. The runner hashes them once and checks
// they have not changed before every later round.
export function evidenceList(doc) {
  const out = [];
  let inside = false;
  for (const line of String(doc).replace(/\r\n/g, "\n").split("\n")) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      inside = /^evidence\b/i.test(h[2].trim());
      continue;
    }
    if (!inside) continue;
    const m = /^\s*[-*]\s+(?:`([^`]+)`|(\S+))/.exec(line);
    if (m) out.push(m[1] || m[2]);
  }
  return out;
}

// ---- Verdict ---------------------------------------------------------------------------------

export const STATUSES = ["converged", "no-real-disagreement", "conditional", "needs-evidence", "failed-procedural", "stopped"];

export function parseVerdict(text) {
  const src = String(text).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(src);
  const fields = {};
  if (m) {
    for (const line of m[1].split("\n")) {
      const f = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (f) fields[f[1].toLowerCase()] = f[2].trim();
    }
  }
  const body = m ? src.slice(m[0].length) : src;
  return { hasFrontmatter: Boolean(m), fields, body };
}

export function renderVerdict({ fields, body }) {
  const lines = Object.entries(fields).map(([k, v]) => `${k}: ${v}`);
  return `---\n${lines.join("\n")}\n---\n${body.replace(/^\n*/, "\n")}`;
}

// The sections a research report must have, in the order a reader wants them.
// The report reads like a research journal, with the outcome first.
export const RESEARCH_SECTIONS = ["The question", "Outcome", "Journal", "Conclusion"];

// Missing or wrong fields, in plain language. `afterEvidence` forbids a second evidence cycle.
// `research` asks for the report's sections and forbids needs-evidence: research members run their
// own experiments, so a test belongs in another round.
export function checkVerdict(parsed, { afterEvidence = false, research = false } = {}) {
  const f = parsed.fields;
  const problems = [];
  if (!parsed.hasFrontmatter) return ["verdict.md must start with a --- block of fields (status, rounds, decided-by)"];
  if (!STATUSES.includes(f.status)) problems.push(`status must be one of ${STATUSES.join(", ")}`);
  if (["failed-procedural", "stopped"].includes(f.status)) {
    if (!f.reason) problems.push("a failed-procedural or stopped verdict needs a reason: field");
    return problems;
  }
  if (!f.rounds) problems.push('rounds: is missing (for example "rounds: 3 of 5")');
  if (!f["decided-by"]) problems.push("decided-by: is missing");
  if (research) {
    if (f.status === "needs-evidence") problems.push("research mode has no evidence run: the members run experiments themselves, so ask for the test in another round, or use status conditional");
    if (!["reached", "not reached", "none"].includes(f.target)) problems.push("a research report needs target: reached, target: not reached, or target: none (nothing was measured)");
    if (/^##\s+Tested environment\b/im.test(parsed.body)) problems.push('do not write the "## Tested environment" section: the runner adds it');
    for (const name of RESEARCH_SECTIONS) {
      if (!new RegExp(`^##\\s+${name}\\b`, "im").test(parsed.body)) problems.push(`a research report needs a "## ${name}" section`);
    }
  }
  if (f.status === "needs-evidence" && !research) {
    if (afterEvidence) problems.push("this judgement already had its one evidence run: rule by the meaning decided in advance (evidence-run/test.md), or use status conditional");
    for (const key of ["test", "if-true", "if-false", "size", "size-reason"]) if (!f[key]) problems.push(`needs-evidence requires ${key}:`);
    if (f.size && !["small", "needs-build"].includes(f.size)) problems.push('size must be "small" or "needs-build"');
  }
  const list = claims(parsed.body);
  if (!list.length) problems.push('add a "## Claims" section: a numbered list, each claim citing the files it rests on in parentheses');
  if (!research && PLAN_STATUSES.includes(f.status)) problems.push(...planProblems(parsed.body, f.status, list));
  return problems;
}

// ---- Plan ------------------------------------------------------------------------------------

// A decision's verdict lists what to do as numbered items, each "agreed" or "waiting" (on the
// user), each resting on numbered claims. Only agreed items whose claims all pass the audit are
// built; the rest wait for the user. needs-evidence is rewritten after its test, so it has no plan yet.
export const PLAN_STATUSES = ["converged", "no-real-disagreement", "conditional"];
export const NOTHING_TO_BUILD = /nothing to build/i;

// The text under a `## <name>` heading, up to the next heading of level 1 or 2 (null when absent).
export function section(body, name) {
  const lines = String(body).replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => new RegExp(`^##\\s+${name}\\b`, "i").test(l));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join("\n");
}

// The body without the named `## ` sections.
export function withoutSections(body, names) {
  const out = [];
  let skip = false;
  for (const line of String(body).replace(/\r\n/g, "\n").split("\n")) {
    if (/^#{1,2}\s/.test(line)) skip = names.some((name) => new RegExp(`^##\\s+${name}\\b`, "i").test(line));
    if (!skip) out.push(line);
  }
  return out.join("\n");
}

export function verdictPlan(body) {
  const text = section(body, "Plan");
  if (text === null) return null;
  const items = [];
  let cur = null;
  for (const line of text.split("\n")) {
    const item = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (item) {
      cur = { n: Number(item[1]), raw: item[2].trim() };
      items.push(cur);
    } else if (cur && line.trim() && /^\s/.test(line)) cur.raw += ` ${line.trim()}`;
  }
  for (const it of items) {
    const kind = /^(agreed|waiting)\s*:\s*(.*)$/i.exec(it.raw);
    it.kind = kind ? kind[1].toLowerCase() : null;
    let rest = kind ? kind[2] : it.raw;
    const cited = /\(\s*claims?\s+([\d\s,and]+)\)\s*\.?\s*$/i.exec(rest);
    it.claims = cited ? [...cited[1].matchAll(/\d+/g)].map((m) => Number(m[0])) : [];
    if (cited) rest = rest.slice(0, cited.index);
    it.text = rest.trim();
  }
  return { text, items };
}

function planProblems(body, status, list) {
  const plan = verdictPlan(body);
  const how = 'like "1. agreed: Keep the queue in memory (claims 1, 2)" or "2. waiting: Choose the retry limit; it depends on what the user wants (claims 3)"';
  if (!plan) return [`add a "## Plan" section: a numbered list of what to do, each item ${how}. Write "Nothing to build." under it when nothing needs doing`];
  if (!plan.items.length) return NOTHING_TO_BUILD.test(plan.text) ? [] : [`the "## Plan" section has no numbered items: list them ${how}, or write "Nothing to build."`];
  const problems = [];
  const known = new Set(list.map((c) => c.n));
  for (const it of plan.items) {
    if (!it.kind) problems.push(`plan item ${it.n} must start with "agreed:" or "waiting:"`);
    if (!it.claims.length) problems.push(`plan item ${it.n} must end with the claims it rests on, like "(claims 1, 2)"`);
    const unknown = it.claims.filter((n) => !known.has(n));
    if (unknown.length) problems.push(`plan item ${it.n} cites claim ${unknown.join(", ")}, which is not in "## Claims"`);
  }
  const waiting = plan.items.filter((it) => it.kind === "waiting");
  if (status !== "conditional" && waiting.length) problems.push(`a ${status} verdict has nothing waiting on the user: make plan item ${waiting.map((it) => it.n).join(", ")} agreed, or use status conditional`);
  if (status === "conditional" && !waiting.length) problems.push('a conditional verdict needs at least one "waiting:" plan item: the part that depends on the user');
  return problems;
}

// The audit's word for each claim, read back from the "## Audit" section the runner wrote.
export const AUDIT_WORDS = ["Supported", "Partly supported", "Not supported", "Unconfirmed", "Not checked"];
export function auditResults(body) {
  const text = section(body, "Audit");
  const out = new Map();
  if (text === null) return out;
  for (const line of text.split("\n")) {
    const m = new RegExp(`^(\\d+)\\.\\s+(${AUDIT_WORDS.join("|")}):\\s*(.*)$`).exec(line.trim());
    if (m) out.set(Number(m[1]), { word: m[2], reason: m[3] });
  }
  return out;
}

// Which plan items are built: agreed ones whose every claim the audit found Supported. `results`
// maps claim number to { word, reason }. Returns { build, waiting, held } lists of plan items; a held
// item carries `why`.
export function planStatus(body, results = auditResults(body)) {
  const plan = verdictPlan(body) || { items: [] };
  const out = { build: [], waiting: [], held: [] };
  for (const it of plan.items) {
    if (it.kind === "waiting") {
      out.waiting.push(it);
      continue;
    }
    const weak = it.claims.filter((n) => (results.get(n) || {}).word !== "Supported");
    if (!weak.length) out.build.push(it);
    else out.held.push({ ...it, weak, why: weak.map((n) => `claim ${n} ${(results.get(n) || { word: "not audited" }).word.toLowerCase()}${results.get(n)?.reason ? ` (${results.get(n).reason})` : ""}`).join("; ") });
  }
  return out;
}

// Numbered items under `## Claims`, each with the file references it cites.
export function claims(body) {
  const out = [];
  let inside = false;
  let cur = null;
  for (const line of String(body).split("\n")) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      inside = /^claims\b/i.test(h[2].trim());
      cur = null;
      continue;
    }
    if (!inside) continue;
    const item = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (item) {
      cur = { n: Number(item[1]), text: item[2].trim() };
      out.push(cur);
    } else if (cur && line.trim()) cur.text += ` ${line.trim()}`;
  }
  for (const c of out) c.refs = citedRefs(c.text);
  return out;
}

export function citedRefs(text) {
  const refs = new Set();
  const groups = [...String(text).matchAll(/`([^`]+)`|\(([^()]+)\)/g)].map((m) => m[1] || m[2]);
  for (const g of groups) {
    for (const part of g.split(/\s*[,;]\s*/)) {
      const p = part.trim();
      if (/[\\/]/.test(p) || /\.[A-Za-z0-9]{1,6}(?::|#|$)/.test(p)) refs.add(p);
    }
  }
  return [...refs];
}

// The lines a reference points at, numbered, for an auditor that must see only the cited evidence.
export function excerpt(ref, ctx, maxLines = 400) {
  const { file, start, end } = splitLines(ref);
  const full = resolveFile(file, ctx);
  if (!full) return null;
  const all = read(full).split("\n");
  const from = start ? Math.max(1, start) : 1;
  const to = Math.min(all.length, start ? end : all.length, from + maxLines - 1);
  const body = all.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(5)}  ${l}`).join("\n");
  return { file: full, from, to, text: body, raw: all.slice(from - 1, to).join("\n") };
}

// A quote an agent says it relied on must exist in the file it names (or in `allowed` text).
export function quoteIsReal(quote, haystacks) {
  const q = norm(quote || "");
  return q.length >= 3 && haystacks.some((h) => norm(h).includes(q));
}

export function readIfExists(file) {
  return existsSync(file) ? read(file) : null;
}
