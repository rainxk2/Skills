// run.json: the runner's own state for one judgement. It names no models. It is deleted when a
// judgement finishes cleanly and kept when it crashes or is stopped, so the run can be inspected.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const runFile = (dir) => path.join(dir, "run.json");
export const pad = (n) => String(n).padStart(3, "0");

export function loadRun(dir) {
  const file = runFile(dir);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

export function saveRun(dir, run) {
  const tmp = `${runFile(dir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(run, null, 2) + "\n");
  renameSync(tmp, runFile(dir));
}

export function deleteRun(dir) {
  rmSync(runFile(dir), { force: true });
}

export function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// One runner command at a time per judgement. Returns null when the lock is taken by this process.
export function acquire(dir, run, command) {
  if (run.lock && run.lock.pid !== process.pid && alive(run.lock.pid)) {
    return `another committee command ("${run.lock.command}", process ${run.lock.pid}) is still running on this judgement`;
  }
  run.lock = { pid: process.pid, command, at: new Date().toISOString() };
  saveRun(dir, run);
  return null;
}

export function release(dir, run) {
  if (!existsSync(runFile(dir))) return;
  // A `stop` from another process may have marked the file since this one loaded it.
  if (loadRun(dir)?.stopped) run.stopped = true;
  delete run.lock;
  run.agents = [];
  saveRun(dir, run);
}

// Numbers are the highest existing plus one; creating the folder is the lock, so two judgements
// started at once never share a number.
export function createJudgementDir(root) {
  mkdirSync(root, { recursive: true });
  let n = Math.max(0, ...readdirSync(root).map((name) => Number((/^judgement-(\d+)$/.exec(name) || [])[1]) || 0)) + 1;
  for (;;) {
    const dir = path.join(root, `judgement-${pad(n)}`);
    try {
      mkdirSync(dir);
      return { n, dir };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      n += 1;
    }
  }
}

export const roundDir = (dir, n) => path.join(dir, `round-${n}`);
export const seatDir = (dir, n, seat) => path.join(roundDir(dir, n), seat);
export const evidencePath = (dir, n, seat) => path.join(seatDir(dir, n, seat), "evidence.md");
export const handoffPath = (dir, n, seat) => path.join(seatDir(dir, n, seat), "handoff.md");
// Research mode: each seat keeps one work folder for the whole judgement, so code, saved pages and
// experiment outputs carry from round to round like the handoff does.
export const workDir = (dir, seat) => path.join(dir, "work", seat);
export const ledgerPath = (dir) => path.join(dir, "runs.jsonl");

export function roundState(run, n) {
  if (!run.rounds[n]) run.rounds[n] = { seats: { c1: { state: "pending", restarts: 0 }, c2: { state: "pending", restarts: 0 } }, checked: false, failures: { c1: 0, c2: 0 } };
  return run.rounds[n];
}

export function lastCompleteRound(run) {
  return Math.max(0, ...Object.entries(run.rounds).filter(([, r]) => r.checked).map(([n]) => Number(n)));
}
