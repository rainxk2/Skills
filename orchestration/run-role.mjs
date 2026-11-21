#!/usr/bin/env node
// Orchestration role runner — Paseo transport.  **Skeleton.**
//
// The Orchestrator calls this instead of running `paseo` itself.  Unlike the committee's spawn
// script this is not a blinding boundary: orchestration has no decorrelation guarantee to protect,
// so role identity is returned. `--independent` launches a fresh reviewer agent with its own output.
//
//   node run-role.mjs --dir RUNDIR --run N --role finder      --task f001 --brief findings/f001.brief.md
//   node run-role.mjs --dir RUNDIR --run N --role implementer --task t001 --brief tasks/t001/brief.md [--worktree]
//   node run-role.mjs --dir RUNDIR --run N --role reviewer    --task t001 --brief tasks/t001/brief.md [--independent]
//   node run-role.mjs --dir RUNDIR --run N --role reviewer    --task t001 --status
//   node run-role.mjs --dir RUNDIR --run N --cleanup-task --task t001 --repo MAIN_REPO
//     records the merge and keeps the worktree, branch, and workspace; add --archive to delete them
//
// The transport half lives in `~/.committee/lib/paseo-transport.mjs`, shared with the committee and
// loop runners.  It used to be a copy, and the copy drifted within a day: the argument guard was
// added to the committee runner and silently missing here.

import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// One shared transport for committee, orchestration, and the loop. Imported by absolute path so a
// skill installed into several provider homes still uses exactly one copy. This file previously
// carried its own copy, which drifted: the argument guard was added to the committee runner and
// silently missing here.
const LIB = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "lib", "paseo-transport.mjs");
const T = await import(pathToFileURL(LIB).href);
const {
  resolvePaseo, runPaseo, assertShellSafe, assertPromptSane, isPathShellSafe,
  lastJsonObject, inspectAgent, readAgentState, findAgentByLabels, outputState, awaitCompletion,
  parseDuration, staggerSameProvider, assertFastMode,
  awaitMemoryHeadroom, deleteAgent, exportAgentTranscript, newestMtimeUnder, IDLE_GRACE_MS,
  resolvePendingPermissions,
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

const ROLES = ["finder", "implementer", "reviewer"];
const QUIET_NUDGE =
  "[runner] Nothing has changed for 10 minutes. If your work is finished, write your result file and its" +
  " .done sentinel now. If you are waiting on a command that is still running, reply in one line and keep waiting.";
// Asks a role that has been idle and quiet whether it is done or waiting (see awaitCompletion).
const askQuietRole = (agentId) =>
  runPaseo(["send", agentId, "--no-wait", "--prompt", QUIET_NUDGE], { timeoutMs: 60000 });
const STUB_MARKER = "<!-- orchestration role stub";
const DEFAULT_TIMEOUT = null;

// Every role can finish its own output; provider permissions are observed through the agent state.
// The worker writes its sealed output directly, and this runner waits on that file.
// Finder and reviewer read-only behavior is a prompt and diff-review constraint, not a launch-time
// provider tool allow-list.
// ---------------------------------------------------------------- configuration

const committeeHome = () => process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");
const rolesConfigPath = () => process.env.ORCHESTRATION_ROLES || path.join(committeeHome(), "roles.json");

function readRolesConfig() {
  const p = rolesConfigPath();
  if (!existsSync(p)) fail("roles_config_missing", `No role configuration at ${p}.`);
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    fail("roles_config_unreadable", `${p}: ${e.message}`);
  }
  for (const role of ROLES) {
    if (!cfg[role] || typeof cfg[role].provider !== "string" || !cfg[role].provider.trim()) {
      fail("roles_config_invalid", `Role ${role} needs a provider in ${p}.`);
    }
  }
  for (const [role, field] of [
    ["finder", "fast"],
    ["implementer", "fast"],
    ["reviewer", "fast"],
    ["reviewer", "independentFast"],
  ]) {
    const fast = assertFastMode(cfg[role][field], `${role}.${field}`);
    if (!fast.ok) fail("roles_config_invalid", `${p}: ${fast.reason}: ${fast.detail}`);
  }
  return cfg;
}

function configuredRoleProfile(cfg, role, independent) {
  const primary = cfg[role];
  if (!independent) return {
    provider: primary.provider,
    model: primary.model || null,
    mode: primary.mode || null,
    thinking: primary.thinking || null,
    fast: primary.fast === true,
  };

  const reviewer = cfg.reviewer;
  const provider = reviewer.independentProvider || primary.provider;
  // A missing option inherits the reviewer slot only on the same provider. Provider-specific
  // model, mode and thinking IDs must otherwise be chosen by that provider, not carried across.
  const sameProvider = provider === primary.provider;
  return {
    provider,
    model: reviewer.independentModel || (sameProvider ? primary.model || null : null),
    mode: reviewer.independentMode || (sameProvider ? primary.mode || null : null),
    thinking: reviewer.independentThinking || (sameProvider ? primary.thinking || null : null),
    fast: reviewer.independentFast === true,
  };
}

function configuredPonytail() {
  try {
    const file = path.join(committeeHome(), "loop.json");
    return JSON.parse(readFileSync(file, "utf8")).workflowSkills?.orchestration?.ponytail === true;
  } catch {
    return false;
  }
}

// A worktree's identity is captured beside the human-readable `.worktree` marker. The sidecar is
// intentionally additive: `.worktree` has a documented one-line format, while this JSON record can
// grow launch and cleanup history without changing the commands that read the old marker.
function workspaceSidecarPath(dir, task) {
  return path.join(dir, "tasks", task, ".workspace.json");
}

function atomicWriteJson(file, value) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", "utf8");
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) {
      try {
        unlinkSync(temporary);
      } catch {
        /* the rename already removed it, or the process is shutting down */
      }
    }
  }
}

// The parenthesised summary in a task workspace's sidebar title is the brief's heading — the
// orchestrator writes it as the first line, a short Title Case phrase naming the work
// ("# Patching UI") — so a person reading the sidebar sees what each task is doing, not only its
// number. Only the first non-blank line counts: a `#` later in the brief is a shell comment in a
// code fence as often as a heading. A BOM (PowerShell writes one) is dropped first. Markdown marks,
// a leading task id, and parentheses are stripped; a long heading is cut at a word boundary.
function briefTitle(text) {
  const first = String(text ?? "")
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .find((line) => line.trim() !== "");
  const m = first ? /^#[ \t]+(.+?)[ \t]*$/.exec(first) : null;
  if (!m) return null;
  let title = m[1]
    .replace(/[`*_]/g, "")
    .replace(/^(?:task\s+)?t\d{3}\s*[:—–-]\s*/i, "")
    .replace(/[()]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) return null;
  if (title.length > 48) title = title.slice(0, 48).replace(/\s+\S*$/, "").trim() || title.slice(0, 48);
  // A cut at a UTF-16 index can split a surrogate pair; a lone surrogate would reach the daemon.
  if (typeof title.toWellFormed === "function") title = title.toWellFormed();
  return title;
}

// "Orchestration - 001 - T001 (Patching UI)"; without a brief heading the title stops at the id.
function taskWorkspaceTitle({ run, task, briefText }) {
  const base = `Orchestration - ${String(run).padStart(3, "0")} - ${String(task).toUpperCase()}`;
  const summary = briefTitle(briefText);
  return summary ? `${base} (${summary})` : base;
}

function readBriefText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function readWorkspaceRecord(dir, task) {
  const file = workspaceSidecarPath(dir, task);
  if (!existsSync(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return { invalid: true };
    return value;
  } catch {
    return { invalid: true };
  }
}

function writeWorkspaceRecord(dir, task, value) {
  const file = workspaceSidecarPath(dir, task);
  mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteJson(file, value);
}

function workspaceRecordError(record) {
  if (!record) return null;
  if (record.invalid) return "workspace_record_unreadable";
  const hasAgentId = (value) => {
    if (typeof value === "string") return !!value.trim();
    if (!value || typeof value !== "object") return false;
    return ["agentId", "id", "Id", "AgentId"].some((key) => typeof value[key] === "string" && !!value[key].trim());
  };
  const hasAgent =
    (Array.isArray(record.agentIds) && record.agentIds.some(hasAgentId)) ||
    hasAgentId(record.agentId) ||
    (Array.isArray(record.agents) && record.agents.some(hasAgentId));
  const complete =
    typeof record.workspaceId === "string" && !!record.workspaceId &&
    typeof record.cwd === "string" && !!record.cwd &&
    typeof record.branch === "string" && !!record.branch && hasAgent;
  return complete ? null : "workspace_record_incomplete";
}

// The launch bridge returns the workspace id in its JSON result (`workspaceId`), and the branch is
// the slug this runner chose itself. The CLI used to print the identity only in a textual preamble
// — `Created workspace <id> - <name> (<branch>)`, on stderr in live conditions — and that parse is
// kept as a fallback for older transcripts. Whichever source names the id, it is only accepted
// after the cwd lookup below verifies the same workspace in `workspace ls --json`.
function parseWorkspacePreamble(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = /^Created workspace\s+(\S+)\s+-\s+(.+?)\s+\(([^()]*)\)\s*$/.exec(line.trim());
    if (match) {
      return { workspaceId: match[1], name: match[2], branch: match[3] };
    }
  }
  return null;
}

// Normalize only path spelling, separators, and surrounding/newline whitespace. Matching remains
// exact after normalization: project, workspace name, recency, and any other heuristic are never
// used to choose a row.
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

function parseWorkspaceRows(text) {
  const source = String(text || "");
  const start = source.indexOf("[");
  const end = source.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  try {
    const rows = JSON.parse(source.slice(start, end + 1));
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

function workspaceIdentityFromRows(rows, preamble, cwd) {
  if (!preamble || !preamble.workspaceId || !preamble.branch) {
    return { ok: false, reason: "workspace_unresolved", detail: "preamble_unparseable" };
  }
  if (!Array.isArray(rows)) {
    return { ok: false, reason: "workspace_unresolved", detail: "workspace_ls_unparsable" };
  }
  const wanted = normalizeWorkspaceCwd(cwd);
  if (!wanted) return { ok: false, reason: "workspace_unresolved", detail: "cwd_missing" };
  const matches = rows.filter((row) => row && normalizeWorkspaceCwd(row.cwd) === wanted);
  if (matches.length === 0) {
    return { ok: false, reason: "workspace_unresolved", detail: "cwd_not_listed" };
  }
  if (matches.length !== 1) {
    return { ok: false, reason: "workspace_ambiguous", detail: `${matches.length}_cwd_matches` };
  }
  const row = matches[0];
  if (typeof row.workspaceId !== "string" || !row.workspaceId) {
    return { ok: false, reason: "workspace_unresolved", detail: "workspace_id_missing" };
  }
  if (row.workspaceId !== preamble.workspaceId) {
    return { ok: false, reason: "workspace_unresolved", detail: "preamble_id_mismatch" };
  }
  return {
    ok: true,
    workspaceId: row.workspaceId,
    branch: preamble.branch,
    cwd: String(cwd).replace(/[\r\n]/g, "").trim(),
  };
}

async function resolveWorkspaceIdentity(res, cwd, { branch = null } = {}) {
  // Prefer the structured workspaceId from the bridge result; it is trusted no further than the
  // preamble id ever was — the `workspace ls --json` verification below still decides.
  const fromResult = lastJsonObject(res && res.out ? res.out : "");
  const bridgeWorkspaceId = fromResult && typeof fromResult.workspaceId === "string" && fromResult.workspaceId.trim()
    ? fromResult.workspaceId.trim()
    : null;
  const parsed = bridgeWorkspaceId && branch
    ? { workspaceId: bridgeWorkspaceId, name: null, branch }
    : parseWorkspacePreamble([res && res.out, res && res.err].filter(Boolean).join("\n"));
  if (!parsed) return { ok: false, reason: "workspace_unresolved", detail: "preamble_unparseable" };
  let listed;
  try {
    listed = await runPaseo(["workspace", "ls", "--json"], { timeoutMs: 60000 });
  } catch (e) {
    return {
      ok: false,
      reason: "workspace_unresolved",
      detail: "workspace_ls_failed",
      error: String(e && e.message ? e.message : e),
    };
  }
  if (!listed || listed.timedOut === true || listed.reason === "launch_timeout") {
    return { ok: false, reason: "workspace_unresolved", detail: "workspace_ls_timeout" };
  }
  if (listed.code !== undefined && listed.code !== 0) {
    return {
      ok: false,
      reason: "workspace_unresolved",
      detail: "workspace_ls_failed",
      error: (listed.err || listed.out || "").trim().slice(0, 400),
    };
  }
  return workspaceIdentityFromRows(parseWorkspaceRows(listed.out), parsed, cwd);
}

function launchWorkspaceRecord({ prior, identity, agentId, nonce, attempt, createdAt }) {
  const sameWorkspace = prior && !prior.invalid && prior.workspaceId === identity.workspaceId;
  const previousAgents = Array.isArray(sameWorkspace && prior.agentIds) ? prior.agentIds : [];
  const agentIds = [...new Set([...previousAgents, sameWorkspace && prior.agentId, agentId].filter(Boolean))];
  return {
    ...(sameWorkspace ? prior : {}),
    version: 1,
    workspaceId: identity.workspaceId,
    cwd: identity.cwd,
    branch: identity.branch,
    agentId,
    agentIds,
    nonce,
    attempt,
    createdAt: sameWorkspace && prior.createdAt ? prior.createdAt : createdAt,
    recordedAt: Date.now(),
  };
}

function appendWorkspaceAgent(prior, { agentId, nonce, attempt, workspaceId }) {
  const next = { ...(prior || {}) };
  if (workspaceId && next.workspaceId !== workspaceId) delete next.cleanup;
  const previousAgents = Array.isArray(next.agentIds) ? next.agentIds : [];
  const agentIds = [...new Set([...previousAgents, next.agentId, agentId].filter(Boolean))];
  return {
    ...next,
    agentId,
    agentIds,
    nonce,
    attempt,
    recordedAt: Date.now(),
  };
}

async function inspectWorkspaceCwd(agentId) {
  try {
    const parsed = lastJsonObject(await inspectAgent(agentId));
    const cwd = parsed && (parsed.Cwd || parsed.cwd);
    return typeof cwd === "string" && cwd.trim() ? cwd : null;
  } catch {
    return null;
  }
}

function partialWorkspaceRecord({ prior, response, cwd, agentId, nonce, attempt, unresolved, workspaceId = null, branch = null }) {
  // A caller that already has the identity from the bridge result passes it in; the preamble parse
  // remains the fallback for older transcripts.
  const preamble = parseWorkspacePreamble([response && response.out, response && response.err].filter(Boolean).join("\n"));
  const recordedWorkspaceId = workspaceId || (preamble && preamble.workspaceId) || null;
  const recordedBranch = branch || (preamble && preamble.branch) || null;
  const cleanCwd = typeof cwd === "string" ? cwd.replace(/[\r\n]/g, "").trim() : "";
  const previous = prior && !prior.invalid ? prior : null;
  const previousAgents = Array.isArray(previous && previous.agentIds) ? previous.agentIds : [];
  const agentIds = [...new Set([...previousAgents, previous && previous.agentId, agentId].filter(Boolean))];
  return {
    version: 1,
    ...(recordedWorkspaceId ? { workspaceId: recordedWorkspaceId } : {}),
    ...(cleanCwd ? { cwd: cleanCwd } : {}),
    ...(recordedBranch ? { branch: recordedBranch } : {}),
    ...(previous && previous.workspaceId ? { previousWorkspaceId: previous.workspaceId } : {}),
    ...(previous && previous.branch ? { previousBranch: previous.branch } : {}),
    agentId,
    agentIds,
    nonce,
    attempt,
    createdAt: Date.now(),
    unresolved,
    recordedAt: Date.now(),
  };
}

// ---------------------------------------------------------------- role output

// Attempt 1 keeps the plain names; a rework gets its own file rather than overwriting the one under
// review. Without this the loop cannot turn: `result.md` is sealed after the first implementation,
// and the sealed-output guard below — which exists because relaunching a sealed result once
// destroyed work — correctly refuses every rework as `alreadyComplete`. Keeping each attempt is also
// what makes the three-attempt brake checkable after the fact.
// A declaration rather than a const arrow so the test harness can lift it beside `outputPath`; it
// lifts by `function NAME`, and a helper it cannot reach is a helper the tests cannot exercise.
function attemptSuffix(attempt) {
  return attempt > 1 ? `-a${attempt}` : "";
}

// A reviewer that fixes hands the task to the other reviewer, so one attempt can hold many review
// rounds. Each reviewer's usual round (review-1 first, review-2 second) keeps the original names;
// any other round is suffixed with its number.
function roundSuffix(round, independent) {
  return round === undefined || round === (independent ? 2 : 1) ? "" : `-r${round}`;
}

function outputPath(dir, role, task, independent, attempt = 1, round = undefined) {
  const s = attemptSuffix(attempt);
  if (role === "finder") return path.join(dir, "findings", `${task}${s}.md`);
  if (role === "implementer") return path.join(dir, "tasks", task, `result${s}.md`);
  return path.join(dir, "tasks", task, `${independent ? "review-2" : "review-1"}${s}${roundSuffix(round, independent)}.md`);
}

// Completion is read from the filesystem, never from a launcher's report. The stub marker is this
// runner's, so it is bound in here rather than passed at every call site.
const stateOf = (file) => outputState(file, STUB_MARKER);

// Assembled from parts rather than one concatenation chain: a stray `+` in such a chain silently
// applied unary plus to the next string and delivered the literal text "NaN" where the output path
// should have been. The role then invented its own filename and the runner waited for a file that
// was never going to appear. assertPromptSane below is the guard against a repeat.
function rolePrompt({ role, dir, brief, out, task, worktree, repo, ponytail = false }) {
  const parts = ["Use the orchestration-role skill and follow it exactly."];
  parts.push(`Your role: ${role}. Run directory: ${dir}. Task id: ${task}.`);

  // Roles run inside the daemon; a restart killed two runs before they could report.
  parts.push(
    "Never run `paseo daemon stop` or `paseo daemon restart`: you run inside that daemon, so stopping it kills you and this whole run. Every other paseo command is fine. If your brief wants a daemon setting or log level changed, do not restart it — write what you need in your result file and stop.",
  );

  // The finder's working directory is the run directory, which holds this run's own files and no
  // source at all. Told nothing else, it reports every file as absent — on a verification run it
  // answered "not found" for `src/slugify.js` while the file sat in the repository it was pointed
  // at, and blamed the missing checkout rather than guessing. `--repo` was accepted and checked
  // for shell safety, then never reached the prompt.
  //
  // This is the reviewer's worktree problem in a different seat, and it has the same fix: a role
  // that cannot see the code has to be told where it is. The implementer deliberately gets neither
  // path — naming a checkout it does not own is exactly what defeated worktree isolation once.
  if (role === "finder" && repo) {
    parts.push(
      `The repository to examine is at ${repo} — read it there.`,
      "Your working directory holds this run's own files and no source.",
    );
  }

  // The implementer is deliberately told neither the repository path nor the worktree rule here.
  // The rule — work only in your own worktree, never edit through an absolute path into another
  // checkout — is stated in the orchestration-role skill's implementer section, word for word. It
  // was stated in both places until the duplication cost 269 characters of a command line that was
  // then capped at 2000, and a real dispatch refused at 2056. Prompts no longer ride a command
  // line at all — they travel in the bridge payload file — but the omission is kept on its own
  // merits and is still enforced by test: role prompts are held to a budget of their own, and the
  // shortest correct prompt is the one that survives the next rule.


  // A reviewer that is not told where the work is reviews the main checkout, finds no diff, and
  // rejects a correct change. That happened in a live run: the review said "the requested behavior
  // change is absent" and cited the untouched source files, while the implementation sat complete
  // in a worktree it never looked at. The path is recorded by the implementer's own dispatch, so
  // the runner supplies it rather than relying on the orchestrator to remember.
  if (role === "reviewer" && worktree) {
    parts.push(
      `The work under review is in the git worktree at ${worktree} — read the diff and the files there,`,
      "not in the repository's main checkout, which does not contain this change.",
    );
  }

  // Every role has a browser through the Playwright MCP server (headless Edge). Named here because
  // a Codex role otherwise follows its bundled in-app Browser skill — which tells it not to use
  // external MCP browser tools and needs the Codex desktop app — fails, and gives up.
  parts.push(
    "Your only browser is the Playwright MCP toolset (mcp__playwright__browser_*, headless Edge); the bundled in-app Browser skill and node_repl are unavailable here.",
  );
  parts.push(`Read your brief at ${brief} and write your result to ${out}, then its .done sentinel.`);
  // Three rules below were each written after a live failure and each has a test asserting it
  // reaches the prompt, so they stay stated here rather than only in the skill: an implementer
  // once edited the main checkout while its worktree stayed empty, and once left a correct change
  // unstaged so the merge took nothing. The skill's implementer section carries the reasoning; the
  // prompt carries only the rule, because these prompts are held to a 1200-character budget of
  // their own — the prompt travels in the bridge payload file now, so the budget is a prompt-size
  // discipline rather than a transport limit. The prose cost more than a third of that budget.
  if (role === "implementer") {
    parts.push(ponytail
      ? "Use ponytail while implementing. Ask no user questions."
      : "Do not use ponytail.");
    parts.push(
      "Work only in your own git worktree. Never edit through an absolute path into another" +
        " checkout, even one your brief names. Commit your change on your branch before you write" +
        " your result file, and name the commit in it: the Orchestrator merges the branch and" +
        " never edits, so an uncommitted change is one it cannot take.",
    );
  } else if (role === "reviewer") {
    parts.push(ponytail ? "Use ponytail when you fix. Ask no user questions." : "Do not use ponytail.");
    parts.push("Fix defects only in that worktree; commit each fix before your result file.");
  } else {
    parts.push("This is read-only work: do not edit the repository or any working file.");
  }
  return parts.join(" ");
}


// ---------------------------------------------------------------- launch ownership

// A launch reservation is per role, review generation, task, and attempt: an implementer and its
// two reviewers have different output files, while two invocations of the same generation must
// never share one. The file is created exclusively before the CLI is called, so a second runner
// cannot pass the preflight sweep merely because the first runner has not received its agent id yet.
function agentMarkerPath(dir, task, role, independent, attempt = 1, round = undefined) {
  const review = role === "reviewer" ? `-${independent ? "2" : "1"}` : "";
  return path.join(dir, "tasks", task, `.agent-${role}${review}${attemptSuffix(attempt)}${role === "reviewer" ? roundSuffix(round, independent) : ""}`);
}

function readReservation(file) {
  if (!existsSync(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || typeof value.nonce !== "string" || !value.nonce) {
      return { invalid: true };
    }
    return value;
  } catch {
    return { invalid: true };
  }
}

// `wx` makes the reservation itself the cross-process lock. The id update below uses a temporary
// file and rename so another runner can only observe a complete JSON document, never a half-written
// agent id.
function createReservation(file, reservation) {
  try {
    writeFileSync(file, JSON.stringify(reservation) + "\n", { encoding: "utf8", flag: "wx" });
    return true;
  } catch (e) {
    if (e && e.code === "EEXIST") return false;
    throw e;
  }
}

function writeReservation(file, reservation) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(reservation) + "\n", "utf8");
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) {
      try {
        unlinkSync(temporary);
      } catch {
        /* the rename already removed it, or the process is shutting down */
      }
    }
  }
}

// Push a held reservation's clock forward, so a wait this runner is deliberately performing cannot
// be mistaken by a second runner for an abandoned one.
//
// `reserveLaunch` treats a reservation that carries no agent id as merely "launching" for sixty
// seconds and then, past that age, unlinks it and takes the generation.  The memory brake's wait is
// bounded at six polls of twenty seconds, which is up to a hundred — so without this, an
// overlapping dispatch of the same task, role and attempt could sweep a reservation out from under
// a runner that is still going to launch, and the result is two agents on one role with one of them
// referenced by nothing and therefore unreapable.  The committee got the equivalent protection at
// the same point (`restampReservation` there, which throws when its nonce is gone); this is that
// protection, and the caller's check of the return value is the second half of it.
//
// Returns false when the reservation is gone or now belongs to somebody else, which is the only
// answer that matters: it is no longer ours to launch into.
function restampReservation(file, nonce) {
  const current = readReservation(file);
  if (!current || current.invalid || current.nonce !== nonce) return false;
  try {
    writeReservation(file, { ...current, createdAt: Date.now() });
    return true;
  } catch {
    // The reservation is still ours — the write failed, not the claim — but its clock did not move,
    // so report the loss rather than launch on a claim we could not renew.
    return false;
  }
}

function releaseReservation(file, nonce) {
  const current = readReservation(file);
  if (!current || current.invalid || current.nonce !== nonce) return;
  try {
    unlinkSync(file);
  } catch {
    /* another runner may have observed a stale reservation and replaced it */
  }
}

function agentIdOf(value) {
  if (typeof value === "string" && value) return value;
  if (!value || typeof value !== "object") return null;
  for (const key of ["agentId", "id", "Id", "AgentId"]) {
    if (typeof value[key] === "string" && value[key]) return value[key];
  }
  return null;
}

// Only explicitly terminal states are replaceable. A new or malformed status must occupy the
// generation until someone can inspect it, because treating an unknown live state as dead launches a
// duplicate. Statuses are compared after trim/lowercase normalization.
const REPLACEABLE_AGENT_STATUSES = new Set(["idle", "closed", "complete", "completed", "archived"]);

function agentIsAlive(status) {
  return typeof status !== "string" || !REPLACEABLE_AGENT_STATUSES.has(status.trim().toLowerCase());
}

async function inspectLiveness(agentId) {
  const args = ["inspect", agentId, "--json"];
  let cli;
  try {
    cli = resolvePaseo();
  } catch (e) {
    const reason = e && e.reason ? e.reason : "paseo_cli_missing";
    return { status: null, error: reason, reason, detail: String(e && e.message ? e.message : e) };
  }
  const safe = assertShellSafe(cli, args);
  if (!safe.ok) {
    return { status: null, error: safe.reason, reason: safe.reason, detail: safe.detail };
  }
  try {
    return readAgentState(await inspectAgent(agentId));
  } catch {
    return { status: null, error: "unreadable" };
  }
}

// ---------------------------------------------------------------- runtime reaper

// A Paseo agent that finishes its turn goes `idle` and its runtime process STAYS RESIDENT.  On the
// night this was written for, the daemon reported `withActiveForegroundTurn: 0` — nothing working —
// while 561 processes held 13.5 GB, free memory reached 0.8 GB of 15.9, and allocation failed
// everywhere: eighteen "Claude runtime exited unexpectedly", "out of memory allocating heap", even
// `git status`.  Of that run's 200 agents, 175 were orchestration roles and 83 were retries —
// because when an agent died the machinery launched a replacement while the corpse stayed resident.
//
// `paseo archive` does not free the runtime (measured twice: 0 processes, 0 MB — it hides the
// record).  `paseo stop` is documented as a no-op for an idle agent.  `paseo delete` does, and the
// transport owns that operation, its `--all` guard and the export that has to precede it.
const REAP_DEFAULTS = Object.freeze({ onRetry: true, onTaskComplete: true, exportLogs: true });

// The orchestrator's own proof that a task merged, and the same four strings the loop driver treats
// as merged when it audits which tasks shipped.  `modeCleanupKeep` writes kept/already-kept only
// after `git branch --merged HEAD` names the branch, and the deleting mode writes
// cleaned/already-clean only after all three phases finished.
const MERGED_CLEANUP_RESULTS = new Set(["kept", "already-kept", "cleaned", "already-clean"]);

// Absent configuration means ON, the way an absent `maxRounds` means the default rather than "no
// cap".  The operator's live roles.json predates this setting, and a machine must not have to be
// reconfigured to stop killing itself.  `"reap": false` turns everything off; so does
// ARBITER_REAP=off, without editing the operator's row.
//
// A malformed setting ALSO defaults to on and names itself in the result.  That is a deliberate
// departure from assertFastMode's fail-hard style: for a memory guard, silently off is the failure
// mode that froze the machine, so a typo must be loud rather than disabling — and the constraint
// here is that the reaper never aborts a run.
//
// Read from the roles file directly rather than through readRolesConfig, so that a cleanup
// invocation — which has no reason to load and validate role providers — can ask this question
// without inheriting `roles_config_missing` as a new way to fail.
function readReapConfig({ env = process.env, read = readFileSync, exists = existsSync } = {}) {
  const off = { onRetry: false, onTaskComplete: false, exportLogs: false };
  if (String(env.ARBITER_REAP ?? "").trim().toLowerCase() === "off") return { ...off, source: "env" };
  let raw;
  try {
    const p = rolesConfigPath();
    raw = exists(p) ? JSON.parse(read(p, "utf8")).reap : undefined;
  } catch {
    return { ...REAP_DEFAULTS, invalid: "reap_config_unreadable" };
  }
  if (raw === false) return { ...off, source: "config" };
  if (raw === undefined || raw === true) return { ...REAP_DEFAULTS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...REAP_DEFAULTS, invalid: "reap_setting_not_object" };
  }
  const settings = { ...REAP_DEFAULTS };
  for (const key of ["onRetry", "onTaskComplete", "exportLogs"]) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "boolean") return { ...REAP_DEFAULTS, invalid: `reap_${key}_not_boolean` };
    settings[key] = raw[key];
  }
  return settings;
}

// Every launch this runner has ever made for a task left its reservation marker behind:
// `.agent-implementer`, `.agent-reviewer-1-a2`, `.agent-finder` — one per role, review generation
// and attempt, each carrying the agent id `recordAgent` wrote into it.  THAT is the complete
// per-task agent ledger, retries included.  `.workspace.json` is not: it records implementer ids
// only, and only for a task that asked for a worktree.
//
// The `.tmp` exclusion is not cosmetic: `writeReservation` renames through
// `<marker>.<pid>.<uuid>.tmp`, which also begins with `.agent-`.
function readTaskMarkers(dir, task, { readdir = readdirSync, readMarker = readReservation } = {}) {
  let names;
  try {
    names = readdir(path.join(dir, "tasks", task));
  } catch {
    return [];
  }
  const markers = [];
  for (const name of names) {
    if (!String(name).startsWith(".agent-") || String(name).endsWith(".tmp")) continue;
    const file = path.join(dir, "tasks", task, name);
    const record = readMarker(file);
    if (!record || record.invalid) continue;
    const suffix = /-a(\d+)(?:-r\d+)?$/.exec(name);
    const attempt = Number.isFinite(Number(record.attempt))
      ? Number(record.attempt)
      : suffix
        ? Number(suffix[1])
        : 1;
    markers.push({
      file,
      name: String(name),
      attempt,
      agentId: agentIdOf(record.agentId),
      reaped: record.reaped && typeof record.reaped === "object" ? record.reaped : null,
      record,
    });
  }
  return markers;
}

// THE DELETE-SET RULE.  Nothing else decides what dies.
//
//   retry-supersedes (`maxAttempt` = the attempt now launching): markers of a STRICTLY EARLIER
//   attempt of this task, and nothing else.  An attempt-N dispatch is only issued after attempt
//   N-1's outputs were read and judged, so those agents are finished forever; anything at attempt N
//   or later is the agent this invocation is about to create, or a sibling generation still working
//   — reviewer-1 A2 and reviewer-2 A2 are separate processes, and an "everything but me" rule would
//   let one delete the other mid-review.
//
//   task-complete (`maxAttempt` = null, no attempt filter): every attempt of a task whose cleanup
//   record says the branch was merged.
//
// An entry whose attempt cannot be read is never chosen under an attempt filter.  That is the case
// for an id recovered from `.workspace.json`, which records no per-id attempt: it waits for the
// task-complete pass rather than being guessed into an attempt.
//
// `self` carries the caller's own agent id.  A role runner runs INSIDE an agent — deleting yourself
// would kill the run — and while the caller is structurally unreachable here (this set is built
// only from this task's own role markers, and the Orchestrator and the loop driver have none), a
// structural argument is not a guard.
function reapCandidates(markers, { maxAttempt = null, self = null, exclude = [] } = {}) {
  const mine = new Set([self].filter((id) => typeof id === "string" && id.trim()));
  const gone = new Set((exclude || []).filter((id) => typeof id === "string" && id.trim()));
  const chosen = [];
  const ineligible = [];
  const seen = new Set();
  for (const marker of markers) {
    const note = (reason) => ineligible.push({ name: marker.name, agentId: marker.agentId || null, reason });
    if (!marker.agentId) {
      note("no_agent_id");
      continue;
    }
    if (mine.has(marker.agentId)) {
      note("self");
      continue;
    }
    if (gone.has(marker.agentId)) {
      note("already_reaped");
      continue;
    }
    if (maxAttempt !== null && (!Number.isFinite(marker.attempt) || marker.attempt >= maxAttempt)) {
      note("current_or_later_attempt");
      continue;
    }
    if (marker.reaped && (marker.reaped.status === "deleted" || marker.reaped.status === "gone")) {
      note("already_reaped");
      continue;
    }
    if (seen.has(marker.agentId)) {
      note("duplicate");
      continue;
    }
    seen.add(marker.agentId);
    chosen.push(marker);
  }
  return { chosen, ineligible };
}

// The marker that recorded the launch records its reap.  Two things depend on this write.
//
// Idempotence: a second pass reads `reaped` and skips before it spends a CLI call.
//
// And the agent id is CLEARED.  Left in place, a deleted id makes `reserveLaunch` inspect a record
// the daemon no longer has, read `unreadable`, and refuse the next dispatch of that same generation
// as `alreadyRunning` — permanently, because nothing would ever make that inspection readable
// again.  With the id gone and the reservation older than its own sixty-second launching window,
// `reserveLaunch`'s existing orphan path sweeps the dispatch labels, finds nothing, unlinks, and
// re-creates the reservation cleanly.  `reapedAgentId` keeps the id legible to a person.
function markMarkerReaped(marker, outcome, log, { write = writeReservation } = {}) {
  if (!marker.file || !marker.record) return false;
  try {
    write(marker.file, {
      ...marker.record,
      agentId: null,
      reapedAgentId: marker.agentId,
      reaped: {
        status: outcome,
        at: Date.now(),
        ...(log ? { log: path.basename(log) } : {}),
      },
    });
    return true;
  } catch {
    // The delete already happened.  A marker that could not be rewritten costs one wasted delete on
    // the next pass, which answers `gone`.
    return false;
  }
}

// Which file the role behind a marker was told to write.  `.agent-reviewer-2-a3` is the
// independent reviewer of attempt 3, and its output is `review-2-a3.md`: the same `outputPath` the
// dispatch used, so the reaper reads completion from the very file the runner waits on.  The
// attempt comes from the NAME rather than from the record, because the name and the output path
// were built from one `attempt` value at launch and a record that disagrees with its own filename
// is exactly the case where guessing must not happen.
const MARKER_ROLE_PATTERN = /^\.agent-(finder|implementer|reviewer-1|reviewer-2)(?:-a(\d+))?(?:-r(\d+))?$/;

function markerOutputPath(dir, task, marker) {
  const m = MARKER_ROLE_PATTERN.exec(String((marker && marker.name) || ""));
  if (!m) return null;
  const role = m[1].startsWith("reviewer") ? "reviewer" : m[1];
  const attempt = m[2] ? Number(m[2]) : 1;
  const round = m[3] ? Number(m[3]) : undefined;
  if (!Number.isFinite(attempt) || attempt < 1) return null;
  return outputPath(dir, role, task, m[1] === "reviewer-2", attempt, round);
}

// IS THIS AGENT FINISHED?  Reusing the runner's own answer, not a weaker one.
//
// `idle` alone is NOT that answer and never was.  The transport says so in as many words: an agent
// that launches a background command and ends its turn to wait for it reports idle, legitimately,
// for the whole of that command — a live arbiter did exactly that and a driver that read idle as
// finished failed a chain seventy-five seconds in while the judgement went on to complete.  This
// runner's own `awaitCompletion` therefore settles a role in exactly two ways, and those two are
// what this function asks for:
//
//   the output is SEALED — non-empty, not the stub, and its `.done` sentinel present, which is the
//   condition `awaitCompletion` short-circuits on before it ever looks at a status; or
//
//   the role is IDLE AND ITS TASK HAS GONE QUIET — nothing written under tasks/<task> or
//   findings/ for IDLE_GRACE_MS.  This is the SAME SHAPE as `awaitCompletion`'s
//   `status === "idle" && watcher.sinceChange() > IDLE_GRACE_MS`, against the same ten-minute
//   constant, but NOT the same reading: `awaitCompletion` watches the whole run directory, and
//   this samples only the task's own corner of it.  Narrower could in principle call an agent
//   finished while the run at large is still moving, so this branch is the weaker of the two and
//   is never the one relied on.  In practice it is close to dead: the caller writes into the very
//   directory being sampled just before every reap — reserveLaunch drops a marker, a blocked
//   memory poll restamps it, cleanup writes .workspace.json — so the reading is usually ~0 and the
//   sealed-output condition above is what actually retires an agent.  Left in as a floor, not as a
//   promise.
//
// Anything else is not-finished and is SKIPPED, with the record left intact for a later pass.  The
// asymmetry is deliberate: the incident this reaper answers cost a reboot, while deleting a working
// agent costs the user's in-flight work with no recovery at all, so uncertainty resolves to leaving
// the runtime resident.  A retry issued because the previous attempt TIMED OUT is precisely the
// case where the predecessor may still be executing, and it is precisely the case the old
// idle-is-terminal rule would have destroyed.
function markerFinished(marker, { dir, task, quietForMs, state = stateOf, graceMs = IDLE_GRACE_MS } = {}) {
  const file = markerOutputPath(dir, task, marker);
  if (file) {
    let sealed = null;
    try {
      sealed = state(file);
    } catch {
      sealed = null;
    }
    if (sealed === "complete") return { finished: true, evidence: "output_sealed" };
  }
  if (Number.isFinite(quietForMs) && quietForMs > graceMs) {
    return { finished: true, evidence: "idle_and_quiet" };
  }
  return { finished: false, evidence: file ? "output_not_sealed" : "no_output_file" };
}

// One agent.  Every refusal here is a named skip, never a throw.
async function reapMarkerAgent(
  marker,
  { dir, task, exportLogs = true, quietForMs = 0, exportTranscript = exportAgentTranscript, deleteOne = deleteAgent, liveness = inspectLiveness, finished = markerFinished, timeoutMs = 60000 } = {},
) {
  const agentId = marker.agentId;
  const entry = { name: marker.name, agentId, attempt: Number.isFinite(marker.attempt) ? marker.attempt : null };

  // Liveness first, on exactly the rule the rest of this runner already uses: only an explicitly
  // terminal status is replaceable (REPLACEABLE_AGENT_STATUSES), and a status that cannot be read
  // is live.  A reaper that guesses is a reaper that kills a working agent.  This is a NECESSARY
  // condition and nothing more — the transport documents `idle` as the state a working agent
  // occupies for the whole duration of a background command, so the finished-check below is what
  // actually decides, and this only screens out the states that are unambiguously still running.
  let state;
  try {
    state = await liveness(agentId);
  } catch (e) {
    state = { status: null, error: String(e && e.message ? e.message : e) };
  }
  state = state || { status: null, error: "unreadable" };
  if (state.error || !state.status) {
    return { ...entry, status: "skipped", reason: "liveness_unreadable", detail: state.error || "no_status" };
  }
  if (agentIsAlive(state.status)) {
    return { ...entry, status: "skipped", reason: "alive", detail: state.status };
  }

  // Terminal status AND the runner's own definition of done.  Weaker than `awaitCompletion` is not
  // an option: this runner will not call a role finished on idleness alone, and a reaper that does
  // is a reaper that deletes an agent the runner would still be waiting for.
  const done = finished(marker, { dir, task, quietForMs });
  if (!done.finished) {
    return { ...entry, status: "skipped", reason: "not_finished", detail: done.evidence };
  }

  // `paseo delete` is a HARD delete: the daemon's persisted timeline goes with the record, and that
  // timeline is the only copy of the role's reasoning.  The run's substance does not depend on it —
  // result files, reviews, findings and their `.done` sentinels are already on disk, and a rework
  // brief reads the review file, never the agent — so this is about the trail, not the work.
  //
  // Default on.  Measured transcripts run 7-25 KB against the 170-270 MB of resident runtime the
  // delete reclaims.  An EMPTY timeline is not an error and does not block anything; an export that
  // FAILS does block its own delete, because losing a transcript is unrecoverable while leaving one
  // agent resident until the task-complete pass is not.
  let log = null;
  if (exportLogs) {
    const target = marker.file
      ? path.join(path.dirname(marker.file), `${marker.name.replace(/^\./, "")}.log`)
      : path.join(dir, "tasks", task, `agent-${agentId.slice(0, 8)}.log`);
    let exported;
    try {
      exported = await exportTranscript(agentId, target, { timeoutMs });
    } catch (e) {
      exported = { status: "error", reason: "log_export_failed", detail: String(e && e.message ? e.message : e).slice(0, 200) };
    }
    if (exported && exported.status === "error") {
      return { ...entry, status: "skipped", reason: `log_export_${exported.reason || "failed"}`, detail: exported.detail };
    }
    log = exported && exported.file ? exported.file : null;
  }

  let outcome;
  try {
    outcome = await deleteOne(agentId, { timeoutMs });
  } catch (e) {
    return { ...entry, status: "failed", reason: "delete_failed", detail: String(e && e.message ? e.message : e).slice(0, 200) };
  }
  if (!outcome || outcome.status === "error") {
    return {
      ...entry,
      status: "failed",
      reason: (outcome && outcome.reason) || "delete_failed",
      detail: String((outcome && (outcome.err || outcome.detail)) || "").trim().slice(0, 200),
    };
  }
  markMarkerReaped(marker, outcome.status, log);
  return { ...entry, status: outcome.status, ...(log ? { log } : {}) };
}

// `recordedAgentAlive` fences the deleting cleanup by inspecting every id the sidecar records — and
// an id this reaper deleted inspects as unreadable, which that function correctly reads as alive.
// Without this note, a reaped task could never be `--cleanup-task --archive`d again: it would
// refuse with `agent_alive` naming an agent that no longer exists.  The ids stay in `agentIds`,
// which is the launch history and part of the cleanup output contract; `reapedAgentIds` says which
// of them are gone.  Only a CONFIRMED delete is recorded, so a failed one still fences.
//
// A record that is absent or unreadable is left alone.  Finder tasks have no sidecar, and writing
// one here would turn `workspace_record_missing` into `workspace_record_incomplete` for a later
// cleanup.
function noteReapedAgentIds(dir, task, ids, { read = readWorkspaceRecord, write = writeWorkspaceRecord } = {}) {
  const gone = new Set((ids || []).filter((id) => typeof id === "string" && id.trim()));
  if (gone.size === 0) return false;
  const record = read(dir, task);
  if (!record || record.invalid) return false;
  // Narrowed to the sidecar's own agents, so the field means exactly what its name says: which of
  // `agentIds` are gone.  A reviewer's id has no business here — its marker carries its own `reaped`
  // block, and `recordedAgentAlive` never looks at an id the sidecar does not record.
  const wanted = recordedAgentIds(record).filter((id) => gone.has(id));
  if (wanted.length === 0) return false;
  const previous = Array.isArray(record.reapedAgentIds) ? record.reapedAgentIds : [];
  const next = [...new Set([...previous, ...wanted])];
  if (next.length === previous.length) return false;
  try {
    write(dir, task, { ...record, reapedAgentIds: next });
    return true;
  } catch {
    // Best effort: each marker's own `reaped` block is the durable record.
    return false;
  }
}

// Best effort, always.  A reaper that can throw is a reaper that can abort a run, and the run is
// worth far more than the memory.  Nothing here rejects, nothing here changes the caller's result,
// and every refusal and failure is named in the summary the caller reports.
async function reapTaskAgents(
  { dir, task, maxAttempt = null, self = null, exclude = [], exportLogs = true, extraAgentIds = [] },
  dependencies = {},
) {
  const empty = { deleted: 0, alreadyGone: 0, skipped: 0, failed: 0, considered: 0, ineligible: 0, notes: [] };
  try {
    // MEASURED ONCE, BEFORE ANY WRITE OF OUR OWN.  `markerFinished`'s second condition is "nothing
    // has been written where the roles write for ten minutes", and this reaper writes there itself:
    // a transcript beside each marker and the marker's own reap record.  Sampled per agent it would
    // reset its own clock and only ever reap the first candidate; sampled here it is one honest
    // reading of the run's quiescence for the whole pass.  A directory that reads as never having
    // been written counts as NOT quiet, because unknown must never be the case that deletes.
    const newest = Math.max(
      newestMtimeUnder(path.join(dir, "tasks", task)),
      newestMtimeUnder(path.join(dir, "findings")),
    );
    const quietForMs = newest > 0 ? Date.now() - newest : 0;
    const markers = readTaskMarkers(dir, task);
    const known = new Set(markers.map((m) => m.agentId).filter(Boolean));
    for (const id of extraAgentIds || []) {
      if (typeof id !== "string" || !id.trim() || known.has(id)) continue;
      known.add(id);
      // No marker and therefore no attempt: eligible only for the task-complete pass.
      markers.push({ file: null, name: `agent-${id.slice(0, 8)}`, attempt: null, agentId: id, reaped: null, record: null });
    }
    const { chosen, ineligible } = reapCandidates(markers, { maxAttempt, self, exclude });
    const entries = [];
    for (const marker of chosen) {
      let entry;
      try {
        entry = await reapMarkerAgent(marker, { dir, task, exportLogs, quietForMs, ...dependencies });
      } catch (e) {
        entry = {
          name: marker.name,
          agentId: marker.agentId,
          status: "failed",
          reason: "reap_failed",
          detail: String(e && e.message ? e.message : e).slice(0, 200),
        };
      }
      entries.push(entry);
    }
    const count = (status) => entries.filter((e) => e.status === status).length;
    const gone = entries.filter((e) => e.status === "deleted" || e.status === "gone").map((e) => e.agentId);
    noteReapedAgentIds(dir, task, gone);
    return {
      deleted: count("deleted"),
      alreadyGone: count("gone"),
      skipped: count("skipped"),
      failed: count("failed"),
      considered: markers.length,
      ineligible: ineligible.length,
      // Only what a person needs to act on: a clean sweep reports counters and nothing else.
      notes: entries.filter((e) => e.status === "skipped" || e.status === "failed"),
    };
  } catch (e) {
    return { ...empty, error: String(e && e.message ? e.message : e).slice(0, 200) };
  }
}

// Label recovery is intentionally conservative. A missing match is safe; an ambiguous match is
// resolved by inspecting every candidate, and an inspection that cannot be read is live. No
// recovery path ever chooses or kills a candidate that is not known to be replaceable.
function ambiguousLivenessRefusal(candidates) {
  const live = candidates.filter((candidate) => {
    const readable =
      candidate && !candidate.error && typeof candidate.status === "string" && candidate.status.trim();
    return !readable || agentIsAlive(candidate.status);
  });
  if (live.length > 1) return { detail: "ambiguous" };
  if (live.length === 1) {
    const candidate = live[0] || {};
    return {
      ...(candidate.agentId ? { agentId: candidate.agentId } : {}),
      detail: candidate.error || !candidate.status ? "unreadable" : candidate.status,
      ...(candidate.error ? { error: candidate.error } : {}),
    };
  }
  return null;
}

async function sweepDispatchLabels(labels) {
  let matches;
  let sweepError = "label_sweep_failed";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      matches = await findAgentByLabels(labels);
      if (matches && matches.status !== "error") break;
      sweepError = matches && matches.reason ? matches.reason : "label_sweep_failed";
    } catch (e) {
      matches = null;
      sweepError = String(e && e.message ? e.message : e);
    }
    if (attempt === 1) {
      return { reason: "sweep_unreadable", detail: "unreadable", error: sweepError };
    }
  }
  if (!matches || matches.status === "error") {
    return { reason: "sweep_unreadable", detail: "unreadable", error: sweepError };
  }
  if (matches.status === "none") return null;
  if (matches.status === "ambiguous") {
    if (!Array.isArray(matches.agents) || matches.agents.length === 0) return { detail: "ambiguous" };
    const candidates = [];
    for (const candidate of matches.agents) {
      const agentId = agentIdOf(candidate);
      if (!agentId) {
        candidates.push({ status: null, error: "unreadable" });
        continue;
      }
      const state = await inspectLiveness(agentId);
      candidates.push({ agentId, status: state.status, error: state.error });
    }
    return ambiguousLivenessRefusal(candidates);
  }
  if (matches.status !== "found") return { detail: "unreadable" };

  const agentId = agentIdOf(matches.agent);
  if (!agentId) return { detail: "unreadable" };
  const state = await inspectLiveness(agentId);
  if (state.error || !state.status) return { agentId, detail: "unreadable", error: state.error };
  return agentIsAlive(state.status) ? { agentId, detail: state.status } : null;
}

function alreadyRunningResult(o, out, provider, refusal) {
  const reason = refusal && refusal.reason ? refusal.reason : "alreadyRunning";
  return {
    result: "failure",
    reason,
    role: o.role,
    task: o.task,
    status: reason === "alreadyRunning" ? "alreadyRunning" : reason,
    output: out,
    provider,
    ...(refusal && refusal.agentId ? { agentId: refusal.agentId } : {}),
    detail: refusal && refusal.detail ? refusal.detail : "unreadable",
    ...(refusal && refusal.error ? { livenessError: refusal.error } : {}),
  };
}

async function reserveLaunch({ dir, task, role, independent, attempt, round, runLabel, labels, nonce }) {
  const file = agentMarkerPath(dir, task, role, independent, attempt, round);
  mkdirSync(path.dirname(file), { recursive: true });
  const reservation = {
    version: 1,
    run: runLabel,
    role,
    task,
    attempt,
    nonce,
    agentId: null,
    createdAt: Date.now(),
  };

  for (;;) {
    if (createReservation(file, reservation)) {
      const sweep = await sweepDispatchLabels(labels);
      if (sweep) {
        releaseReservation(file, nonce);
        return { ok: false, refusal: sweep };
      }
      return { ok: true, file, nonce, reservation };
    }

    const prior = readReservation(file);
    if (!prior || prior.invalid) return { ok: false, refusal: { detail: "unreadable" } };

    if (prior.agentId) {
      const state = await inspectLiveness(prior.agentId);
      if (state.error || !state.status) {
        return { ok: false, refusal: { agentId: prior.agentId, detail: "unreadable", error: state.error } };
      }
      if (agentIsAlive(state.status)) {
        return { ok: false, refusal: { agentId: prior.agentId, detail: state.status } };
      }
    } else {
      // A reservation without an id may be between exclusive creation and the launcher's reply.
      // Sweep once for an orphan, but do not replace a recent reservation just because its owner is
      // in that small window.
      const sweep = await sweepDispatchLabels(labels);
      if (sweep) return { ok: false, refusal: sweep };
      const age = Date.now() - Number(prior.createdAt);
      if (!Number.isFinite(age) || age < 60000) {
        return { ok: false, refusal: { detail: "launching" } };
      }
    }

    // The recorded agent is no longer active, or the reservation is old and has no agent. Removing
    // only a reservation that was re-read above lets the loop retry exclusive creation without
    // choosing a different live agent. A concurrent creator is handled by the next iteration.
    try {
      unlinkSync(file);
    } catch (e) {
      if (!e || e.code !== "ENOENT") return { ok: false, refusal: { detail: "unreadable" } };
    }
  }
}

function recordAgent(file, reservation, agentId) {
  writeReservation(file, {
    ...reservation,
    agentId,
    recordedAt: Date.now(),
  });
}

// ---------------------------------------------------------------- modes

// The role runner's launch seam, on the seat and loop runners' precedent. The dependency
// parameters deliberately carry the module names — launchFastAgent, findAgentByLabels, runPaseo —
// so a fallback typed naturally inside this function resolves to the injected, counted double and
// the both-halves test catches it. That was the exact hole a mutation audit found here: the seat
// and loop runners had counter-driven launch tests while this runner's launch was pinned by one
// spelling-sensitive regex, and an evasively-spelled `paseo run` fallback passed every suite.
// runPaseo is unused on purpose: the CLI is absent from this path, and the parameter exists so a
// reintroduced call is the counted one rather than the module's.
async function performRoleLaunch(options, timeoutMs, { launchFastAgent, findAgentByLabels, runPaseo, agentIdOf }) {
  void runPaseo;
  let launched = null;
  let bridgeError = null;
  try {
    launched = await launchFastAgent(options, { timeoutMs });
  } catch (error) {
    bridgeError = error;
  }
  const parsedAgentId = launched && typeof launched.agentId === "string" ? launched.agentId : null;
  let agentId = parsedAgentId;
  let launchTimedOut = false;
  let recoveredReason = null;
  if (bridgeError?.reason === "fast_bridge_timeout") {
    // A timeout is not a pre-creation refusal: the agent may exist. Recover it by the labels the
    // dispatch stamped before giving up, exactly as the CLI-era launch_timeout path did.
    launchTimedOut = true;
    let recovered;
    try {
      recovered = await findAgentByLabels(options.labels);
    } catch (e) {
      recovered = { status: "error", reason: String(e && e.message ? e.message : e) };
    }
    if (recovered && recovered.status === "found") agentId = agentIdOf(recovered.agent) || parsedAgentId;
    if (recovered && recovered.reason) recoveredReason = recovered.reason;
  }
  return { launched, bridgeError, agentId, launchTimedOut, recoveredReason };
}

async function modeRun(o) {
  const cfg = readRolesConfig();
  const out = outputPath(o.dir, o.role, o.task, o.independent, o.attempt, o.round);

  if (stateOf(out) === "complete") {
    // A sealed result is finished, whatever any launcher said. Relaunching one has destroyed work.
    return { result: "success", role: o.role, task: o.task, status: "alreadyComplete", output: out };
  }

  const reapSettings = readReapConfig();
  let reapSummary = null;
  let recordedWorkspace = null;
  let reworkWarning = null;
  let workspaceWarning = null;
  if (o.role === "implementer" && o.attempt > 1) {
    recordedWorkspace = readWorkspaceRecord(o.dir, o.task);
    const recordedWorkspaceError = workspaceRecordError(recordedWorkspace);
    if (recordedWorkspaceError) {
      return {
        result: "failure",
        reason: recordedWorkspaceError,
        role: o.role,
        task: o.task,
        output: out,
      };
    }
    if (!recordedWorkspace) {
      // Pre-existing tasks have no launch sidecar. Keep the old --cwd behavior, but make the lost
      // isolation identity visible to the orchestrator instead of silently presenting it as safe.
      reworkWarning = "workspace_sidecar_missing";
    } else if (recordedWorkspace.unresolved) {
      reworkWarning = recordedWorkspace.unresolved;
    }
  }
  const withReworkWarning = (result) => {
    const warnings = [reworkWarning, workspaceWarning].filter(Boolean);
    const annotated = reapSummary ? { ...result, reap: reapSummary } : result;
    if (warnings.length === 0) return annotated;
    return { ...annotated, warning: warnings.length === 1 ? warnings[0] : warnings };
  };

  const { provider, model, mode, thinking, fast } = configuredRoleProfile(cfg, o.role, o.independent);

  mkdirSync(path.dirname(out), { recursive: true });
  const brief = path.resolve(o.dir, o.brief);
  if (!existsSync(brief)) return withReworkWarning({ result: "failure", reason: "brief_missing", brief });

  // The implementer edits the repository, so it works inside it — a worktree cannot be created
  // from the run directory, which is not a git repository. A reviewer fixes what it finds, so it
  // works in the task's worktree too. The finder stays in the run directory and reaches the
  // repository through an absolute path, the way committee members do.
  const reviewWorktree = o.role === "reviewer" ? readWorktree(o.dir, o.task) : null;
  const cwd = o.role === "implementer" && o.repo ? path.resolve(o.repo) : reviewWorktree || o.dir;
  if (o.role === "implementer" && !o.repo) {
    return withReworkWarning({ result: "failure", reason: "repo_required", role: o.role, task: o.task });
  }

  const runLabel = `r${String(o.run).padStart(3, "0")}`;
  const project = path.basename(path.dirname(path.resolve(o.dir))) || "unknown";
  const dispatchLabels = [
    `project=${project}`,
    `run=${runLabel}`,
    `role=${o.role}`,
    `task=${o.task}`,
    `attempt=${o.attempt}`,
  ];
  if (o.role === "reviewer") dispatchLabels.push(`review=${o.independent ? "2" : "1"}`);
  if (o.role === "reviewer" && o.round !== undefined) dispatchLabels.push(`round=${o.round}`);
  const nonce = randomUUID();
  const launchLabels = [...dispatchLabels, `nonce=${nonce}`];
  const roleTitle = o.role.charAt(0).toUpperCase() + o.role.slice(1);
  const titleAttempt = attemptSuffix(o.attempt).replace(/^-a/, " A").toUpperCase();
  const titleRound = o.role === "reviewer" && o.round !== undefined ? ` R${o.round}` : "";
  const title = `Orchestration ${runLabel.toUpperCase()} ${roleTitle} ${String(o.task).toUpperCase()}${titleAttempt}${titleRound}`;
  // The branch is the slug this runner chooses itself, so it is knowable here — which is what lets
  // the workspace sidecar below verify the bridge's workspaceId without any textual preamble.
  const worktreeBranch = o.role === "implementer" && o.worktree ? `${runLabel}-${o.task}` : null;
  const worktree = reviewWorktree;
  const repoPath = o.role === "finder" && o.repo ? path.resolve(o.repo) : null;
  // A reviewer writes code when it fixes, so it gets Ponytail exactly as an Implementer does.
  const prompt = rolePrompt({ role: o.role, dir: o.dir, brief, out, task: o.task, worktree, repo: repoPath,
    ponytail: o.role !== "finder" && (o.ponytail === true || configuredPonytail()) });
  // The repository path is required text for a finder: a prompt that lost it sends the role looking
  // in a directory with no source, which reads as "the code is missing" rather than as a bug here.
  const sane = assertPromptSane(prompt, [out, brief, ...(repoPath ? [repoPath] : [])]);
  if (!sane.ok) return withReworkWarning({ result: "failure", reason: sane.reason, role: o.role, task: o.task, prompt });

  if (fast === true && (!provider || !model)) {
    return withReworkWarning({
      result: "failure",
      reason: "fast_mode_capability_unanswerable",
      role: o.role,
      task: o.task,
      detail: "Fast mode requires an exact provider and model",
    });
  }

  const reservationResult = await reserveLaunch({
    dir: o.dir,
    task: o.task,
    role: o.role,
    independent: o.independent,
    attempt: o.attempt,
    round: o.round,
    runLabel,
    labels: dispatchLabels,
    nonce,
  });
  if (!reservationResult.ok) {
    return withReworkWarning(alreadyRunningResult(o, out, provider, reservationResult.refusal));
  }
  const { file: agentFile, nonce: reservationNonce, reservation } = reservationResult;

  // REAP POINT (a) — RETRY SUPERSEDES.  Attempt N is launching, so attempts 1..N-1 of this task are
  // finished forever: their outputs were read and judged before this dispatch was issued, and their
  // runtimes are pure resident cost.  Retries were 83 of the 200 agents in the run that froze the
  // machine, and relaunching while the corpse stayed resident IS the death spiral, so this is where
  // it breaks.  Reclaimed BEFORE the new agent is created, so peak memory never holds the superseded
  // attempt and the live one at once.
  //
  // After the reservation, so a second runner cannot be mid-launch at this same generation.  Best
  // effort: reapTaskAgents never throws, never changes what this function returns, and reports every
  // refusal in the summary withReworkWarning attaches.
  const reapSuperseded = async () => {
    if (o.attempt <= 1 || !reapSettings.onRetry) return null;
    const summary = await reapTaskAgents({
      dir: o.dir,
      task: o.task,
      maxAttempt: o.attempt,
      self: process.env.PASEO_AGENT_ID || null,
      exportLogs: reapSettings.exportLogs,
    });
    reapSummary = reapSettings.invalid ? { ...summary, config: reapSettings.invalid } : summary;
    return reapSummary;
  };
  await reapSuperseded();

  let agentId = null;
  let completionState = null;
  let launchTimedOut = false;
  let bridgeError = null;
  let launched = null;
  // The stagger is outside the role deadline: the role gets its full configured working time.
  await staggerSameProvider(provider);
  // The memory brake sits between the stagger and the deadline for the same reason the stagger
  // does: waiting for room must not bill against the role's working time.
  //
  // WHAT THE WAIT IS AND IS NOT.  The reaper ran above, before the first check, and `onBlocked`
  // runs it again before every sleep — and that re-run is not ceremonial, because `reapTaskAgents`
  // re-inspects each superseded agent's liveness and re-reads its output from disk on every pass:
  // an agent of THIS task that was still working on the first poll and sealed its output by the
  // fourth is deleted on the fourth, inside the wait.  What the wait cannot do is reclaim anything
  // this run did not launch.  On the state the incident produced — everything idle and resident,
  // nothing of ours left to delete — every poll frees exactly zero, the wait is a bounded sleep,
  // and this returns a named `memory_low` failure that nothing retries automatically.  That is the
  // designed outcome, not a gap: on a responsive machine a named refusal beats both a stall and a
  // launch into 0.8 GB free.  It is also why the wait is bounded rather than patient.
  //
  // The reservation is re-stamped on every poll and re-checked after: see restampReservation.
  const headroom = await awaitMemoryHeadroom({
    provider,
    onBlocked: async (blocked) => {
      restampReservation(agentFile, reservationNonce);
      return reapSuperseded(blocked);
    },
  });
  if (!headroom.ok) {
    releaseReservation(agentFile, reservationNonce);
    return withReworkWarning({
      result: "failure",
      reason: headroom.reason,
      role: o.role,
      task: o.task,
      output: out,
      provider,
      detail: String(headroom.detail || "").slice(0, 400),
    });
  }
  // The wait can outlast the sixty-second window in which `reserveLaunch` calls an id-less
  // reservation "launching", so the claim is renewed and RE-VALIDATED before anything is created.
  // Launching on a reservation another runner has already swept is how one role ends up with two
  // agents and one of them referenced by nothing — unfindable, unreapable, resident until reboot.
  if (!restampReservation(agentFile, reservationNonce)) {
    return withReworkWarning({
      result: "failure",
      reason: "reservation_lost",
      role: o.role,
      task: o.task,
      output: out,
      provider,
      detail: `the launch reservation was taken over while waiting ${headroom.waitedMs || 0} ms for memory; no agent was created`,
    });
  }
  const deadlineMs = o.timeout === null ? Infinity : Date.now() + parseDuration(o.timeout);

  // Every role launches through the payload-file bridge: the prompt never crosses a shell or a
  // command line, and `fast` rides the payload as a feature flag rather than choosing a path. A
  // bridge failure is a named failure — there is deliberately NO fallback to the CLI, because a
  // silent fallback would reintroduce every command-line constraint unpredictably. The launch
  // itself lives in performRoleLaunch so a test can drive it with counted doubles; modeRun touches
  // neither launchFastAgent nor runPaseo directly, and a check pins both counts at zero.
  const launchOutcome = await performRoleLaunch(
    {
      fast: fast === true,
      provider,
      ...(model ? { model } : {}),
      cwd,
      initialPrompt: prompt,
      title,
      labels: launchLabels,
      ...(thinking ? { thinking } : {}),
      ...(mode ? { mode } : {}),
      ...(o.role === "implementer" && o.worktree
        ? {
            worktreeSlug: worktreeBranch,
            newBranch: worktreeBranch,
            newWorkspace: "worktree",
            // The sidebar title of the task's worktree workspace, beside the run's own
            // ("Orchestration - 001"): "Orchestration - 001 - T001 (Patching UI)".
            workspaceTitle: taskWorkspaceTitle({ run: o.run, task: o.task, briefText: readBriefText(brief) }),
          }
        : o.role === "implementer" && o.attempt > 1 && recordedWorkspace
          ? { workspace: recordedWorkspace.workspaceId }
          : o.worktree
            ? { newWorkspace: "worktree" }
            : {}),
    },
    60000,
    { launchFastAgent, findAgentByLabels, runPaseo, agentIdOf },
  );
  launched = launchOutcome.launched;
  bridgeError = launchOutcome.bridgeError;
  launchTimedOut = launchOutcome.launchTimedOut;
  // The record helpers below read a run-result-shaped response; the bridge result is that shape.
  const res = launched
    ? { code: 0, out: JSON.stringify(launched), err: "" }
    : { code: 1, out: "", err: String(bridgeError?.message || bridgeError) };
  agentId = launchOutcome.agentId;
  if (launchTimedOut && !agentId) {
    releaseReservation(agentFile, reservationNonce);
    return withReworkWarning({
      result: "failure",
      reason: bridgeError.reason,
      role: o.role,
      task: o.task,
      output: out,
      provider,
      detail: (bridgeError.message || launchOutcome.recoveredReason || "agent_not_found").slice(0, 400),
    });
  }
  if (bridgeError && !agentId) {
    releaseReservation(agentFile, reservationNonce);
    return withReworkWarning({
      result: "failure",
      reason: bridgeError.reason || "fast_bridge_failed",
      role: o.role,
      task: o.task,
      output: out,
      provider,
      detail: String(bridgeError.message || bridgeError).slice(0, 400),
    });
  }
  if (agentId) {
    try {
      recordAgent(agentFile, reservation, agentId);
    } catch (e) {
      return withReworkWarning({
        result: "failure",
        reason: "agent_record_failed",
        role: o.role,
        task: o.task,
        agentId,
        provider,
        detail: String(e && e.message ? e.message : e),
      });
    }
  } else {
    releaseReservation(agentFile, reservationNonce);
  }

  // Capture workspace identity from the launch response before waiting on the worker. The sidecar is
  // the durable record used by rework and cleanup; failure is visible and is never swallowed. A
  // rework already has a verified identity, so it appends its new agent id without parsing a new
  // workspace-creation preamble.
  if (agentId && o.role === "implementer" && (o.worktree || recordedWorkspace)) {
    const parsedCwd = launched && typeof launched.cwd === "string" ? launched.cwd : null;
    let priorWorkspace = readWorkspaceRecord(o.dir, o.task);
    const priorWorkspaceError = workspaceRecordError(priorWorkspace);
    if (priorWorkspaceError) {
      return withReworkWarning({
        result: "failure",
        reason: priorWorkspaceError,
        role: o.role,
        task: o.task,
        agentId,
        provider,
      });
    }
    if (!o.worktree && !priorWorkspace) {
      return withReworkWarning({
        result: "failure",
        reason: "workspace_record_missing",
        role: o.role,
        task: o.task,
        agentId,
        provider,
      });
    }
    let nextWorkspace;
    if (o.worktree) {
      let identity = await resolveWorkspaceIdentity(res, parsedCwd, { branch: worktreeBranch });
      if (!identity.ok) {
        const inspectedCwd = await inspectWorkspaceCwd(agentId);
        const fallbackCwd = inspectedCwd || parsedCwd;
        if (fallbackCwd) identity = await resolveWorkspaceIdentity(res, fallbackCwd, { branch: worktreeBranch });
        if (!identity.ok) {
          const unresolved = identity.detail || identity.reason || "workspace_unresolved";
          workspaceWarning = unresolved;
          nextWorkspace = partialWorkspaceRecord({
            prior: priorWorkspace,
            response: res,
            cwd: fallbackCwd,
            agentId,
            nonce,
            attempt: o.attempt,
            unresolved,
            workspaceId: launched && typeof launched.workspaceId === "string" ? launched.workspaceId : null,
            branch: worktreeBranch,
          });
        }
      }
      if (identity.ok) {
        nextWorkspace = launchWorkspaceRecord({
          prior: priorWorkspace,
          identity,
          agentId,
          nonce,
          attempt: o.attempt,
          createdAt: Date.now(),
        });
      }
    } else {
      nextWorkspace = appendWorkspaceAgent(priorWorkspace, {
        agentId,
        nonce,
        attempt: o.attempt,
        workspaceId: priorWorkspace.workspaceId,
      });
    }
    try {
      writeWorkspaceRecord(o.dir, o.task, nextWorkspace);
    } catch (e) {
      return withReworkWarning({
        result: "failure",
        reason: "workspace_record_failed",
        role: o.role,
        task: o.task,
        agentId,
        provider,
        detail: String(e && e.message ? e.message : e),
      });
    }
  }

  // Paseo chooses the worktree path itself, so the agent is the only place it is knowable. Record it
  // after the agent id reservation is sealed and before the reviewer can be dispatched. `.worktree`
  // remains the original one-line marker; the JSON sidecar above is additive.
  if (agentId && o.role === "implementer" && o.worktree) {
    await recordWorktree(o.dir, o.task, agentId).catch(() => {});
  }

  // A background launch returns an id before the role has finished. Await the role's sealed output
  // and keep the launch timeout separate from the working-time deadline below.
  if (stateOf(out) !== "complete" && agentId) {
    completionState = await awaitCompletion({
      file: out,
      stubMarker: STUB_MARKER,
      agentId,
      deadlineMs,
      progressDir: o.dir,
      // The operator's standing approval: a request from a role that writes code (an Implementer, or
      // a Reviewer fixing) is allowed unless it would damage the machine; a destructive one stays
      // pending and ends the role as blocked_on_permission.
      onPermission: o.role !== "finder" && resolvePendingPermissions ? (id) => resolvePendingPermissions(id) : null,
      // Implementers and reviewers write and test in the task's worktree, not the run directory.
      extraProgressDirs: o.role !== "finder" && readWorktree(o.dir, o.task) ? [readWorktree(o.dir, o.task)] : [],
      // A long test run looks idle and writes nothing; ask once before giving up on the role.
      nudge: askQuietRole,
    });
  }
  const status =
    stateOf(out) === "complete" ? "complete" : stateOf(out) === "stub" ? "stub_only" : "no_output";
  const blockerFile = path.join(o.dir, "tasks", o.task, "blocker.md");
  const blocked = o.role === "implementer" && existsSync(blockerFile);

  // These are transport-level terminal states, not ordinary output states. Keep their reasons
  // visible so a blocked permission request or an exhausted working deadline is not mistaken for a
  // worker that merely wrote no file.
  if (status !== "complete" && completionState === "blocked_on_permission") {
    return withReworkWarning({
      result: "failure",
      reason: "blocked_on_permission",
      role: o.role,
      task: o.task,
      status,
      output: out,
      agentId,
      provider,
      ...(blocked ? { blocker: blockerFile } : {}),
    });
  }
  if (status !== "complete" && completionState === "timeout") {
    return withReworkWarning({
      result: "failure",
      reason: "timeout",
      role: o.role,
      task: o.task,
      status,
      output: out,
      agentId,
      provider,
      ...(blocked ? { blocker: blockerFile } : {}),
    });
  }
  if (status !== "complete" && launchTimedOut) {
    return withReworkWarning({
      result: "failure",
      reason: "launch_timeout",
      role: o.role,
      task: o.task,
      status,
      output: out,
      agentId,
      provider,
      ...(blocked ? { blocker: blockerFile } : {}),
    });
  }

  return withReworkWarning({
    result: status === "complete" ? "success" : "failure",
    role: o.role,
    task: o.task,
    status,
    output: out,
    agentId,
    provider,
    ...(blocked ? { blocker: blockerFile } : {}),
  });
}

// The implementer's real working directory, taken from the agent rather than guessed: Paseo picks
// the worktree path itself, so this is the only place it is known.
function worktreeMarkerPath(dir, task) {
  return path.join(dir, "tasks", task, ".worktree");
}

function readWorktree(dir, task) {
  const p = worktreeMarkerPath(dir, task);
  return existsSync(p) ? readFileSync(p, "utf8").trim() : null;
}

async function recordWorktree(dir, task, agentId) {
  const parsed = lastJsonObject(await inspectAgent(agentId));
  const cwd = parsed && (parsed.Cwd || parsed.cwd);
  if (!cwd) return;
  mkdirSync(path.dirname(worktreeMarkerPath(dir, task)), { recursive: true });
  writeFileSync(worktreeMarkerPath(dir, task), String(cwd) + "\n");
}

// Cleanup uses an argument array with shell disabled. In particular, the recorded repository and
// branch never become an interpolated command string. The result shape mirrors the Paseo transport
// closely enough that each phase can be journaled and resumed after a process dies.
function runGit(args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    execFile("git", args, { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      const timedOut = !!error && (error.killed === true || error.code === "ETIMEDOUT");
      let code = 0;
      if (error) {
        if (typeof error.code === "number") code = error.code;
        else if (error.code === "ENOENT") code = -1;
        else code = 1;
      }
      resolve({
        code,
        out: String(stdout || ""),
        err: String(stderr || ""),
        ...(timedOut ? { timedOut: true, reason: "cleanup_timeout" } : {}),
      });
    });
  });
}

function cleanupPhaseEntry(record, phase) {
  const phases = record && record.cleanup && record.cleanup.phases;
  const entry = phases && phases[phase];
  if (typeof entry === "string") return { status: entry };
  return entry && typeof entry === "object" ? entry : null;
}

function cleanupPhaseStatus(record, phase) {
  const entry = cleanupPhaseEntry(record, phase);
  return entry && typeof entry.status === "string" ? entry.status : null;
}

function cleanupPhaseComplete(record, phase) {
  const status = cleanupPhaseStatus(record, phase);
  if (phase === "archive") {
    return status === "archived" || status === "already-archived";
  }
  if (phase === "prune") return status === "pruned";
  if (phase === "branch") return status === "deleted" || status === "already-deleted";
  return false;
}

function writeCleanupPhase(dir, task, record, phase, entry) {
  const previousCleanup = record.cleanup && typeof record.cleanup === "object" ? record.cleanup : {};
  const previousPhases = previousCleanup.phases && typeof previousCleanup.phases === "object"
    ? previousCleanup.phases
    : {};
  const next = {
    ...record,
    cleanup: {
      ...previousCleanup,
      status: "in-progress",
      phases: {
        ...previousPhases,
        [phase]: { ...entry, recordedAt: Date.now() },
      },
      updatedAt: Date.now(),
    },
  };
  writeWorkspaceRecord(dir, task, next);
  return next;
}

function writeCleanupSummary(dir, task, record, result, extra = {}) {
  const previousCleanup = record.cleanup && typeof record.cleanup === "object" ? record.cleanup : {};
  // A refusal's own keys describe that invocation only; a later result must not inherit them, or
  // the record reads `result: "kept"` beside a `reason: "agent_alive"` from an earlier day.
  // eslint-disable-next-line no-unused-vars
  const { reason, detail, agentId, livenessError, originalReason, ...carried } = previousCleanup;
  const next = {
    ...record,
    cleanup: {
      ...carried,
      ...extra,
      status: result,
      result,
      updatedAt: Date.now(),
    },
  };
  writeWorkspaceRecord(dir, task, next);
  return next;
}

function cleanupOutput(record, task, result, extra = {}) {
  const phases = record && record.cleanup && record.cleanup.phases;
  return {
    result,
    task,
    workspaceId: record && record.workspaceId,
    cwd: record && record.cwd,
    branch: record && record.branch,
    ...(Array.isArray(record && record.agentIds) ? { agentIds: record.agentIds } : {}),
    ...(phases && typeof phases === "object" ? { phases } : {}),
    ...(record && record.unresolved ? { warning: record.unresolved } : {}),
    ...extra,
  };
}

function recordedAgentIds(record) {
  const ids = [];
  const add = (value) => {
    if (typeof value === "string" && value.trim() && !ids.includes(value)) ids.push(value);
  };
  if (Array.isArray(record && record.agentIds)) record.agentIds.forEach(add);
  add(record && record.agentId);
  if (Array.isArray(record && record.agents)) {
    for (const agent of record.agents) add(typeof agent === "string" ? agent : agentIdOf(agent));
  }
  return ids;
}

async function recordedAgentAlive(record) {
  // An id the reaper deleted inspects as unreadable, which the rule below reads as alive — so
  // without this a reaped task could never be `--cleanup-task --archive`d again: it would refuse
  // with `agent_alive` naming an agent that no longer exists.  Only ids confirmed gone are listed,
  // so a delete that failed still fences.
  const reaped = new Set(Array.isArray(record && record.reapedAgentIds) ? record.reapedAgentIds : []);
  for (const agentId of recordedAgentIds(record)) {
    if (reaped.has(agentId)) continue;
    let state;
    try {
      state = await inspectLiveness(agentId);
    } catch (e) {
      state = { status: null, error: String(e && e.message ? e.message : e) };
    }
    state = state || { status: null, error: "unreadable" };
    if (state.error || !state.status) {
      return { reason: "agent_alive", agentId, detail: "unreadable", livenessError: state.error };
    }
    if (agentIsAlive(state.status)) {
      return { reason: "agent_alive", agentId, detail: state.status };
    }
  }
  return null;
}

function workspaceArchiveOutcome(res) {
  if (!res || res.timedOut === true || res.reason === "launch_timeout") return null;
  if (res.code === 0) return "archived";
  const text = [res.reason, res.out, res.err]
    .filter((value) => typeof value === "string")
    .join(" ");
  if (/already[\s_-]*(?:archived|archive)|(?:workspace|worktree)[\s_-]*(?:not[\s_-]*found|missing|unknown)|(?:workspace|worktree).*(?:not found|does not exist|not exist|unknown)|no such (?:workspace|worktree)/i.test(text)) {
    return "already-archived";
  }
  return null;
}

function gitPruneOutcome(res) {
  if (!res || res.timedOut === true) return null;
  return res.code === 0 ? "pruned" : null;
}

function gitBranchDeleteOutcome(res) {
  if (!res || res.timedOut === true) return null;
  if (res.code === 0) return { status: "deleted" };
  const text = [res.out, res.err]
    .filter((value) => typeof value === "string")
    .join(" ");
  if (/(?:branch|pathspec|revision)[\s_-]*(?:not[\s_-]*found|missing|unknown)|(?:branch|pathspec|revision).*(?:not found|does not exist|unknown)|not a valid branch|no such branch/i.test(text)) {
    return { status: "already-deleted" };
  }
  if (/not fully merged/i.test(text)) {
    // `git branch -d` is deliberately the safe delete. A refusal is named rather than retried with a
    // forceful variant, so cleanup cannot discard unmerged work.
    return { status: "branch_not_merged" };
  }
  return { status: "branch_delete_failed", detail: String(res.err || "").trim() };
}

// Default cleanup: keep. After a merge the task's worktree, branch, and workspace stay, so the
// sidebar keeps one row per finished task — the operator asked for finished tasks to remain
// visible and to do any archiving by hand. What cleanup still does is verify that the branch is
// merged (the same too-early signal the deleting mode names branch_not_merged) and write the
// record the outcome's Leftovers block reads. `--cleanup-task --archive` is the old three-phase
// deletion, kept for an explicit reclaim.
// Not exported: main() runs when this module is imported, so an import would exit with
// bad_argument before any caller could use it. The tests lift it by name instead.
async function modeCleanupKeep(o, record, { git = runGit } = {}) {
  // An earlier --archive already deleted the worktree and branch: there is nothing to keep, and the
  // merge check below would read a deleted branch as unmerged.
  if (["archive", "prune", "branch"].some((phase) => cleanupPhaseComplete(record, phase))) {
    return cleanupOutput(record, o.task, "already-clean", { mode: "archive" });
  }
  // --repo must be the main repository. Pointed at the task's own worktree — the form the rework
  // command uses for --repo — HEAD there IS the task branch, and "merged into HEAD" is trivially true.
  if (normalizeWorkspaceCwd(o.repo) === normalizeWorkspaceCwd(record.cwd)) {
    return cleanupOutput(record, o.task, "refused", {
      mode: "keep",
      reason: "repo_is_task_worktree",
      detail: "--repo must be the main repository, not the task's worktree",
    });
  }
  const merged = await git(["-C", o.repo, "branch", "--no-color", "--merged", "HEAD", "--list", record.branch]);
  if (!merged || merged.code !== 0) {
    return cleanupOutput(record, o.task, "refused", {
      mode: "keep",
      reason: "branch_merge_check_failed",
      detail: String((merged && merged.err) || "").trim().slice(0, 200),
    });
  }
  const isMerged = String(merged.out || "")
    .split(/\r?\n/)
    .some((line) => line.replace(/^[*+ ]+/, "").trim() === record.branch);
  if (!isMerged) return cleanupOutput(record, o.task, "refused", { mode: "keep", reason: "branch_not_merged" });
  const previous = record.cleanup && typeof record.cleanup === "object" ? record.cleanup : null;
  const alreadyKept = !!previous && previous.mode === "keep" && (previous.result === "kept" || previous.result === "already-kept");
  const result = alreadyKept ? "already-kept" : "kept";
  // The mirror of the deleting mode's lingeringCwd: a kept worktree that is no longer on disk
  // (deleted by hand) is recorded, so the sidebar row and the Leftovers block do not point at nothing
  // in silence.
  const worktreeMissing = !existsSync(record.cwd);
  let current;
  try {
    current = writeCleanupSummary(o.dir, o.task, record, result, {
      mode: "keep",
      phases: { archive: { status: "kept" }, prune: { status: "kept" }, branch: { status: "kept" } },
      keptAt: alreadyKept && previous.keptAt ? previous.keptAt : Date.now(),
      worktreeMissing,
    });
  } catch (e) {
    return cleanupOutput(record, o.task, "refused", {
      mode: "keep",
      reason: "cleanup_record_failed",
      detail: String(e && e.message ? e.message : e),
    });
  }
  return cleanupOutput(current, o.task, result, { mode: "keep", worktreeMissing });
}

async function modeCleanup(o) {
  const record = readWorkspaceRecord(o.dir, o.task);
  if (!record) return { result: "refused", reason: "workspace_record_missing", task: o.task };
  const recordError = workspaceRecordError(record);
  if (recordError) {
    return { result: "refused", reason: recordError, task: o.task };
  }
  if (!o.archive) return modeCleanupKeep(o, record);

  let current = record;
  let changed = false;
  const cleanupWasComplete = ["archive", "prune", "branch"].every((phase) => cleanupPhaseComplete(current, phase));
  if (!cleanupWasComplete) {
    const live = await recordedAgentAlive(current);
    if (live) {
      try {
        current = writeCleanupSummary(o.dir, o.task, current, "refused", live);
      } catch (e) {
        return {
          result: "refused",
          reason: "cleanup_record_failed",
          task: o.task,
          detail: String(e && e.message ? e.message : e),
          originalReason: live.reason,
        };
      }
      return cleanupOutput(current, o.task, "refused", live);
    }
  }

  if (!cleanupPhaseComplete(current, "archive")) {
    try {
      current = writeCleanupPhase(o.dir, o.task, current, "archive", { status: "running" });
      // Deliberately the one guarded vector with no test behind its refusal branch. Every element
      // here is machine-generated — a literal verb pair and a `wks_`-prefixed hex id the daemon
      // minted — so nothing a person or an agent authored can reach it and the guard cannot fire.
      // It stays as defence in depth against a future caller-supplied argument; if one ever lands
      // in this vector, the refusal needs a consequence test like the four launch sites have.
      const archiveArgs = ["workspace", "archive", current.workspaceId];
      const safe = assertShellSafe(resolvePaseo(), archiveArgs);
      if (!safe.ok) {
        current = writeCleanupPhase(o.dir, o.task, current, "archive", {
          status: "failed",
          reason: "workspace_archive_failed",
          detail: safe.reason,
        });
        return cleanupOutput(current, o.task, "refused", {
          reason: "workspace_archive_failed",
          detail: safe.reason,
        });
      }
      const archive = workspaceArchiveOutcome(await runPaseo(archiveArgs, { timeoutMs: 60000 }));
      if (!archive) {
        current = writeCleanupPhase(o.dir, o.task, current, "archive", {
          status: "failed",
          reason: "workspace_archive_failed",
        });
        return cleanupOutput(current, o.task, "refused", { reason: "workspace_archive_failed" });
      }
      current = writeCleanupPhase(o.dir, o.task, current, "archive", {
        status: archive,
        agentIds: recordedAgentIds(current),
      });
      if (archive === "archived") changed = true;
    } catch (e) {
      try {
        current = writeCleanupPhase(o.dir, o.task, current, "archive", {
          status: "failed",
          reason: "workspace_archive_failed",
          detail: String(e && e.message ? e.message : e),
        });
      } catch {
        /* the result below still reports that the phase could not be recorded */
      }
      return cleanupOutput(current, o.task, "refused", {
        reason: "workspace_archive_failed",
        detail: String(e && e.message ? e.message : e),
      });
    }
  }

  const worktreeBeforePrune = existsSync(current.cwd);
  if (!cleanupPhaseComplete(current, "prune")) {
    try {
      current = writeCleanupPhase(o.dir, o.task, current, "prune", { status: "running" });
      const prune = gitPruneOutcome(await runGit(["-C", o.repo, "worktree", "prune"]));
      if (!prune) {
        current = writeCleanupPhase(o.dir, o.task, current, "prune", {
          status: "failed",
          reason: "worktree_prune_failed",
        });
        return cleanupOutput(current, o.task, "refused", { reason: "worktree_prune_failed" });
      }
      current = writeCleanupPhase(o.dir, o.task, current, "prune", { status: prune });
    } catch (e) {
      try {
        current = writeCleanupPhase(o.dir, o.task, current, "prune", {
          status: "failed",
          reason: "worktree_prune_failed",
          detail: String(e && e.message ? e.message : e),
        });
      } catch {
        /* the result below still reports that the phase could not be recorded */
      }
      return cleanupOutput(current, o.task, "refused", {
        reason: "worktree_prune_failed",
        detail: String(e && e.message ? e.message : e),
      });
    }
  }
  if (worktreeBeforePrune && !existsSync(current.cwd)) changed = true;

  if (!cleanupPhaseComplete(current, "branch")) {
    try {
      current = writeCleanupPhase(o.dir, o.task, current, "branch", { status: "running" });
      const branch = gitBranchDeleteOutcome(await runGit(["-C", o.repo, "branch", "-d", current.branch]));
      if (!branch) {
        current = writeCleanupPhase(o.dir, o.task, current, "branch", {
          status: "failed",
          reason: "branch_delete_failed",
        });
        return cleanupOutput(current, o.task, "refused", { reason: "branch_delete_failed" });
      }
      current = writeCleanupPhase(o.dir, o.task, current, "branch", branch);
      if (branch.status === "deleted") changed = true;
      if (branch.status === "branch_not_merged") {
        return cleanupOutput(current, o.task, "refused", { reason: "branch_not_merged" });
      }
      if (branch.status === "branch_delete_failed") {
        return cleanupOutput(current, o.task, "refused", {
          reason: "branch_delete_failed",
          detail: branch.detail,
        });
      }
    } catch (e) {
      try {
        current = writeCleanupPhase(o.dir, o.task, current, "branch", {
          status: "failed",
          reason: "branch_delete_failed",
          detail: String(e && e.message ? e.message : e),
        });
      } catch {
        /* the result below still reports that the phase could not be recorded */
      }
      return cleanupOutput(current, o.task, "refused", {
        reason: "branch_delete_failed",
        detail: String(e && e.message ? e.message : e),
      });
    }
  }

  const allPhasesComplete = ["archive", "prune", "branch"].every((phase) => cleanupPhaseComplete(current, phase));
  const lingeringCwd = existsSync(current.cwd);
  const alreadyClean = !changed && allPhasesComplete;
  const result = alreadyClean ? "already-clean" : "cleaned";
  const lingering = { lingeringCwd };
  try {
    current = writeCleanupSummary(o.dir, o.task, current, result, { ...lingering, mode: "archive" });
  } catch (e) {
    return cleanupOutput(current, o.task, "refused", {
      reason: "cleanup_record_failed",
      detail: String(e && e.message ? e.message : e),
    });
  }
  return cleanupOutput(current, o.task, result, lingering);
}

function modeStatus(o) {
  const roles = {};
  for (const role of ROLES) {
    const out = outputPath(o.dir, role, o.task, false, o.attempt);
    roles[role] = { status: stateOf(out), output: out };
  }
  const alt = outputPath(o.dir, "reviewer", o.task, true, o.attempt);
  if (existsSync(alt)) roles["reviewer-independent"] = { status: stateOf(alt), output: alt };
  return { result: "success", task: o.task, roles };
}

// ---------------------------------------------------------------- entry

function fail(reason, message) {
  process.stdout.write(JSON.stringify({ result: "failure", reason, message }, null, 2) + "\n");
  process.exit(1);
}

function parseArgs(argv) {
  const o = { timeout: DEFAULT_TIMEOUT, attempt: 1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => argv[++i];
    if (a === "--dir") o.dir = take();
    else if (a === "--run") o.run = take();
    else if (a === "--role") o.role = take();
    else if (a === "--task") o.task = take();
    else if (a === "--brief") o.brief = take();
    else if (a === "--repo") o.repo = take();
    else if (a === "--timeout") o.timeout = take();
    else if (a === "--worktree") o.worktree = true;
    else if (a === "--independent") o.independent = true;
    else if (a === "--ponytail") o.ponytail = true;
    else if (a === "--attempt") o.attempt = Number(take());
    else if (a === "--round") o.round = Number(take());
    else if (a === "--status") o.mode = "status";
    else if (a === "--cleanup-task") o.mode = "cleanup";
    else if (a === "--archive") o.archive = true;
    else if (a === "--notify") o.notify = true;
    else fail("bad_argument", `Unknown argument: ${a}`);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.dir) fail("bad_argument", "--dir RUNDIR is required.");
  o.dir = path.resolve(o.dir);
  if (!existsSync(o.dir)) fail("run_dir_missing", o.dir);
  // The run directory travels inside every role prompt and as --cwd, so an unsafe one fails here
  // with a named reason rather than as a per-role spawn refusal later.
  if (!isPathShellSafe(o.dir)) {
    fail("run_dir_unsafe", `${o.dir} contains a character the command line cannot carry safely.`);
  }
  if (o.repo && !isPathShellSafe(path.resolve(o.repo))) {
    fail("repo_unsafe", `${o.repo} contains a character the command line cannot carry safely.`);
  }
  if (!Number.isInteger(o.attempt) || o.attempt < 1) {
    fail("bad_argument", `--attempt must be a positive integer, got ${JSON.stringify(o.attempt)}.`);
  }
  if (o.round !== undefined && (!Number.isInteger(o.round) || o.round < 1)) {
    fail("bad_argument", `--round must be a positive integer, got ${JSON.stringify(o.round)}.`);
  }
  if (!o.task) fail("bad_argument", "--task is required.");

  if (o.mode === "status") {
    process.stdout.write(JSON.stringify(modeStatus(o), null, 2) + "\n");
    return;
  }
  if (!o.run) fail("bad_argument", "--run N is required.");
  if (o.mode === "cleanup") {
    if (!o.repo) fail("bad_argument", "--repo <main repository> is required for --cleanup-task.");
    o.repo = path.resolve(o.repo);
    if (!existsSync(o.repo)) fail("repo_missing", o.repo);
    const out = await modeCleanup(o);
    // REAP POINT (b) — TASK COMPLETE.  These four results are the orchestrator's proof that the
    // task merged, and every agent of every attempt is then done: nothing downstream reads one
    // again.  Here rather than inside modeCleanup on purpose — one site covers both cleanup modes,
    // and the cleanup result is fully computed and written before anything is deleted, so a reaper
    // failure cannot alter a cleanup outcome.
    const cleanupReap = readReapConfig();
    if (MERGED_CLEANUP_RESULTS.has(out.result) && cleanupReap.onTaskComplete) {
      const record = readWorkspaceRecord(o.dir, o.task) || {};
      out.reap = await reapTaskAgents({
        dir: o.dir,
        task: o.task,
        maxAttempt: null,
        self: process.env.PASEO_AGENT_ID || null,
        exclude: Array.isArray(record.reapedAgentIds) ? record.reapedAgentIds : [],
        exportLogs: cleanupReap.exportLogs,
        extraAgentIds: recordedAgentIds(record),
      });
      if (cleanupReap.invalid) out.reap.config = cleanupReap.invalid;
    }
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    process.exit(out.result === "refused" ? 1 : 0);
  }
  if (!ROLES.includes(o.role)) fail("bad_argument", `--role must be one of ${ROLES.join(", ")}`);
  if (!o.brief) fail("bad_argument", "--brief <path relative to RUNDIR> is required.");

  const out = await modeRun(o);
  if (o.notify) out.notified = await notifyCaller(o, out);
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  process.exit(out.result === "failure" ? 1 : 0);
}

/**
 * With --notify, tells the agent that launched this runner (PASEO_AGENT_ID) that the role ended, so
 * it can end its turn instead of polling. Steers a running turn; starts one on an idle agent.
 */
async function notifyCaller(o, out, { run = runPaseo, env = process.env } = {}) {
  const target = env.PASEO_AGENT_ID;
  if (!target) return "no_caller";
  const role = `${o.role}${o.independent ? " (cross-review)" : ""}${o.round !== undefined ? ` round ${o.round}` : ""}`;
  const outcome = out.result === "failure" ? `failed: ${out.reason ?? "unknown"}` : (out.status ?? out.result);
  const text =
    `[runner] ${role} for ${o.task} (attempt ${o.attempt}) finished: ${outcome}.` +
    (out.output ? ` Output: ${out.output}` : "");
  const r = await run(["send", target, "--behavior", "steer", "--no-wait", "--prompt", text], { timeoutMs: 60000 });
  return r.code === 0 ? "sent" : `failed: ${String(r.err || r.out).trim().slice(0, 200)}`;
}

main().catch((e) => fail("internal_error", String(e && e.stack ? e.stack : e)));
