// Starts one fresh agent, waits for it to exit, and returns how it ended. Two launchers:
//   cli    runs `claude -p`, `codex exec` or `agy -p` directly (the default; needs no app)
//   paseo  runs the agent as a Paseo agent through the `paseo` CLI
// Every agent is new: nothing is resumed, so no agent carries memory from one round to the next.
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expandHome } from "./config.mjs";
import { codexHome, hitUsageLimit, redeemReset } from "./reset.mjs";

// The project memory sits beside this skill when it is installed (../../project-memory). Without it,
// agents simply get no memory note.
const memory = await import(new URL("../../project-memory/lib/store.mjs", import.meta.url).href).catch(() => null);

// Every agent of a repo that has a project memory is told where it is and may read its folder.
function withMemory(opts) {
  if (!memory || opts.noMemory) return opts;
  const found = memory.findMemory([opts.cwd, ...(opts.addDirs || [])], opts.env || process.env);
  if (!found) return opts;
  return { ...opts, prompt: `${opts.prompt || ""}\n${memory.notice(found.file)}`, addDirs: [...(opts.addDirs || []), path.dirname(found.file)] };
}

// API-key Codex seats have no banked resets.
const limitHit = (spec, res) => spec.family === "codex" && (spec.auth || "subscription") === "subscription" && hitUsageLimit(res.logFile);

const live = new Set();
let tracker = null;

// The runner records every agent it starts in run.json, so `stop` from another shell can kill them.
export function trackStarts(fn) {
  tracker = fn;
}

// Kills every agent this process started. Called on Ctrl-C and by `stop`.
export function killAll() {
  for (const child of live) killTree(child.pid);
  live.clear();
}

export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
}

// On Windows, npm installs CLIs as .cmd shims, which Node cannot start without cmd.exe. Arguments
// here are built by the runner, never by an agent, and anything cmd.exe would reinterpret is refused.
export function resolveCommand(cmd, args) {
  if (process.platform !== "win32" || /\.(exe|com)$/i.test(cmd)) return { file: cmd, args };
  const found = spawnSync("where", [cmd], { encoding: "utf8", windowsHide: true });
  const first = String(found.stdout || "").split(/\r?\n/).find(Boolean);
  if (first && /\.(exe|com)$/i.test(first)) return { file: first, args };
  for (const a of [first || cmd, ...args]) {
    if (/["%!^\r\n]/.test(a)) throw new Error(`argument not safe for cmd.exe: ${a}`);
  }
  const line = [first || cmd, ...args].map((a) => `"${a}"`).join(" ");
  return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

export function binary(family, env = process.env) {
  if (family === "claude") return env.COMMITTEE_CLAUDE_BIN || "claude";
  if (family === "codex") return env.COMMITTEE_CODEX_BIN || "codex";
  if (family === "gemini") return env.COMMITTEE_GEMINI_BIN || "agy";
  return env.COMMITTEE_PASEO_BIN || "paseo";
}

// `${NAME}` in an env value is filled from the runner's own environment, so keys stay out of the file.
function agentEnv(spec, env) {
  const out = { ...env };
  for (const key of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "CODEX_THREAD_ID"]) delete out[key];
  if ((spec.auth || "subscription") === "subscription") {
    // A stray API key would quietly switch a subscription seat to API billing.
    const keys = { claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], codex: ["OPENAI_API_KEY", "CODEX_API_KEY"], gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] }[spec.family] || [];
    for (const key of keys) delete out[key];
  }
  // Gemini models have no home (config.mjs refuses one).
  if (spec.home && spec.family !== "gemini") out[spec.family === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] = path.resolve(expandHome(spec.home));
  for (const [k, v] of Object.entries(spec.env || {})) out[k] = String(v).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => env[name] || "");
  return out;
}

// Claude permission rules match absolute paths in POSIX form, starting with "//"; on Windows
// C:\Users\x becomes /c/Users/x. The relative "./**" rule alone was not always honoured for new files.
function rulePath(dir) {
  const abs = path.resolve(dir).replace(/\\/g, "/");
  const drive = /^([A-Za-z]):\/(.*)$/.exec(abs);
  return drive ? `/${drive[1].toLowerCase()}/${drive[2]}` : abs;
}

// Permissions. Each role has its own level, set per seat in the Arbiter panel (spec.permission), or
// the default its runner passes (opts.permission):
//   read-only  Claude: dontAsk, reads anything, writes only its own folder, no shell.
//              Codex: workspace-write in its own folder (Codex has no read-only mode that still lets
//              an agent write its notes).
//   edit       Claude: acceptEdits with a shell. Codex: workspace-write.
//   full       Claude: bypassPermissions. Codex: danger-full-access.
// Gemini (agy -p): read-only and edit run in agy's default mode, which edits and runs commands in
// the workspace (like Codex's workspace-write). agy has nothing in between: its accept-edits mode
// ends the whole turn at the first command, and --sandbox does not hold writes on Windows.
//   full       --dangerously-skip-permissions.
// The profile adds what the role's work needs on top: web for a research checker, skills for the
// Writer and research members, the evidence-run folder for the tester.
function permissionOf(spec, opts) {
  const level = spec.permission || opts.permission || "read-only";
  if (level === "auto") return opts.autoPermission || "read-only";
  return level;
}

function cliArgs(spec, { profile, cwd, addDirs, level, promptFile }) {
  if (spec.family === "gemini") {
    // agy takes the prompt only as an argument, so the prompt goes in a file and the argument
    // points at it. The argument names the working folder: without it agy may take the prompt
    // file's folder for the current one. Effort must be one the model takes (config.mjs checks `efforts`).
    const args = ["--model", spec.model];
    if (spec.effort) args.push("--effort", spec.effort);
    if (level === "full") args.push("--dangerously-skip-permissions");
    for (const d of [...addDirs, path.dirname(promptFile)]) args.push("--add-dir", d);
    return [...args, ...(spec.args || []), `-p=Your working folder is ${cwd}. Read ${promptFile} and do exactly what it says.`];
  }
  if (spec.family === "claude") {
    const args = ["-p", "--model", spec.model, "--no-session-persistence"];
    if (spec.effort) args.push("--effort", spec.effort);
    const extra = profile === "web-checker" ? ["WebFetch"] : profile === "writer" ? ["Skill"] : profile === "researcher" ? ["WebFetch", "WebSearch", "Skill"] : [];
    if (level === "full") args.push("--permission-mode", "bypassPermissions");
    else if (level === "edit") args.push("--permission-mode", "acceptEdits", "--allowedTools", "Read", "Grep", "Glob", "Edit", "Write", "Bash", "PowerShell", ...extra);
    // Edit rules also cover Write.
    else args.push("--permission-mode", "dontAsk", "--allowedTools", "Read", "Grep", "Glob", ...extra, "Edit(./**)", `Edit(/${rulePath(cwd)}/**)`);
    for (const d of addDirs) args.push("--add-dir", d);
    return [...args, ...(spec.args || [])];
  }
  const sandbox = level === "full" ? "danger-full-access" : "workspace-write";
  const args = ["exec", "--skip-git-repo-check", "-m", spec.model, "-s", sandbox, "-C", cwd];
  if (spec.effort) args.push("-c", `model_reasoning_effort=${spec.effort}`);
  if (profile === "web-checker" && sandbox === "workspace-write") args.push("-c", "sandbox_workspace_write.network_access=true");
  // "fast" is the tier name every Codex version accepts (newer ones send it as "priority"). The
  // feature switch is on by default, but a user config can turn it off, which would drop the tier.
  if (spec.fast) args.push("-c", "service_tier=fast", "-c", "features.fast_mode=true");
  // Codex reads the whole disk in any sandbox; --add-dir would make a folder writable, so only the
  // tester gets it (for the evidence-run folder it writes its command into), and edit-level roles.
  if (profile === "tester" || level === "edit") for (const d of addDirs) args.push("--add-dir", d);
  return [...args, ...(spec.args || []), "-"];
}

function startProcess(cmd, args, { cwd, env, stdin, logFile, onStart }) {
  const r = resolveCommand(cmd, args);
  const child = spawn(r.file, r.args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: Boolean(r.verbatim),
    detached: process.platform !== "win32",
  });
  const log = createWriteStream(logFile, { flags: "a" });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.stdin.on("error", () => {});
  child.stdin.end(stdin || "");
  live.add(child);
  if (tracker && child.pid) tracker(child.pid);
  if (onStart && child.pid) onStart(child.pid);
  return { child, log };
}

function waitExit(child, log, timeoutMs) {
  return new Promise((resolve) => {
    let timedOut = false;
    // null = no time limit (research mode). setTimeout cannot take Infinity: it would fire at once.
    const timer = timeoutMs == null ? null : setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      live.delete(child);
      log.end();
      resolve({ status: "error", detail: e.code === "ENOENT" ? "command not found" : e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      live.delete(child);
      log.end();
      resolve({ status: timedOut ? "timeout" : "exited", code });
    });
  });
}

async function runCli(spec, opts) {
  const promptFile = spec.family === "gemini" ? path.join(opts.logDir, `${opts.name}.prompt.md`) : null;
  if (promptFile) writeFileSync(promptFile, opts.prompt || "");
  const args = cliArgs(spec, { ...opts, level: permissionOf(spec, opts), promptFile });
  const { child, log } = startProcess(binary(spec.family, opts.env), args, { cwd: opts.cwd, env: agentEnv(spec, opts.env), stdin: promptFile ? "" : opts.prompt, logFile: opts.logFile, onStart: opts.onStart });
  const ended = await waitExit(child, log, opts.timeoutMs);
  if (promptFile) rmSync(promptFile, { force: true });
  return ended;
}

// ---- inside Paseo: every agent is a Paseo chat under the chat that started the run --------------
//
// A runner started from a Paseo chat's shell (PASEO_AGENT_ID is set) runs each agent as a Paseo
// chat with that chat as its parent, so Andy sees the members nested under it, on any device.
// Paseo runs a child chat in its parent's folder, so each agent first gets a hidden workspace on
// its own folder (a seat folder, a task's worktree) inside the repo's Paseo project: the chat stays
// in that folder, and the sidebar gets no new rows or projects. The chats stay until the run ends
// (endPaseoChats, called where the run's Watcher is turned off). A runner started from a terminal
// keeps the cli launcher.

// The coordinator's rules for a model's Paseo provider and Fast. Installed beside this skill.
const paseoRules = await import(new URL("../../coordinator/lib/paseo.mjs", import.meta.url).href).catch(() => null);

export function insidePaseo(env = process.env) {
  return Boolean(String(env.PASEO_AGENT_ID || "").trim());
}

const usePaseo = (opts) => opts.launcher === "paseo" || (!opts.forceCli && insidePaseo(opts.env || process.env));

function paseoCli(args, env) {
  const c = resolveCommand(binary("paseo", env), args);
  return spawnSync(c.file, c.args, { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: Boolean(c.verbatim), env, timeout: 120_000 });
}

function paseoJson(args, env) {
  const r = paseoCli([...args, "--json"], env);
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

// The Paseo mode for a permission level. Chats run unattended, so no level may stop on a question:
// read-only and edit use Claude's auto mode and Codex's workspace sandbox, and the prompt says what
// the agent may change.
function nestedMode(spec, level) {
  if (spec.paseoMode) return spec.paseoMode;
  if (spec.family === "claude") return level === "full" ? "bypassPermissions" : "auto";
  if (spec.family === "gemini") return "full-access";
  return level === "full" ? "full-access" : "auto";
}

const norm = (p) => {
  const abs = path.resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
};

// The project of the chat that started the run: the registered project whose folder holds its folder.
const projectOf = new Map();
function callerProject(env) {
  const caller = String(env.PASEO_AGENT_ID).trim();
  if (projectOf.has(caller)) return projectOf.get(caller);
  const info = paseoJson(["inspect", caller], env);
  const cwd = info && (info.Cwd || info.cwd);
  const list = cwd ? paseoJson(["project", "ls"], env) : null;
  let best = null;
  for (const p of Array.isArray(list) ? list : []) {
    const root = p.path || p.projectRootPath;
    if (!root) continue;
    const r = norm(root);
    const c = norm(cwd);
    if ((c === r || c.startsWith(r + path.sep)) && (!best || r.length > norm(best.path || best.projectRootPath).length)) best = p;
  }
  const id = best ? best.projectId || best.id : null;
  projectOf.set(caller, id);
  return id;
}

// The file listing the chats a run keeps until it ends: beside the run's agent registry.
const keptFile = (registry) => path.join(path.dirname(registry), "paseo-chats.jsonl");

// Archives the workspace (and with it the chat) of every chat the run in `dir` kept. Archiving
// keeps the folder and its files. Safe to call twice.
export function endPaseoChats(dir, env = process.env) {
  const file = path.join(dir, "paseo-chats.jsonl");
  if (!existsSync(file)) return 0;
  let n = 0;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean)) {
    try {
      const { agentId, workspaceId } = JSON.parse(line);
      if (agentId) paseoCli(["stop", agentId], env);
      if (workspaceId && paseoCli(["workspace", "archive", workspaceId], env).status === 0) n += 1;
    } catch {
      /* a broken line: skip it */
    }
  }
  rmSync(file, { force: true });
  return n;
}

async function runNested(spec, opts) {
  const env = opts.env || process.env;
  const project = callerProject(env);
  const title = String(opts.title || opts.name).replace(/["%!^\r\n]/g, " ");
  // The agent's own folder, as a hidden workspace in the caller's project.
  const ws = paseoJson(["workspace", "create", "--isolation", "local", "--path", opts.cwd, "--title", title, "--background", ...(project ? ["--project", project] : [])], env);
  const workspaceId = ws && (ws.workspaceId || ws.id);
  if (!workspaceId) return { status: "error", detail: "Paseo did not make a workspace for the agent's folder" };
  const promptFile = path.join(opts.cwd, `${opts.name}.prompt.md`);
  const level = permissionOf(spec, opts);
  const rules = level === "full" ? "" : `\n\nYou may change files only in your working folder (${opts.cwd})${level === "edit" ? " and the folders the task names" : ""}. Everything else, the repository included, you only read.`;
  writeFileSync(promptFile, opts.prompt + rules);
  const provider = paseoRules ? paseoRules.paseoProvider(spec, env) : spec.paseoProvider || (spec.family === "gemini" ? "antigravity" : spec.family);
  const args = ["run", "--json", "--no-wait", "--workspace", workspaceId, "--provider", `${provider}/${spec.model}`, "--title", title, "--label", `committee=${opts.label}`, "--mode", nestedMode(spec, level)];
  if (spec.effort) args.push("--thinking", spec.effort);
  if (paseoRules) args.push(...paseoRules.fastArgs(spec));
  // What the agent itself must see: its registry entry, for the Watcher, and the model's own env.
  for (const key of ["COMMITTEE_AGENT_REGISTRY", "COMMITTEE_AGENT_NAME"]) if (env[key]) args.push("--env", `${key}=${env[key]}`);
  for (const [k, v] of Object.entries(spec.env || {})) args.push("--env", `${k}=${String(v).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => env[name] || "")}`);
  args.push(`Your working folder is ${opts.cwd}. Read ${promptFile} and do exactly what it says.`);
  const started = paseoCli(args, env);
  const agentId = (/"agentId"\s*:\s*"([^"]+)"/.exec(started.stdout || "") || [])[1];
  if (!agentId) {
    paseoCli(["workspace", "archive", workspaceId], env);
    return { status: "error", detail: `Paseo did not start the chat: ${String(started.stderr || started.stdout || "").trim().slice(0, 300)}` };
  }
  if (opts.registry) {
    mkdirSync(path.dirname(keptFile(opts.registry)), { recursive: true });
    writeFileSync(keptFile(opts.registry), JSON.stringify({ agentId, workspaceId, name: opts.name }) + "\n", { flag: "a" });
  }
  // The registered process is the wait, so a restart (which kills it) also stops the chat.
  const waitArgs = ["wait", agentId, ...(opts.timeoutMs != null ? ["--timeout", String(Math.ceil(opts.timeoutMs / 1000))] : [])];
  const { child, log } = startProcess(binary("paseo", env), waitArgs, { cwd: opts.cwd, env, logFile: opts.logFile, onStart: opts.onStart });
  const ended = await waitExit(child, log, opts.timeoutMs == null ? null : opts.timeoutMs + 60000);
  const info = paseoJson(["inspect", agentId], env);
  const status = String((info && (info.Status || info.status)) || "").toLowerCase();
  const clean = ended.status === "exited" && ended.code === 0 && status !== "error" && status !== "running";
  if (!clean) paseoCli(["stop", agentId], env);
  // With no registry (a Watcher's hang check) nobody ends the run's chats: this one goes now.
  if (!opts.registry) paseoCli(["workspace", "archive", workspaceId], env);
  rmSync(promptFile, { force: true });
  if (ended.status === "timeout" || (ended.status === "exited" && ended.code !== 0 && status === "running")) return { status: "timeout" };
  return clean ? { status: "exited", code: 0 } : { status: "exited", code: 1, detail: status ? `the chat ended as ${status}` : "the wait ended early" };
}

// Paseo takes the prompt as a command-line argument, so the full prompt goes in a file beside the
// agent and the argument only points at it.
async function runPaseo(spec, opts) {
  const promptFile = path.join(opts.cwd, `${opts.name}.prompt.md`);
  writeFileSync(promptFile, opts.prompt);
  // Paseo runs Gemini models in its Antigravity provider.
  const provider = spec.paseoProvider || (spec.family === "gemini" ? "antigravity" : spec.family);
  const args = ["run", "--json", "--provider", `${provider}/${spec.model}`, "--cwd", opts.cwd, "--title", opts.title, "--label", `committee=${opts.label}`];
  if (spec.effort) args.push("--thinking", spec.effort);
  if (spec.paseoMode) args.push("--mode", spec.paseoMode);
  if (opts.timeoutMs != null) args.push("--wait-timeout", `${Math.ceil(opts.timeoutMs / 1000)}s`);
  args.push(`Read ${promptFile} and do exactly what it says.`);
  const { child, log } = startProcess(binary("paseo", opts.env), args, { cwd: opts.cwd, env: agentEnv(spec, opts.env), logFile: opts.logFile, onStart: opts.onStart });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const ended = await waitExit(child, log, opts.timeoutMs == null ? null : opts.timeoutMs + 60000);
  rmSync(promptFile, { force: true });
  const id = (/"agentId"\s*:\s*"([^"]+)"/.exec(out) || [])[1];
  if (id) {
    // `archive` leaves the runtime resident; `delete` is what frees it.
    const del = resolveCommand(binary("paseo", opts.env), ["delete", id]);
    spawnSync(del.file, del.args, { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: Boolean(del.verbatim), env: opts.env });
  }
  return /"status"\s*:\s*"timeout"/.test(out) ? { status: "timeout" } : ended;
}

// ---- the agent registry ------------------------------------------------------------------------
//
// Each runner keeps a registry folder of the agents running now, one <name>.json each, so the one
// in charge (the Arbiter, or the Orchestrator) can read whether an agent is hung and restart
// it. Nothing decides that by a clock: the reader judges from the log and the files.

let defaults = {};
const RESTART_PAUSE_MS = Number(process.env.COMMITTEE_RESTART_PAUSE_MS ?? 5000);

// Sets the registry folder and the stop check every later runAgent call in this process uses,
// unless its opts give their own.
export function useRegistry(registry, isStopped) {
  defaults = { registry, isStopped };
}

export function registerAgent(registry, entry) {
  if (!registry) return;
  mkdirSync(registry, { recursive: true });
  writeFileSync(path.join(registry, `${entry.name}.json`), JSON.stringify({ ...entry, started: new Date().toISOString() }, null, 2) + "\n");
}

export function unregisterAgent(registry, name) {
  if (registry) rmSync(path.join(registry, `${name}.json`), { force: true });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// The agents running now: name, title, model, pid, log, started, plus logBytes and idleMinutes
// (minutes since the log last changed) and the log's last lines.
export function listAgents(registry) {
  if (!registry || !existsSync(registry)) return [];
  const out = [];
  for (const file of readdirSync(registry).filter((f) => f.endsWith(".json"))) {
    let a;
    try {
      a = JSON.parse(readFileSync(path.join(registry, file), "utf8"));
    } catch {
      continue;
    }
    if (!a.pid || !pidAlive(a.pid)) {
      rmSync(path.join(registry, file), { force: true });
      continue;
    }
    const st = a.log && existsSync(a.log) ? statSync(a.log) : null;
    const tail = st ? readFileSync(a.log, "utf8").slice(-2000).split(/\r?\n/).filter(Boolean).slice(-5) : [];
    out.push({ ...a, logBytes: st ? st.size : 0, idleMinutes: Math.floor((Date.now() - (st ? st.mtimeMs : Date.parse(a.started))) / 60000), tail });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

// Kills one running agent. Its runner sees an agent that ended without finishing and starts it again.
export function restartAgent(registry, name) {
  const a = listAgents(registry).find((x) => x.name === name);
  if (!a) return false;
  // The mark tells a runner that cannot read it from the exit code (a test command) to run it again.
  writeFileSync(path.join(registry, `${name}.restarted`), "");
  killTree(a.pid);
  return true;
}

// True once, after restartAgent killed this agent.
export function takeRestartMark(registry, name) {
  const mark = registry && path.join(registry, `${name}.restarted`);
  if (!mark || !existsSync(mark)) return false;
  rmSync(mark, { force: true });
  return true;
}

export function agentLines(agents) {
  if (!agents.length) return ["No agent is running."];
  return agents.flatMap((a) => [
    `- ${a.name} (${a.model || "?"}): running since ${a.started}; log ${a.logBytes} bytes, last changed ${a.idleMinutes} min ago. Log: ${a.log}`,
    ...a.tail.map((l) => `    | ${l.slice(0, 200)}`),
  ]);
}

// opts: { launcher, name, title, label, cwd, prompt, profile, addDirs, timeoutMs, env, registry, isStopped }
// Returns { status: "exited" | "timeout" | "error", code?, detail?, logFile }.
//
// An agent that crashes (exits with an error code, or is killed by `restart`) is started again,
// every time, until it exits cleanly or isStopped() says the run was stopped. A command that cannot
// start at all ("command not found") is a setup problem and is returned, not restarted.
export async function runAgent(spec, given) {
  const opts = withMemory({ ...defaults, ...given });
  for (let n = 0; ; n += 1) {
    // A short pause before a restart, so an agent that fails at once does not spin.
    if (n) await new Promise((r) => setTimeout(r, RESTART_PAUSE_MS));
    const name = n ? `${opts.name}-restart${n}` : opts.name;
    const res = await runOnce(spec, { ...opts, name });
    const crashed = takeRestartMark(opts.registry, name) || (res.status === "exited" && res.code !== 0);
    if (crashed && limitHit(spec, res)) {
      // A Codex sign-in that ran out of usage: spend one banked reset, then restart as for a crash.
      const outcome = await redeemReset({ home: codexHome(spec, opts.env), bin: binary("codex", opts.env), env: opts.env || process.env });
      console.error(`${name}: hit the Codex usage limit; banked reset: ${outcome}`);
    }
    if (!crashed || (opts.isStopped && opts.isStopped())) return { ...res, restarts: n };
  }
}

async function runOnce(spec, opts) {
  const env = opts.env || process.env;
  const logDir = opts.logDir || path.join(tmpdir(), "committee-logs");
  mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, `${opts.name}.log`);
  const onStart = (pid) => registerAgent(opts.registry, { name: opts.name, title: opts.title, model: spec.model, pid, log: logFile });
  // exposeName: the agent is told its own registry entry, so its heartbeat lets the Watcher
  // restart it through this runner (the Loop's Orchestrator).
  const agentEnvVars = opts.exposeName && opts.registry ? { ...env, COMMITTEE_AGENT_REGISTRY: opts.registry, COMMITTEE_AGENT_NAME: opts.name } : env;
  const full = { addDirs: [], profile: "analyst", ...opts, env: agentEnvVars, logDir, logFile, onStart };
  try {
    const result = !usePaseo(full) ? await runCli(spec, full) : insidePaseo(env) ? await runNested(spec, full) : await runPaseo(spec, full);
    return { ...result, logFile };
  } catch (e) {
    return { status: "error", detail: e.message, logFile };
  } finally {
    unregisterAgent(opts.registry, opts.name);
  }
}
