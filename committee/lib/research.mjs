// Research mode's ending: the tested environment, the Writer's polished English and Korean
// reports with their fact check, the attempt folders, and the Word and PDF files.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { citedRefs, claims, parseMetrics, readIfExists, slug } from "./checks.mjs";

export const environmentPath = (dir) => path.join(dir, "environment.md");
export const writingDir = (dir) => path.join(dir, "writing");

// ---- Tested environment ------------------------------------------------------------------------

function gpus() {
  const run = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, timeout: 15000 });
  if (process.platform === "win32") {
    const r = run("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_VideoController).Name"]);
    return r.status === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  }
  const r = run("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"]);
  return r.status === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
}

// The machine comes from the runner; software versions come from what the members recorded in
// environment.md, one "- name version" line each, with "[system-wide]" on anything installed outside
// a work folder.
export function environmentSection(dir) {
  const cpus = os.cpus();
  const machine = [
    `OS: ${os.type()} ${os.release()} (${os.arch()})`,
    cpus.length ? `CPU: ${cpus[0].model.trim()} (${cpus.length} threads)` : null,
    `RAM: ${Math.round(os.totalmem() / 2 ** 30)} GB`,
    ...gpus().map((g) => `GPU: ${g}`),
  ].filter(Boolean);
  const seen = new Set();
  const software = [];
  const installed = [];
  for (const raw of (readIfExists(environmentPath(dir)) || "").split("\n")) {
    const line = raw.trim().replace(/^[-*]\s*/, "");
    if (!line || seen.has(line.toLowerCase())) continue;
    seen.add(line.toLowerCase());
    const wide = /\[system-wide\]/i.test(line);
    (wide ? installed : software).push(line.replace(/\s*\[system-wide\]\s*/i, " ").trim());
  }
  return [
    "## Tested environment",
    "",
    "### Machine",
    "",
    ...machine.map((m) => `- ${m}`),
    "",
    "### Software and versions",
    "",
    ...(software.length || installed.length ? [...software, ...installed].map((s) => `- ${s}`) : ["- None recorded."]),
    "",
    "### Installed system-wide during this research",
    "",
    ...(installed.length ? installed.map((s) => `- ${s}`) : ["- Nothing."]),
    "",
  ].join("\n");
}

// Puts the section before the audit, replacing an earlier one.
export function withSection(body, section, name) {
  const clean = body.replace(new RegExp(`\\n## ${name}\\n[\\s\\S]*?(?=\\n## (?!#)|$)`), "\n");
  const at = clean.search(/\n## Audit\n/);
  return at >= 0 ? `${clean.slice(0, at).trimEnd()}\n\n${section}${clean.slice(at)}` : `${clean.trimEnd()}\n\n${section}`;
}

// ---- The Writer's fact check ---------------------------------------------------------------------

// What a polished version must keep: every number, every figure and, unless `citations` is false,
// every cited file reference. The committee-writer's report is for a reader outside the work, so it
// names no file on this computer: its check skips the references and the numbers inside them, and
// refuses a draft that still names such a file. Returns plain-language problems.
export function factCheck(source, draft, label, { citations = true } = {}) {
  if (!draft || !draft.trim()) return [`${label} is missing or empty`];
  const problems = [];
  const counted = citations ? source : withoutFileRefs(source);
  const numbers = new Set(counted.match(/(?<![\w.])\d+(?:[.,]\d+)?(?![\w])/g) || []);
  const missing = [...numbers].filter((n) => !draft.includes(n));
  if (missing.length) problems.push(`${label} lost these numbers: ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? " …" : ""}`);
  if (citations) {
    const refs = new Set(claims(source).flatMap((c) => c.refs));
    const lost = [...refs].filter((r) => !draft.includes(r));
    if (lost.length) problems.push(`${label} lost these citations: ${lost.slice(0, 10).join(", ")}`);
  } else {
    const local = localFileRefs(draft);
    if (local.length) problems.push(`${label} names files on this computer, which a reader outside the work cannot open; say what each one shows in words instead: ${local.slice(0, 10).join(", ")}${local.length > 10 ? " …" : ""}`);
  }
  const images = source.match(/!\[[^\]]*\]\([^)]+\)/g) || [];
  const gone = images.filter((img) => !draft.includes(img.replace(/^!\[[^\]]*\]/, "").trim()));
  if (gone.length) problems.push(`${label} dropped these figures: ${gone.join(", ")}`);
  return problems;
}

// A path with at least one letter in it, like work/c2/runs/046-x.txt:5-17 (not 56/56).
const PATHLIKE = /(?:[A-Za-z]:)?(?:[\w.~-]+[\\/])+[\w.-]*[A-Za-z][\w.-]*(?::[\d,-]+)?/g;

// The text without link targets and file references, so numbers inside them are not counted.
function withoutFileRefs(text) {
  return String(text).replace(/\]\([^)]*\)/g, "]").replace(PATHLIKE, "");
}

// Files a draft names that live on this computer: work folders, round folders, drive paths, and
// links to anything but the web. Image links and web addresses are fine.
export function localFileRefs(text) {
  const plain = String(text).replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/https?:\/\/\S+/g, "");
  const found = new Set();
  for (const m of plain.matchAll(/\]\(([^)\s]+)[^)]*\)/g)) if (!/^(https?:|mailto:|#)/i.test(m[1])) found.add(m[1]);
  for (const m of plain.matchAll(/(?<![\w\\/.-])(?:[A-Za-z]:[\\/]|(?:work|round-\d+|writing)[\\/])[^\s`)\]]+/g)) found.add(m[0]);
  return [...found];
}

// ---- Attempts ----------------------------------------------------------------------------------

// Every attempt a member made: work/<seat>/attempts/<id>/ with attempt.json
// ({ "round": 2, "method": "...", "status": "ok" | "failed", "metrics": { "f1-score": 47.1 } }),
// attempt.md (the member's report on it) and code/, proof/, figures/.
export function listAttempts(dir) {
  const out = [];
  const work = path.join(dir, "work");
  if (!existsSync(work)) return out;
  for (const seat of readdirSync(work)) {
    const root = path.join(work, seat, "attempts");
    if (!existsSync(root)) continue;
    for (const id of readdirSync(root).sort()) {
      const folder = path.join(root, id);
      if (!statSync(folder).isDirectory()) continue;
      let meta = null;
      try {
        meta = JSON.parse(readFileSync(path.join(folder, "attempt.json"), "utf8").replace(/^\uFEFF/, ""));
      } catch {
        /* reported below */
      }
      out.push({ seat, id, folder, meta, problem: meta && Number.isInteger(meta.round) && meta.method ? null : "attempt.json is missing, not JSON, or has no round and method" });
    }
  }
  return out;
}

// The folder name you read the result from: the target metrics in your order, then the round and
// the method ("f1-score-47.1_accuracy-88__r2-tesseract"). No seat, as you asked.
export function attemptName(meta, targets) {
  const tail = `r${meta.round}-${slug(meta.method, 40) || "method"}`;
  if (meta.status === "failed") return `failed__${tail}`;
  if (!targets.length) return tail;
  const m = meta.metrics || {};
  const lookup = (name) => {
    const key = Object.keys(m).find((k) => slug(k) === name);
    return key === undefined || typeof m[key] !== "number" ? "na" : String(Number(m[key].toFixed(4)));
  };
  return `${targets.map((t) => `${t.name}-${lookup(t.name)}`).join("_")}__${tail}`;
}

function copyIfThere(from, to) {
  if (existsSync(from)) cpSync(from, to, { recursive: true });
}

// Builds research-NNN-<title>/ in the user's folder. Returns { target, files, problems }.
export function buildOutput({ dir, run, reports, figuresDir, pandoc, browser }) {
  const title = slug(run.title || "research") || "research";
  let target = path.join(run.out, `research-${String(run.judgement).padStart(3, "0")}-${title}`);
  for (let i = 2; existsSync(target); i += 1) target = path.join(run.out, `research-${String(run.judgement).padStart(3, "0")}-${title}-${i}`);
  mkdirSync(target, { recursive: true });
  const problems = [];
  const files = [];
  copyIfThere(figuresDir, path.join(target, "figures"));
  // Attempts, by score.
  const metrics = parseMetrics(readIfExists(path.join(dir, "metrics.md")) || "");
  const targets = metrics.ok ? metrics.targets : [];
  const used = new Set();
  for (const a of listAttempts(dir)) {
    if (a.problem) {
      problems.push(`work/${a.seat}/attempts/${a.id}: ${a.problem}, so it was copied as unsorted/${a.seat}-${a.id}`);
      copyIfThere(a.folder, path.join(target, "work", "unsorted", `${a.seat}-${a.id}`));
      continue;
    }
    let name = attemptName(a.meta, targets);
    for (let i = 2; used.has(name); i += 1) name = `${attemptName(a.meta, targets)}-${i}`;
    used.add(name);
    const to = path.join(target, "work", name);
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(a.folder)) {
      if (entry === "attempt.md") cpSync(path.join(a.folder, entry), path.join(to, "report.md"));
      else cpSync(path.join(a.folder, entry), path.join(to, entry), { recursive: true });
    }
    // The outputs its numbers come from.
    const text = readIfExists(path.join(a.folder, "attempt.md")) || "";
    for (const ref of new Set(text.match(/work\/c\d\/runs\/[\w.-]+/g) || [])) {
      const from = path.join(dir, ...ref.split("/"));
      if (existsSync(from)) {
        mkdirSync(path.join(to, "runs"), { recursive: true });
        cpSync(from, path.join(to, "runs", path.basename(from)));
      }
    }
  }
  // Everything else, so the whole story is in one place.
  const rounds = path.join(target, "work", "rounds");
  mkdirSync(rounds, { recursive: true });
  for (const entry of readdirSync(dir)) {
    if (/^round-\d+$/.test(entry) || ["metrics.md", "verdict.md", "environment.md", "runs.jsonl"].includes(entry)) cpSync(path.join(dir, entry), path.join(rounds, entry), { recursive: true });
  }
  for (const seat of existsSync(path.join(dir, "work")) ? readdirSync(path.join(dir, "work")) : []) {
    for (const sub of ["sources", "runs"]) copyIfThere(path.join(dir, "work", seat, sub), path.join(rounds, seat, sub));
  }
  // The reports in each language, then Word and PDF from each.
  for (const [base, text] of Object.entries(reports)) {
    if (!text) continue;
    const md = path.join(target, `${base}.md`);
    writeFileSync(md, text);
    files.push(md);
    const made = convert(md, { pandoc, browser });
    files.push(...made.files);
    problems.push(...made.problems);
    // The report ships as Word and PDF; the Markdown stays only when one of them could not be made.
    if (!made.problems.length && made.files.length === 2) {
      rmSync(md, { force: true });
      files.splice(files.indexOf(md), 1);
    }
  }
  return { target, files, problems };
}

// ---- Word and PDF ------------------------------------------------------------------------------

function exists(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function onPath(cmd) {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8", windowsHide: true });
  return r.status === 0 ? String(r.stdout).split(/\r?\n/).find(Boolean) : null;
}

// pandoc makes the Word file and, through HTML, a page a browser prints to PDF. On Windows a missing
// pandoc is installed once with winget.
export function findPandoc(env = process.env) {
  if (env.COMMITTEE_PANDOC_BIN) return env.COMMITTEE_PANDOC_BIN;
  const found = onPath("pandoc");
  if (found) return found;
  if (process.platform !== "win32") return null;
  const local = [path.join(env.LOCALAPPDATA || "", "Pandoc", "pandoc.exe"), "C:\\Program Files\\Pandoc\\pandoc.exe"];
  const known = local.find(exists);
  if (known) return known;
  spawnSync("winget", ["install", "--id", "JohnMacFarlane.Pandoc", "-e", "--silent", "--accept-package-agreements", "--accept-source-agreements"], { stdio: "ignore", windowsHide: true, timeout: 600000 });
  return local.find(exists) || null;
}

// Edge is on every Windows; elsewhere Chrome or Chromium.
export function findBrowser(env = process.env) {
  if (env.COMMITTEE_BROWSER_BIN) return env.COMMITTEE_BROWSER_BIN;
  if (process.platform === "win32") {
    const pf = [env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", env.ProgramFiles || "C:\\Program Files", path.join(env.LOCALAPPDATA || "", "")];
    const candidates = pf.flatMap((p) => [path.join(p, "Microsoft", "Edge", "Application", "msedge.exe"), path.join(p, "Google", "Chrome", "Application", "chrome.exe")]);
    return candidates.find(exists) || null;
  }
  if (process.platform === "darwin") return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"].find(exists) || null;
  return ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"].map(onPath).find(Boolean) || null;
}

const CSS = "body{font-family:'Segoe UI','Malgun Gothic','Apple SD Gothic Neo','Noto Sans KR',sans-serif;max-width:46em;margin:2em auto;line-height:1.55;color:#1a1a1a}img{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:.3em .6em}code,pre{font-family:Consolas,monospace;font-size:.9em}pre{background:#f5f5f5;padding:.6em;overflow-x:auto}";

// A link to anything but the web would point at this computer in the Word and PDF files (a PDF
// turns `work/...` into `file:///C:/Users/...`), so it becomes its plain text. Images stay.
export function withoutLocalLinks(text) {
  return String(text).replace(/(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (all, label, target) => (/^(https?:|mailto:)/i.test(target) ? all : label));
}

// Word and PDF from `md`, next to it unless `outBase` (the path without the extension) says where.
// Image links are read from `resourcePath`, the folder of `md` by default.
export function convert(md, { pandoc, browser, resourcePath, outBase }) {
  const files = [];
  const problems = [];
  const dir = resourcePath || path.dirname(md);
  const base = outBase || md.replace(/\.md$/, "");
  const name = path.basename(md);
  if (!pandoc) return { files, problems: [`${name}: pandoc was not found, so no Word or PDF file was made`] };
  const source = md;
  md = `${base}.print.md`;
  writeFileSync(md, withoutLocalLinks(readFileSync(source, "utf8")));
  const run = (args) => spawnSync(pandoc, args, { cwd: dir, encoding: "utf8", windowsHide: true, timeout: 300000 });
  try {
    return toFiles({ md, source, base, dir, name, run, browser, files, problems });
  } finally {
    rmSync(md, { force: true });
  }
}

function toFiles({ md, source, base, dir, name, run, browser, files, problems }) {
  const docx = run([md, "-o", `${base}.docx`, "--resource-path", dir]);
  if (docx.status === 0 && exists(`${base}.docx`)) files.push(`${base}.docx`);
  else problems.push(`${name}: the Word file failed: ${(docx.stderr || docx.error?.message || "").trim().slice(0, 200)}`);
  const html = `${base}.print.html`;
  const css = `${base}.print.css`;
  writeFileSync(css, CSS);
  const title = (/^#\s+(.+)$/m.exec(readFileSync(source, "utf8")) || [])[1] || path.basename(base);
  let page = run([md, "-s", "--embed-resources", "--css", css, "--metadata", `pagetitle=${title}`, "-o", html, "--resource-path", dir]);
  if (page.status !== 0) page = run([md, "-s", "--self-contained", "--css", css, "--metadata", `pagetitle=${title}`, "-o", html, "--resource-path", dir]);
  rmSync(css, { force: true });
  if (page.status !== 0) {
    problems.push(`${name}: the PDF failed: ${(page.stderr || "").trim().slice(0, 200)}`);
    return { files, problems };
  }
  if (!browser) {
    rmSync(html, { force: true });
    problems.push(`${name}: no Edge, Chrome or Chromium was found to print the PDF`);
    return { files, problems };
  }
  const profile = path.join(os.tmpdir(), `committee-print-${process.pid}-${Date.now()}`);
  const pdf = spawnSync(browser, ["--headless=new", "--disable-gpu", "--no-sandbox", `--user-data-dir=${profile}`, "--no-pdf-header-footer", `--print-to-pdf=${base}.pdf`, pathToFileURL(html).href], { encoding: "utf8", windowsHide: true, timeout: 180000 });
  rmSync(html, { force: true });
  rmSync(profile, { recursive: true, force: true });
  if (exists(`${base}.pdf`)) files.push(`${base}.pdf`);
  else problems.push(`${name}: the PDF failed: ${(pdf.stderr || pdf.error?.message || "").trim().split("\n").slice(-2).join(" ").slice(0, 200)}`);
  return { files, problems };
}

// The report as it ships: no field block, and one summary line under the title instead.
export function shippable(fields, body) {
  const summary = [`Status: ${fields.status}`, fields.target ? `Target: ${fields.target}` : null, fields.rounds ? `Rounds: ${fields.rounds}` : null, fields.audit ? `Audit: ${fields.audit}` : null, fields.checks ? `Handoff checks: ${fields.checks}` : null].filter(Boolean).join(" · ");
  const text = body.replace(/^\n+/, "");
  const title = /^#\s+.+\n/.exec(text);
  return title ? `${title[0]}\n> ${summary}\n${text.slice(title[0].length)}` : `> ${summary}\n\n${text}`;
}

export { citedRefs };
