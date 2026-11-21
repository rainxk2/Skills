#!/usr/bin/env node
// The loop driver: committee → orchestration → committee, until something ships or a brake fires.
//
//   node loop-run.mjs --problem <file> --repo <path> [--project <name>]
//                     [--max-judgements 3] [--judgement-timeout <duration>] [--run-timeout <duration>]
//                     [--from-judgement <absolute-dir>]
//   node loop-run.mjs --from-plan <absolute-file> --repo <path> [--project <name>] ...
//
// It spawns two kinds of agent and reads files between them:
//
//   an ARBITER, which follows the committee skill and produces one terminal file
//   an ORCHESTRATOR, which follows the orchestration skill and produces one outcome file
//
// It makes no judgements of its own. Every decision belongs to one of those two agents; this file
// only decides when to stop, and it does that from files on disk rather than from anything an
// agent reports about itself.

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  existsSync,
  openSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  appendFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const LIB = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "lib", "paseo-transport.mjs");
const T = await import(pathToFileURL(LIB).href);
const {
  runPaseo, assertPromptSane, isPathShellSafe,
  readAgentState, inspectAgent, sleep, parseDuration, parseJsonArray, parseJsonObject,
  makeProgressWatcher, IDLE_GRACE_MS, PERMISSION_GRACE_MS, findAgentByLabels, staggerSameProvider,
  assertFastMode, assertMaxRounds, DEFAULT_MAX_ROUNDS, awaitMemoryHeadroom,
} = T;

async function launchFastAgent(options, dependencies) {
  try {
    const fast = await import(pathToFileURL(path.join(path.dirname(LIB), "paseo-fast-launch.mjs")).href);
    return await fast.launchFastAgent(options, dependencies);
  } catch (error) {
    if (error && typeof error === "object" && !error.reason) error.reason = "fast_bridge_unavailable";
    throw error;
  }
}

const DEFAULT_MAX_JUDGEMENTS = 3;
// The judgement deadline is hard: it is this driver's only brake against a runaway judgement, and
// the nested-agent liveness probe below never extends it. The flat 60m default embedded an
// unstated budget of twenty minutes a round under the three-round cap; with the cap configurable
// the default keeps that budget per round, so a judgement allowed ten rounds is not killed at the
// sixty-minute mark of its fourth. The literal stays as the parse-time default so a chain with no
// seat file behaves exactly as before; main() rescales it from the seat file's cap unless the
// caller passed --judgement-timeout, which is never overridden.
// Fifty-five a round: the member ceiling (45m) plus roughly ten minutes of Arbiter reading and
// writing between rounds — the arithmetic the loop guide already states. The first cut used twenty,
// which is what the old flat 60m embedded at cap 3, and a reviewer showed that a plugin-started
// chain passes no --judgement-timeout and would have been killed mid-judgement at 200m under a cap
// of ten while its members were alive. The deadline is hard and the liveness probe never extends it.
const JUDGEMENT_MINUTES_PER_ROUND = 55;
const DEFAULT_JUDGEMENT_TIMEOUT = "60m";
const DEFAULT_RUN_TIMEOUT = null;

function defaultJudgementTimeout(cap) {
  return `${JUDGEMENT_MINUTES_PER_ROUND * cap}m`;
}

// ---------------------------------------------------------------- review audit

// Every attempt must carry two sealed reviews before its merge — the reviewer's and an
// --independent cross-review from a fresh reviewer session. The orchestrator is told so in its prompt and
// in the skill; this is the driver's own check of what actually happened, read from the files. It
// names the tasks whose latest attempt shipped without a sealed review-2 so the chain log says so.
export function tasksMissingIndependentReview(rdir) {
  const tasksDir = path.join(rdir, "tasks");
  let names;
  try {
    names = readdirSync(tasksDir);
  } catch {
    return [];
  }
  const missing = [];
  for (const task of names.filter((name) => /^t\d{3}$/.test(name)).sort()) {
    const dir = path.join(tasksDir, task);
    let files;
    try {
      if (!statSync(dir).isDirectory()) continue;
      files = readdirSync(dir);
    } catch {
      continue;
    }
    // Only a task the orchestrator merged is audited, and the proof of a merge is the cleanup
    // record it writes afterwards. A task retained unmerged belongs to the outcome's Leftovers.
    let merged = false;
    try {
      const record = JSON.parse(readFileSync(path.join(dir, ".workspace.json"), "utf8"));
      const result = record && record.cleanup && record.cleanup.result;
      merged = ["kept", "already-kept", "cleaned", "already-clean"].includes(result);
    } catch {
      merged = false;
    }
    if (!merged) continue;
    const attempts = files
      .map((file) => /^result(?:-a(\d+))?\.md\.done$/.exec(file))
      .filter(Boolean)
      .map((m) => Number(m[1] ?? 1));
    if (attempts.length === 0) continue;
    const last = Math.max(...attempts);
    const suffix = last > 1 ? `-a${last}` : "";
    // review-2 may have reviewed in any round of the attempt (review-2-a2-r4.md).
    if (files.some((file) => file === `review-2${suffix}.md.done` || new RegExp(`^review-2${suffix}-r\\d+\\.md\\.done$`).test(file))) continue;
    // An attempt reviewed with the operator's cross-review switch off records that in its frozen
    // context; its single review is the protocol, not a gap.
    let crossReviewOff = false;
    try {
      crossReviewOff = JSON.parse(readFileSync(path.join(dir, `review-context${suffix}.json`), "utf8")).crossReview === false;
    } catch {
      crossReviewOff = false;
    }
    if (!crossReviewOff) missing.push(task);
  }
  return missing;
}

// ---------------------------------------------------------------- sidebar placement

// Normalize only path spelling, separators, and surrounding whitespace, the way run-role.mjs does
// for its worktree sidecar: matching stays exact after normalization.
function normalizeWorkspaceCwd(value) {
  let cwd = String(value ?? "").replace(/[\r\n]/g, "").trim();
  if (!cwd) return "";
  const windowsPath = process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(cwd) || /^\\\\/.test(cwd);
  if (windowsPath) {
    cwd = path.win32.normalize(cwd.replace(/\//g, "\\"));
    if (cwd.length > 3) cwd = cwd.replace(/[\\]+$/, "");
    return cwd.toLowerCase();
  }
  cwd = path.posix.normalize(cwd);
  if (cwd.length > 1) cwd = cwd.replace(/\/+$/, "");
  return cwd;
}

/**
 * The workspace a stage launches into: a local workspace whose directory is the repository and
 * whose title is `title`, reused when exactly one exists and created otherwise.
 *
 * Paseo groups agents by project, and a project is the exact directory a workspace was created
 * at. A stage launched in its own judgement or run directory therefore minted a project named
 * "judgement-001" or "run-001" beside the repository's, and every member and role it spawned
 * followed it there — the operator could not tell whose agents were whose. A workspace created at
 * the repository path lands under the repository's own project, and the stage's members and roles,
 * launched from inside the stage, inherit that place. Each judgement gets "Committee - NNN" and
 * each run "Orchestration - NNN" (a task's worktree is "Orchestration - NNN - TNNN (summary)",
 * titled by run-role.mjs). The title is the only thing that tells two workspaces at the same
 * directory apart, so the match is on title AND directory, never on recency.
 */
export async function resolveStageWorkspace({ repo, title, run = runPaseo }) {
  const wanted = normalizeWorkspaceCwd(repo);
  if (!wanted) return { ok: false, reason: "repo_missing" };
  // `workspace create --path <repo>` is a CLI vector that crosses a shell on Windows; main() checks
  // the repository path, but runChain is a public seam, so the check is repeated where the path
  // reaches a command line.
  if (!isPathShellSafe(repo)) return { ok: false, reason: "repo_unsafe" };
  const listed = await run(["workspace", "ls", "--json"], { timeoutMs: 60000 });
  if (!listed || listed.timedOut === true || (listed.code !== undefined && listed.code !== 0)) {
    return { ok: false, reason: "workspace_ls_failed", detail: String(listed?.err || listed?.out || "").trim().slice(0, 200) };
  }
  const rows = parseJsonArray(listed.out);
  if (!Array.isArray(rows)) return { ok: false, reason: "workspace_ls_unparsable" };
  const matches = rows.filter((row) => row && row.name === title && normalizeWorkspaceCwd(row.cwd) === wanted);
  if (matches.length > 1) {
    return { ok: false, reason: "workspace_ambiguous", detail: `${matches.length} workspaces titled "${title}" at ${repo}` };
  }
  if (matches.length === 1) {
    const id = matches[0].workspaceId;
    if (typeof id !== "string" || !id) return { ok: false, reason: "workspace_id_missing" };
    return { ok: true, workspaceId: id, created: false };
  }
  const created = await run(
    ["workspace", "create", "--isolation", "local", "--path", repo, "--title", title, "--json"],
    { timeoutMs: 60000 },
  );
  if (!created || created.timedOut === true || (created.code !== undefined && created.code !== 0)) {
    return { ok: false, reason: "workspace_create_failed", detail: String(created?.err || created?.out || "").trim().slice(0, 200) };
  }
  const record = parseJsonObject(created.out);
  const id = record && typeof record.workspaceId === "string" && record.workspaceId ? record.workspaceId : null;
  if (!id) return { ok: false, reason: "workspace_create_unparsable" };
  return { ok: true, workspaceId: id, created: true };
}

// ---------------------------------------------------------------- config

function loopConfig() {
  const p = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "loop.json");
  const fallback = {
    arbiter: { provider: "claude", model: "claude-opus-5", thinking: "high", mode: "bypassPermissions", fast: false },
    orchestrator: { provider: "claude", model: "claude-opus-5", thinking: "high", mode: "bypassPermissions", fast: false },
  };
  if (!existsSync(p)) return fallback;
  try {
    const c = JSON.parse(readFileSync(p, "utf8"));
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error("expected a JSON object");
    return {
      arbiter: { ...fallback.arbiter, ...(c.arbiter || {}) },
      orchestrator: { ...fallback.orchestrator, ...(c.orchestrator || {}) },
      workflowSkills: c.workflowSkills,
    };
  } catch (error) {
    return { ...fallback, configError: `${p}: ${error.message}` };
  }
}

function workflowSkillsError(cfg) {
  if (cfg.configError) return { reason: "loop_config_unreadable", message: cfg.configError };
  const skills = cfg.workflowSkills;
  if (skills === undefined) return null;
  if (!skills || typeof skills !== "object" || Array.isArray(skills)) {
    return { reason: "loop_config_skills_invalid", message: "loop.json workflowSkills must be an object" };
  }
  for (const workflow of ["committee", "orchestration", "loop"]) {
    const item = skills[workflow];
    if (item === undefined) continue;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { reason: "loop_config_skills_invalid", message: `loop.json workflowSkills.${workflow} must be an object` };
    }
    for (const key of [...(workflow === "orchestration" ? [] : ["grillMe"]), "iHaveAdhd", ...(workflow === "committee" ? [] : ["ponytail"])]) {
      if (item[key] !== undefined && typeof item[key] !== "boolean") {
        return { reason: "loop_config_skills_invalid", message: `loop.json workflowSkills.${workflow}.${key} must be a boolean` };
      }
    }
  }
  return null;
}

function stageSkills(cfg, workflow) {
  const prefs = cfg.workflowSkills || {};
  return {
    iHaveAdhd: prefs.loop?.iHaveAdhd === true || prefs[workflow]?.iHaveAdhd === true,
    ponytail: workflow === "orchestration" && (prefs.loop?.ponytail === true || prefs.orchestration?.ponytail === true),
  };
}

function needsOpeningInterview(cfg, fromPlan = false) {
  return !fromPlan && ["committee", "loop"].some((workflow) =>
    cfg.workflowSkills?.[workflow]?.grillMe === true);
}

// The round cap the seat runner will enforce for this chain's judgements, read from the same file
// and through the same validator, so the driver's deadline and the runner's refusal agree. Only
// `maxRounds` is read; the seats themselves are never looked at, and nothing here is ever logged
// or printed — the Arbiter this driver launches must stay blind to the file's other keys.
function seatsRoundCap() {
  const file = process.env.COMMITTEE_SEATS
    || path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "seats.json");
  if (!existsSync(file)) return { ok: true, value: DEFAULT_MAX_ROUNDS, source: "default" };
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { ok: false, reason: "seats_config_unreadable", message: `${file}: ${e.message}` };
  }
  const cap = assertMaxRounds(cfg && typeof cfg === "object" ? cfg.maxRounds : undefined, "maxRounds");
  if (!cap.ok) return { ok: false, reason: "seats_config_invalid", message: `${file}: ${cap.reason}: ${cap.detail}` };
  return { ok: true, value: cap.value, source: "seats" };
}

// Called from main() only — never from runChain, which tests drive with an explicit deadline, and
// never at module level, which tests import without a seat file in reach.
function resolveJudgementTimeout(o) {
  if (o.judgementTimeoutExplicit) return { ok: true, timeout: o.judgementTimeout, cap: null, source: "argument" };
  const cap = seatsRoundCap();
  if (!cap.ok) return cap;
  return { ok: true, timeout: defaultJudgementTimeout(cap.value), cap: cap.value, source: cap.source };
}

function loopConfigFastError(cfg) {
  for (const role of ["arbiter", "orchestrator"]) {
    const fast = assertFastMode(cfg?.[role]?.fast, `${role}.fast`);
    if (!fast.ok) {
      return {
        reason: "loop_config_fast_invalid",
        message: `${role}.fast is invalid: ${fast.reason}: ${fast.detail}`,
      };
    }
  }
  return null;
}

// The chain has no permission approver, so a mode that can prompt would leave a stage waiting
// until its deadline with no one able to answer it. These are the provider/mode pairs known to
// complete without an interactive permission request; an unknown pair fails closed.
const NONINTERACTIVE_MODES = new Map([
  ["claude", new Set(["bypassPermissions"])],
  ["codex", new Set(["full-access"])],
]);

function loopConfigModeError(cfg, roles = ["arbiter", "orchestrator"]) {
  for (const role of roles) {
    const roleCfg = cfg && cfg[role];
    const provider = roleCfg && typeof roleCfg.provider === "string" ? roleCfg.provider.trim() : "";
    const mode = roleCfg && typeof roleCfg.mode === "string" ? roleCfg.mode.trim() : "";
    // A profile such as claude-school or codex-sub runs its base provider's modes.
    const knownModes = NONINTERACTIVE_MODES.get(provider && T.providerFamily ? T.providerFamily(provider) : provider);
    if (!provider || !mode || !knownModes || !knownModes.has(mode)) {
      const accepted = knownModes ? [...knownModes].join(", ") : "a provider-specific noninteractive mode";
      return {
        reason: "loop_config_noninteractive_mode_invalid",
        message: `${role} requires a known noninteractive mode for provider ${provider || "<missing>"}; got ${mode || "<missing>"} (expected one of: ${accepted}).`,
      };
    }
  }
  return null;
}

// Overridable for the same reason COMMITTEE_HOME is, and for one more: `test-reopen.mjs` drives the
// real `runChain`, so without a redirect every test run wrote stub judgements into the user's own
// judgement directory under a project named ReopenTest. Those stubs then showed up alongside real
// work in the plugin's chain listing, and a real project of that name would have collided with them.
function documentsRoot() {
  if (process.env.COMMITTEE_DOCS) return process.env.COMMITTEE_DOCS;
  const docs = path.join(homedir(), "Documents");
  return existsSync(docs) ? docs : path.join(homedir(), ".local", "share");
}

// Max plus one, never reused. Creating the directory is the lock: a collision retries with the
// next number, exactly as the committee does.
function nextNumberedDir(parent, prefix) {
  mkdirSync(parent, { recursive: true });
  const used = readdirSync(parent)
    .map((n) => new RegExp(`^${prefix}-(\\d{3})$`).exec(n))
    .filter(Boolean)
    .map((m) => Number(m[1]));
  let n = (used.length ? Math.max(...used) : 0) + 1;
  for (;;) {
    const dir = path.join(parent, `${prefix}-${String(n).padStart(3, "0")}`);
    try {
      mkdirSync(dir);
      return { dir, n };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      n += 1;
    }
  }
}

// ---------------------------------------------------------------- driver agents

// How often the driver may re-ask paseo for a stage's nested agents while that stage sits idle
// with a quiet directory, and how much longer than the idle grace it then waits once the answer
// is "nothing is running". The extra margin exists because a role that dies without writing its
// output is discovered by its own runner only after the same idle grace; a driver failing the
// stage on that identical clock would race the runner's recovery and re-create the misread this
// probe removes.
const INNER_PROBE_MIN_INTERVAL_MS = 60 * 1000;
const INNER_DEAD_EXTRA_MS = 5 * 60 * 1000;

/**
 * Answers whether any member or role of a stage is still working, by the labels the nested
 * runners put on their agents (`repo`/`judgement` for seats, `project`/`run` for roles). The
 * driver's own stage agents carry `chain`/`stage` and never those pairs, so the probe cannot
 * match the stage it is watching. `true` means something nested is live, `false` means the
 * listing was readable and nothing matching is running, and `null` means the question could not
 * be answered — callers must treat `null` as live, because a probe outage that fails a healthy
 * chain is exactly the misread this probe exists to prevent.
 */
export async function anyInnerAgentAlive(labels, { run = runPaseo } = {}) {
  if (!Array.isArray(labels) || labels.length === 0) return null;
  const labelArgs = labels.flatMap((label) => ["--label", label]);
  const res = await run(["ls", "-g", ...labelArgs, "--json"], { timeoutMs: 30000 });
  if (!res || res.timedOut === true || res.reason === "launch_timeout" || res.code !== 0) return null;
  const rows = parseJsonArray(res.out || "");
  if (!rows) return null;
  return rows.some((row) => {
    const status = String(row && row.status ? row.status : "").toLowerCase();
    return status === "running" || status === "initializing" || status === "permission";
  });
}

/**
 * Build the bridge launch options for one stage launch.
 *
 * Separated from runDriver so the drift test can compare the options this driver actually hands
 * the bridge against the shipped builder rather than a replica of it. The replica was not
 * hypothetical: a `--tag` flag added to the old CLI vector left all 329 runner checks green while
 * the real arbiter launch measured 2004 against a 2000-character budget, because the test was
 * measuring its own copy under a comment that said "mirrors runDriver flag for flag" and nothing
 * enforced it.
 */
function driverLaunchOptions({ cwd, labels, title, prompt, cfg, workspace = null }) {
  return {
    // Fast is a feature flag inside the payload, never a routing decision: every stage rides the
    // payload-file bridge.
    fast: cfg.fast === true,
    provider: cfg.provider,
    ...(cfg.model ? { model: cfg.model } : {}),
    cwd,
    initialPrompt: prompt,
    title,
    labels,
    ...(cfg.thinking ? { thinking: cfg.thinking } : {}),
    ...(cfg.mode ? { mode: cfg.mode } : {}),
    // The existing workspace to launch into (see resolveStageWorkspace). The bridge resolves it
    // before any other placement rule, and the daemon then runs the agent in that workspace's
    // directory whatever `cwd` says — so `cwd` above is the repository whenever this is set.
    ...(workspace ? { workspace } : {}),
  };
}

async function runDriver({ prompt, cwd, progressDir = cwd, workspace = null, labels, title, timeout, cfg, isDone, innerLabels }) {
  // The prompt must name the stage directory — where the agent writes its terminal file — and that
  // is no longer necessarily the launch cwd: a placed stage runs in the repository.
  const sane = assertPromptSane(prompt, [progressDir]);
  if (!sane.ok) return { ok: false, reason: sane.reason };
  if (cfg.fast === true && (!cfg.provider || !cfg.model)) {
    return {
      ok: false,
      reason: "fast_mode_capability_unanswerable",
      detail: "Fast mode requires an exact provider and model",
    };
  }

  // Same provider, same CLI home, same state database: two of them booting together corrupts it.
  // The stage deadline starts after this courtesy wait, so the configured working time is not
  // silently consumed by a stagger intended only to protect the provider's state database.
  await staggerSameProvider(cfg.provider);
  // The memory brake, between the stagger and the deadline and before the deadline for the same
  // reason the stagger is: waiting for room must not bill against the stage's working time.
  //
  // A driver stage has nothing of its own to reap — the arbiter and the orchestrator it launches
  // are the agents that do the reaping, and its own predecessors are the chain's history rather
  // than idle corpses — so no `onBlocked` is passed and THE WAIT HERE IS EXACTLY A SLEEP. It can
  // only take room that something else frees while it sleeps: an agent of another run finishing, a
  // process exiting. It cannot make room, and nothing in this process will. When the sleep expires
  // this returns a named `memory_low` and the chain stops there, with no automatic recovery — which
  // is the intended outcome and not an oversight, because on a responsive machine a named refusal
  // beats a stalled chain, and both beat launching an arbiter into 0.8 GB free.
  const headroom = await awaitMemoryHeadroom({ provider: cfg.provider });
  if (!headroom.ok) {
    return { ok: false, reason: headroom.reason, detail: String(headroom.detail || "").slice(0, 400) };
  }
  const deadlineMs = timeout === null ? Infinity : Date.now() + parseDuration(timeout);
  // Every stage launches through the payload-file bridge: the prompt never crosses a shell or a
  // command line. A bridge failure is a named failure — there is deliberately NO fallback to the
  // CLI, because a silent fallback would reintroduce every command-line constraint unpredictably.
  let launched = null;
  let bridgeError = null;
  try {
    launched = await launchFastAgent(driverLaunchOptions({ cwd, labels, title, prompt, cfg, workspace }), { timeoutMs: 60000 });
  } catch (error) {
    bridgeError = error;
  }
  let agentId = launched && typeof launched.agentId === "string" ? launched.agentId : null;
  const launchTimedOut = bridgeError?.reason === "fast_bridge_timeout";
  let recovery = null;
  if (launchTimedOut && !agentId) {
    try {
      recovery = await findAgentByLabels(labels);
    } catch (e) {
      recovery = { status: "error", reason: "label_recovery_failed", detail: String(e && e.message ? e.message : e) };
    }
    if (recovery.status === "found") {
      const candidate = recovery.agent;
      const recoveredId = typeof candidate === "string"
        ? candidate
        : candidate && (candidate.agentId || candidate.id || candidate.Id);
      if (typeof recoveredId === "string" && recoveredId) agentId = recoveredId;
    }
  }
  if (launchTimedOut && !agentId) {
    const detail = recovery
      ? `${recovery.status}${recovery.reason ? `:${recovery.reason}` : ""}`
      : "not_attempted";
    // Sliced like every failure detail: the codec fix makes daemon rejections arrive whole and
    // multi-line, and an unbounded one would flow into the JSON result the Arbiter reads.
    return { ok: false, reason: bridgeError.reason, detail: String(bridgeError.message || detail).slice(0, 400), agentId: null };
  }
  if (bridgeError && !agentId) {
    return { ok: false, reason: bridgeError.reason || "fast_bridge_failed", detail: String(bridgeError.message || bridgeError).slice(0, 400) };
  }
  if (!agentId) {
    return { ok: false, reason: "agent_id_missing" };
  }
  // A stage is finished when its terminal file and ready marker exist — not when a launcher says so,
  // the agent goes idle.
  //
  // **Idle does not mean finished.** An arbiter starts a committee round as a background command
  // and ends its turn to wait for the notification; it is idle, correctly, for the whole of that
  // round. Reading idle as "stopped without producing anything" failed a live chain seventy-five
  // seconds in, while the judgement it had given up on went on to complete a full verdict.
  //
  // So idle only counts alongside a stage directory that has stopped changing. Progress is a file
  // appearing, which is the same signal everything else here trusts.
  const watcher = makeProgressWatcher(progressDir);
  let errors = 0;
  let permissionSince = null;
  // Last moment the stage showed evidence of life: a directory change, a non-idle status, or a
  // nested agent still working. Only the idle-and-quiet state stops refreshing it.
  let lastLifeMs = Date.now();
  let lastInnerProbeMs = 0;
  while (Date.now() < deadlineMs) {
    if (isDone()) return { ok: true, agentId };
    const { status, error } = readAgentState(await inspectAgent(agentId));
    if (status === "permission" || status === "blocked_on_permission") {
      if (isDone()) return { ok: true, agentId };
      if (status === "blocked_on_permission") {
        return { ok: false, reason: "blocked_on_permission", agentId };
      }
      if (permissionSince === null) permissionSince = Date.now();
      if (Date.now() - permissionSince >= (PERMISSION_GRACE_MS ?? 15000)) {
        return { ok: false, reason: "blocked_on_permission", agentId };
      }
    } else {
      permissionSince = null;
    }
    if (status === "idle" && watcher.sinceChange() > IDLE_GRACE_MS) {
      // Idle past the quiet grace is still not death while nested work is live: run-003's
      // orchestrator was idle, correctly, for the whole of a finder that worked in a worktree
      // and touched nothing in the run directory, and the driver failed a run that went on to
      // ship. Ask for the stage's own members or roles before giving up.
      if (!innerLabels) {
        await sleep(3000);
        return isDone() ? { ok: true, agentId } : { ok: false, reason: "idle_without_terminal_file", agentId };
      }
      if (Date.now() - lastInnerProbeMs >= INNER_PROBE_MIN_INTERVAL_MS) {
        lastInnerProbeMs = Date.now();
        if ((await anyInnerAgentAlive(innerLabels)) !== false) lastLifeMs = Date.now();
      }
      if (Date.now() - lastLifeMs > IDLE_GRACE_MS + INNER_DEAD_EXTRA_MS) {
        await sleep(3000);
        return isDone() ? { ok: true, agentId } : { ok: false, reason: "idle_without_terminal_file", agentId };
      }
    } else {
      lastLifeMs = Date.now();
    }
    if (error) {
      // `paseo inspect` answers for a missing agent with a valid `{"error":...}` object, so a check
      // that only looks for Status sees nothing and waits out a deadline measured in hours for an
      // agent that no longer exists. One failure can be transient; two in a row is unreachable.
      if (++errors >= 2) {
        await sleep(3000);
        return isDone() ? { ok: true, agentId } : { ok: false, reason: `agent_unreachable:${error}`, agentId };
      }
    } else {
      errors = 0;
    }
    await sleep(5000);
  }
  return { ok: false, reason: "timeout", agentId };
}

// ---------------------------------------------------------------- committee stage

const jidOf = (n) => `j${String(n).padStart(3, "0")}`;
const TERMINAL_FILE_RE = /^j(\d{3})-(verdict|verdict-handoff|error)\.md$/;

function readyMarkerPath(dir, n) {
  return path.join(dir, `${jidOf(n)}-ready.json`);
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function terminalFiles(dir) {
  if (!existsSync(dir)) return [];
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((file) => {
      const match = TERMINAL_FILE_RE.exec(file);
      if (!match) return null;
      const kind = match[2] === "verdict-handoff" ? "handoff" : match[2];
      return { file, path: path.join(dir, file), kind, n: Number(match[1]) };
    })
    .filter(Boolean);
}

function markerField(marker, names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(marker, name)) return marker[name];
  }
  return undefined;
}

function normalizeReadyMarker(marker) {
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return null;
  return {
    judgementNumber: markerField(marker, ["judgementNumber", "judgement", "number"]),
    terminalFilename: markerField(marker, ["terminalFilename", "terminal", "terminalFile"]),
    terminalSha256: markerField(marker, ["terminalSha256", "sha256", "hash"]),
    intentNonce: markerField(marker, ["intentNonce", "nonce"]),
  };
}

function markerNumberMatches(value, n) {
  return value === n || value === String(n) || value === String(n).padStart(3, "0") || value === jidOf(n);
}

function readReadyMarker(dir, n, terminal) {
  const markerPath = readyMarkerPath(dir, n);
  if (!existsSync(markerPath)) {
    return { ok: false, reason: "adopted_judgement_marker_missing", path: markerPath };
  }

  let marker;
  try {
    marker = normalizeReadyMarker(JSON.parse(readFileSync(markerPath, "utf8")));
  } catch {
    return { ok: false, reason: "adopted_judgement_marker_invalid", path: markerPath };
  }
  if (!marker || !markerNumberMatches(marker.judgementNumber, n)) {
    return { ok: false, reason: "adopted_judgement_number_mismatch", path: markerPath };
  }
  if (terminal && marker.terminalFilename !== terminal.file) {
    return { ok: false, reason: "adopted_judgement_marker_terminal_mismatch", path: markerPath };
  }
  if (typeof marker.terminalSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(marker.terminalSha256)) {
    return { ok: false, reason: "adopted_judgement_marker_invalid", path: markerPath };
  }
  if (!terminal) {
    return { ok: false, reason: "adopted_judgement_terminal_missing", path: markerPath };
  }
  let actualHash;
  try {
    actualHash = sha256File(terminal.path);
  } catch {
    return { ok: false, reason: "adopted_judgement_terminal_unreadable", path: terminal.path };
  }
  if (marker.terminalSha256.toLowerCase() !== actualHash) {
    return { ok: false, reason: "adopted_judgement_hash_mismatch", path: terminal.path };
  }
  if (typeof marker.intentNonce !== "string" || !marker.intentNonce.trim()) {
    return { ok: false, reason: "adopted_judgement_marker_invalid", path: markerPath };
  }
  return { ok: true, path: markerPath, marker };
}

function committeeReady(dir, n) {
  const terminal = committeeTerminal(dir, n);
  if (!terminal) return { ok: false, reason: "adopted_judgement_terminal_missing" };
  return readReadyMarker(dir, n, terminal);
}

// A failed stage can leave its terminal just before it writes the ready marker. Give that close
// protocol a short recovery window, never another full stage deadline.
const RECOVERY_READY_GRACE_MS = 30 * 1000;
const RECOVERY_READY_POLL_MS = 1000;

async function waitForCommitteeReady(dir, n) {
  const deadline = Date.now() + RECOVERY_READY_GRACE_MS;
  let ready = committeeReady(dir, n);
  while (!ready.ok && Date.now() < deadline) {
    await sleep(Math.min(RECOVERY_READY_POLL_MS, deadline - Date.now()));
    ready = committeeReady(dir, n);
  }
  return ready;
}

function committeeTerminal(dir, n) {
  const jid = jidOf(n);
  for (const [file, kind] of [
    [`${jid}-verdict.md`, "verdict"],
    [`${jid}-verdict-handoff.md`, "handoff"],
    [`${jid}-error.md`, "error"],
  ]) {
    const p = path.join(dir, file);
    if (existsSync(p)) return { kind, file, path: p, text: readFileSync(p, "utf8") };
  }
  return null;
}

function cleanIntentValue(value) {
  return String(value)
    .trim()
    .replace(/^([`"'])(.*)\1$/, "$2")
    .replace(/^\*\*(.*)\*\*$/, "$1")
    .trim();
}

// Canonical adoption-intent.md fields are one per line: `Project:`, `Judgement:`, `Nonce:`, etc.
function intentField(text, names) {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^\s*(?:[-*]\s*)?(?:\*\*([a-z][a-z _-]*)[:=]\*\*|(?:\*\*)?([a-z][a-z _-]*)(?:\*\*)?\s*[:=])\s*(.*?)\s*$/i.exec(line);
    const key = match && (match[1] || match[2]);
    if (!key || !wanted.has(key.trim().toLowerCase())) continue;
    return cleanIntentValue(match[3]);
  }
  return null;
}

function adoptionFailure(reason, message) {
  return { ok: false, reason, message };
}

function validateAdoption(fromJudgement, explicitProject) {
  if (typeof fromJudgement !== "string" || !path.isAbsolute(fromJudgement)) {
    return adoptionFailure(
      "adopted_judgement_not_absolute",
      `--from-judgement must be an absolute judgement directory: ${fromJudgement || "<missing>"}`,
    );
  }

  const dir = path.resolve(fromJudgement);
  if (!existsSync(dir)) return adoptionFailure("adopted_judgement_missing", dir);
  try {
    if (!statSync(dir).isDirectory()) return adoptionFailure("adopted_judgement_not_directory", dir);
  } catch {
    return adoptionFailure("adopted_judgement_unreadable", dir);
  }

  const nameMatch = /^judgement-(\d{3})$/.exec(path.basename(dir));
  if (!nameMatch) {
    return adoptionFailure("adopted_judgement_name_invalid", `${dir} must be named judgement-NNN`);
  }
  const n = Number(nameMatch[1]);
  const judgeRoot = path.dirname(dir);
  const project = path.basename(judgeRoot);
  if (explicitProject && explicitProject !== project) {
    return adoptionFailure(
      "adoption_project_mismatch",
      `--project ${explicitProject} conflicts with adopted project ${project}`,
    );
  }

  let siblings;
  try {
    siblings = readdirSync(judgeRoot);
  } catch {
    return adoptionFailure("adopted_judgement_parent_unreadable", judgeRoot);
  }
  const judgementNumbers = siblings
    .filter((name) => /^judgement-\d{3}$/.test(name))
    .filter((name) => {
      try {
        return statSync(path.join(judgeRoot, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .map((name) => Number(name.slice("judgement-".length)));
  if (judgementNumbers.length === 0 || Math.max(...judgementNumbers) !== n) {
    return adoptionFailure(
      "adopted_judgement_not_highest",
      `${dir} is not the highest-numbered judgement directory in ${judgeRoot}`,
    );
  }

  const terminals = terminalFiles(dir);
  if (terminals.length === 0) {
    return adoptionFailure("adopted_judgement_terminal_missing", `No terminal file exists in ${dir}`);
  }
  if (terminals.length > 1) {
    return adoptionFailure(
      "adopted_judgement_multiple_terminals",
      `Multiple terminal files exist in ${dir}: ${terminals.map((terminal) => terminal.file).join(", ")}`,
    );
  }
  const terminal = terminals[0];
  if (terminal.n !== n) {
    return adoptionFailure(
      "adopted_judgement_number_mismatch",
      `${terminal.file} does not match ${path.basename(dir)}`,
    );
  }
  try {
    if (!readFileSync(terminal.path, "utf8").trim()) {
      return adoptionFailure("adopted_judgement_terminal_empty", terminal.path);
    }
  } catch {
    return adoptionFailure("adopted_judgement_terminal_unreadable", terminal.path);
  }

  const ready = readReadyMarker(dir, n, terminal);
  if (!ready.ok) {
    return adoptionFailure(ready.reason, `${ready.reason}: ${ready.path || dir}`);
  }

  const intentPath = path.join(dir, "adoption-intent.md");
  if (!existsSync(intentPath)) return adoptionFailure("adoption_intent_missing", intentPath);
  let intentText;
  try {
    intentText = readFileSync(intentPath, "utf8");
  } catch {
    return adoptionFailure("adoption_intent_unreadable", intentPath);
  }
  if (!intentText.trim()) return adoptionFailure("adoption_intent_missing", intentPath);

  const intentProject = intentField(intentText, ["project"]);
  if (intentProject !== project) {
    return adoptionFailure(
      "adoption_intent_mismatch",
      `adoption-intent.md records project ${intentProject || "<missing>"}; expected ${project}`,
    );
  }
  const intentNonce = intentField(intentText, ["nonce", "intent nonce", "intent-nonce", "intent_nonce"]);
  if (!intentNonce) {
    return adoptionFailure(
      "adoption_intent_nonce_unreadable",
      `adoption-intent.md does not contain a readable nonce in ${dir}`,
    );
  }
  if (ready.marker.intentNonce.trim() !== intentNonce) {
    return adoptionFailure(
      "adoption_intent_mismatch",
      `ready marker nonce does not match adoption-intent.md in ${dir}`,
    );
  }

  return {
    ok: true,
    dir,
    n,
    project,
    judgeRoot,
    terminal,
    marker: ready.marker,
    intentPath,
    intentNonce,
  };
}

/**
 * Validates `--from-plan`: the file a chain starts from when there is nothing to judge.
 *
 * A plan is prose, exactly like the problem file, so the driver checks that it exists and can be
 * carried and judges nothing about its contents. It deliberately has no marker, no nonce, and no
 * already-used check. Adoption needs all three because a finalized judgement is numbered state
 * *inside* a chain, and two chains claiming iteration 1 of the same judgement is a duplicate
 * orchestrator on decided work. A plan is caller-supplied input, like `--problem`, which has never
 * had a reuse check: re-running a plan after a chain failed is the normal way to retry it.
 *
 * Absolute is required for the same reason `--from-judgement` requires it: the path is handed to an
 * agent whose cwd is the run directory, not the caller's.
 */
function validatePlan(planFile) {
  if (typeof planFile !== "string" || !path.isAbsolute(planFile)) {
    return adoptionFailure("plan_not_absolute", `--from-plan must be an absolute file path: ${planFile || "<missing>"}`);
  }
  const file = path.resolve(planFile);
  if (!existsSync(file)) return adoptionFailure("plan_missing", file);
  try {
    if (!statSync(file).isFile()) return adoptionFailure("plan_not_file", `${file} is not a file`);
  } catch {
    return adoptionFailure("plan_unreadable", file);
  }
  // One read, deliberately. The emptiness check and the hash used to be two separate reads of the
  // same path, so a file edited between them produced a hash of bytes nothing had checked. Reading
  // once and keeping the buffer is also what lets every run of the chain be given the same bytes:
  // see `writeRunInputs`.
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch {
    return adoptionFailure("plan_unreadable", file);
  }
  if (!bytes.toString("utf8").trim()) return adoptionFailure("plan_empty", file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { ok: true, file, sha256, bytes };
}

/**
 * Reports whether the caller's plan file still holds the bytes the chain was hashed from.
 *
 * Never throws, and never decides anything: a chain runs on the bytes it started with, and this only
 * says whether the file on disk has since diverged so the chain log can record it. The read is the
 * one that used to kill chains — a plan moved, renamed, or locked mid-chain threw ENOENT straight
 * out of runChain — so it is contained here, where the answer is a string and not a stack trace.
 */
function planFileDrift(plan) {
  let now;
  try {
    now = sha256File(plan.file);
  } catch {
    return "is no longer readable";
  }
  return now === plan.sha256 ? null : `has changed since the chain started (sha256 ${now})`;
}

/**
 * Writes the documents a run is given before its orchestrator starts: the plan copy and the brake
 * list. They are the same kind of file — driver-copied run inputs, text the driver did not author,
 * written before the launch and excluded from the adoption scan — so they share one writer and one
 * failure path.
 *
 * The plan copy is written from the buffer `validatePlan` hashed, not re-read from the caller's
 * path. Re-reading shipped work that was never recorded: a plan edited between run 1 and run 2 left
 * two files named source-plan.md holding different text, while the outcome record's sha256 — and
 * the chain log's — described only the first. The chain is reconstructed from those artifacts, so
 * the bytes that were hashed are the bytes every run gets; a caller editing the file mid-chain is
 * recorded as a warning rather than silently adopted or, worse, half-adopted.
 *
 * Returns rather than throws for the same reason every other failure in this driver does: the chain
 * has a log and an outcome record, and a stage that cannot be given its inputs has to appear in
 * both.
 */
function writeRunInputs(dir, { planBytes = null, asked = [] } = {}) {
  let planCopy = null;
  let askedFile = null;
  let writing = null;
  try {
    if (planBytes !== null) {
      writing = planCopy = path.join(dir, "source-plan.md");
      writeFileSync(planCopy, planBytes);
    }
    if (asked.length > 0) {
      writing = askedFile = path.join(dir, "asked-questions.md");
      writeFileSync(
        askedFile,
        "# Questions already sent to the committee in this chain\n\n" +
          "Do not escalate any of these again. If you reach one, decide it yourself and record it in\n" +
          "decisions.md as a repeat. Escalating one anyway stops the chain.\n\n" +
          asked.map((q, i) => `${i + 1}. ${q}`).join("\n\n") +
          "\n",
      );
    }
  } catch (error) {
    return {
      ok: false,
      reason: "run_inputs_unwritable",
      detail: `${writing}: ${String(error && error.message ? error.message : error)}`,
    };
  }
  return { ok: true, planCopy, askedFile };
}

function resolvedPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function pathInside(root, target) {
  const relative = path.relative(resolvedPath(root), resolvedPath(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function repoInsidePaseoWorktrees(repo) {
  return pathInside(path.join(homedir(), ".paseo", "worktrees"), repo);
}

function normalizeReference(value) {
  return String(value).replace(/\\/g, "/").toLowerCase();
}

function runTextFiles(dir, depth = 0) {
  if (depth > 4 || !existsSync(dir)) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...runTextFiles(file, depth + 1));
      continue;
    }
    if (/\.(?:md|json|txt|log|yaml|yml)$/i.test(entry.name)) files.push(file);
  }
  return files;
}

// Files the driver writes into a run directory from text it did not author: the caller's plan,
// verbatim, and the questions an orchestrator escalated, verbatim. Neither is a record of what the
// run implemented, and the scan below is a substring search for a bare filename like
// `j007-verdict.md` — so a plan containing the ordinary sentence "Implement the split described in
// j007-verdict.md." made a later, legitimate `--from-judgement judgement-007` fail with
// adopted_judgement_already_used, naming a run that implemented nothing of the sort. There was no
// remedy inside the tool: the scan is permanent, and the only ways out were deleting a run record or
// hand-editing a file the architecture doc calls append-only. Naming the verdict a plan came from is
// the single most likely sentence in a plan.
//
// Excluding them costs the check nothing. A run that really did implement a judgement records that
// in source-verdict.md and in its own prose, both of which are still scanned.
const DRIVER_COPIED_INPUTS = new Set(["source-plan.md", "asked-questions.md"]);

function existingRunReferencesJudgement(runRoot, adoption) {
  if (!existsSync(runRoot)) return null;
  let names;
  try {
    names = readdirSync(runRoot);
  } catch {
    return null;
  }

  const project = adoption.project;
  const judgementName = path.basename(adoption.dir);
  const terminalName = adoption.terminal.file;
  const baseNeedles = [
    adoption.dir,
    adoption.terminal.path,
    terminalName,
    path.join(judgementName, terminalName),
    path.join(project, judgementName, terminalName),
    path.join("Committee", project, judgementName, terminalName),
  ];

  for (const name of names.filter((candidate) => /^run-\d{3}$/.test(candidate))) {
    const runDir = path.join(runRoot, name);
    try {
      if (!statSync(runDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const needles = [
      ...baseNeedles,
      path.relative(runDir, adoption.dir),
      path.relative(runDir, adoption.terminal.path),
    ].map(normalizeReference);
    for (const file of runTextFiles(runDir)) {
      if (DRIVER_COPIED_INPUTS.has(path.basename(file))) continue;
      let text;
      try {
        if (path.basename(file) === "source-verdict.md" && sha256File(file) === adoption.marker.terminalSha256.toLowerCase()) {
          return { dir: runDir, file };
        }
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const normalized = normalizeReference(text);
      if (needles.some((needle) => normalized.includes(needle))) return { dir: runDir, file };
    }
  }
  return null;
}

function adoptionRunRoot(adoption) {
  const committeeRoot = path.dirname(adoption.judgeRoot);
  const docsRoot = path.basename(committeeRoot).toLowerCase() === "committee"
    ? path.dirname(committeeRoot)
    : documentsRoot();
  return path.join(docsRoot, "Orchestration", adoption.project);
}

function arbiterPrompt({ dir, n, problemFile, repo, seed, planCopy = null, priorJudgements = [], optionalSkills = {} }) {
  const marker = readyMarkerPath(dir, n);
  const parts = [
    "Use the committee skill and follow it exactly. You are the Arbiter.",
    `Judgement directory: ${dir}. Judgement number: ${n}.`,
    `The problem to judge is in the file ${problemFile} — read it first.`,
    `The repository under judgement is ${repo}; cite evidence in it by absolute path.`,
    "Write D1 yourself, run the rounds with the spawn script, and finish with exactly one terminal file.",
    `Only after the terminal file and its seat disclosure are finalized, write ${marker} atomically by writing a temporary file in ${dir} and renaming it. Its JSON fields must be exactly judgementNumber (number ${n}), terminalFilename (the exact terminal filename), terminalSha256 (the SHA-256 of the finalized terminal bytes), and intentNonce (the nonce from adoption-intent.md when present, otherwise a fresh non-empty nonce). Do not write the ready marker before disclosure succeeds.`,
  ];
  parts.push("No auto-Ponytail; explicit ponytail-* OK for you, never C1/C2.");
  if (optionalSkills.iHaveAdhd) {
    parts.push("Read and follow the installed i-have-adhd/SKILL.md for your user-facing output; do not pass it to C1 or C2.");
  }
  if (planCopy) {
    // A plan chain hands the committee the escalation, not the plan, and the plan is named only as
    // standing context. The plan is a document written for an implementer — "here is what to
    // build" — and a committee handed it as *the* problem judges whether to build it at all. That
    // would let a chain started with `--from-plan` return a verdict contradicting the plan the
    // caller passed precisely to declare the question settled, and then merge it unattended.
    //
    // `planCopy` is the driver's own frozen copy in a run directory, NEVER the caller's live path.
    // The runs implement the bytes validatePlan hashed; the old branch seeded the committee with
    // `plan.file`, so after a mid-chain edit the committee read the drifted text while the
    // implementation implemented the frozen one — the driver had decided which bytes were
    // authoritative and then sent the committee to the ones it rejected.
    //
    // "No committee has judged this chain" is true of the first committee a plan chain opens and of
    // no other. The old branch said it to all of them, because it gated on the plan alone: at
    // judgement 2 the arbiter was told the chain was unjudged while judgement-001 sat beside it,
    // and was never told what that judgement had decided. Two committees in one chain could then
    // rule against each other on overlapping ground and the next run would merge the second
    // unattended.
    //
    // The later form names the latest earlier judgement by directory rather than by absolute path:
    // its parent is the arbiter's own directory's parent, which the prompt has already named. This
    // is the longest arbiter prompt the driver builds, and its own per-stage budget in
    // test-runners.mjs measures exactly this shape.
    parts.push(
      priorJudgements.length > 0
        ? `This chain started from the plan frozen at ${planCopy}. It has already been judged ${priorJudgements.length} time(s); read ${priorJudgements[priorJudgements.length - 1]}, beside yours, before you judge.`
        : `No committee has judged this chain: it started from the plan frozen at ${planCopy}, the work already under way.`,
      "Judge the question in the file above, not the plan. Write your own D1 from it — do",
      "not copy it.",
    );
  } else if (seed) {
    parts.push(
      `This judgement was opened by an orchestration escalation recorded in ${seed}. Read it as`,
      "evidence of what was tried and what stopped it. Write your own D1 from it — do not copy it.",
    );
  }
  parts.push("Do not rerun grill-me or ask the user anything: nobody is watching. Where the committee guide allows a question, write the assumption instead.");
  return parts.join(" ");
}

// ---------------------------------------------------------------- orchestration stage

const OUTCOME_STATUSES = ["shipped", "escalated", "failed-procedural", "stopped"];

// Tolerant on purpose. A live run merged its work and wrote `## Status: \`shipped\``, and a strict
// `^status:` match read that as "unknown" and ended the chain as stopped — reporting a failure for
// a run that had succeeded. The status is a fact about the run, not about how the orchestrator
// chose to format its heading, so the parser accepts markdown decoration and backticks, and falls
// back to finding a known status word near the top of the file.
function orchestrationOutcome(dir) {
  const p = path.join(dir, "outcome.md");
  if (!existsSync(p)) return null;
  const text = readFileSync(p, "utf8");

  const decorated = /^\s*(?:#{1,6}\s*)?(?:\*\*)?status(?:\*\*)?\s*[:：]\s*(?:\*\*|`)?([a-z-]+)/im.exec(text);
  if (decorated && OUTCOME_STATUSES.includes(decorated[1])) {
    return { status: decorated[1], path: p, text };
  }
  const head = text.slice(0, 1200).toLowerCase();
  const found = OUTCOME_STATUSES.filter((s) => new RegExp(`\\b${s}\\b`).test(head));
  if (found.length === 1) return { status: found[0], path: p, text };

  return { status: "unknown", path: p, text };
}

function parseLeftovers(outcome) {
  const text = typeof outcome === "string" ? outcome : outcome && outcome.text;
  if (typeof text !== "string") return { ok: false, reason: "leftovers_block_missing" };
  const heading = /(?:^|\r?\n)##\s+Leftovers\s*(?:\r?\n|$)/i.exec(text);
  if (!heading) return { ok: false, reason: "leftovers_block_missing" };
  const body = text.slice(heading.index + heading[0].length);
  const fence = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/i.exec(body);
  if (!fence) return { ok: false, reason: "leftovers_block_invalid" };
  let parsed;
  try {
    parsed = JSON.parse(fence[1]);
  } catch {
    return { ok: false, reason: "leftovers_block_invalid" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.tasks)) {
    return { ok: false, reason: "leftovers_block_invalid" };
  }
  return { ok: true, count: parsed.tasks.length };
}

// `askedFile` is named for the file the prompt actually interpolates, and `askedCount` is a number
// rather than the list itself, so there is no parameter here that can carry agent-authored text onto
// a command line by accident. `planCopy` follows the same discipline: it names the driver's own copy
// in the run directory, so there is no parameter that is truthy but never reaches the text.
function orchestratorPrompt({ dir, runNo, repo, verdictFile, planCopy = null, askedFile = null, askedCount = 0, optionalSkills = {} }) {
  const parts = [
    "Use the orchestration skill and follow it exactly. You are the Orchestrator.",
    `Run directory: ${dir}. Run number: ${runNo}. Repository: ${repo}.`,
    // The orchestration skill already has the rule the plan branch points at — when the verdict is
    // missing, unclear, or wrong, proceed on the orchestrator's own judgement and record it in
    // decisions.md. Nothing new is invented for a plan start; the prompt only says which existing
    // branch applies. On a plan start `verdictFile` is null and never reaches the string, which is
    // what keeps `assertPromptSane` from refusing the launch over a literal "undefined".
    verdictFile === null
      ? `No committee judged this work and there is no verdict. The plan to implement is already copied to ${planCopy}; read it and never edit it. Where it is silent, ambiguous, or contradicted by the code, decide it yourself and record that in decisions.md.`
      : `The verdict to implement is at ${verdictFile}; copy it to source-verdict.md and never edit it.`,
    ...(verdictFile !== null && planCopy
      // Without this, a plan chain forgets its plan the moment a committee answers one question:
      // the escalation-opened verdict arrives with "divide the work into tasks", and the run
      // implements the answer and drops everything else the caller asked for.
      ? [`${planCopy} is the standing work this chain started from; the verdict settles one question inside it, not the whole of it.`]
      : []),
    "Divide the work into tasks, one worktree and branch per task, and drive the roles with the run-role script.",
    // Two rules the operator added after watching a run: the orchestrator had surveyed forty files
    // itself on the most expensive model, and had merged on one review by deciding alone that a
    // second was unnecessary.
    "Do not survey the repository yourself: every what-exists or where-is question is a finder query, and you read its findings file; open repository files only to cross-verify a review claim or to diagnose a failed merge.",
    "Every attempt gets two reviews — the reviewer, then a fresh --independent cross-review session — and merges only when both accept; a disagreement that matters is a committee question.",
    "You never edit a file yourself: diagnose a failed merge and send it back to an implementer.",
    // The status line is a machine contract, and it has been broken once: an outcome written as a
    // markdown heading was read as "unknown" and a shipped run was reported as stopped.
    "Finish with exactly one outcome.md whose FIRST line after the title is exactly `status: <value>` —",
    "a bare lowercase line, no heading, no bold, no backticks — where <value> is one of shipped,",
    "escalated, failed-procedural, stopped. Write any prettier restatement below it, not instead of it.",
  ];
  parts.push(optionalSkills.ponytail
    ? "No auto-Ponytail for you; explicit ponytail-* OK. Pass --ponytail to every Implementer run-role call."
    : "Ponytail off for Implementers; explicit ponytail-* OK for you.");
  if (optionalSkills.iHaveAdhd) {
    parts.push("Read and follow the installed i-have-adhd/SKILL.md for your user-facing output; do not pass it to dispatched roles.");
  }
  if (askedFile && askedCount > 0) {
    // The chain brake, delivered as a path rather than as text — the same shape rolePrompt already
    // uses for a brief, and for the same reason.
    //
    // The questions used to be interpolated here at full length, and every one of them is
    // AGENT-AUTHORED FREE TEXT: the only such text this system ever put on a command line, back
    // when launches crossed one. Two guards written for machine-generated strings stood in front of
    // the launch, and ordinary prose tripped both: the CLI shell guard refused ANY '%' in ANY
    // argument on win32 — "the cache hit rate sits near 40%" refused the entire stage — and
    // assertPromptSane, which still runs on every stage prompt, refuses
    // /\bNaN\b|\bundefined\b|\[object Object\]/ under the reason `prompt_interpolation_broken` —
    // so a question about a finder that returns `undefined` refused the stage AND named a driver
    // interpolation bug that does not exist, destroying the diagnosis that guard exists to buy.
    //
    // Launches now ride the payload-file bridge, where a '%' is harmless — but the file delivery
    // stays, because assertPromptSane still guards driver-built prompts and the sanitizing
    // alternative is still wrong: rendering '%' as the word "percent" turns `i % 2` into
    // "i percent 2" and `%TEMP%` into "percent TEMP percent", in a codebase whose subject IS
    // cmd.exe percent expansion — the escalation questions most likely to matter are exactly the
    // ones it corrupts, and a brake list whose words were altered is worse than no list: the
    // orchestrator compares its next question against text nobody wrote.
    //
    // A path costs the same whether the list holds one question or fifty, and the questions reach
    // the file byte for byte.
    parts.push(
      `Before escalating anything, read ${askedFile}: the ${askedCount} question(s) this chain has already sent to the committee, in full.`,
      "Do not escalate any of them again: decide it yourself, record the repeat in decisions.md, and continue.",
      "That is enforced from the escalation file you write, not from this sentence — a repeat stops the chain.",
    );
  }
  parts.push("Do not rerun grill-me or ask the user anything: nobody is watching. Decide, record the decision, and continue.");
  return parts.join(" ");
}

// The escalated question is agent-authored free text, lifted out of escalation-*.md. It reaches the
// next orchestrator through a file (see orchestratorPrompt) and never through an argument vector, so
// nothing here rewrites it: the words the agent wrote are the words the next agent reads, and the
// words `alreadyAsked` compares. The cap below bounds the file and the chain log, not a command line.
function escalationQuestion(dir) {
  const files = existsSync(dir)
    ? readdirSync(dir).filter((f) => /^escalation-\d+\.md$/.test(f)).sort()
    : [];
  if (files.length === 0) return null;
  const text = readFileSync(path.join(dir, files[files.length - 1]), "utf8");
  // Prefer an explicit "Question" section; fall back to the first non-empty line.
  const m = /##\s*Question\s*\n+([\s\S]*?)(\n##|\n*$)/i.exec(text);
  const raw = m ? m[1] : text;
  const joined = raw.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
  return joined.slice(0, 400) || null;
}

// Two questions are the same when they ask about the same thing, which no string comparison settles
// reliably. The test below errs toward "same" on purpose: a false match costs one orchestrator
// decision, a false miss costs a whole judgement and risks the ping-pong the brake exists to
// prevent.
//
// Measured as the overlap coefficient — shared content words over the *smaller* set — not as a
// fraction of the new question. Dividing by the new question failed a real case: a second
// escalation that restated the first with more context scored 0.45 and slipped through, because
// the extra context inflated the denominator. The smaller set is the right denominator when one
// phrasing is simply more verbose than the other.
const QUESTION_STOPWORDS = new Set([
  "should", "would", "could", "given", "that", "than", "this", "with", "from", "what", "when",
  "where", "does", "about", "rather", "since", "then", "they", "have", "been", "there", "these",
  "those", "other", "which", "while", "because", "therefore", "instead", "whether", "either",
  "ones", "thing", "things", "make", "made", "does", "doing", "still", "just", "also", "into",
  // Korean syllable pairs from endings and particles, which every question shares.
  "니다", "습니", "합니", "하는", "해야", "있는", "없는", "것이", "것을", "에서", "으로", "까요",
  "할까", "인가", "어떻", "떻게", "무엇", "하나", "해서", "하지", "되는", "되나", "는지", "을지",
]);

// Crude suffix stripping, not real stemming. It exists because one phrasing says "throw" and
// "return" where another says "throwing" and "returning", and without it those score as different
// words — which let a genuinely identical question through the brake in testing.
function stem(w) {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 5 && w.endsWith("ly")) return w.slice(0, -2);
  if (w.length > 5 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

// Korean words carry their particles ("설정을", "설정은") and are often only two syllables, so a
// Hangul word contributes its syllable pairs instead of itself; other words keep the rule above.
function questionWords(text) {
  const words = new Set();
  for (const w of String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (/\p{Script=Hangul}/u.test(w)) {
      for (let i = 0; i + 1 < w.length; i += 1) {
        const pair = w.slice(i, i + 2);
        if (!QUESTION_STOPWORDS.has(pair)) words.add(pair);
      }
    } else if (w.length > 3 && !QUESTION_STOPWORDS.has(w)) {
      words.add(stem(w));
    }
  }
  return words;
}

function alreadyAsked(question, asked) {
  const a = questionWords(question);
  if (a.size === 0) return false;
  for (const prev of asked) {
    const b = questionWords(prev);
    if (b.size === 0) continue;
    let shared = 0;
    for (const w of a) if (b.has(w)) shared += 1;
    if (shared / Math.min(a.size, b.size) >= 0.5) return true;
  }
  return false;
}

// ---------------------------------------------------------------- log

function log(chainLog, line) {
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 19);
  appendFileSync(chainLog, `- ${stamp}  ${line}\n`);
  process.stdout.write(`${line}\n`);
}

// One check, one warning, wherever a stage is about to launch in a plan chain. The context names
// what carries the frozen bytes, because the warning's whole job is telling a human which of the
// two divergent texts the chain is actually acting on.
function logPlanDriftIfAny(chainLog, plan, context) {
  const drift = planFileDrift(plan);
  if (!drift) return;
  log(chainLog, `warning: the plan file at ${plan.file} ${drift}; ${context} (sha256 ${plan.sha256})`);
}

// ---------------------------------------------------------------- main

function fail(reason, message) {
  process.stdout.write(JSON.stringify({ result: "failure", reason, message }, null, 2) + "\n");
  process.exit(1);
}

function parseArgs(argv) {
  const o = {
    maxJudgements: DEFAULT_MAX_JUDGEMENTS,
    judgementTimeout: DEFAULT_JUDGEMENT_TIMEOUT,
    runTimeout: DEFAULT_RUN_TIMEOUT,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => argv[++i];
    // `--problem` fails here rather than leaving `o.problem` set to undefined, so that "was
    // --problem given" is a question the conflict check in main() can answer.
    if (a === "--problem") {
      o.problem = take();
      if (!o.problem) fail("bad_argument", "--problem <file> is required.");
    }
    else if (a === "--repo") o.repo = take();
    else if (a === "--project") o.project = take();
    else if (a === "--max-judgements") o.maxJudgements = Number(take());
    else if (a === "--judgement-timeout") {
      o.judgementTimeout = take();
      o.judgementTimeoutExplicit = true;
    }
    else if (a === "--run-timeout") o.runTimeout = take();
    else if (a === "--detach") o.detach = true;
    else if (a === "--preflight-complete") o.preflightComplete = true;
    else if (a === "--from-judgement") {
      o.fromJudgement = take();
      if (!o.fromJudgement) fail("bad_argument", "--from-judgement <absolute-dir> is required.");
    }
    else if (a === "--from-plan") {
      o.fromPlan = take();
      if (!o.fromPlan) fail("bad_argument", "--from-plan <absolute-file> is required.");
    }
    else fail("bad_argument", `Unknown argument: ${a}`);
  }
  return o;
}

/**
 * Re-launches this driver as a process of its own and returns.
 *
 * A chain takes tens of minutes; the thing that starts it usually does not live that long. Invoked
 * as `/arbiter-loop` from a chat, this script runs as a shell command of that agent's session, so it
 * is a child of the agent — and when the agent goes, it goes. That happened: an agent was archived
 * mid-run and the driver died with it, after the finder and both implementers had finished but
 * before any review. The work survived only because it was already on disk.
 *
 * Detaching is the same mechanism the plugin's Start tab uses, moved in here so it does not depend
 * on the caller knowing which shell it is in or how that shell detaches. Output goes to a log beside
 * the problem file, because a detached process that fails has nowhere else to say so.
 */
function relaunchDetached(argv) {
  // The log is named after whichever input document the chain was given. Reading it as
  // `argv[argv.indexOf("--problem") + 1]` was already latent: with `--problem` absent, indexOf
  // returns -1 and the expression silently resolves to argv[0], so `--detach --from-plan X` would
  // have opened a file literally named `--detach.log` in whatever directory the caller was in.
  // main() guarantees exactly one of these two carried a value before control reaches here.
  const argAfter = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const anchor = argAfter("--problem") || argAfter("--from-plan");
  const log = process.env.ARBITER_LOOP_LOG || `${anchor}.log`;
  const fd = openSync(log, "a");
  const env = { ...process.env };
  delete env.PASEO_AGENT_ID;
  delete env.PASEO_AGENT_CWD;
  // Paseo documents this variable as an alternative to --workspace. It would bind the detached
  // driver's stages to the invoking conversation's workspace just as the agent context does.
  delete env.PASEO_WORKSPACE_ID;
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), ...argv.filter((a) => a !== "--detach")],
    { detached: true, stdio: ["ignore", fd, fd], windowsHide: true, env },
  );
  child.unref();
  return { result: "detached", pid: child.pid ?? null, log };
}

// Route A keeps every stage in the invoking chat; it asks the driver only for the brakes, so they
// stay code rather than prose. Neither helper launches anything.
export function inSessionHelper(argv) {
  if (argv[0] === "--audit-run" && argv.length === 2) return auditRun(argv[1]);
  if (argv[0] === "--check-escalation" && argv.length === 3) {
    const [, runDir, askedFile] = argv;
    const question = escalationQuestion(runDir);
    if (!question) return { result: "failure", reason: "escalation_question_unreadable" };
    const asked = existsSync(askedFile)
      ? readFileSync(askedFile, "utf8").split("\n").map((l) => l.trim()).filter(Boolean)
      : [];
    const repeat = alreadyAsked(question, asked);
    if (!repeat) appendFileSync(askedFile, `${question.replace(/\s+/g, " ")}\n`);
    return { question, repeat };
  }
  return null;
}

function auditRun(rdir) {
  const outcome = orchestrationOutcome(rdir);
  const missing = tasksMissingIndependentReview(rdir);
  const status = !outcome
    ? "no_outcome"
    : outcome.status === "shipped" && missing.length > 0
      ? "shipped-unverified"
      : outcome.status;
  return { status, missingReview2: missing };
}

// `--flag value` pairs after the mode word; null when anything is missing or unknown.
function namedArgs(argv, required, optional = []) {
  const out = {};
  for (let i = 1; i < argv.length; i += 2) {
    const key = argv[i];
    if (![...required, ...optional].includes(key) || argv[i + 1] === undefined) return null;
    out[key.slice(2)] = argv[i + 1];
  }
  return required.every((key) => out[key.slice(2)] !== undefined) ? out : null;
}

const runLabel = (n) => `r${String(n).padStart(3, "0")}`;

/**
 * Route A's run stage: the chat stays the Arbiter and hands each verdict to a new Orchestrator agent
 * configured from loop.json. Allocates run-NNN and its inputs, starts a detached child that drives
 * the stage, and returns at once so the chat can wait with --wait-run.
 */
export function startOrchestration(a, { spawnChild = spawnDetachedSelf } = {}) {
  const cfg = loopConfig();
  const modeError = loopConfigModeError(cfg, ["orchestrator"]);
  if (modeError) return { result: "failure", ...modeError };
  const verdict = path.resolve(a.verdict);
  const repo = path.resolve(a.repo);
  if (!existsSync(verdict)) return { result: "failure", reason: "verdict_missing", message: verdict };
  if (!existsSync(repo)) return { result: "failure", reason: "repo_missing", message: repo };
  const runRoot = path.join(documentsRoot(), "Orchestration", a.project);
  mkdirSync(runRoot, { recursive: true });
  const { dir: rdir, n: rn } = nextNumberedDir(runRoot, "run");
  const asked = a.asked && existsSync(a.asked)
    ? readFileSync(a.asked, "utf8").split("\n").map((l) => l.trim()).filter(Boolean)
    : [];
  const inputs = writeRunInputs(rdir, { asked });
  if (!inputs.ok) return { result: "failure", reason: inputs.reason, message: inputs.detail };
  const log = path.join(rdir, "orchestrator-stage.log");
  // The chat that ran /arbiter-loop, so the Orchestrator opens in that chat's workspace.
  const caller = String(process.env.PASEO_AGENT_ID || "").trim();
  spawnChild(
    ["--orchestrate-stage", "--run-dir", rdir, "--run", String(rn), "--verdict", verdict, "--repo", repo,
      "--project", a.project, "--asked-count", String(asked.length), ...(caller ? ["--caller-agent", caller] : [])],
    log,
  );
  return { status: "started", runDir: rdir, run: rn, log };
}

function spawnDetachedSelf(args, log) {
  const fd = openSync(log, "a");
  const env = { ...process.env };
  // The stage must not be bound to the invoking chat as its parent or workspace (see relaunchDetached).
  delete env.PASEO_AGENT_ID;
  delete env.PASEO_AGENT_CWD;
  delete env.PASEO_WORKSPACE_ID;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], {
    detached: true, stdio: ["ignore", fd, fd], windowsHide: true, env,
  });
  child.unref();
}

async function runOrchestrationStage(a) {
  const cfg = loopConfig();
  const rdir = a["run-dir"];
  const rn = Number(a.run);
  const askedCount = Number(a["asked-count"]) || 0;
  let placement = { cwd: rdir, progressDir: rdir, workspace: null };
  if (a["caller-agent"]) {
    // Launched as the chat's child, the Orchestrator and the roles it launches open in the chat's
    // own workspace instead of a new one at the repository. The bridge reads the caller from here.
    process.env.PASEO_AGENT_ID = a["caller-agent"];
    placement = { cwd: a.repo, progressDir: rdir, workspace: null };
  } else {
    try {
      const placed = await resolveStageWorkspace({ repo: a.repo, title: `Orchestration - ${String(rn).padStart(3, "0")}` });
      if (placed && placed.ok) placement = { cwd: a.repo, progressDir: rdir, workspace: placed.workspaceId };
    } catch {
      // Unplaced stages still run, in the run directory.
    }
  }
  const res = await runDriver({
    prompt: orchestratorPrompt({
      dir: rdir,
      runNo: rn,
      repo: a.repo,
      verdictFile: a.verdict,
      askedFile: askedCount > 0 ? path.join(rdir, "asked-questions.md") : null,
      askedCount,
      optionalSkills: stageSkills(cfg, "orchestration"),
    }),
    ...placement,
    labels: [`chain=${a.project}`, "stage=orchestrator", `run=${runLabel(rn)}`],
    title: `Orchestrator R${String(rn).padStart(3, "0")}`,
    timeout: null,
    cfg: cfg.orchestrator,
    innerLabels: [`project=${a.project}`, `run=${runLabel(rn)}`],
    isDone: () => orchestrationOutcome(rdir) !== null,
  });
  writeFileSync(
    path.join(rdir, "stage-result.json"),
    JSON.stringify({ reason: res && res.reason ? res.reason : null, finishedAt: new Date().toISOString() }) + "\n",
  );
  return { status: "stage-finished", reason: res && res.reason ? res.reason : null };
}

/**
 * Blocks at most `minutes` (default 8, under the 10-minute command limits of chat hosts) for the
 * run's outcome. "running" means call it again; anything else is the run's audited result.
 */
export async function waitRun(rdir, minutes = 8, { pollMs = 15000 } = {}) {
  const asked = Number(minutes);
  const deadline = Date.now() + Math.min(Math.max(Number.isFinite(asked) ? asked : 8, 0), 9) * 60_000;
  for (;;) {
    if (orchestrationOutcome(rdir)) return auditRun(rdir);
    const stageResult = path.join(rdir, "stage-result.json");
    if (existsSync(stageResult)) {
      let reason = null;
      try {
        reason = JSON.parse(readFileSync(stageResult, "utf8")).reason;
      } catch {
        reason = "stage_result_unreadable";
      }
      return orchestrationOutcome(rdir) ? auditRun(rdir) : { status: "no_outcome", reason };
    }
    if (Date.now() >= deadline) return { status: "running", runDir: rdir };
    await sleep(pollMs);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const helper = inSessionHelper(argv);
  if (helper) return helper;
  if (argv[0] === "--orchestrate") {
    const a = namedArgs(argv, ["--verdict", "--repo", "--project"], ["--asked"]);
    if (!a) fail("bad_argument", "--orchestrate --verdict <file> --repo <path> --project <name> [--asked <file>]");
    return startOrchestration(a);
  }
  if (argv[0] === "--orchestrate-stage") {
    const a = namedArgs(argv, ["--run-dir", "--run", "--verdict", "--repo", "--project", "--asked-count"], ["--caller-agent"]);
    if (!a) fail("bad_argument", "--orchestrate-stage is started by --orchestrate");
    return runOrchestrationStage(a);
  }
  if (argv[0] === "--wait-run") {
    const a = namedArgs(argv, ["--run-dir"], ["--minutes"]);
    if (!a) fail("bad_argument", "--wait-run --run-dir <dir> [--minutes <n>]");
    return waitRun(a["run-dir"], a.minutes);
  }
  const o = parseArgs(argv);
  // A plan chain has exactly one input document, and it is the plan. Refusing the other two rather
  // than quietly preferring one of them is the whole point: `--problem` alongside `--from-plan`
  // would be a setting that saves cleanly and changes nothing, because a plan chain's judgements
  // are opened by escalations and judge those, never the standing problem file.
  if (o.fromPlan !== undefined) {
    if (o.fromJudgement !== undefined) {
      fail("plan_and_judgement_conflict", "--from-plan and --from-judgement both name iteration 1's input; pass one.");
    }
    if (o.problem !== undefined) {
      fail("plan_and_problem_conflict", "--from-plan is the chain's problem statement; do not also pass --problem.");
    }
    if (!isPathShellSafe(o.fromPlan)) {
      fail("plan_unsafe", `${o.fromPlan} contains a character the command line cannot carry safely.`);
    }
    // Validated once, and the carried result — bytes and hash — rides into runChain, the same way
    // a validated adoption does. runChain would re-read the file otherwise, and a caller editing
    // it between the two reads would slip different bytes past the hash already taken here.
    const plan = validatePlan(o.fromPlan);
    if (!plan.ok) fail(plan.reason, plan.message);
    o.fromPlan = plan.file;
    o.plan = plan;
  } else if (!o.problem) {
    fail("bad_argument", "--problem <file> is required.");
  }
  if (!o.repo) fail("bad_argument", "--repo <path> is required.");
  if (o.problem) o.problem = path.resolve(o.problem);
  o.repo = path.resolve(o.repo);
  if (o.fromJudgement !== undefined) {
    if (!path.isAbsolute(o.fromJudgement)) {
      fail("adopted_judgement_not_absolute", `--from-judgement must be absolute: ${o.fromJudgement}`);
    }
    o.fromJudgement = path.resolve(o.fromJudgement);
  }
  if (o.problem && !existsSync(o.problem)) fail("problem_missing", o.problem);
  if (!existsSync(o.repo)) fail("repo_missing", o.repo);
  for (const [name, p] of [["problem", o.problem], ["repo", o.repo]]) {
    if (p && !isPathShellSafe(p)) fail(`${name}_unsafe`, `${p} contains a character the command line cannot carry safely.`);
  }
  if (repoInsidePaseoWorktrees(o.repo)) {
    fail(
      "repo_inside_paseo_worktrees",
      `--repo must not resolve inside ${path.join(homedir(), ".paseo", "worktrees")}: ${o.repo}`,
    );
  }

  if (o.fromJudgement !== undefined) {
    if (!isPathShellSafe(o.fromJudgement)) {
      fail("adopted_judgement_unsafe", `${o.fromJudgement} contains a character the command line cannot carry safely.`);
    }
    const adoption = validateAdoption(o.fromJudgement, o.project);
    if (!adoption.ok) fail(adoption.reason, adoption.message);
    o.fromJudgement = adoption.dir;
    o.adoption = adoption;
    const usedBy = existingRunReferencesJudgement(adoptionRunRoot(adoption), adoption);
    if (usedBy) {
      fail(
        "adopted_judgement_already_used",
        `adoption refused: ${path.basename(adoption.dir)} is already referenced by ${usedBy.dir}`,
      );
    }
  }

  // Validate first, detach second: a bad argument should be reported to the caller that can still
  // read it, not written to a log nobody knows to open.
  const cfg = loopConfig();
  const modeError = loopConfigModeError(cfg);
  if (modeError) fail(modeError.reason, modeError.message);
  const fastError = loopConfigFastError(cfg);
  if (fastError) fail(fastError.reason, fastError.message);
  const skillsError = workflowSkillsError(cfg);
  if (skillsError) fail(skillsError.reason, skillsError.message);
  if (needsOpeningInterview(cfg, o.fromPlan !== undefined) && !o.fromJudgement && !o.preflightComplete) {
    fail("grill_me_preflight_required", "Grill-me is enabled. A chat that typed /arbiter-loop runs the chain itself (Route A) and does not start this driver. Only an operator starting the driver by hand passes --preflight-complete.");
  }
  const deadline = resolveJudgementTimeout(o);
  if (!deadline.ok) fail(deadline.reason, deadline.message);
  o.judgementTimeout = deadline.timeout;
  if (o.detach) return relaunchDetached(argv);

  return runChain(o);
}

// The chain, with its two stages injectable.
//
// `runStage` is the seam. In production it spawns a real agent and waits for that stage's terminal
// file; a test passes a stub that writes one, which is the only way to exercise a path — an
// escalation reopening a judgement — that depends on an agent choosing to escalate. Everything the
// driver itself decides (which stage runs next, when a question is a repeat, when to stop) is the
// same code in both cases.
// `resolveWorkspace` / `placeStages` are the sidebar-placement seam: a stubbed stage launches no
// agent, so by default a stubbed chain asks Paseo for no workspace either.
export async function runChain(
  o,
  { runStage = runDriver, resolveWorkspace = resolveStageWorkspace, placeStages = runStage === runDriver } = {},
) {
  const repo = path.resolve(o.repo);
  if (repoInsidePaseoWorktrees(repo)) {
    return {
      result: "failure",
      status: "failed",
      reason: "repo_inside_paseo_worktrees",
      message: `--repo must not resolve inside ${path.join(homedir(), ".paseo", "worktrees")}: ${repo}`,
    };
  }

  // The same two conflicts main() refuses, refused here by name as well: runChain is a public seam
  // (tests and wrappers drive it directly), and a caller passing two of iteration 1's inputs
  // through it must meet the refusal rather than whichever one this code happened to prefer.
  let plan = null;
  if (o.fromPlan !== undefined) {
    if (o.fromJudgement !== undefined) {
      return {
        result: "failure",
        status: "failed",
        reason: "plan_and_judgement_conflict",
        message: "--from-plan and --from-judgement both name iteration 1's input; pass one.",
      };
    }
    if (o.problem !== undefined) {
      return {
        result: "failure",
        status: "failed",
        reason: "plan_and_problem_conflict",
        message: "--from-plan is the chain's problem statement; do not also pass --problem.",
      };
    }
    plan = o.plan && o.plan.ok ? o.plan : validatePlan(o.fromPlan);
    if (!plan.ok) {
      return { result: "failure", status: "failed", reason: plan.reason, message: plan.message };
    }
  }

  let adoption = null;
  if (o.fromJudgement !== undefined) {
    adoption = o.adoption && o.adoption.ok
      ? o.adoption
      : validateAdoption(o.fromJudgement, o.project);
    if (!adoption.ok) {
      return { result: "failure", status: "failed", reason: adoption.reason, message: adoption.message };
    }
  }

  const project = adoption ? adoption.project : o.project || path.basename(repo);
  if (adoption && o.project && o.project !== project) {
    return {
      result: "failure",
      status: "failed",
      reason: "adoption_project_mismatch",
      message: `--project ${o.project} conflicts with adopted project ${project}`,
    };
  }
  const cfg = loopConfig();
  const skillsError = workflowSkillsError(cfg);
  if (skillsError) return { result: "failure", status: "failed", reason: skillsError.reason, message: skillsError.message };
  if (needsOpeningInterview(cfg, o.fromPlan !== undefined) && !o.fromJudgement && !o.preflightComplete) {
    return { result: "failure", status: "failed", reason: "grill_me_preflight_required", message: "Complete Grill-me in an attended conversation before running this chain." };
  }
  const judgeRoot = adoption ? adoption.judgeRoot : path.join(documentsRoot(), "Committee", project);
  const runRoot = adoption ? adoptionRunRoot(adoption) : path.join(documentsRoot(), "Orchestration", project);
  mkdirSync(judgeRoot, { recursive: true });
  mkdirSync(runRoot, { recursive: true });

  const chainLog = path.join(judgeRoot, `chain-${new Date().toISOString().slice(0, 10)}.md`);
  if (!existsSync(chainLog)) writeFileSync(chainLog, `# Chain log — ${project}\n\n`);
  // A plan is hashed into the log because, unlike an adopted judgement, nothing else on disk binds
  // it: there is no ready marker and no terminal file to compare it against afterwards.
  log(
    chainLog,
    plan
      ? `chain start from a plan: plan=${plan.file} sha256=${plan.sha256} repo=${repo} — no committee has judged it`
      : `chain start: problem=${path.basename(o.problem)} repo=${repo}`,
  );

  // Where a stage appears in the Paseo sidebar: launched into a workspace whose directory is the
  // repository, it sits under the repository's project, and the members and roles it spawns follow
  // it there. The stage directory stays what the prompt names and what the driver watches — only
  // the launch cwd moves. Placement is best-effort: a chain whose repository workspace cannot be
  // resolved still runs, in the stage directory as before, and its log says so by name.
  const stagePlacement = async (title, stageDir) => {
    const unplaced = { cwd: stageDir, progressDir: stageDir, workspace: null };
    if (!placeStages) return unplaced;
    let placed;
    try {
      placed = await resolveWorkspace({ repo, title });
    } catch (e) {
      placed = { ok: false, reason: "workspace_resolution_threw", detail: String(e && e.message ? e.message : e).slice(0, 200) };
    }
    if (!placed || !placed.ok) {
      const why = `${placed?.reason ?? "unknown"}${placed?.detail ? `: ${placed.detail}` : ""}`;
      log(chainLog, `warning: stage "${title}" could not be placed under the repository (${why}); launching in ${stageDir}`);
      return unplaced;
    }
    log(chainLog, `stage "${title}" → workspace ${placed.workspaceId} under ${repo} (${placed.created ? "created" : "reused"})`);
    return { cwd: repo, progressDir: stageDir, workspace: placed.workspaceId };
  };

  const asked = [];
  const links = [];
  let seed = null;

  // Validate only the production seam; a stubbed test must not depend on operator configuration.
  if (runStage === runDriver) {
    const modeError = loopConfigModeError(cfg);
    if (modeError) {
      return await finish(chainLog, "failed", `${modeError.reason}: ${modeError.message}`, links);
    }
    const fastError = loopConfigFastError(cfg);
    if (fastError) {
      return await finish(chainLog, "failed", `${fastError.reason}: ${fastError.message}`, links, fastError.reason);
    }
  }

  if (adoption) {
    const usedBy = existingRunReferencesJudgement(runRoot, adoption);
    if (usedBy) {
      return await finish(
        chainLog,
        "failed",
        `adoption refused: ${path.basename(adoption.dir)} is already referenced by ${usedBy.dir}`,
        links,
        "adopted_judgement_already_used",
      );
    }
  }

  // The frozen copy in the most recent run directory. In a plan chain a judgement is only ever
  // reached after at least one run — the first escalation opens the first committee — so this is
  // set before any arbiter prompt needs it, and every copy holds the same bytes anyway.
  let latestPlanCopy = null;

  for (let j = 1; j <= o.maxJudgements; j++) {
    // ---- committee
    //
    // A plan start has no verdict to wait for: iteration 1 goes straight to orchestration with the
    // caller's plan. Every later iteration opens a driver-run judgement like any other, because the
    // only way to reach one is an escalation or a needs-evidence handoff — which is exactly the
    // question a committee should get. The committee is not skipped by `--from-plan`; it is
    // deferred until there is something to judge.
    const planStart = j === 1 && plan !== null;
    let verdictPath = null;
    if (planStart) {
      links.push({ kind: "plan", id: "plan", file: plan.file, sha256: plan.sha256, outcome: "no-verdict" });
      log(chainLog, `iteration 1 starts from the plan at ${plan.file}; no judgement opened`);
    } else {
      let jdir;
      let jn;
      let adoptedThisIteration = false;
      if (j === 1 && adoption) {
        jdir = adoption.dir;
        jn = adoption.n;
        adoptedThisIteration = true;
        log(chainLog, `judgement ${jidOf(jn)} adopted from ${jdir}`);
      } else {
        const allocated = nextNumberedDir(judgeRoot, "judgement");
        jdir = allocated.dir;
        jn = allocated.n;
        log(chainLog, `judgement ${jidOf(jn)} opened at ${jdir}`);
        if (plan) {
          // Not "this chain's first committee": a plan chain can open several, and every one of
          // them judges the escalation that opened it rather than the plan.
          log(
            chainLog,
            `judgement ${jidOf(jn)} judges ${seed}; in a plan chain the plan is standing context, not the problem`,
          );
          // Drift is logged the moment it is detectable, BEFORE the stage that follows. On the old
          // branch this check lived only in the orchestration block, so the warning landed in the
          // log after the committee — the stage most exposed to the divergence — had already run.
          logPlanDriftIfAny(chainLog, plan, `judgement ${jidOf(jn)} reads the frozen copy`);
        }
      }

      let jres = { ok: true };
      if (!adoptedThisIteration) {
        // In a plan chain the escalation is the problem statement and the frozen plan copy is
        // context. Every j >= 2 reaches here with a seed set — by an escalation or by a
        // needs-evidence handoff — so the plan branch never interpolates a null.
        const jprompt = arbiterPrompt({
          dir: jdir,
          n: jn,
          problemFile: plan && seed ? seed : o.problem,
          repo,
          seed,
          planCopy: plan && seed ? latestPlanCopy : null,
          // What this chain has already had judged, in the order it was judged. The links are the
          // driver's own record, so this counts a needs-evidence handoff exactly as it counts a
          // verdict: both are judgements this arbiter's committee is not the first to make.
          priorJudgements: links.filter((l) => l.kind === "judgement").map((l) => path.basename(l.dir)),
          optionalSkills: stageSkills(cfg, "committee"),
        });
        const jplace = await stagePlacement(`Committee - ${String(jn).padStart(3, "0")}`, jdir);
        jres = await runStage({
          kind: "arbiter",
          prompt: jprompt,
          ...jplace,
          labels: [`chain=${project}`, `stage=arbiter`, `judgement=${jidOf(jn)}`],
          title: `Loop Arbiter J${String(jn).padStart(3, "0")}`,
          timeout: o.judgementTimeout,
          cfg: cfg.arbiter,
          // The seat labels spawn-round.mjs puts on members; the stage agent itself carries
          // chain/stage and can never match its own probe.
          innerLabels: [`repo=${project}`, `judgement=${jidOf(jn)}`],
          isDone: () => committeeTerminal(jdir, jn) !== null && committeeReady(jdir, jn).ok,
        });
      }

      const terminal = committeeTerminal(jdir, jn);
      if (!jres.ok && !terminal) {
        log(chainLog, `judgement ${jidOf(jn)} produced no terminal file (${jres.reason})`);
        return await finish(chainLog, "failed", `arbiter produced no terminal file: ${jres.reason}`, links);
      }
      if (!terminal) return await finish(chainLog, "failed", "terminal_file_missing: arbiter stage ended without a terminal file", links);
      const ready = !jres.ok ? await waitForCommitteeReady(jdir, jn) : committeeReady(jdir, jn);
      if (!ready.ok) {
        log(
          chainLog,
          `judgement ${jidOf(jn)} found terminal ${terminal.file} (${terminal.kind}) but discarded it: readiness gate ${ready.reason}`,
        );
        return await finish(
          chainLog,
          "failed",
          `judgement ${jidOf(jn)} is not ready: ${ready.reason}`,
          links,
          ready.reason,
        );
      }
      // `adopted` marks a judgement the driver did not run: it was finalized by an invoking session
      // and handed over. A reader of the outcome record can then tell which judgements this chain
      // produced, and the cap message below counts only those.
      links.push({
        kind: "judgement",
        id: jidOf(jn),
        dir: jdir,
        outcome: terminal.kind,
        ...(adoptedThisIteration ? { adopted: true } : {}),
      });
      log(chainLog, `judgement ${jidOf(jn)} → ${terminal.file}`);

      if (terminal.kind === "error") {
        return await finish(chainLog, "stopped", `committee ended with ${terminal.file}`, links);
      }
      if (terminal.kind === "handoff") {
        // needs-evidence stays inside the committee: the check is one observation, and its result
        // seeds the next judgement. The driver does not run it; it hands the file forward.
        seed = terminal.path;
        log(chainLog, `judgement ${jidOf(jn)} needs evidence; seeding the next judgement from it`);
        continue;
      }
      verdictPath = terminal.path;
    }

    // ---- orchestration
    const { dir: rdir, n: rn } = nextNumberedDir(runRoot, "run");
    // Logged before the inputs are written, not after. The run number is spent the moment the
    // directory exists, so a failure between here and the launch has to leave the log saying which
    // number was spent and on what.
    log(
      chainLog,
      plan && verdictPath === null
        ? `run ${rn} opened at ${rdir} from the plan; no committee preceded it`
        : `run ${rn} opened at ${rdir}`,
    );
    // Both run inputs are written to disk before the stage launches, by the driver rather than by
    // the agent — the same discipline as every other decision here: trust files, not what an agent
    // reports about itself. Each run gets its own copy, so a human reading run-NNN afterwards sees
    // exactly what that orchestrator was told, and no run has to reach into an earlier run's
    // directory to find out. The plan copy in particular is what makes a run reconstructable: a
    // chain that never had a verdict has nothing else on disk saying what it was about, so a run
    // directory left empty by a stage that died early would be unreconstructable.
    const inputs = writeRunInputs(rdir, { planBytes: plan ? plan.bytes : null, asked });
    if (!inputs.ok) {
      log(chainLog, `run ${rn} could not be given its inputs: ${inputs.reason}: ${inputs.detail}`);
      return await finish(chainLog, "failed", `${inputs.reason}: ${inputs.detail}`, links, inputs.reason);
    }
    const { planCopy, askedFile } = inputs;
    if (planCopy) latestPlanCopy = planCopy;
    if (askedFile) {
      log(chainLog, `run ${rn} carries the ${asked.length}-question brake list at ${askedFile}`);
    }
    if (plan) {
      // The copy is authoritative and the caller's file is not, so a divergence is news rather
      // than an instruction: the chain continues on what it was started with, and says that it did.
      logPlanDriftIfAny(chainLog, plan, `run ${rn} carries the bytes the chain was hashed from`);
    }
    const rprompt = orchestratorPrompt({
      dir: rdir,
      runNo: rn,
      repo: o.repo,
      verdictFile: verdictPath,
      planCopy,
      askedFile,
      askedCount: asked.length,
      optionalSkills: stageSkills(cfg, "orchestration"),
    });
    const rplace = await stagePlacement(`Orchestration - ${String(rn).padStart(3, "0")}`, rdir);
    const rres = await runStage({
      kind: "orchestrator",
      prompt: rprompt,
      ...rplace,
      labels: [`chain=${project}`, `stage=orchestrator`, `run=r${String(rn).padStart(3, "0")}`],
      title: `Loop Orchestrator R${String(rn).padStart(3, "0")}`,
      timeout: o.runTimeout,
      cfg: cfg.orchestrator,
      // The dispatch labels run-role.mjs puts on roles; the stage agent itself carries
      // chain/stage and can never match its own probe.
      innerLabels: [`project=${project}`, `run=r${String(rn).padStart(3, "0")}`],
      isDone: () => orchestrationOutcome(rdir) !== null,
    });
    const outcome = orchestrationOutcome(rdir);
    if (!outcome) {
      log(chainLog, `run ${rn} produced no outcome file (${rres.reason})`);
      return await finish(chainLog, "failed", `orchestrator produced no outcome file: ${rres.reason}`, links);
    }
    links.push({ kind: "run", id: `r${String(rn).padStart(3, "0")}`, dir: rdir, outcome: outcome.status });
    log(chainLog, `run ${rn} → ${outcome.status}`);

    if (outcome.status === "shipped") {
      const unreviewed = tasksMissingIndependentReview(rdir);
      // The merge already happened in git, so the driver cannot undo it; it refuses to call it shipped.
      if (unreviewed.length > 0) {
        log(
          chainLog,
          `run ${rn} merged ${unreviewed.join(", ")} without a sealed independent review (review-2): the protocol merges only on two accepting reviews`,
        );
        return await finish(
          chainLog,
          "shipped-unverified",
          `run ${rn} merged ${unreviewed.join(", ")} without review-2; verify or revert before relying on it`,
          links,
          "missing_independent_review",
        );
      }
      const leftovers = parseLeftovers(outcome);
      if (!leftovers.ok) {
        log(
          chainLog,
          `warning: run ${rn} shipped without a readable ## Leftovers block (${leftovers.reason}); leftover count unavailable`,
        );
        return await finish(chainLog, "shipped", `run ${rn} merged its work; leftover count unavailable`, links);
      }
      return await finish(chainLog, "shipped", `run ${rn} merged its work; ${leftovers.count} leftover(s)`, links);
    }
    if (outcome.status !== "escalated") {
      return await finish(chainLog, "stopped", `run ${rn} ended as ${outcome.status}`, links);
    }

    const question = escalationQuestion(rdir);
    if (!question) {
      return await finish(chainLog, "failed", `run ${rn} escalated without a readable question`, links);
    }
    if (alreadyAsked(question, asked)) {
      // The brake. The orchestrator was told not to do this; if it did anyway, the driver refuses
      // to spend a judgement on an answer the committee has already given.
      log(chainLog, `run ${rn} escalated a question already asked in this chain; refusing to reopen`);
      return await finish(chainLog, "stopped", "escalated a question the committee has already answered", links);
    }
    asked.push(question);
    seed = path.join(rdir, readdirSync(rdir).filter((f) => /^escalation-\d+\.md$/.test(f)).sort().pop());
    log(chainLog, `run ${rn} escalated: ${question.slice(0, 120)}`);
  }

  // The cap has always bounded iterations rather than judgements — adoption spends one without the
  // driver running a committee, and a plan start does too. Saying "judgement cap" was harmless
  // while every iteration opened a judgement; on a plan start with `--max-judgements 1` it would
  // claim a judgement cap was reached when no judgement ever existed.
  //
  // An adopted judgement is not one the driver opened, and counting it makes the message repeat the
  // flag's claim on exactly the route that records a continuation command: `--from-judgement
  // judgement-007 --max-judgements 3` reported "after 3 judgement(s)" while two arbiter stages had
  // run. The adoption is named separately instead, so the message under-reports nothing either.
  const opened = links.filter((l) => l.kind === "judgement" && !l.adopted).length;
  const adopted = links.find((l) => l.kind === "judgement" && l.adopted);
  return await finish(
    chainLog,
    "stopped",
    `reached the ${o.maxJudgements}-iteration cap after ${opened} judgement(s)` +
      (adopted ? `; ${path.basename(adopted.dir)} was adopted, not opened by this chain` : ""),
    links,
  );
}

// Returns rather than exits: the process boundary belongs to main(), so runChain stays callable
// from a test without taking the process down with it.
async function finish(chainLog, status, message, links, reason = null) {
  log(chainLog, `chain end: ${status} — ${message}`);
  return {
    result: status === "failed" ? "failure" : "success",
    status,
    message,
    ...(reason ? { reason } : {}),
    links,
    chainLog,
  };
}

// Only run the CLI when this file is the entry point, not when a test imports runChain.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main()
    .then((out) => {
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      process.exit(out.status === "failed" || out.status === "shipped-unverified" ? 1 : 0);
    })
    .catch((e) => fail("internal_error", String(e && e.stack ? e.stack : e)));
}
