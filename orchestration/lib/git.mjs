// Git and GitHub, run by the runner only. Agents never commit, push or merge: the runner commits what
// they leave in the worktree, so "changed nothing" is a fact read from git, not a claim.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

const SCRIPT_AUTHOR = ["-c", "user.name=Orchestration", "-c", "user.email=orchestration@localhost"];

export function git(cwd, args, { input } = {}) {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim(), status: r.status };
}

export function gh(cwd, args, env = process.env) {
  const bin = env.ORCHESTRATION_GH_BIN || "gh";
  const r = spawnSync(bin, args, { cwd, encoding: "utf8", env, shell: process.platform === "win32" && !/\.exe$/i.test(bin), windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || r.error?.message || "").trim() };
}

export const head = (wt) => git(wt, ["rev-parse", "HEAD"]).out;
export const dirty = (wt) => git(wt, ["status", "--porcelain"]).out !== "";
export const unmerged = (wt) => git(wt, ["diff", "--name-only", "--diff-filter=U"]).out.split("\n").filter(Boolean);
export const merging = (wt) => git(wt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok;

// Commits everything left in the worktree. Uses the repository's own identity when it has one.
export function commitAll(wt, message) {
  git(wt, ["add", "-A"]);
  const who = git(wt, ["config", "user.email"]).ok ? [] : SCRIPT_AUTHOR;
  if (merging(wt)) return git(wt, [...who, "commit", "--no-edit", "--no-verify"]);
  if (!git(wt, ["diff", "--cached", "--quiet"]).ok) return git(wt, [...who, "commit", "--no-verify", "-m", message]);
  return { ok: true, out: "", err: "" };
}

export function changedFiles(wt, from) {
  return git(wt, ["diff", "--name-only", `${from}...HEAD`]).out.split("\n").filter(Boolean);
}

export function diffStat(wt, from) {
  return git(wt, ["diff", "--stat", `${from}...HEAD`]).out;
}

export function remoteHasBranch(repo, branch) {
  return git(repo, ["ls-remote", "--exit-code", "--heads", "origin", branch]).ok;
}

export function localHasBranch(repo, branch) {
  return git(repo, ["rev-parse", "-q", "--verify", `refs/heads/${branch}`]).ok;
}

// The runner runs the task's check commands itself, so their output can't be summarised away.
// No time limit: the Orchestrator watches for a hung check.
export function runCheck(command, cwd, { logFile, onStart } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, { cwd, shell: true, windowsHide: true, env: process.env });
    if (logFile) writeFileSync(logFile, "");
    if (onStart && child.pid) onStart(child.pid);
    let out = "";
    const keep = (d) => {
      if (logFile) appendFileSync(logFile, d);
      if (out.length < 400_000) out += d;
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("close", (code, signal) => {
      resolve({ code, signal, out, seconds: ((Date.now() - started) / 1000).toFixed(1) });
    });
    child.on("error", (e) => {
      resolve({ code: null, out: `could not start: ${e.message}`, seconds: "0" });
    });
  });
}
