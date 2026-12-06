#!/usr/bin/env node
// The Orchestration runner. The Orchestrator (the chat where /orchestration was typed) calls it; it starts
// every other agent, runs every check that needs no model, opens and merges the PRs, and ends each
// answer with one `next:` line.
//
//   node orchestrate.mjs new    --repo <path> --family claude|codex|gemini --title <text> [--base <branch>]
//   node orchestrate.mjs build  --dir <run folder> [--retry T001,T002]
//   node orchestrate.mjs finish --dir <run folder>
//   node orchestrate.mjs wait   --dir <run folder>                  (keep waiting for a build that is still going)
//   node orchestrate.mjs heartbeat --dir <run folder>               (tell the Watcher you are alive; every 15 minutes)
//   node orchestrate.mjs status --dir <run folder>
//   node orchestrate.mjs stop   --dir <run folder>
//   node orchestrate.mjs agents --dir <run folder>                  (the agents running now, and the Watcher's report)
//   node orchestrate.mjs restart --dir <run folder> --agent <name>  (restart a hung agent or check command)
//
// Add --json to any command for a machine-readable answer.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentLines, killAll, killTree, listAgents, restartAgent, trackStarts, useRegistry } from "../committee/lib/launch.mjs";
import { heartbeat, watchOff } from "../committee/lib/watcher.mjs";
import { alive } from "../committee/lib/state.mjs";
import { FAMILIES, loadOrchestration, runsRoot } from "./lib/config.mjs";
import { gh, git } from "./lib/git.mjs";
import { checkPlan, parsePlan } from "./lib/plan.mjs";
import { reportDir, runAll, taskDir } from "./lib/task.mjs";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);

// The repo's project memory: the run keeps its line in Ongoing work up to date. A memory that cannot
// be written never stops the run.
const memory = await import(new URL("../project-memory/lib/store.mjs", import.meta.url).href).catch(() => null);
const MEMORY_CMD = path.join(HERE, "..", "project-memory", "memory.mjs");
function trackWork(dir, run, text) {
  if (!memory) return;
  const who = memory.byLabel("orchestrator", `run-${String(run.run).padStart(3, "0")}`);
  memory.update(run.repo, (m) => (text === null ? memory.endWork(m, dir) : memory.work(m, dir, text, who))).catch((e) => console.error(`project memory: ${e.message}`));
}
const argv = process.argv.slice(2);
const command = argv[0];
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const asJson = argv.includes("--json");
const cmdLine = (sub, dir, extra = "") => `node "${SELF}" ${sub} --dir "${dir}"${extra}`;
const pad = (n) => String(n).padStart(3, "0");
const readIf = (f) => (existsSync(f) ? readFileSync(f, "utf8").replace(/^﻿/, "") : null);
const registryDir = (dir) => path.join(dir, "agents");
// `build` runs its work in a detached worker, so the Orchestrator's call can return every 14
// minutes (and send its heartbeat) while the work goes on.
const WORKER = process.env.ORCHESTRATION_BUILD_WORKER === "1";
const WAIT_MS = Number(process.env.ORCHESTRATION_WAIT_MS ?? 14 * 60_000);
const answerFile = (dir) => path.join(dir, "build-answer.txt");
if (WORKER && opt("dir")) process.on("exit", (code) => writeFileSync(`${answerFile(path.resolve(opt("dir")))}.code`, String(process.exitCode ?? code ?? 0)));

function answer(ok, lines, next, data = {}) {
  if (asJson) process.stdout.write(JSON.stringify({ ok, ...data, lines, next }, null, 2) + "\n");
  else process.stdout.write([...lines, `next: ${next}`].join("\n") + "\n");
  process.exitCode = ok ? 0 : 1;
  return ok;
}

function settings() {
  const loaded = loadOrchestration();
  if (!loaded.ok) {
    answer(false, ["The orchestration settings have problems:", ...loaded.errors.map((e) => `- ${e}`)], `ask the user to fix them in the settings screen (or in ${loaded.file}), then run the same command again.`);
    return null;
  }
  return loaded;
}

// ---- run.json ---------------------------------------------------------------------------------

const runFile = (dir) => path.join(dir, "run.json");
const loadRun = (dir) => (existsSync(runFile(dir)) ? JSON.parse(readFileSync(runFile(dir), "utf8")) : null);

// A `stop` from another shell marks the file; a save never overwrites that mark.
function saveRun(dir, run) {
  if (loadRun(dir)?.stopped) run.stopped = true;
  const tmp = `${runFile(dir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(run, null, 2) + "\n");
  renameSync(tmp, runFile(dir));
}

function getRun() {
  const dir = opt("dir") && path.resolve(opt("dir"));
  if (!dir || !existsSync(dir)) {
    answer(false, [`No run folder at ${dir || "(none given)"}.`], "pass --dir with the folder that `new` printed.");
    return {};
  }
  const run = loadRun(dir);
  if (!run) {
    const finished = existsSync(path.join(dir, "outcome.md"));
    answer(false, [finished ? "This run is finished." : "This folder has no run.json, so it is not a running orchestration."], finished ? `tell the user the result in ${path.join(dir, "outcome.md")}.` : "check the folder path.");
    return {};
  }
  // Every command the Orchestrator runs is also its heartbeat to the Watcher.
  if (!WORKER) heartbeat(dir, "orchestration");
  return { dir, run };
}

function lock(dir, run, what) {
  if (run.lock && run.lock.pid !== process.pid && alive(run.lock.pid)) return `another command ("${run.lock.command}", process ${run.lock.pid}) is still running on this run`;
  run.lock = { pid: process.pid, command: what, at: new Date().toISOString() };
  saveRun(dir, run);
  return null;
}

function unlock(dir, run) {
  if (!existsSync(runFile(dir))) return;
  delete run.lock;
  run.agents = [];
  saveRun(dir, run);
}

function createRunDir(root) {
  mkdirSync(root, { recursive: true });
  let n = Math.max(0, ...readdirSync(root).map((name) => Number((/^run-(\d+)$/.exec(name) || [])[1]) || 0)) + 1;
  for (;;) {
    const dir = path.join(root, `run-${pad(n)}`);
    try {
      mkdirSync(dir);
      return { n, dir };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      n += 1;
    }
  }
}

const slugify = (text) =>
  String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30)
    .replace(/-+$/, "") || "run";

// ---- new --------------------------------------------------------------------------------------

function cmdNew() {
  const s = settings();
  if (!s) return;
  const repo = opt("repo") && path.resolve(opt("repo"));
  // COMPAT(lead-flag): --lead was the old name of --family; remove after 2027-03-01.
  const family = opt("family") ?? opt("lead");
  if (!repo || !existsSync(repo) || !statSync(repo).isDirectory()) return answer(false, [`No folder at ${repo || "(none given)"}.`], "pass --repo with the repository to build in.");
  if (!FAMILIES.includes(family)) return answer(false, ["--family must be claude, codex or gemini: the family of the model you are."], "run new again with --family claude, --family codex or --family gemini.");
  const top = git(repo, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return answer(false, [`${repo} is not a git repository.`], "pass --repo with a git repository.");
  const base = opt("base") || s.orch.baseBranch;
  if (!git(repo, ["remote", "get-url", "origin"]).ok) return answer(false, ["The repository has no remote called origin, so PRs cannot be opened."], "ask the user which GitHub repository this is, then add it as origin.");
  if (!git(repo, ["ls-remote", "--exit-code", "--heads", "origin", base]).ok) return answer(false, [`origin has no branch ${base}.`], "ask the user which branch the PRs should go into, then run new again with --base.");
  const auth = gh(repo, ["auth", "status"]);
  if (!auth.ok) return answer(false, [`The GitHub CLI is not signed in or not installed: ${auth.err.split("\n")[0]}`], "ask the user to install gh and run `gh auth login`, then run new again.");
  const title = opt("title") || "";
  const slug = slugify(title);
  const { n, dir } = createRunDir(path.join(runsRoot(s.orch), path.basename(top.out)));
  const d = new Date();
  const prefix = `orch-${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${slug}`;
  const run = { version: 1, run: n, repo: top.out, family, title, base, prefix, tasks: {}, created: d.toISOString() };
  saveRun(dir, run);
  // What a replacement Orchestrator is told if the Watcher has to start one.
  writeFileSync(
    path.join(dir, "respawn.md"),
    [
      "Role: Orchestrator",
      "",
      `You take over Orchestration run ${n} in ${dir}: the previous Orchestrator stopped responding. Use the orchestration skill (${path.join(HERE, "SKILL.md")}); everything so far is in that folder (request.md, plan.md, run.json).`,
      `Start with: ${cmdLine("status", dir)}`,
      "Then continue as its next: line says. If a build is still going, run wait rather than build.",
    ].join("\n") + "\n",
  );
  heartbeat(dir, "orchestration");
  trackWork(dir, run, `Orchestration run ${n}${title ? `: ${title}` : ""}. Planning.`);
  return answer(
    true,
    [`Run ${n} created: ${dir}`, `PRs go into ${base}. Branches are named ${prefix}/T001 and so on.`],
    `write ${path.join(dir, "request.md")} (what the user asked for, in their words, and their answers to your questions) and ${path.join(dir, "plan.md")} (the tasks, in the format the skill describes). Then run: ${cmdLine("build", dir)}`,
    { dir, run: n, base, prefix },
  );
}

// ---- build ------------------------------------------------------------------------------------

async function cmdBuild() {
  if (!WORKER) return startBuild();
  const s = settings();
  if (!s) return;
  const { dir, run } = getRun();
  if (!dir) return;
  if (run.stopped) return answer(false, ["This run was stopped."], `run: ${cmdLine("finish", dir)}`);
  const requestPath = path.join(dir, "request.md");
  const planPath = path.join(dir, "plan.md");
  if (!(readIf(requestPath) || "").trim()) return answer(false, [`${requestPath} is missing or empty.`], "write it first: the user's request in their words, and their answers.");
  const text = readIf(planPath) || "";
  if (!text.trim()) return answer(false, [`${planPath} is missing or empty.`], "write the plan first.");
  const plan = parsePlan(text);
  const finished = Object.entries(run.tasks).filter(([, t]) => t.state === "merged").map(([id]) => id);
  const problems = checkPlan(plan, { taken: finished });
  if (problems.length) return answer(false, ["plan.md has problems:", ...problems.map((p) => `- ${p}`)], `fix plan.md, then run: ${cmdLine("build", dir)}`);
  const retry = (opt("retry") || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
  for (const t of plan.tasks) {
    const st = run.tasks[t.id];
    if (!st) run.tasks[t.id] = { state: "pending", attempt: 1 };
    else if (retry.includes(t.id) && ["failed", "escalated", "skipped", "stopped"].includes(st.state)) {
      if (st.worktree) git(run.repo, ["worktree", "remove", "--force", st.worktree]);
      run.tasks[t.id] = { state: "pending", attempt: (st.attempt || 1) + 1, previous: st.reason || st.state };
    } else if (st.state === "running") st.state = "pending";
  }
  // Tasks a later plan dropped are left out of the run.
  for (const id of Object.keys(run.tasks)) if (!plan.tasks.some((t) => t.id === id) && run.tasks[id].state !== "merged") delete run.tasks[id];
  for (const id of retry) if (!run.tasks[id] || run.tasks[id].state !== "pending") return answer(false, [`${id} cannot be retried: it is ${run.tasks[id]?.state || "not in the plan"}.`], `retry only failed, escalated, skipped or stopped tasks.`);
  const pending = Object.values(run.tasks).filter((t) => t.state === "pending").length;
  if (!pending) return answer(true, ["Nothing to build: no task is pending."], finishNext(dir, run));
  const locked = lock(dir, run, "build");
  if (locked) return answer(false, [`build did not start: ${locked}.`], "wait for it to finish; do not start a second one.");
  const save = () => saveRun(dir, run);
  trackStarts((pid) => {
    run.agents = [...(run.agents || []), pid];
    save();
  });
  const stopped = () => Boolean(loadRun(dir)?.stopped || run.stopped);
  const registry = registryDir(dir);
  useRegistry(registry, stopped);
  const ctx = { dir, run, plan, orch: s.orch, cfg: s.config, save, stopped, registry };
  try {
    await runAll(ctx);
  } finally {
    unlock(dir, run);
  }
  return answer(true, summary(dir, run, plan), finishNext(dir, run), { tasks: run.tasks });
}

// The Orchestrator's `build`: starts the worker (unless one is running) and waits for it.
async function startBuild() {
  const { dir, run } = getRun();
  if (!dir) return;
  if (run.lock && alive(run.lock.pid)) return waitBuild(dir, run.lock.pid);
  rmSync(answerFile(dir), { force: true });
  const out = openSync(answerFile(dir), "w");
  const child = spawn(process.execPath, [SELF, ...argv], { detached: true, stdio: ["ignore", out, out], windowsHide: true, env: { ...process.env, ORCHESTRATION_BUILD_WORKER: "1" } });
  child.unref();
  return waitBuild(dir, child.pid);
}

async function cmdWait() {
  const { dir, run } = getRun();
  if (!dir) return;
  if (run.lock && alive(run.lock.pid)) return waitBuild(dir, run.lock.pid);
  if (existsSync(answerFile(dir))) return waitBuild(dir, null);
  return answer(true, ["Nothing is building."], finishNext(dir, run));
}

// Waits up to 14 minutes. A finished build prints the worker's own answer; one still going prints
// where it stands, and the Orchestrator runs wait again.
async function waitBuild(dir, pid) {
  const until = Date.now() + WAIT_MS;
  while (pid && alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 1000));
  if (pid && alive(pid)) {
    const run = loadRun(dir) || {};
    const plan = parsePlan(readIf(path.join(dir, "plan.md")) || "");
    return answer(true, ["Still building:", ...summary(dir, run, plan)], `run: ${cmdLine("wait", dir)}`, { building: true, tasks: run.tasks });
  }
  const text = readIf(answerFile(dir));
  rmSync(answerFile(dir), { force: true });
  if (!text || !text.trim()) {
    const run = loadRun(dir) || {};
    return answer(false, ["The build ended without an answer."], `see where it stands: ${cmdLine("status", dir)}`, { tasks: run.tasks });
  }
  process.stdout.write(text);
  const code = readIf(`${answerFile(dir)}.code`);
  rmSync(`${answerFile(dir)}.code`, { force: true });
  process.exitCode = code === null ? 0 : Number(code) || 0;
}

function heartbeatCmd() {
  const { dir, run } = getRun();
  if (!dir) return;
  return answer(true, ["Heartbeat sent."], run.lock && alive(run.lock.pid) ? `run: ${cmdLine("wait", dir)}` : finishNext(dir, run));
}

function summary(dir, run, plan) {
  const lines = [];
  for (const t of plan.tasks) {
    const st = run.tasks[t.id];
    if (!st) continue;
    const extra = st.state === "merged" ? ` ${st.pr}` : st.reason ? `: ${st.reason}` : "";
    lines.push(`${t.id} ${t.title}: ${st.state}${st.handoffs ? ` after ${st.handoffs} handoff(s)` : ""}${extra}`);
  }
  return lines;
}

function finishNext(dir, run) {
  const states = Object.values(run.tasks).map((t) => t.state);
  const escalated = Object.entries(run.tasks).filter(([, t]) => t.state === "escalated").map(([id]) => id);
  const merged = states.filter((x) => x === "merged").length;
  trackWork(dir, run, `Orchestration run ${run.run}${run.title ? `: ${run.title}` : ""}. ${merged} of ${states.length} tasks merged${escalated.length ? `, ${escalated.length} waiting on the Orchestrator` : ""}.`);
  const report = merged ? `write ${path.join(dir, "report.html")} from the task reports in tasks/T*/report/ (the skill says how), then run: ${cmdLine("finish", dir)}` : `run: ${cmdLine("finish", dir)}`;
  if (escalated.length) return `read the escalation of ${escalated.join(", ")} (tasks/<id>/escalation.md or the reason above). An Implementer or Reviewer that was unsure is asking you: look in the project memory first (node ${MEMORY_CMD} show --repo ${run.repo}), then the plan and the code. If you can answer it, or it is an ordinary defect or a gap in the plan, write the answer into plan.md, then build --retry ${escalated.join(",")}. If your answer is a decision, also record it in the memory (the orchestration skill says how). If it needs a decision the user or the Committee must make, leave it escalated. Then ${report}`;
  if (states.some((x) => x === "failed")) return `tell the user which tasks failed and why. To try a failed task again after fixing its plan, run build --retry <ids>. Otherwise ${report}`;
  return report;
}

// ---- finish -----------------------------------------------------------------------------------

function cmdFinish() {
  const s = settings();
  if (!s) return;
  const { dir, run } = getRun();
  if (!dir) return;
  if (run.lock && alive(run.lock.pid) && run.lock.pid !== process.pid) return answer(false, [`"${run.lock.command}" is still running.`], "wait for it to finish.");
  const plan = parsePlan(readIf(path.join(dir, "plan.md")) || "");
  const order = plan.tasks.map((t) => t.id).filter((id) => run.tasks[id]);
  const merged = order.filter((id) => run.tasks[id].state === "merged");
  const pending = order.filter((id) => ["pending", "running"].includes(run.tasks[id].state));
  if (pending.length && !run.stopped) return answer(false, [`${pending.join(", ")} not built yet.`], `run: ${cmdLine("build", dir)}`);
  const htmlPath = path.join(dir, "report.html");
  let reportLine = "No task merged, so there is no report.";
  if (merged.length) {
    const html = readIf(htmlPath);
    if (!html) return answer(false, [`${htmlPath} is missing.`], "write it as the skill describes, one <section> per merged task in plan order, then run finish again.");
    const sections = (html.match(/<section\b/gi) || []).length;
    if (sections !== merged.length) return answer(false, [`report.html has ${sections} <section>(s) but ${merged.length} task(s) merged (${merged.join(", ")}).`], "write one <section> per merged task, in plan order, then run finish again.");
    const args = [path.join(HERE, "build-report.mjs"), dir];
    for (const id of merged) {
      const n = (/\/pull\/(\d+)/.exec(run.tasks[id].pr || "") || [])[1];
      if (n) args.push("--pr", n);
    }
    merged.forEach((id, i) => {
      const rd = reportDir(dir, id);
      const video = existsSync(rd) ? readdirSync(rd, { recursive: true }).map(String).find((f) => /\.(webm|mp4|mov)$/i.test(f)) : null;
      if (video) args.push("--video", `${i + 1}=${path.relative(dir, path.join(rd, video))}`);
    });
    const built = spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true, env: process.env });
    if (built.status === 0) {
      for (const id of merged) rmSync(reportDir(dir, id), { recursive: true, force: true });
      reportLine = `Report: ${(built.stdout || "").trim()}`;
    } else if (built.status === 2) {
      reportLine = `The report could not be built on this machine (${(built.stderr || "").trim()}). report.html and the task reports were kept.`;
    } else {
      return answer(false, ["Building the report failed:", (built.stderr || built.stdout || "").trim().split("\n").slice(-5).join("\n")], "fix report.html (usually a picture path or the diagram scene), then run finish again.");
    }
  }
  // Working folders of finished tasks go; failed ones keep their worktree and notes as evidence.
  for (const id of order) {
    const st = run.tasks[id];
    if (st.state === "merged") {
      const td = taskDir(dir, id);
      if (existsSync(td)) for (const name of readdirSync(td)) if (name !== "report") rmSync(path.join(td, name), { recursive: true, force: true });
    }
  }
  const status = run.stopped ? "stopped" : order.every((id) => run.tasks[id].state === "merged") ? "shipped" : order.some((id) => run.tasks[id].state === "escalated") ? "escalated" : merged.length ? "partly-shipped" : "failed";
  const leftovers = order.filter((id) => run.tasks[id].state !== "merged").map((id) => ({ task: id, state: run.tasks[id].state, branch: run.tasks[id].branch || null, worktree: run.tasks[id].worktree || null, reason: run.tasks[id].reason || null }));
  const escalations = order.filter((id) => run.tasks[id].state === "escalated").map((id) => `- ${id}: ${readIf(path.join(taskDir(dir, id), "escalation.md"))?.trim() || run.tasks[id].reason}`);
  const outcome = [
    `# Orchestration run ${run.run}${run.title ? `: ${run.title}` : ""}`,
    "",
    `status: ${status}`,
    "",
    ...order.map((id) => {
      const st = run.tasks[id];
      const t = plan.tasks.find((x) => x.id === id);
      return `- ${id} ${t.title}: ${st.state}${st.pr ? ` (${st.pr})` : ""}${st.reason && st.state !== "merged" ? `. ${st.reason}` : ""}`;
    }),
    "",
    reportLine,
    escalations.length ? `\n## Escalated questions\n\n${escalations.join("\n")}` : "",
    "",
    "## Leftovers",
    "",
    "```json",
    JSON.stringify({ tasks: leftovers }, null, 2),
    "```",
    "",
  ].join("\n");
  writeFileSync(path.join(dir, "outcome.md"), outcome);
  try {
    rmdirSync(path.join(dir, "worktrees"));
  } catch {
    /* kept: a failed task's worktree is still in it */
  }
  rmSync(runFile(dir), { force: true });
  watchOff(dir);
  trackWork(dir, run, null);
  return answer(true, [`Run ${run.run}: ${status}.`, reportLine], `tell the user the result: ${path.join(dir, "outcome.md")}. Name every PR, and any task that did not merge with its reason.`, { status });
}

// ---- status and stop --------------------------------------------------------------------------

function cmdStatus() {
  const { dir, run } = getRun();
  if (!dir) return;
  const plan = parsePlan(readIf(path.join(dir, "plan.md")) || "");
  const lines = [`Run ${run.run}${run.title ? ` (${run.title})` : ""}, PRs into ${run.base}.`, ...summary(dir, run, plan)];
  if (run.lock) lines.push(`Running now: ${run.lock.command}.`);
  return answer(true, lines, run.lock ? "wait for the running command." : run.stopped ? `run: ${cmdLine("finish", dir)}` : finishNext(dir, run));
}

function cmdStop() {
  const { dir, run } = getRun();
  if (!dir) return;
  const { lock: held, agents = [] } = run;
  run.stopped = true;
  run.agents = [];
  writeFileSync(runFile(dir), JSON.stringify(run, null, 2) + "\n");
  watchOff(dir);
  for (const pid of agents) killTree(pid);
  if (held && held.pid !== process.pid) {
    const until = Date.now() + 15000;
    while (alive(held.pid) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    if (alive(held.pid)) killTree(held.pid);
    const after = loadRun(dir) || run;
    after.stopped = true;
    delete after.lock;
    after.agents = [];
    for (const t of Object.values(after.tasks || {})) if (["pending", "running"].includes(t.state)) t.state = "stopped";
    writeFileSync(runFile(dir), JSON.stringify(after, null, 2) + "\n");
  }
  return answer(true, ["Every agent of this run was stopped. Merged PRs stay merged."], `run: ${cmdLine("finish", dir)}`);
}

// ---- agents and restart -----------------------------------------------------------------------

// The agents and check commands of this run working now, with the Watcher's last report, so the
// Orchestrator can judge whether one is hung.
function cmdAgents() {
  const { dir } = getRun();
  if (!dir) return;
  const agents = listAgents(registryDir(dir));
  const watch = readIf(path.join(dir, "watch.md"));
  const lines = [...(watch ? ["watch.md (the Watcher's last report):", ...watch.trim().split(/\r?\n/).slice(0, 60).map((l) => `  ${l}`), ""] : []), ...agentLines(agents)];
  return answer(
    true,
    lines,
    agents.length
      ? `if one is hung (the Watcher says STUCK, or its log has stopped changing and it is not waiting on a command that is still working), run: ${cmdLine("restart", dir, " --agent <name>")}. If the Watcher's last check is more than 15 minutes old, restart the watcher the same way. Otherwise keep waiting for build.`
      : "wait for build, or continue as its answer says.",
    { agents },
  );
}

// Kills one running agent or check command; build starts it again.
function cmdRestart() {
  const { dir } = getRun();
  if (!dir) return;
  const name = opt("agent");
  const running = listAgents(registryDir(dir));
  // A restarted agent runs on as <name>-restartN, so the plain name finds it too.
  const target = running.find((a) => a.name === name) || running.filter((a) => name && a.name.startsWith(`${name}-restart`)).pop();
  if (!target || !restartAgent(registryDir(dir), target.name)) return answer(false, [`No running agent named ${name || "(none given)"}.`], `see the running agents: ${cmdLine("agents", dir)}`);
  return answer(true, [`${target.name} was stopped; build starts it again.`], `check again in a while: ${cmdLine("agents", dir)}`);
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    killAll();
    process.exit(130);
  });
}

const commands = { new: cmdNew, build: cmdBuild, wait: cmdWait, heartbeat: heartbeatCmd, finish: cmdFinish, status: cmdStatus, stop: cmdStop, agents: cmdAgents, restart: cmdRestart };
if (!commands[command]) {
  process.stdout.write(readFileSync(SELF, "utf8").split("\n").slice(1, 18).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n");
  process.exitCode = 2;
} else {
  await commands[command]();
}
