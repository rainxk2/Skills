// The coordinator's short-term memory: Documents/.arbiter-memory/<repo folder name>/coordinator.md.
//
// It holds the chats the coordinator started (its threads) and what is waiting on Andy. Only the
// coordinator reads and changes it, through coordinator.mjs. Lasting facts and decisions do not stay
// here: they go into the long-term memory (memory.md). A finished thread stays listed (the
// Coordinator screen shows it under Done, and a follow-up goes back to it) until its topic is closed
// for good or more than 10 finished ones are listed. The Coordinator screen in Paseo reads the same
// file with its own copy of this layout (Paseo-Arbiter, memory-plugin/server/coordinator.ts): change both together.
//
//   # Coordinator notes: <name>
//   (fixed header lines)
//   Last used: T4, Q2   (so a number is never given twice)
//   ## Threads           - **T1** `<Paseo agent id>` <title> :: <where it stands> _(kind, date)_
//   ## Waiting on Andy   - **Q1** `T1` <the question, in the thread's or Andy's own words> _(date)_
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { memoryFile, withLock } from "../../project-memory/lib/store.mjs";

export const KINDS = ["chat", "committee", "orchestration", "loop"];

export function shortFile(repo, env = process.env) {
  return path.join(path.dirname(memoryFile(repo, env)), "coordinator.md");
}

/** The coordinator's own folder: its heartbeat, its Watcher and the briefs of its threads. */
export function jobDir(repo, env = process.env) {
  return path.join(path.dirname(memoryFile(repo, env)), "coordinator");
}

const today = () => new Date().toISOString().slice(0, 10);
const oneLine = (t) => String(t || "").replace(/\s*\r?\n\s*/g, " ").trim();
const THREAD = /^- \*\*(T\d+)\*\* `([^`]*)` (.*?) :: (.*?) _\(([a-z]+), (\d{4}-\d{2}-\d{2})\)_$/;
const WAITING = /^- \*\*(Q\d+)\*\* `([^`]*)` (.*?) _\((\d{4}-\d{2}-\d{2})\)_$/;

export function parse(text, repo) {
  const st = { name: path.basename(repo), repo, threads: [], waiting: [], last: { T: 0, Q: 0 } };
  let section = null;
  for (const raw of String(text || "").replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    const used = /^Last used: T(\d+), Q(\d+)$/.exec(line);
    if (used) st.last = { T: Number(used[1]), Q: Number(used[2]) };
    else if (line === "## Threads") section = "threads";
    else if (line === "## Waiting on Andy") section = "waiting";
    else if (/^#{1,3} /.test(line)) section = null;
    else if (section === "threads") {
      const m = THREAD.exec(line);
      if (m) st.threads.push({ id: m[1], agentId: m[2], title: m[3], note: m[4], kind: m[5], date: m[6] });
    } else if (section === "waiting") {
      const m = WAITING.exec(line);
      if (m) st.waiting.push({ id: m[1], thread: m[2], text: m[3], date: m[4] });
    }
  }
  // A file from before "Last used" existed: count from the numbers it still lists.
  const top = (items) => Math.max(0, ...items.map((i) => Number(i.id.slice(1)) || 0));
  st.last = { T: Math.max(st.last.T, top(st.threads)), Q: Math.max(st.last.Q, top(st.waiting)) };
  return st;
}

const clean = (t) => oneLine(t).replace(/`/g, "'");

export function render(st) {
  const threads = st.threads.map((t) => `- **${t.id}** \`${clean(t.agentId)}\` ${clean(t.title).replace(/ :: /g, ": ")} :: ${clean(t.note) || "started"} _(${t.kind}, ${t.date || today()})_`);
  const waiting = st.waiting.map((w) => `- **${w.id}** \`${clean(w.thread)}\` ${clean(w.text)} _(${w.date || today()})_`);
  return [
    `# Coordinator notes: ${st.name}`,
    "",
    `Repo: ${st.repo}`,
    `Last used: T${st.last.T}, Q${st.last.Q}`,
    "",
    "The short-term memory of this repo's coordinator: the chats it started and what is waiting on Andy. Only the coordinator reads and changes it, with coordinator.mjs. Lasting facts and decisions go into memory.md.",
    "",
    "## Threads",
    "",
    ...(threads.length ? threads : ["(none)"]),
    "",
    "## Waiting on Andy",
    "",
    ...(waiting.length ? waiting : ["(nothing)"]),
    "",
  ].join("\n");
}

export function load(repo, env = process.env) {
  const file = shortFile(repo, env);
  return { file, st: parse(existsSync(file) ? readFileSync(file, "utf8") : "", repo) };
}

/** Runs `change(st)` under the file's lock and saves the result. */
export async function update(repo, change, env = process.env) {
  const file = shortFile(repo, env);
  return withLock(file, () => {
    const st = parse(existsSync(file) ? readFileSync(file, "utf8") : "", repo);
    const result = change(st);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, render(st));
    renameSync(tmp, file);
    return { file, st, result };
  });
}

// A number is never given twice, even after its line was dropped, so "T1" in an old message still
// means one chat.
const nextId = (st, items, prefix) => {
  const n = Math.max(st.last?.[prefix] || 0, ...items.map((i) => Number(i.id.slice(1)) || 0)) + 1;
  st.last = { T: 0, Q: 0, ...st.last, [prefix]: n };
  return `${prefix}${n}`;
};

export function findThread(st, id) {
  const t = st.threads.find((x) => x.id === String(id || "").toUpperCase() || x.agentId === id);
  if (!t) throw new Error(`there is no thread ${id}. The threads: ${st.threads.map((x) => x.id).join(", ") || "none"}`);
  return t;
}

export function addThread(st, { agentId, title, kind, note }) {
  if (!KINDS.includes(kind)) throw new Error(`a thread is one of ${KINDS.join(", ")}`);
  const t = { id: nextId(st, st.threads, "T"), agentId, title: oneLine(title), note: oneLine(note) || "started", kind, date: today() };
  st.threads.push(t);
  return t;
}

export function noteThread(st, id, note) {
  const t = findThread(st, id);
  t.note = oneLine(note);
  return t;
}

/** The thread is finished: its line and anything still waiting on it leave the short-term memory. */
export function dropThread(st, id) {
  const t = findThread(st, id);
  st.threads = st.threads.filter((x) => x !== t);
  st.waiting = st.waiting.filter((w) => w.thread !== t.id);
  return t;
}

export function addWaiting(st, thread, text) {
  if (!oneLine(text)) throw new Error("the text is empty");
  const w = { id: nextId(st, st.waiting, "Q"), thread: thread ? findThread(st, thread).id : "", text: oneLine(text), date: today() };
  st.waiting.push(w);
  return w;
}

export function endWaiting(st, id) {
  const before = st.waiting.length;
  st.waiting = st.waiting.filter((w) => w.id !== String(id || "").toUpperCase());
  if (before === st.waiting.length) throw new Error(`there is no waiting item ${id}`);
  return true;
}
