// Starts one fresh agent, waits for it to exit, and returns how it ended. Two launchers:
//   cli    runs `claude -p` or `codex exec` directly (the default; needs no app)
//   paseo  runs the agent as a Paseo agent through the `paseo` CLI
// Every agent is new: nothing is resumed, so no agent carries memory from one round to the next.
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { expandHome } from "./config.mjs";

const live = new Set();

// Kills every agent this process started. Called on Ctrl-C and by `stop`.
export function killAll() {
  for (const child of live) killTree(child.pid);
  live.clear();
}

export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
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
function resolveCommand(cmd, args) {
  if (process.platform !== "win32" || /\.(exe|com)$/i.test(cmd)) return { file: cmd, args };
  const found = spawnSync("where", [cmd], { encoding: "utf8" });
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
  return env.COMMITTEE_PASEO_BIN || "paseo";
}

// `${NAME}` in an env value is filled from the runner's own environment, so keys stay out of the file.
function agentEnv(spec, env) {
  const out = { ...env };
  for (const key of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "CODEX_THREAD_ID"]) delete out[key];
  if ((spec.auth || "subscription") === "subscription") {
    // A stray API key would quietly switch a subscription seat to API billing.
    for (const key of spec.family === "claude" ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] : ["OPENAI_API_KEY", "CODEX_API_KEY"]) delete out[key];
  }
  if (spec.home) out[spec.family === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] = path.resolve(expandHome(spec.home));
  for (const [k, v] of Object.entries(spec.env || {})) out[k] = String(v).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => env[name] || "");
  return out;
}

// Where an agent of this spec reads its skills from.
export function skillRoots(spec, env = process.env) {
  const home = spec.home
    ? path.resolve(expandHome(spec.home))
    : spec.family === "claude"
      ? env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude")
      : env.CODEX_HOME || path.join(homedir(), ".codex");
  return [path.join(home, "skills"), path.join(homedir(), ".agents", "skills")];
}

export function hasSkill(spec, name, env = process.env) {
  return skillRoots(spec, env).some((root) => existsSync(path.join(root, name, "SKILL.md")));
}

// Permission profiles. "analyst" reads anything and writes only its own working folder; "tester"
// works inside a throwaway git worktree and may run commands there.
function cliArgs(spec, { profile, cwd, addDirs, settingsFile }) {
  if (spec.family === "claude") {
    const args = ["-p", "--model", spec.model, "--no-session-persistence"];
    if (spec.effort) args.push("--effort", spec.effort);
    if (profile === "tester") {
      args.push("--permission-mode", "acceptEdits", "--allowedTools", "Read", "Grep", "Glob", "Edit", "Write", "Bash", "Skill");
    } else {
      args.push(
        "--permission-mode", "dontAsk",
        "--allowedTools", "Read", "Grep", "Glob", "Skill", "Edit(./**)", "Write(./**)",
        "Bash(mv evidence.draft.md evidence.md)",
        ...["log", "show", "blame", "diff"].flatMap((g) => [`Bash(git ${g} *)`, `Bash(git -C * ${g} *)`]),
      );
    }
    for (const d of addDirs) args.push("--add-dir", d);
    if (settingsFile) args.push("--settings", settingsFile);
    return [...args, ...(spec.args || [])];
  }
  const args = ["exec", "--skip-git-repo-check", "-m", spec.model, "-s", "workspace-write", "-C", cwd];
  if (spec.effort) args.push("-c", `model_reasoning_effort=${spec.effort}`);
  if (spec.fast) args.push("-c", "service_tier=fast");
  // Codex reads the whole disk in any sandbox; --add-dir would make a folder writable, so only the
  // tester gets it (for the evidence-run folder it writes its command into).
  if (profile === "tester") for (const d of addDirs) args.push("--add-dir", d);
  return [...args, ...(spec.args || []), "-"];
}

function startProcess(cmd, args, { cwd, env, stdin, logFile }) {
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
  return { child, log };
}

function waitExit(child, log, timeoutMs) {
  return new Promise((resolve) => {
    let timedOut = false;
    const timer = setTimeout(() => {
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

function runCli(spec, opts) {
  let settingsFile = null;
  if (spec.family === "claude" && spec.fast) {
    settingsFile = path.join(opts.logDir, `${opts.name}.settings.json`);
    writeFileSync(settingsFile, JSON.stringify({ fastMode: true }));
  }
  const args = cliArgs(spec, { ...opts, settingsFile });
  const { child, log } = startProcess(binary(spec.family, opts.env), args, { cwd: opts.cwd, env: agentEnv(spec, opts.env), stdin: opts.prompt, logFile: opts.logFile });
  if (opts.onStart) opts.onStart({ pid: child.pid });
  return waitExit(child, log, opts.timeoutMs);
}

// Paseo takes the prompt as a command-line argument, so the full prompt goes in a file beside the
// agent and the argument only points at it.
async function runPaseo(spec, opts) {
  if (spec.fast) return { status: "error", detail: "fast mode is not supported through the paseo launcher" };
  const promptFile = path.join(opts.cwd, `${opts.name}.prompt.md`);
  writeFileSync(promptFile, opts.prompt);
  const provider = spec.paseoProvider || spec.family;
  const args = ["run", "--json", "--provider", `${provider}/${spec.model}`, "--cwd", opts.cwd, "--title", opts.title, "--label", `committee=${opts.label}`];
  if (spec.effort) args.push("--thinking", spec.effort);
  if (spec.paseoMode) args.push("--mode", spec.paseoMode);
  args.push("--wait-timeout", `${Math.ceil(opts.timeoutMs / 1000)}s`, `Read ${promptFile} and do exactly what it says.`);
  const { child, log } = startProcess(binary("paseo", opts.env), args, { cwd: opts.cwd, env: agentEnv(spec, opts.env), logFile: opts.logFile });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  if (opts.onStart) opts.onStart({ pid: child.pid });
  const ended = await waitExit(child, log, opts.timeoutMs + 60000);
  rmSync(promptFile, { force: true });
  const id = (/"agentId"\s*:\s*"([^"]+)"/.exec(out) || [])[1];
  if (id) {
    // `archive` leaves the runtime resident; `delete` is what frees it.
    const del = resolveCommand(binary("paseo", opts.env), ["delete", id]);
    spawnSync(del.file, del.args, { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: Boolean(del.verbatim), env: opts.env });
  }
  return /"status"\s*:\s*"timeout"/.test(out) ? { status: "timeout" } : ended;
}

// opts: { launcher, role, name, title, label, cwd, prompt, profile, addDirs, timeoutMs, env, onStart }
// Returns { status: "exited" | "timeout" | "error", code?, detail?, logFile }.
export async function runAgent(spec, opts) {
  const env = opts.env || process.env;
  const logDir = opts.logDir || path.join(tmpdir(), "committee-logs");
  mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, `${opts.name}.log`);
  const full = { addDirs: [], profile: "analyst", ...opts, env, logDir, logFile };
  try {
    const result = opts.launcher === "paseo" ? await runPaseo(spec, full) : await runCli(spec, full);
    return { ...result, logFile };
  } catch (e) {
    return { status: "error", detail: e.message, logFile };
  }
}
