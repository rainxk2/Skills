#!/usr/bin/env node
// The Arbiter Loop runner. The Arbiter (the chat where /arbiter-loop was typed) calls it between
// Committee judgements. It hands the agreed plan items to a fresh Orchestrator (the
// orchestration.orchestrator model), waits for the run, and opens another judgement only when the
// Orchestrator writes down a question for the Committee.
//
//   node loop.mjs new    --repo <path> --arbiter claude|codex --title <text> [--base <branch>]
//   node loop.mjs next   --dir <loop folder>
//   node loop.mjs status --dir <loop folder>
//   node loop.mjs stop   --dir <loop folder>
//   node loop.mjs agents --dir <loop folder>                  (the Orchestrator running now)
//   node loop.mjs restart --dir <loop folder> --agent <name>  (restart it when it is hung)
//
// Add --json to any command for a machine-readable answer.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseVerdict, planStatus, readIfExists } from "../committee/lib/checks.mjs";
import { FAMILIES, expandHome, loadConfig, resolveRole } from "../committee/lib/config.mjs";
import { agentLines, killAll, killTree, listAgents, restartAgent, runAgent, trackStarts } from "../committee/lib/launch.mjs";
import { alive, pad } from "../committee/lib/state.mjs";
import { loadOrchestration } from "../orchestration/lib/config.mjs";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const COMMITTEE = path.join(HERE, "..", "committee", "committee.mjs");
const ORCHESTRATE = path.join(HERE, "..", "orchestration", "orchestrate.mjs");
const ORCH_SKILL = path.join(HERE, "..", "orchestration", "SKILL.md");
const argv = process.argv.slice(2);
const command = argv[0];
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const asJson = argv.includes("--json");
const cmdLine = (sub, dir) => `node "${SELF}" ${sub} --dir "${dir}"`;

function answer(ok, lines, next, data = {}) {
  if (asJson) process.stdout.write(JSON.stringify({ ok, ...data, lines, next }, null, 2) + "\n");
  else process.stdout.write([...lines, `next: ${next}`].join("\n") + "\n");
  process.exitCode = ok ? 0 : 1;
  return ok;
}

// ---- settings ---------------------------------------------------------------------------------

// The "loop" part of ~/.committee/config.json: how many judgements one Loop may hold. The model that
// runs each Orchestration is the Orchestrator, orchestration.orchestrator. There are no time
// limits: the Loop runs unattended.
export const LOOP_DEFAULTS = { maxJudgements: 3, loopsDir: null };

export function loadLoop(env = process.env) {
  const loaded = loadConfig(env);
  if (!loaded.ok) return loaded;
  const orch = loadOrchestration(env);
  if (!orch.ok) return orch;
  const raw = loaded.config.loop && typeof loaded.config.loop === "object" ? loaded.config.loop : {};
  const loop = { ...LOOP_DEFAULTS, ...raw };
  delete loop.lead;
  const errors = [];
  const models = loaded.config.models || {};
  // COMPAT(loop-lead): an older config names the Orchestrator as loop.lead; remove after 2027-03-01.
  const ref = loaded.config.orchestration?.orchestrator ?? raw.lead;
  if (ref === null || ref === undefined || ref === "") {
    errors.push(`orchestration.orchestrator must name a model from models (${Object.keys(models).join(", ") || "none listed"}): the Orchestrator that runs each Orchestration`);
    loop.orchestrator = null;
  } else loop.orchestrator = resolveRole(ref, models, "orchestration.orchestrator", errors);
  if (loop.orchestrator && !FAMILIES.includes(loop.orchestrator.family)) errors.push('orchestration.orchestrator must be a "claude" or "codex" model');
  if (!Number.isInteger(loop.maxJudgements) || loop.maxJudgements < 1 || loop.maxJudgements > 10) errors.push("loop.maxJudgements must be a whole number from 1 to 10");
  if (errors.length) return { ok: false, file: loaded.file, errors };
  return { ok: true, file: loaded.file, config: loaded.config, loop };
}

function settings() {
  const loaded = loadLoop();
  if (!loaded.ok) {
    answer(false, ["The Loop settings have problems:", ...loaded.errors.map((e) => `- ${e}`)], "ask the user to fix them in the Arbiter panel, then run the same command again. Do not open the config yourself.");
    return null;
  }
  return loaded;
}

export function loopsRoot(loop, env = process.env) {
  if (loop.loopsDir) return path.resolve(expandHome(loop.loopsDir));
  if (env.ARBITER_LOOPS) return path.resolve(expandHome(env.ARBITER_LOOPS));
  const docs = path.join(homedir(), "Documents");
  return existsSync(docs) ? path.join(docs, "Loop") : path.join(homedir(), ".local", "share", "arbiter-loop");
}

// ---- loop.json --------------------------------------------------------------------------------

// loop.json is the Loop's record and is kept when it ends: each step is one judgement and, when it
// agreed on something, the Orchestration run that built it.
const loopFile = (dir) => path.join(dir, "loop.json");
const registryDir = (dir) => path.join(dir, "agents");
const loadLoopState = (dir) => (existsSync(loopFile(dir)) ? JSON.parse(readFileSync(loopFile(dir), "utf8")) : null);
const waitingPath = (dir) => path.join(dir, "waiting.md");
const passDir = (dir, i) => path.join(dir, `pass-${i + 1}`);
const questionPath = (dir, i) => path.join(passDir(dir, i), "question.md");

function saveLoop(dir, state) {
  // A `stop` from another shell marks the file; a save never overwrites that mark.
  if (loadLoopState(dir)?.stopped) state.stopped = true;
  const tmp = `${loopFile(dir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, loopFile(dir));
}

function getLoop() {
  const dir = opt("dir") && path.resolve(opt("dir"));
  const state = dir && loadLoopState(dir);
  if (!state) {
    answer(false, [`No Loop at ${dir || "(none given)"}.`], "pass --dir with the folder that `new` printed.");
    return {};
  }
  return { dir, state };
}

function createLoopDir(root) {
  mkdirSync(root, { recursive: true });
  let n = Math.max(0, ...readdirSync(root).map((name) => Number((/^loop-(\d+)$/.exec(name) || [])[1]) || 0)) + 1;
  for (;;) {
    const dir = path.join(root, `loop-${pad(n)}`);
    try {
      mkdirSync(dir);
      return { n, dir };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      n += 1;
    }
  }
}

// Runs one of the other runners and returns its JSON answer.
function runner(script, args) {
  const r = spawnSync(process.execPath, [script, ...args, "--json"], { encoding: "utf8", env: process.env });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { ok: false, lines: [`${path.basename(script)} gave no answer: ${(r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" ")}`], next: "" };
  }
}

// A judgement in the Loop runs without time limits. Returns the step, or the runner's refusal.
function startJudgement(dir, state) {
  const n = state.steps.length + 1;
  const made = runner(COMMITTEE, ["new", "--repo", state.repo, "--arbiter", state.arbiter, "--title", `${state.title} (loop ${pad(state.loop)}, judgement ${n})`, "--loop", dir]);
  if (!made.ok) return { refused: made };
  const step = { judgement: made.dir, verdict: null, build: [], waiting: [], run: null, outcome: null, question: null };
  state.steps.push(step);
  saveLoop(dir, state);
  return { step, next: made.next };
}

// ---- new --------------------------------------------------------------------------------------

function cmdNew() {
  const s = settings();
  if (!s) return;
  const repo = opt("repo") && path.resolve(opt("repo"));
  const arbiter = opt("arbiter");
  if (!repo || !existsSync(repo) || !statSync(repo).isDirectory()) return answer(false, [`No folder at ${repo || "(none given)"}.`], "pass --repo with the repository the problem is about.");
  if (!FAMILIES.includes(arbiter)) return answer(false, ["--arbiter must be claude or codex: the family of the model you are."], "run new again with --arbiter claude or --arbiter codex.");
  const top = spawnSync("git", ["-C", repo, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (top.status !== 0) return answer(false, [`${repo} is not a git repository, so Orchestration cannot build in it.`], "pass --repo with a git repository.");
  const title = opt("title") || path.basename(repo);
  const { n, dir } = createLoopDir(path.join(loopsRoot(s.loop), path.basename(repo)));
  const state = { version: 1, loop: n, repo, arbiter, title, base: opt("base") || null, maxJudgements: s.loop.maxJudgements, steps: [], ended: null, created: new Date().toISOString() };
  saveLoop(dir, state);
  const first = startJudgement(dir, state);
  if (first.refused) {
    state.ended = `the first judgement could not start: ${first.refused.lines.join(" ")}`;
    saveLoop(dir, state);
    return answer(false, ["The first judgement could not start:", ...first.refused.lines], first.refused.next || "tell the user what went wrong.");
  }
  return answer(
    true,
    [`Loop ${n} created: ${dir}`, `Judgement 1: ${first.step.judgement}`, `Up to ${s.loop.maxJudgements} judgements. No time limits.`],
    `${first.next} When finish has run, run: ${cmdLine("next", dir)}`,
    { dir, judgement: first.step.judgement, maxJudgements: s.loop.maxJudgements },
  );
}

// ---- next -------------------------------------------------------------------------------------

function end(dir, state, reason) {
  state.ended = reason;
  saveLoop(dir, state);
  const lines = [`Loop ${state.loop} ended: ${reason}.`, ...summary(dir, state)];
  const waiting = existsSync(waitingPath(dir));
  return answer(true, lines, `tell the user how the Loop ended: every PR in the outcome files, and ${waiting ? `what waits for them in ${waitingPath(dir)}` : "that nothing waits for them"}.`, { ended: reason });
}

function summary(dir, state) {
  return state.steps.map((st, i) => {
    const built = st.run ? ` Built items ${st.build.join(", ")} in ${st.run} (${st.outcome || "not finished"}).` : "";
    const waits = st.waiting.length ? ` Waiting on the user: items ${st.waiting.join(", ")}.` : "";
    const q = st.question ? ` Asked the Committee: ${st.question}.` : "";
    return `- Judgement ${i + 1} (${st.judgement}): ${st.verdict || "not finished"}.${built}${waits}${q}`;
  });
}

// What the user gets to decide: the waiting items, the items the audit held, a question past the cap.
function addWaiting(dir, title, lines) {
  if (!lines.length) return;
  const head = existsSync(waitingPath(dir)) ? "" : "# Waiting on you\n\nThe Loop did not build these. Each needs your answer.\n";
  appendFileSync(waitingPath(dir), `${head}\n## ${title}\n\n${lines.join("\n")}\n`);
}

const keptBranch = (judgementDir) => (/built and reviewed on branch (\S+), which is kept/.exec(readIfExists(path.join(judgementDir, "evidence-run", "test.md")) || "") || [])[1] || null;

function requestText(step, plan, verdictPath) {
  const branch = keptBranch(step.judgement);
  return [
    "# Request from the Arbiter Loop",
    "",
    `A Committee judged this; its verdict is ${verdictPath}. Read it for the reasons and the evidence.`,
    "",
    "Build exactly these items from the verdict's plan, and nothing else:",
    "",
    ...plan.build.map((it) => `${it.n}. ${it.text}`),
    "",
    ...(plan.waiting.length || plan.held.length ? [`Do not build plan item ${[...plan.waiting, ...plan.held].map((it) => it.n).sort((a, b) => a - b).join(", ")}, not even partly: ${plan.waiting.length + plan.held.length === 1 ? "it waits" : "they wait"} for the user.`, ""] : []),
    ...(branch ? [`The Committee's evidence test needed code, which was built and reviewed on branch ${branch} (kept, never merged). Reuse it or start from scratch: your choice.`, ""] : []),
    "There is nobody to ask: decide anything left open yourself and write it into the plan.",
    "",
  ].join("\n");
}

function orchestratorPrompt({ repo, runDir, question }) {
  return [
    "Role: Orchestrator",
    "You are the Orchestrator of an Orchestration run that the Arbiter Loop started. It runs unattended: nobody will answer a question, so never ask one.",
    `- The orchestration skill (read it first and follow it as the one in charge of the run): ${ORCH_SKILL}`,
    `- The runner: node "${ORCHESTRATE}"`,
    `- Repository: ${repo}`,
    `- Your run folder, already created: ${runDir}. request.md in it is written and final: never change it.`,
    "",
    "Follow the skill from section 2, with these changes:",
    "1. Skip section 1: the run exists and there is nobody to ask. Decide anything open yourself and write it into the plan.",
    "2. Build only what request.md lists.",
    `3. Escalations (section 4): fix ordinary defects and gaps in the plan as the skill says. If a task escalates on a question that no change to the plan can settle and that the Committee can judge (what is right for this code, decided from evidence in the repository), write it to ${question}: the question in one sentence, then the facts and the files that matter. Write at most one question, and only for a real escalation, never because something could be better. A question only the user can answer (their preference, an account, money) stays in the outcome and does not go in that file.`,
    "4. End with finish (section 5). The run is over when outcome.md exists in the run folder.",
    "5. Watching your agents: nothing has a time limit and the runner restarts a crashed agent every time. Run the long commands in the background and check `status` as the skill says; restart an agent you judge hung. Never end the run because something crashed.",
    "",
    "If plan.md or task folders already exist in the run folder, an earlier Orchestrator stopped partway. Do not start over: run `status` on the run folder and carry on from where it stands.",
  ].join("\n");
}

async function cmdNext() {
  const s = settings();
  if (!s) return;
  const { dir, state } = getLoop();
  if (!dir) return;
  if (state.ended) return answer(false, [`Loop ${state.loop} has already ended: ${state.ended}.`], "tell the user how it ended.");
  const i = state.steps.length - 1;
  const step = state.steps[i];
  if (state.stopped) return end(dir, state, "it was stopped");
  if (step.run) return afterRun(dir, state, i);

  const verdictPath = path.join(step.judgement, "verdict.md");
  const parsed = parseVerdict(readIfExists(verdictPath) || "");
  if (parsed.fields.done !== "true") {
    return answer(false, [`Judgement ${i + 1} has not finished: ${step.judgement}.`], `finish it as the committee skill says (verdict.md, then committee finish), then run: ${cmdLine("next", dir)}`);
  }
  const status = parsed.fields.status;
  step.verdict = status;
  if (["failed-procedural", "stopped"].includes(status)) return end(dir, state, `judgement ${i + 1} ended ${status}${parsed.fields.reason ? `: ${parsed.fields.reason}` : ""}`);
  const plan = planStatus(parsed.body);
  step.build = plan.build.map((it) => it.n);
  step.waiting = [...plan.waiting, ...plan.held].map((it) => it.n).sort((a, b) => a - b);
  addWaiting(dir, `Judgement ${i + 1}: ${verdictPath}`, [...plan.waiting.map((it) => `- Item ${it.n}: ${it.text}`), ...plan.held.map((it) => `- Item ${it.n}: ${it.text} Held by the audit: ${it.why}.`)]);
  saveLoop(dir, state);
  if (!plan.build.length) return end(dir, state, `judgement ${i + 1} left nothing to build`);

  const made = runner(ORCHESTRATE, ["new", "--repo", state.repo, "--family", s.loop.orchestrator.family, "--title", `${state.title} j${i + 1}`, ...(state.base ? ["--base", state.base] : [])]);
  if (!made.ok) return answer(false, ["Orchestration could not start:", ...made.lines], `${made.next || "ask the user to fix it."} Then run: ${cmdLine("next", dir)}`);
  writeFileSync(path.join(made.dir, "request.md"), requestText(step, plan, verdictPath));
  mkdirSync(passDir(dir, i), { recursive: true });
  step.run = made.dir;
  saveLoop(dir, state);
  return runLead(dir, state, i, s);
}

// The Orchestrator is a fresh agent with no time limit. This command returns when the run has its
// outcome. A crashed Orchestrator, or one that exits before the run finished, is started again,
// every time, and carries on the same run.
async function runLead(dir, state, i, s) {
  const step = state.steps[i];
  trackStarts((pid) => {
    state.orchestratorPid = pid;
    saveLoop(dir, state);
  });
  for (let n = 0; !existsSync(path.join(step.run, "outcome.md")) && !loadLoopState(dir)?.stopped; n += 1) {
    if (n) await new Promise((r) => setTimeout(r, Number(process.env.COMMITTEE_RESTART_PAUSE_MS ?? 5000)));
    const res = await runOnceLead(dir, state, i, s, n);
    step.orchestratorLog = res.logFile;
  }
  delete state.orchestratorPid;
  saveLoop(dir, state);
  return afterRun(dir, state, i);
}

function runOnceLead(dir, state, i, s, n) {
  const step = state.steps[i];
  return runAgent(s.loop.orchestrator, {
    launcher: s.config.launcher,
    name: `loop${pad(state.loop)}-orchestrator-${i + 1}${n ? `-again${n}` : ""}`,
    title: `Loop ${pad(state.loop)} Orchestrator ${i + 1}`,
    label: `loop${pad(state.loop)}`,
    cwd: step.run,
    addDirs: [state.repo, dir],
    profile: "orchestrator",
    prompt: orchestratorPrompt({ repo: state.repo, runDir: step.run, question: questionPath(dir, i) }),
    timeoutMs: null,
    registry: registryDir(dir),
    exposeName: true,
    isStopped: () => Boolean(loadLoopState(dir)?.stopped),
  });
}

function afterRun(dir, state, i) {
  const step = state.steps[i];
  if (state.orchestratorPid && alive(state.orchestratorPid)) return answer(false, [`The Orchestrator for judgement ${i + 1} is still running (process ${state.orchestratorPid}).`], "wait for it; do not start a second one.");
  if (state.stopped) return end(dir, state, "it was stopped");
  const outcome = readIfExists(path.join(step.run, "outcome.md"));
  if (!outcome) return runLead(dir, state, i, settings() || {});
  step.outcome = (/^status:\s*(\S+)/m.exec(outcome) || [])[1] || "unknown";
  const qPath = questionPath(dir, i);
  const question = (readIfExists(qPath) || "").trim();
  if (!question) {
    saveLoop(dir, state);
    return end(dir, state, `Orchestration run ${path.basename(step.run)} finished (${step.outcome}) with no question for the Committee`);
  }
  step.question = qPath;
  saveLoop(dir, state);
  if (state.steps.length >= state.maxJudgements) {
    addWaiting(dir, `The Orchestrator's question after judgement ${i + 1}`, [`The Loop had already used its ${state.maxJudgements} judgements. The question (${qPath}):`, "", ...question.split("\n").map((l) => `> ${l}`)]);
    return end(dir, state, `the Orchestrator asked the Committee a question, but the Loop had used its ${state.maxJudgements} judgements`);
  }
  const started = startJudgement(dir, state);
  if (started.refused) return end(dir, state, `the next judgement could not start: ${started.refused.lines.join(" ")}`);
  return answer(
    true,
    [`Orchestration run ${path.basename(step.run)} finished (${step.outcome}). The Orchestrator asked the Committee a question: ${qPath}`, `Judgement ${state.steps.length} of ${state.maxJudgements}: ${started.step.judgement}`],
    `judge the question in ${qPath} as the committee skill says, but ask the user nothing: the Loop is unattended. Write round-1/document.md from the question and the facts the Orchestrator gave, with their files in "## Evidence". ${started.next} When finish has run, run: ${cmdLine("next", dir)}`,
    { judgement: started.step.judgement },
  );
}

// ---- status and stop --------------------------------------------------------------------------

function cmdStatus() {
  const { dir, state } = getLoop();
  if (!dir) return;
  const lines = [`Loop ${state.loop}${state.ended ? ` ended: ${state.ended}` : state.stopped ? " is stopping" : " is running"}.`, ...summary(dir, state)];
  return answer(true, lines, state.ended ? "tell the user how it ended." : `continue: ${cmdLine("next", dir)}`, { ended: state.ended, steps: state.steps });
}

function cmdStop() {
  const { dir, state } = getLoop();
  if (!dir) return;
  state.stopped = true;
  saveLoop(dir, state);
  if (state.orchestratorPid) killTree(state.orchestratorPid);
  const step = state.steps[state.steps.length - 1];
  if (step?.run && existsSync(path.join(step.run, "run.json"))) runner(ORCHESTRATE, ["stop", "--dir", step.run]);
  else if (step && existsSync(path.join(step.judgement, "run.json"))) runner(COMMITTEE, ["stop", "--dir", step.judgement]);
  return answer(true, [`Loop ${state.loop} is stopping. Merged PRs stay merged.`], `if a judgement was running, write its stopped verdict and run committee finish. Then run: ${cmdLine("next", dir)}`);
}

// ---- main -------------------------------------------------------------------------------------

// The Orchestrator running now, for the Arbiter to judge whether it is hung.
function cmdAgents() {
  const { dir } = getLoop();
  if (!dir) return;
  const agents = listAgents(registryDir(dir));
  return answer(true, agentLines(agents), agents.length ? `if it is hung (its log has stopped changing and it is not waiting on a command that is still working), run: node "${SELF}" restart --dir "${dir}" --agent <name>. Otherwise keep waiting for next.` : "wait for the running command, or continue as its answer says.", { agents });
}

function cmdRestart() {
  const { dir } = getLoop();
  if (!dir) return;
  const name = opt("agent");
  if (!name || !restartAgent(registryDir(dir), name)) return answer(false, [`No running agent named ${name || "(none given)"}.`], `see the running agents: ${cmdLine("agents", dir)}`);
  return answer(true, [`${name} was stopped; the Loop starts a fresh Orchestrator that carries on the same run.`], "keep waiting for next.");
}

const commands = { new: cmdNew, next: cmdNext, status: cmdStatus, stop: cmdStop, agents: cmdAgents, restart: cmdRestart };
if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => (killAll(), process.exit(130)));
  if (!commands[command]) answer(false, [`Unknown command: ${command || "(none)"}.`], "use new, next, status or stop.");
  else await commands[command]();
}
