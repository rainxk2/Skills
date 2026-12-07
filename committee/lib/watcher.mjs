#!/usr/bin/env node
// The Watcher: one background process per job folder (a Committee judgement or an Orchestration
// run). Every 5 minutes it looks at every agent the job is running and at the Orchestrator or
// Arbiter in charge of it. It writes no report and stays quiet while everything is fine.
//
// - An agent that looks hung (judged by the watcher model from its latest output): the Watcher
//   messages the Orchestrator or Arbiter, who decides whether to restart it. Crashes need no
//   Watcher: the runner sees the process end and starts it again at once. An agent that is gone
//   because it finished its task is not reported.
// - The job's runner (the process holding run.json's lock) died while the job was unfinished: the
//   Watcher messages the Orchestrator or Arbiter.
// - The Orchestrator or Arbiter itself: it sends a heartbeat every 15 minutes (`heartbeat()` below,
//   called by every runner command). Paseo shows it ended or errored = dead; Paseo shows it running
//   with no heartbeat for over 20 minutes = hung. Either way the Watcher replaces it, with the same
//   model, and the new one continues from the job folder (respawn.md holds its instructions).
//   Waiting (idle in Paseo, or asking for a permission) is fine: it is waiting for the user.
//
// The Orchestrator or Arbiter in turn keeps the Watcher alive: every heartbeat starts it again if it
// is not running.
//
// A repo's coordinator has a Watcher too (kind "coordinator"; its job folder is the coordinator's
// own folder beside the repo's memory). The coordinator is one long-lived chat, so its rules differ:
// see checkCoordinator below.
//
//   node watcher.mjs --dir <job folder> --kind committee|orchestration|coordinator
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveRole } from "./config.mjs";
import { binary, endPaseoChats, listAgents, resolveCommand, runAgent } from "./launch.mjs";

const SELF = fileURLToPath(import.meta.url);
export const KINDS = ["committee", "orchestration", "coordinator"];
// The coordinator's list of the chats it started sits beside this skill when it is installed.
const shortterm = await import(new URL("../../coordinator/lib/shortterm.mjs", import.meta.url).href).catch(() => null);
const chat = await import(new URL("../../coordinator/lib/paseo.mjs", import.meta.url).href).catch(() => null);
const EVERY_MS = Number(process.env.COMMITTEE_WATCH_EVERY_MS ?? 5 * 60_000);
const HEARTBEAT_LATE_MS = Number(process.env.COMMITTEE_HEARTBEAT_LATE_MS ?? 20 * 60_000);
const WATCHER = "watcher";
const THREAD_LONG_MIN = Number(process.env.COMMITTEE_THREAD_LONG_MIN ?? 15);

const files = (dir) => ({
  pid: path.join(dir, "watcher.json"),
  heartbeat: path.join(dir, "heartbeat.json"),
  off: path.join(dir, "watch-off"),
  respawn: path.join(dir, "respawn.md"),
  seen: path.join(dir, "watcher", "seen.json"),
  log: path.join(dir, "watcher", "watcher.log"),
});
const readJson = (f) => {
  try {
    return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
  } catch {
    return null;
  }
};
const alive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

// ---- called by the runners ----------------------------------------------------------------------

// The Orchestrator's or Arbiter's heartbeat. Every runner command calls it. It records who sent it
// (the Paseo agent id, and the runner registry entry when a runner launched it) and starts the
// Watcher when it is not running.
export function heartbeat(dir, kind, env = process.env) {
  if (!dir || !existsSync(dir)) return;
  const f = files(dir);
  const previous = readJson(f.heartbeat) || {};
  // An agent started by a runner (the Loop's Orchestrator) inherits PASEO_AGENT_ID from the chat
  // that started the runner; that id is not its own, so it is watched through the registry instead.
  const ranByRunner = Boolean(env.COMMITTEE_AGENT_NAME);
  const agentId = ranByRunner ? null : env.PASEO_AGENT_ID?.trim() || previous.agentId || null;
  writeFileSync(
    f.heartbeat,
    JSON.stringify({ at: new Date().toISOString(), agentId, registry: env.COMMITTEE_AGENT_REGISTRY || previous.registry || null, name: env.COMMITTEE_AGENT_NAME || previous.name || null }, null, 2) + "\n",
  );
  if (existsSync(f.off) || env.COMMITTEE_WATCHER_OFF === "1") return;
  const running = readJson(f.pid);
  if (running && alive(running.pid)) return;
  startWatcher(dir, kind, env);
}

export function startWatcher(dir, kind, env = process.env) {
  const f = files(dir);
  mkdirSync(path.dirname(f.log), { recursive: true });
  const out = openSync(f.log, "a");
  const child = spawn(process.execPath, [SELF, "--dir", dir, "--kind", kind], { detached: true, stdio: ["ignore", out, out], windowsHide: true, env });
  child.unref();
  writeFileSync(f.pid, JSON.stringify({ pid: child.pid, kind, started: new Date().toISOString() }, null, 2) + "\n");
}

// The job is over (finished or stopped): the Watcher ends at its next check.
// The run ended: its Watcher stops, and the Paseo chats it kept for Andy to read are put away.
export function watchOff(dir) {
  if (dir && existsSync(dir)) {
    writeFileSync(files(dir).off, new Date().toISOString() + "\n");
    endPaseoChats(dir);
  }
}

// ---- Paseo --------------------------------------------------------------------------------------

function paseo(args, env) {
  const cmd = resolveCommand(binary("paseo", env), args);
  return spawnSync(cmd.file, cmd.args, { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: Boolean(cmd.verbatim), env, timeout: 120_000 });
}

function inspect(id, env) {
  const r = paseo(["inspect", id, "--json"], env);
  if (r.status !== 0) return null;
  try {
    const j = JSON.parse(r.stdout);
    return Array.isArray(j) ? j[0] : j;
  } catch {
    return null;
  }
}

// Sends a message through a file: cmd.exe cannot carry newlines in an argument.
function send(id, text, dir, env) {
  const file = path.join(dir, "watcher", `message-${Date.now()}.md`);
  writeFileSync(file, text);
  const r = paseo(["send", id, "--prompt-file", file, "--no-wait"], env);
  rmSync(file, { force: true });
  return r.status === 0;
}

// With the Paseo launcher an agent's own log is the `paseo run` output, which stays empty until the
// agent ends, so the latest timeline entries come from `paseo logs`.
function paseoTails(titles, env) {
  const ls = paseo(["ls", "-a", "--json"], env);
  let rows = [];
  try {
    rows = JSON.parse(ls.stdout || "[]");
  } catch {
    return {};
  }
  const tails = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    const id = r.agentId || r.id || r.Id;
    const title = r.title || r.Name || r.name;
    if (!id || !title || !titles.includes(title)) continue;
    const logs = paseo(["logs", id, "--tail", "15"], env);
    if (logs.status === 0) tails[title] = String(logs.stdout || "").trim().split(/\r?\n/).filter(Boolean).slice(-15);
  }
  return tails;
}

// ---- one check ----------------------------------------------------------------------------------

function watcherSpec(config, kind) {
  const raw = kind === "orchestration" ? config.orchestration?.watcher : kind === "coordinator" ? config.coordinator?.watcher : config.watcher;
  if (!raw) return null;
  if (typeof raw === "object" && raw.family && raw.model) return raw;
  const errors = [];
  const spec = resolveRole(raw, config.models || {}, kind === "orchestration" ? "orchestration.watcher" : kind === "coordinator" ? "coordinator.watcher" : "watcher", errors);
  return errors.length ? null : spec;
}

export function hangPrompt({ agents, answerPath }) {
  return [
    "Role: watcher",
    "",
    "You watch AI agents that are working on a job right now. For each agent below, decide from its latest output whether it is still working or looks hung.",
    "Hung means: the output has not moved since the last check 5 minutes ago and the last lines show no long-running step (a build, a test run, a download, a long think); or it repeats the same step over and over; or it waits for input nobody will give (a prompt, a permission question, a login); or one command has run far longer than such a command should and gives no result, even if the agent keeps writing that it is still waiting for it.",
    "Working means anything else. A quiet stretch during a build or a test run is working. When unsure, say working.",
    "",
    ...agents.flatMap((a) => [
      `## ${a.name} (${a.model || "?"})`,
      `- running since ${a.started}; output changed since the last check: ${a.changed === null ? "first check" : a.changed ? "yes" : "no"}${a.log ? `; log file last written ${a.idleMinutes} min ago` : ""}`,
      ...(a.log ? [`- log: ${a.log}`] : []),
      "- last lines:",
      ...(a.tail.length ? a.tail.map((l) => `    | ${l.slice(0, 300)}`) : ["    (no output yet)"]),
      "",
    ]),
    `${agents.some((a) => a.log) ? "Read the log files if the last lines are not enough. Then write" : "Write"} ${answerPath} as JSON and nothing else:`,
    '[{"name": "<agent name>", "state": "working" or "hung", "reason": "<one line: what you saw>"}]',
    "One entry per agent above. Do not reply with a summary: the file is the result.",
  ].join("\n");
}

const restartCommand = (kind, dir, name) =>
  kind === "orchestration"
    ? `node "${path.resolve(path.dirname(SELF), "../../orchestration/orchestrate.mjs")}" restart --dir "${dir}" --agent ${name}`
    : `node "${path.resolve(path.dirname(SELF), "../committee.mjs")}" restart --dir "${dir}" --agent ${name}`;

export async function checkOnce({ dir, kind, env = process.env, log = () => {} }) {
  const f = files(dir);
  mkdirSync(path.join(dir, "watcher"), { recursive: true });
  const loaded = loadConfig(env);
  if (!loaded.ok) return log(`config: ${loaded.errors.join("; ")}`);
  const config = loaded.config;
  // A coordinator and its threads are always Paseo chats, whatever launcher the runners use.
  // So are the members of a run started from a Paseo chat (launch.mjs, runNested).
  const usesPaseo = config.launcher === "paseo" || kind === "coordinator" || existsSync(path.join(dir, "paseo-chats.jsonl"));
  const hb = readJson(f.heartbeat) || {};
  // The Arbiter, or an Orchestrator in a Paseo chat, is a Paseo agent whatever launcher the
  // members use, so it is told and replaced through Paseo.
  const tell = (text) => {
    if (!hb.agentId) return log(`no Orchestrator or Arbiter to tell: ${text}`);
    log(`told ${hb.agentId}: ${text.split("\n")[0]}`);
    send(hb.agentId, text, dir, env);
  };
  const seen = readJson(f.seen) || { sigs: {}, told: {} };

  if (kind === "coordinator") {
    if (hb.agentId && checkCoordinator({ dir, hb, seen, env, log, config }) === "fine") await checkThreads({ dir, hb, seen, env, tell, config });
    writeFileSync(f.seen, JSON.stringify(seen, null, 2) + "\n");
    return;
  }

  // 1. The Orchestrator or Arbiter. A replacement starts from the job's status, so nothing else
  // needs telling this time.
  if (hb.agentId) {
    const info = inspect(hb.agentId, env);
    const status = info ? String(info.Status || info.status || "").toLowerCase() : "missing";
    // Paseo closes a chat that sat idle for an hour and reopens it on the next message, so
    // "closed" is a chat waiting on the user, not a dead one.
    const waiting = status === "idle" || status === "closed" || (info && (info.PendingPermissions || []).length > 0);
    const late = Date.now() - Date.parse(hb.at || 0) > HEARTBEAT_LATE_MS;
    // Paseo can fail to answer for a moment: "missing" counts only on two checks in a row.
    seen.missing = status === "missing" ? (seen.missing || 0) + 1 : 0;
    const dead = status === "error" || seen.missing >= 2;
    if (!waiting && (dead || (status === "running" && late))) {
      log(`${hb.agentId} is ${dead ? `dead (${status})` : "hung (no heartbeat for over 20 minutes)"}; replacing it`);
      replace({ dir, kind, hb, info, env, log, config });
      seen.missing = 0;
      writeFileSync(f.seen, JSON.stringify(seen, null, 2) + "\n");
      return;
    }
  }

  // An Orchestrator started by the Loop's runner: the runner restarts it when it crashes, and a
  // heartbeat over 20 minutes late means it hung.
  if (!hb.agentId && hb.registry && hb.name) {
    const a = listAgents(hb.registry).find((x) => x.name === hb.name || x.name.startsWith(`${hb.name}-restart`));
    if (a && Date.now() - Date.parse(hb.at || 0) > HEARTBEAT_LATE_MS) {
      log(`${a.name} is hung (no heartbeat for over 20 minutes); replacing it`);
      replace({ dir, kind, hb, info: null, env, log, config });
      writeFileSync(f.seen, JSON.stringify(seen, null, 2) + "\n");
      return;
    }
  }

  // 2. The job's runner died while the job was unfinished.
  const run = readJson(path.join(dir, "run.json"));
  if (run?.lock?.pid && !alive(run.lock.pid) && !run.stopped) {
    const key = `runner-${run.lock.pid}`;
    if (!seen.told[key]) {
      tell(`Watcher: the runner of this job ("${run.lock.command}", process ${run.lock.pid}) has died before finishing. Run the same command again to continue: the job folder is ${dir}.`);
      seen.told[key] = true;
    }
  }

  // 3. Hung agents.
  const agents = listAgents(path.join(dir, "agents")).filter((a) => !a.name.startsWith(WATCHER));
  const spec = watcherSpec(config, kind);
  if (agents.length && spec) {
    const extra = usesPaseo ? paseoTails(agents.map((a) => a.title).filter(Boolean), env) : {};
    for (const a of agents) {
      if (extra[a.title]) a.tail = extra[a.title];
      a.sig = `${a.logBytes}|${a.tail.join("\n")}`;
      a.changed = seen.sigs[a.name] === undefined ? null : seen.sigs[a.name] !== a.sig;
    }
    const work = path.join(dir, "watcher");
    const answerPath = path.join(work, "answer.json");
    rmSync(answerPath, { force: true });
    await runAgent(spec, { launcher: config.launcher, name: `${WATCHER}-${Date.now()}`, title: `Watcher ${path.basename(dir)}`, label: `watch-${path.basename(dir)}`, cwd: work, profile: "analyst", permission: "full", timeoutMs: null, prompt: hangPrompt({ agents, answerPath }), env, registry: null });
    const verdicts = readJson(answerPath);
    for (const v of Array.isArray(verdicts) ? verdicts : []) {
      const a = agents.find((x) => x.name === v?.name);
      if (!a || v.state !== "hung") continue;
      const key = `hung-${a.name}-${a.sig.length}-${a.logBytes}`;
      if (seen.told[key]) continue;
      tell(`Watcher: ${a.name} (${a.model || "?"}) looks hung: ${String(v.reason || "").trim() || "its output has not moved"}. Its log: ${a.log}. If you agree, restart it: ${restartCommand(kind, dir, a.name)}`);
      seen.told[key] = true;
    }
    seen.sigs = Object.fromEntries(agents.map((a) => [a.name, a.sig]));
  }

  mkdirSync(path.dirname(f.seen), { recursive: true });
  writeFileSync(f.seen, JSON.stringify(seen, null, 2) + "\n");
}

// The coordinator. Paseo closes a chat that sat idle for an hour and reopens it on its next message,
// so a closed coordinator is one that waits, unless it was working at the last check: then its turn
// was cut off. Dead: it errored, Paseo no longer knows it, or it was cut off. Hung: working with no
// heartbeat for over 20 minutes. Either way the same chat is told to go on first (its history and
// Andy's place in it stay); a chat that is still dead or hung at the next check is replaced by a new
// one with the model on the Coordinator card.
function checkCoordinator({ dir, hb, seen, env, log, config }) {
  const f = files(dir);
  const info = inspect(hb.agentId, env);
  if (info?.Archived) {
    // Andy archived the chat. Nothing is watched until he opens a coordinator for this repo again.
    writeFileSync(f.off, new Date().toISOString() + "\n");
    log(`${hb.agentId} was archived; the watcher ends`);
    return "off";
  }
  const status = info ? String(info.Status || info.status || "").toLowerCase() : "missing";
  const was = seen.coordinator || "";
  seen.coordinator = status;
  // Paseo can fail to answer for a moment: "missing" counts only on two checks in a row.
  seen.missing = status === "missing" ? (seen.missing || 0) + 1 : 0;
  const asking = Boolean(info && (info.PendingPermissions || []).length > 0);
  const late = Date.now() - Date.parse(hb.at || 0) > HEARTBEAT_LATE_MS;
  const dead = status === "error" || seen.missing >= 2 || (status === "closed" && was === "running") || Boolean(seen.revived && status === "closed");
  const hung = status === "running" && late && !asking;
  if (!dead && !hung) {
    if (status !== "missing") seen.revived = 0;
    return "fine";
  }
  if (!seen.revived && info) {
    if (status === "running") paseo(["stop", hb.agentId], env);
    const respawn = existsSync(f.respawn) ? readFileSync(f.respawn, "utf8") : "";
    const told = send(hb.agentId, `Watcher: you ${hung ? "showed no sign of life for over 20 minutes while working, so your turn was stopped" : "were cut off while working"}. Nothing else changed. Go on from the project memory and your list of threads.${respawn ? `\n\n${respawn.split("\n")[2] || ""}` : ""}`, dir, env);
    if (told) {
      seen.revived = Date.now();
      writeFileSync(f.heartbeat, JSON.stringify({ ...hb, at: new Date().toISOString() }, null, 2) + "\n");
      log(`${hb.agentId} was ${hung ? "hung" : `dead (${status})`}; told it to go on`);
      return "revived";
    }
  }
  log(`${hb.agentId} is ${hung ? "hung" : `dead (${status})`}${seen.revived ? " again" : ""}; replacing it`);
  replace({ dir, kind: "coordinator", hb, info, env, log, config });
  seen.revived = 0;
  seen.missing = 0;
  seen.coordinator = "";
  return "replaced";
}

// The chats the coordinator started. One that stopped tells the coordinator itself (Paseo's Memory
// plugin sends that message when its turn ends). What is left for the Watcher:
// - a chat that died without a turn ending (it errored, or Paseo no longer knows it);
// - a chat that is still working but looks hung, judged by the model on the coordinator's Watcher
//   card from the chat's latest output. No model on that card: no hang check.
// Either way the coordinator is told once, and it decides what happens to the thread.
async function checkThreads({ dir, hb, seen, env, tell, config }) {
  const repo = readJson(path.join(dir, "job.json"))?.repo;
  if (!shortterm || !repo) return;
  const gone = seen.threadsGone || {};
  seen.threadsGone = {};
  const working = [];
  for (const t of shortterm.load(repo, env).st.threads) {
    if (!t.agentId || t.agentId === "starting" || t.agentId === hb.agentId) continue;
    const info = inspect(t.agentId, env);
    const status = info ? String(info.Status || info.status || "").toLowerCase() : "missing";
    // A thread that asks for a permission is waiting on Andy, which is fine.
    if (status === "running" && !(info.PendingPermissions || []).length) working.push({ t, info });
    if (status !== "error" && status !== "missing") continue;
    seen.threadsGone[t.agentId] = (gone[t.agentId] || 0) + 1;
    const key = `thread-${t.agentId}-${status}`;
    if (seen.told[key] || (status === "missing" && seen.threadsGone[t.agentId] < 2)) continue;
    tell(`Watcher: thread ${t.id} ("${t.title}") ${status === "error" ? "stopped with an error" : "is gone from Paseo"} before it finished. Read where it got to (thread last), then decide: send it a message to go on, or start it again.`);
    seen.told[key] = true;
  }

  const spec = watcherSpec(config, "coordinator");
  const sigs = seen.sigs || {};
  seen.sigs = {};
  // When each thread was first seen working in its current stretch, so one that keeps posting
  // "still running" notes about a command that never ends is still looked at.
  const busy = seen.busySince || {};
  seen.busySince = Object.fromEntries(working.map(({ t }) => [t.agentId, busy[t.agentId] || Date.now()]));
  if (!spec || !working.length) return;
  const agents = working.map(({ t, info }) => {
    const logs = paseo(["logs", t.agentId, "--tail", "15"], env);
    const tail = logs.status === 0 ? String(logs.stdout || "").trim().split(/\r?\n/).filter(Boolean).slice(-15) : [];
    const sig = tail.join("\n");
    const busyMin = Math.round((Date.now() - seen.busySince[t.agentId]) / 60_000);
    return { id: t.agentId, name: t.id, title: t.title, model: info.Model || info.model, started: `${t.date}, working without a break for about ${busyMin} min`, busyMin, tail, sig, changed: sigs[t.agentId] === undefined ? null : sigs[t.agentId] !== sig };
  });
  seen.sigs = Object.fromEntries(agents.map((a) => [a.id, a.sig]));
  // Judged: a thread whose output did not move since the last check, and one that has worked
  // without a break for over THREAD_LONG_MIN minutes even though its output moves.
  const quiet = agents.filter((a) => a.changed === false || a.busyMin >= THREAD_LONG_MIN);
  if (!quiet.length) return;
  const work = path.join(dir, "watcher");
  const answerPath = path.join(work, "answer.json");
  rmSync(answerPath, { force: true });
  // Started on its own, not as a chat of the coordinator.
  const own = { ...env };
  delete own.PASEO_AGENT_ID;
  await runAgent(spec, { launcher: config.launcher, name: `${WATCHER}-${Date.now()}`, title: `Watcher ${path.basename(repo)}`, label: `watch-${path.basename(repo)}`, cwd: work, profile: "analyst", permission: "full", timeoutMs: null, prompt: hangPrompt({ agents: quiet, answerPath }), env: own, registry: null });
  const verdicts = readJson(answerPath);
  for (const v of Array.isArray(verdicts) ? verdicts : []) {
    const a = quiet.find((x) => x.name === v?.name);
    if (!a || v.state !== "hung") continue;
    const key = `thread-hung-${a.id}-${seen.busySince[a.id]}`;
    if (seen.told[key]) continue;
    tell(`Watcher: thread ${a.name} ("${a.title}") is still working but looks hung: ${String(v.reason || "").trim() || "its output has not moved"}. Read where it got to (thread last --id ${a.name}), then decide: leave it, send it a message (thread say), or start it again.`);
    seen.told[key] = true;
  }
}

// A runner launched it (the Arbiter Loop's Orchestrator): that runner restarts it. Otherwise a new
// Paseo agent with the same model takes over, and the old one is stopped first so two never work
// on one job.
function replace({ dir, kind, hb, info, env, log, config }) {
  const f = files(dir);
  if (hb.registry && hb.name) {
    const a = listAgents(hb.registry).find((x) => x.name === hb.name || x.name.startsWith(`${hb.name}-restart`));
    if (a) {
      writeFileSync(path.join(hb.registry, `${a.name}.restarted`), "");
      try {
        process.kill(a.pid);
      } catch {}
      writeFileSync(f.heartbeat, JSON.stringify({ ...hb, at: new Date().toISOString() }, null, 2) + "\n");
      return log(`restarted ${a.name} through its runner`);
    }
  }
  // Paseo no longer knows the agent: an Orchestrator takes the model on the Orchestrator card.
  if (!info && kind === "orchestration" && config.orchestration?.orchestrator) {
    const errors = [];
    const spec = resolveRole(config.orchestration.orchestrator, config.models || {}, "orchestration.orchestrator", errors);
    if (spec) info = { Provider: spec.paseoProvider || (spec.family === "gemini" ? "antigravity" : spec.family), Model: spec.model, Thinking: spec.effort, Name: "Orchestrator", Cwd: dir };
  }
  // A coordinator takes the model on the Coordinator card, like the one it replaces did.
  const extra = [];
  if (kind === "coordinator") {
    const spec = config.coordinator?.coordinator;
    const repo = readJson(path.join(dir, "job.json"))?.repo;
    if (spec) info = { ...(info || {}), Model: spec.model, Thinking: spec.effort || "auto", Provider: chat ? chat.paseoProvider(spec, env) : spec.paseoProvider || (spec.family === "gemini" ? "antigravity" : spec.family), Mode: chat ? chat.paseoMode(spec, "coordinator") : info?.Mode, Name: info?.Name || `Coordinator: ${path.basename(repo || dir)}`, Cwd: repo || info?.Cwd };
    if (repo) extra.push("--label", `arbiter-coordinator=${path.basename(repo)}`);
    if (info?.Mode) extra.push("--mode", String(info.Mode));
    if (spec && chat) extra.push(...chat.fastArgs(spec));
    // Started on its own, not as a chat of the coordinator it replaces.
    env = { ...env };
    delete env.PASEO_AGENT_ID;
  }
  if (!info) return log("cannot replace it: Paseo no longer knows its model, so the job waits for the user");
  paseo(["stop", hb.agentId], env);
  const respawn = existsSync(f.respawn) ? readFileSync(f.respawn, "utf8") : `The previous ${kind === "orchestration" ? "Orchestrator" : kind === "coordinator" ? "coordinator" : "Arbiter"} of the job in ${dir} stopped responding. You take over: read the job folder, run the runner's status command, and continue from there.`;
  const promptFile = path.join(dir, "watcher", `respawn-${Date.now()}.md`);
  writeFileSync(promptFile, respawn);
  const provider = String(info.Provider || info.provider || "");
  const model = String(info.Model || info.model || "");
  const args = ["run", "--json", "--no-wait", "--provider", model && model !== "-" ? `${provider}/${model}` : provider, "--cwd", String(info.Cwd || info.cwd || dir), "--title", `${String(info.Name || info.title || (kind === "orchestration" ? "Orchestrator" : "Arbiter")).replace(/( \(replaced\))+$/, "")} (replaced)`];
  const thinking = info.Thinking || info.thinking;
  if (thinking && thinking !== "auto") args.push("--thinking", String(thinking));
  args.push(...extra);
  args.push(`Read ${promptFile} and do exactly what it says.`);
  const r = paseo(args, env);
  const id = (/"agentId"\s*:\s*"([^"]+)"/.exec(r.stdout || "") || [])[1];
  if (!id) return log(`could not start a replacement: ${(r.stderr || r.stdout || "").trim().slice(0, 300)}`);
  writeFileSync(f.heartbeat, JSON.stringify({ at: new Date().toISOString(), agentId: id, registry: null, name: null, replaced: hb.agentId }, null, 2) + "\n");
  log(`started ${id} in place of ${hb.agentId}`);
}

// ---- the process --------------------------------------------------------------------------------

async function main() {
  const argv = process.argv.slice(2);
  const opt = (n) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const dir = opt("dir") && path.resolve(opt("dir"));
  const kind = opt("kind");
  if (!dir || !KINDS.includes(kind)) {
    process.stderr.write(`usage: node watcher.mjs --dir <job folder> --kind ${KINDS.join("|")}\n`);
    process.exit(2);
  }
  const f = files(dir);
  const log = (m) => process.stdout.write(`${new Date().toISOString()} ${m}\n`);
  log(`watching ${dir} (${kind}) every ${Math.round(EVERY_MS / 1000)} s`);
  for (;;) {
    await new Promise((r) => setTimeout(r, EVERY_MS));
    if (!existsSync(dir) || existsSync(f.off)) break;
    const me = readJson(f.pid);
    if (me && me.pid !== process.pid && alive(me.pid)) break; // another Watcher took over
    try {
      await checkOnce({ dir, kind, log });
    } catch (e) {
      log(`check failed: ${e.stack || e.message}`);
    }
  }
  log("job over; watcher ends");
  if (readJson(f.pid)?.pid === process.pid) rmSync(f.pid, { force: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) await main();
