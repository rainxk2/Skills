// One project memory per repo: Documents/.arbiter-memory/<repo folder name>/memory.md.
//
// The file is Markdown that agents read as it is. Only this module writes it, so the layout below is
// the whole format. The Memory section in Paseo reads and writes the same file with its own copy of
// these rules (Paseo-Arbiter, memory-plugin/server/memory.ts): change both together.
//
//   # Project memory: <name>
//   (fixed header lines)
//   ## Goal          free text, then an "_(who, date)_" line
//   ## Map           items
//   ### Access       items: where a key is kept, never the key
//   ## Decisions     items
//   ## Notes         items with a `ref` (a file in the notes folder beside memory.md); only the coordinator
//   ## Ongoing work  items with a `ref` (the run or judgement); only the Orchestrator and Arbiter (Andy can delete one)
//   ## Flags         items with a `ref` (the changed entry): changes made during unattended runs
//
// An item is one line: - **D3** `ref` text _(who, date)_   (the `ref` is optional).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const SECTIONS = ["map", "access", "decisions", "notes", "work", "flags"];
const PREFIX = { map: "M", access: "A", decisions: "D", notes: "N", work: "W", flags: "F" };
const HEADING = { map: "## Map", access: "### Access", decisions: "## Decisions", notes: "## Notes", work: "## Ongoing work", flags: "## Flags" };
export const WRITERS = ["orchestrator", "arbiter", "coordinator"];
export const WORK_WRITERS = ["orchestrator", "arbiter"];
export const NOTE_WRITERS = ["coordinator"];
const LABEL = { orchestrator: "Orchestrator", arbiter: "Arbiter", coordinator: "Coordinator", user: "Andy" };

export function memoryHome(env = process.env) {
  if (env.ARBITER_MEMORY_HOME) return path.resolve(env.ARBITER_MEMORY_HOME);
  return path.join(homedir(), "Documents", ".arbiter-memory");
}

/** The main checkout of the repo that `dir` is in (a worktree maps to its main repo), or null. */
export function repoRoot(dir) {
  if (!dir || !existsSync(dir)) return null;
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return null;
  const common = r.stdout.trim();
  if (!common) return null;
  // <repo>/.git for a normal checkout and for its worktrees; a bare repo has no .git folder.
  return path.basename(common) === ".git" ? path.dirname(common) : common;
}

export function memoryFile(repo, env = process.env) {
  return path.join(memoryHome(env), path.basename(repo), "memory.md");
}

/** The folder of extra files the coordinator writes for agents, beside memory.md. */
export function notesDir(repo, env = process.env) {
  return path.join(path.dirname(memoryFile(repo, env)), "notes");
}

/** The memory file for the repo `dir` is in, when that file exists. */
export function findMemory(dirs, env = process.env) {
  for (const d of [dirs].flat().filter(Boolean)) {
    const root = repoRoot(d);
    if (!root) continue;
    const file = memoryFile(root, env);
    if (existsSync(file)) return { repo: root, file };
  }
  return null;
}

// Things that look like a real secret. Access says where a key is kept, never the key.
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)/, "a private key"],
  [/\bssh-(rsa|ed25519|dss) AAAA[0-9A-Za-z+/]{20,}/, "an SSH key"],
  [/\b(sk|rk|pk)-[A-Za-z0-9_-]{20,}/, "an API key"],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, "a GitHub token"],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS key"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key"],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*\S{4,}/i, "a password or token"],
  // 40+ characters with a digit, a lower-case and an upper-case letter. Paths and long hyphenated names pass.
  [/(?<![\w/\\.:-])(?=[A-Za-z0-9+_=-]*\d)(?=[A-Za-z0-9+_=-]*[a-z])(?=[A-Za-z0-9+_=-]*[A-Z])[A-Za-z0-9+_=-]{40,}(?![\w/\\.:-])/, "a long random string (it looks like a key)"],
];

export function secretIn(text) {
  for (const [re, what] of SECRET_PATTERNS) if (re.test(String(text || ""))) return what;
  return null;
}

const today = () => new Date().toISOString().slice(0, 10);
const oneLine = (t) => String(t || "").replace(/\s*\r?\n\s*/g, " ").trim();

export function emptyMemory(repo) {
  return { name: path.basename(repo), repo, goal: { text: "", by: "", date: "" }, map: [], access: [], decisions: [], notes: [], work: [], flags: [] };
}

const ITEM = /^- \*\*([A-Z]\d+)\*\*(?: `([^`]*)`)? (.*?)(?: _\(([^()]*), (\d{4}-\d{2}-\d{2})\)_)?$/;

export function parse(text, repo) {
  const mem = emptyMemory(repo);
  let section = null;
  const goal = [];
  for (const raw of String(text || "").replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.startsWith("# Project memory:")) {
      mem.name = line.slice("# Project memory:".length).trim() || mem.name;
      continue;
    }
    const heading = Object.entries(HEADING).find(([, h]) => line === h);
    if (line === "## Goal") { section = "goal"; continue; }
    if (heading) { section = heading[0]; continue; }
    if (/^#{1,3} /.test(line)) { section = null; continue; }
    if (section === "goal") {
      const by = /^_\(([^()]*), (\d{4}-\d{2}-\d{2})\)_$/.exec(line);
      if (by) { mem.goal.by = by[1]; mem.goal.date = by[2]; } else goal.push(line);
      continue;
    }
    if (section) {
      const m = ITEM.exec(line);
      if (m) mem[section].push({ id: m[1], ref: m[2] || "", text: m[3], by: m[4] || "", date: m[5] || "" });
    }
  }
  mem.goal.text = goal.join("\n").trim();
  return mem;
}

const itemLine = (i) => `- **${i.id}**${i.ref ? ` \`${oneLine(i.ref).replace(/`/g, "'")}\`` : ""} ${oneLine(i.text)}${i.by ? ` _(${oneLine(i.by).replace(/[()]/g, "")}, ${i.date || today()})_` : ""}`;

export function render(mem) {
  const list = (items) => (items.length ? items.map(itemLine) : ["(none yet)"]);
  const out = [
    `# Project memory: ${mem.name}`,
    "",
    `Repo: ${mem.repo}`,
    "",
    "Every agent reads this file before it starts and whenever it is unsure. Only the Orchestrator, the Arbiter and the coordinator change it, with the project-memory command (Andy edits it in Paseo, on the Memory screen). Never write a key, password or token here: write where it is kept.",
    "",
    "## Goal",
    "",
    mem.goal.text || "(not written yet)",
  ];
  if (mem.goal.text && mem.goal.by) out.push("", `_(${mem.goal.by}, ${mem.goal.date || today()})_`);
  out.push("", HEADING.map, "", ...list(mem.map), "", HEADING.access, "", ...list(mem.access), "", HEADING.decisions, "", ...list(mem.decisions));
  if (mem.notes.length) out.push("", HEADING.notes, "", "Other files the coordinator wrote for agents, in the notes folder beside this file. Read one when its line fits your work.", "", ...mem.notes.map(itemLine));
  out.push("", HEADING.work, "", ...list(mem.work));
  if (mem.flags.length) out.push("", HEADING.flags, "", "Changes made during unattended runs that replaced an earlier entry. Andy keeps or undoes each one on the Memory screen.", "", ...mem.flags.map(itemLine));
  return `${out.join("\n")}\n`;
}

// "(not written yet)" and "(none yet)" are placeholders, not content.
function clean(mem) {
  if (mem.goal.text === "(not written yet)") mem.goal.text = "";
  return mem;
}

export function load(repo, env = process.env) {
  const file = memoryFile(repo, env);
  if (!existsSync(file)) return { file, mem: emptyMemory(repo), exists: false };
  return { file, mem: clean(parse(readFileSync(file, "utf8"), repo)), exists: true };
}

/** Runs `fn()` while holding `<file>.lock`, so two writers of one file never overwrite each other. */
export async function withLock(file, fn) {
  mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  for (let waited = 0; ; waited += 100) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch {
      // A lock older than a minute belongs to a writer that died.
      try { if (Date.now() - statSync(lock).mtimeMs > 60000) rmSync(lock, { force: true }); } catch {}
      if (waited > 20000) throw new Error(`${path.basename(file)} is locked by another writer (${lock}); try again`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Runs `change(mem)` under the memory's lock and saves the result. */
export async function update(repo, change, env = process.env) {
  const file = memoryFile(repo, env);
  return withLock(file, () => {
    const mem = existsSync(file) ? clean(parse(readFileSync(file, "utf8"), repo)) : emptyMemory(repo);
    mem.repo = repo;
    const result = change(mem);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, render(mem));
    renameSync(tmp, file);
    return { file, mem, result };
  });
}

const nextId = (mem, section) => {
  const n = Math.max(0, ...mem[section].map((i) => Number(i.id.slice(1)) || 0));
  return `${PREFIX[section]}${n + 1}`;
};

export function sectionOf(id) {
  if (/^goal$/i.test(id)) return "goal";
  return Object.entries(PREFIX).find(([, p]) => id && id[0].toUpperCase() === p)?.[0] || null;
}

export function byLabel(as, by) {
  return `${LABEL[as] || as}${by ? ` ${oneLine(by)}` : ""}`;
}

function guard(text) {
  const what = secretIn(text);
  if (what) throw new Error(`refused: this looks like ${what}. The memory records where a key is kept (a file path or a vault name), never the key itself.`);
}

/**
 * Replacing or removing an existing entry. `mode` says how the writer judged it:
 *   "consistent"  it does not go against the old entry (a correction or a refinement)
 *   "confirmed"   it does, and the user said yes in the chat
 *   "unattended"  it does, nobody is there to ask: write it and flag it with the old text
 */
export function replace(mem, id, text, who, mode) {
  if (!["consistent", "confirmed", "unattended"].includes(mode)) {
    throw new Error("replacing or removing an entry needs --consistent (it does not go against the old one), --confirmed (the user said yes) or --unattended (nobody can be asked; it is written and flagged)");
  }
  const section = sectionOf(id);
  if (!section || ["work", "flags", "notes"].includes(section)) throw new Error(`${id} is not a Goal, Map, Access or Decisions entry`);
  if (text !== null) guard(text);
  let old;
  if (section === "goal") {
    old = mem.goal.text;
    mem.goal = text === null ? { text: "", by: "", date: "" } : { text: String(text).trim(), by: who, date: today() };
  } else {
    const i = mem[section].findIndex((e) => e.id === id.toUpperCase());
    if (i < 0) throw new Error(`there is no entry ${id}`);
    old = mem[section][i].text;
    if (text === null) mem[section].splice(i, 1);
    else mem[section][i] = { ...mem[section][i], text: oneLine(text), by: who, date: today() };
  }
  if (mode === "unattended" && old) {
    const label = section === "goal" ? "Goal" : id.toUpperCase();
    mem.flags.push({ id: nextId(mem, "flags"), ref: label, text: `${text === null ? "Removed" : "Replaced"} while nobody was watching. Old: ${oneLine(old)}`, by: who, date: today() });
  }
  return old;
}

export function add(mem, section, text, who, ref = "") {
  if (!["map", "access", "decisions", "work"].includes(section)) throw new Error(`cannot add to ${section}`);
  guard(text);
  const item = { id: nextId(mem, section), ref: oneLine(ref), text: oneLine(text), by: who, date: today() };
  if (!item.text) throw new Error("the text is empty");
  mem[section].push(item);
  return item;
}

export function setGoal(mem, text, who) {
  guard(text);
  if (mem.goal.text) throw new Error("there is already a goal: change it with `change --id goal` so the old one is weighed");
  mem.goal = { text: String(text).trim(), by: who, date: today() };
}

/** Ongoing work, keyed by its run or judgement folder. */
export function work(mem, ref, text, who) {
  guard(text);
  const i = mem.work.findIndex((w) => w.ref === ref);
  const item = { id: i < 0 ? nextId(mem, "work") : mem.work[i].id, ref, text: oneLine(text), by: who, date: i < 0 ? today() : mem.work[i].date };
  if (i < 0) mem.work.push(item);
  else mem.work[i] = item;
  return item;
}

export function endWork(mem, ref) {
  const before = mem.work.length;
  mem.work = mem.work.filter((w) => w.ref !== ref);
  return before !== mem.work.length;
}

// ---- notes: other files the coordinator writes for agents ----------------------------------------

const NOTE_NAME = /^[a-z0-9][a-z0-9-]{0,59}\.md$/;

/** "Deploy steps" and "deploy-steps.md" both become "deploy-steps.md". */
export function noteName(name) {
  const base = String(name || "").trim().toLowerCase().replace(/\.md$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const file = `${base}.md`;
  if (!NOTE_NAME.test(file)) throw new Error("a note needs a short name of letters, digits and hyphens, like deploy-steps");
  return file;
}

/**
 * Writes notes/<name> and its one line in the memory, which says what the file is for. Call it
 * inside `update`, so the file and its line change together. A key is refused like anywhere else.
 */
export function writeNote(mem, name, what, content, who, env = process.env) {
  const file = noteName(name);
  guard(what);
  guard(content);
  if (!oneLine(what)) throw new Error("say in one line what the note is for (--what)");
  if (!String(content || "").trim()) throw new Error("the note is empty");
  const dir = notesDir(mem.repo, env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, file), String(content).replace(/\r\n/g, "\n").trimEnd() + "\n");
  const i = mem.notes.findIndex((n) => n.ref === file);
  const item = { id: i < 0 ? nextId(mem, "notes") : mem.notes[i].id, ref: file, text: oneLine(what), by: who, date: today() };
  if (i < 0) mem.notes.push(item);
  else mem.notes[i] = item;
  return { ...item, path: path.join(dir, file) };
}

/** Deletes notes/<name> and takes its line off the memory. */
export function removeNote(mem, name, env = process.env) {
  const file = noteName(name);
  const before = mem.notes.length;
  mem.notes = mem.notes.filter((n) => n.ref !== file);
  rmSync(path.join(notesDir(mem.repo, env), file), { force: true });
  return before !== mem.notes.length;
}

/** The note files on disk, for a reader that wants to see ones the memory has no line for. */
export function noteFiles(repo, env = process.env) {
  const dir = notesDir(repo, env);
  return existsSync(dir) ? readdirSync(dir).filter((f) => NOTE_NAME.test(f)).sort() : [];
}

/** The note every agent's instructions get when its repo has a memory. */
export function notice(file) {
  return [
    "",
    `Project memory: ${file}`,
    "Read it before you start: it holds the project's goal, where each part lives and how to reach it (Map and Access), the decisions already made, the notes written for agents and the work in progress. When you are unsure about something, look there before you assume anything. Never change that file: only the Orchestrator, the Arbiter and the coordinator do.",
  ].join("\n");
}
