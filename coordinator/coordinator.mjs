#!/usr/bin/env node
// The coordinator's command. One coordinator chat per repo runs it to keep its short-term memory
// and to start, read and message the chats it starts (its threads). Every chat is a Paseo chat,
// started through the `paseo` CLI with the model set on its card (Arbiter panel, Coordinator tab).
//
//   node coordinator.mjs status        --repo <repo>
//   node coordinator.mjs thread start  --repo <repo> --title "..." --brief <file>
//   node coordinator.mjs thread last   --repo <repo> --id T1 [--lines 40]
//   node coordinator.mjs thread say    --repo <repo> --id T1 --from <file>
//   node coordinator.mjs thread answer --repo <repo> --id T1 --from <file> [--waiting Q1]
//   node coordinator.mjs thread note   --repo <repo> --id T1 --text "where it stands"
//   node coordinator.mjs thread drop   --repo <repo> --id T1
//   node coordinator.mjs run committee|loop|orchestration --repo <repo> --title "..." --brief <file>
//   node coordinator.mjs waiting add   --repo <repo> [--thread T1] --text "..."
//   node coordinator.mjs waiting done  --repo <repo> --id Q1
//   node coordinator.mjs heartbeat     --repo <repo>
//   node coordinator.mjs sub           --repo <repo> <question file> [<question file> ...]
//   node coordinator.mjs sub           --repo <repo> --copies 3 --from <question file>
//
// A thread (not the coordinator) asks the coordinator something with:
//   node coordinator.mjs ask           --repo <repo> --from <file>
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveRole } from "../committee/lib/config.mjs";
import { binary, resolveCommand, runAgent } from "../committee/lib/launch.mjs";
import { heartbeat } from "../committee/lib/watcher.mjs";
import { load as loadMemory, memoryFile, noteFiles, notesDir, repoRoot } from "../project-memory/lib/store.mjs";
import { fastArgs, paseoMode, paseoProvider } from "./lib/paseo.mjs";
import { addThread, addWaiting, dropThread, endWaiting, findThread, jobDir, load, noteThread, update } from "./lib/shortterm.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const SKILL = path.join(HERE, "SKILL.md");
const MEMORY = path.resolve(HERE, "..", "project-memory", "memory.mjs");
const skillOf = (name) => path.resolve(HERE, "..", name, "SKILL.md");

// Printed after every start: a coordinator that keeps checking on a chat holds its own turn open
// for as long as the chat works.
const WAIT = "It works on its own now. Tell Andy it started and end your turn. Do not wait for it or check on it: you get a message when it stops.";
const CARD = { coordinator: "Coordinator", thread: "Thread", arbiter: "Arbiter", watcher: "Watcher" };
// The most copies of the subagent one `sub` call runs at once.
const MAX_SUBAGENTS = 10;
// A quick ask that runs longer than this is not quick: it is stopped and reported.
const SUB_TIMEOUT_MS = 20 * 60_000;

// ---- arguments ----------------------------------------------------------------------------------

const argv = process.argv.slice(2);
const words = [];
const flags = {};
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (!a.startsWith("--")) {
    words.push(a);
    continue;
  }
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("--")) flags[a.slice(2)] = true;
  else {
    flags[a.slice(2)] = next;
    i += 1;
  }
}
const [cmd, sub] = words;
const say = (line = "") => process.stdout.write(`${line}\n`);
const fail = (msg) => {
  process.stderr.write(`coordinator: ${msg}\n`);
  process.exit(1);
};
const need = (name, what) => {
  if (typeof flags[name] !== "string") fail(`--${name} ${what} is required`);
  return flags[name];
};
// A longer text comes in a file: a shell argument cannot carry it safely on Windows.
const textOf = (flag = "from") => {
  const file = need(flag, "<file>");
  if (!existsSync(file)) fail(`there is no file ${file}`);
  const text = readFileSync(file, "utf8").trim();
  if (!text) fail(`${file} is empty`);
  return text;
};

// ---- Paseo --------------------------------------------------------------------------------------

function paseo(args) {
  const c = resolveCommand(binary("paseo"), args);
  return spawnSync(c.file, c.args, { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: Boolean(c.verbatim), timeout: 120_000 });
}

function inspect(id) {
  const r = paseo(["inspect", id, "--json"]);
  if (r.status !== 0) return null;
  try {
    const j = JSON.parse(r.stdout);
    return Array.isArray(j) ? j[0] : j;
  } catch {
    return null;
  }
}

// Working, waiting (it stopped and waits for a message), or gone.
function stateOf(id) {
  const info = inspect(id);
  if (!info) return "not found in Paseo";
  const status = String(info.Status || info.status || "").toLowerCase();
  if ((info.PendingPermissions || []).length) return "asking for a permission";
  if (info.Archived) return "archived";
  if (status === "running" || status === "initializing") return "working";
  if (status === "error") return "stopped with an error";
  return "stopped (it waits for a message)";
}

// Sends a message through a file: cmd.exe cannot carry newlines in an argument.
// `now` adds the message to the turn the chat is working on; without it, the message waits for
// that turn to end.
function send(id, text, dir, now = false) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `message-${Date.now()}.md`);
  writeFileSync(file, text);
  const r = paseo(["send", id, "--prompt-file", file, "--no-wait", ...(now ? ["--behavior", "steer"] : [])]);
  rmSync(file, { force: true });
  if (r.status !== 0) fail(`Paseo did not take the message: ${(r.stderr || r.stdout || "").trim().slice(0, 300)}`);
}

// The question cards a chat shows Andy in Paseo (Codex asks async or in the turn, Claude with
// AskUserQuestion). When Andy answers in the coordinator chat instead, the card would stay until he
// dismissed it by hand, so his answer closes it first. The card's own answer form needs JSON, which
// cmd.exe cannot pass safely, so it is closed with a fixed note and his words follow as a message.
const QUESTION_TOOLS = new Set(["request_user_input_async", "request_user_input", "AskUserQuestion"]);
const CLOSED_NOTE = "Andy answered this in the coordinator chat. His answer follows as a message.";

function closeQuestions(agentId) {
  const r = paseo(["permit", "ls", "--json"]);
  if (r.status !== 0) return 0;
  let list;
  try {
    list = JSON.parse(r.stdout);
  } catch {
    return 0;
  }
  const open = (Array.isArray(list) ? list : [list]).filter((p) => p?.agentId === agentId && QUESTION_TOOLS.has(p.name));
  return open.filter((p) => paseo(["permit", "deny", agentId, p.id, "--message", CLOSED_NOTE]).status === 0).length;
}

const safe = (t) => String(t || "").replace(/["%!^\r\n]/g, " ").replace(/\s+/g, " ").trim();

// Starts one Paseo chat and returns its id. Started from the coordinator's own shell, so Paseo
// lists it under the coordinator.
function startChat({ spec, role, repo, title, label, promptFile }) {
  const args = ["run", "--json", "--no-wait", "--provider", `${paseoProvider(spec)}/${spec.model}`, "--cwd", repo, "--title", safe(title), "--label", label];
  if (spec.effort) args.push("--thinking", spec.effort);
  const mode = paseoMode(spec, role);
  if (mode) args.push("--mode", mode);
  args.push(...fastArgs(spec));
  args.push(`Read ${promptFile} and do exactly what it says.`);
  const r = paseo(args);
  const id = (/"agentId"\s*:\s*"([^"]+)"/.exec(r.stdout || "") || [])[1];
  if (!id) throw new Error(`Paseo did not start the chat: ${(r.stderr || r.stdout || "").trim().slice(0, 400)}`);
  return id;
}

// ---- settings -----------------------------------------------------------------------------------

function settings() {
  const loaded = loadConfig();
  if (!loaded.ok) fail(`the settings have problems (${loaded.file}):\n  - ${loaded.errors.join("\n  - ")}`);
  return loaded.config;
}

function modelFor(config, role) {
  if (role === "orchestrator") {
    const errors = [];
    const spec = config.orchestration?.orchestrator ? resolveRole(config.orchestration.orchestrator, config.models || {}, "orchestration.orchestrator", errors) : null;
    if (!spec || errors.length) fail("there is no Orchestrator model: Andy sets it on the Orchestrator card (Arbiter panel, Orchestration tab). Tell him, and start nothing.");
    return spec;
  }
  const spec = config.coordinator?.[role];
  if (!spec) fail(`there is no ${CARD[role]} model: Andy sets it on the ${CARD[role]} card (Arbiter panel, Coordinator tab). Tell him, and start nothing.`);
  return spec;
}

// ---- what a started chat is told ------------------------------------------------------------------

function threadBrief({ repo, id, brief }) {
  const mem = memoryFile(repo);
  return [
    "Role: thread",
    `You are a chat that the coordinator of ${path.basename(repo)} started for one piece of work. You are thread ${id}. Repository: ${repo}`,
    "",
    "## The work",
    "",
    brief,
    "",
    "## Rules",
    "",
    `1. Read the project memory first: ${existsSync(mem) ? mem : `${mem} (not written yet)`}. Never change it, and never change anything else in its folder.`,
    "2. Never stop in the middle to wait for an answer. When you are unsure about something: look in the project memory. If it is not there, ask the coordinator (the command is below) and keep working on your best guess while it answers. If no answer comes, go with your best guess.",
    "3. Only two things are not yours to do: something that goes against a decision in the project memory, and a step that cannot be undone (deleting data, a force push, a change to something live, a message to someone outside). Do not do that part. Finish everything else.",
    "4. End with one final message: what you did, what you assumed where you had to guess, and what is left for Andy with the reason (only the parts rule 3 kept you from). The coordinator reads that message when you stop.",
    "",
    "To ask the coordinator: write the question to a file, then run",
    `  node "${SELF}" ask --repo "${repo}" --from <that file>`,
    "The answer arrives as a message in this chat. Do not wait for it.",
  ].join("\n");
}

function arbiterBrief({ repo, id, kind, brief }) {
  const skill = skillOf(kind === "loop" ? "arbiter-loop" : kind);
  const role = kind === "orchestration" ? "Orchestrator" : "Arbiter";
  return [
    `Role: ${role}`,
    `Andy asked the coordinator of ${path.basename(repo)} to start ${kind === "committee" ? "a Committee" : kind === "loop" ? "an Arbiter Loop" : "an Orchestration"}. You are its ${role}. The coordinator lists you as thread ${id}. Repository: ${repo}`,
    `- The skill (read it first and follow it as the ${role}): ${skill}`,
    "",
    "## What Andy asked for",
    "",
    brief,
    "",
    "Follow the skill exactly, its questions to Andy included: ask them in this chat. The coordinator shows Andy that you are waiting for him; it never answers for him.",
  ].join("\n");
}

function respawnNote(repo) {
  return [
    "Role: coordinator",
    `You are the coordinator of ${path.basename(repo)} (${repo}). The coordinator before you died or stopped responding, and the Watcher started you in its place.`,
    `Read ${SKILL} and follow it. Start with: node "${SELF}" status --repo "${repo}"`,
    "Pick up from what it shows: the project memory and the list of threads. Do not start again a thread that is already listed. Tell Andy in one line that you took over.",
  ].join("\n");
}

// ---- commands -----------------------------------------------------------------------------------

if (!cmd || cmd === "help" || flags.help) {
  say(readFileSync(SELF, "utf8").split("\n").slice(1, 18).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(0);
}

const repo = repoRoot(path.resolve(need("repo", "<repo>"))) || path.resolve(flags.repo);
const dir = jobDir(repo);

// The Watcher restarts a coordinator that died or hung; the note tells the new one how to go on.
function beat() {
  const me = process.env.PASEO_AGENT_ID;
  // Run by hand, or by a thread: neither is the coordinator.
  if (!me || load(repo).st.threads.some((t) => t.agentId === me)) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "respawn.md"), respawnNote(repo));
  writeFileSync(path.join(dir, "job.json"), JSON.stringify({ repo }, null, 2) + "\n");
  rmSync(path.join(dir, "watch-off"), { force: true });
  heartbeat(dir, "coordinator");
}

// Records the chat's id on the thread's line, or takes the line away when the chat did not start.
async function started(t, start) {
  let agentId = null;
  try {
    agentId = start();
    return agentId;
  } finally {
    await update(repo, (st) => {
      if (agentId) findThread(st, t.id).agentId = agentId;
      else dropThread(st, t.id);
    });
  }
}

try {
  if (cmd === "ask") {
    // Run by a thread. It never beats: the heartbeat belongs to the coordinator.
    const hb = existsSync(path.join(dir, "heartbeat.json")) ? JSON.parse(readFileSync(path.join(dir, "heartbeat.json"), "utf8")) : null;
    if (!hb?.agentId) fail("this repo has no coordinator running. Go with your best guess and say so in your final message.");
    const { st } = load(repo);
    const me = st.threads.find((t) => t.agentId === process.env.PASEO_AGENT_ID);
    const who = me ? `Thread ${me.id} ("${me.title}")` : `A chat (${process.env.PASEO_AGENT_ID || "unknown"})`;
    send(hb.agentId, `${who} asks:\n\n${textOf()}\n\nAnswer it with: node "${SELF}" thread say --repo "${repo}" --id ${me ? me.id : "<its thread>"} --from <file>. It keeps working on its best guess meanwhile.`, path.join(dir, "outbox"));
    say("asked. Keep working on your best guess; the answer arrives as a message in this chat.");
  } else if (cmd === "sub") {
    // Quick asks: copies of the Subagent card's model, all at once, read-only. Nothing is listed
    // as a thread: the answers come back here, and the coordinator answers Andy itself.
    beat();
    const config = settings();
    if (config.coordinator.subagentOn === false) fail("the Subagent card is off (Arbiter panel, Coordinator tab). Answer it yourself, or start a thread if it is real work.");
    const spec = config.coordinator.subagent || config.coordinator.thread;
    if (!spec) fail("there is no Subagent model and no Thread model: Andy sets them on the cards (Arbiter panel, Coordinator tab). Answer it yourself meanwhile.");
    const copies = flags.copies === undefined ? 0 : Number(flags.copies);
    const files = copies ? Array.from({ length: copies }, () => need("from", "<question file>")) : words.slice(1);
    if (copies && (!Number.isInteger(copies) || copies < 1)) fail("--copies must be a whole number from 1");
    if (!files.length) fail("give one question file per subagent, or --copies N --from <file>");
    if (files.length > MAX_SUBAGENTS) fail(`at most ${MAX_SUBAGENTS} subagents at once (got ${files.length}). Split the asks into rounds.`);
    for (const f of files) if (!existsSync(f) || !readFileSync(f, "utf8").trim()) fail(`there is no question in ${f}`);
    const run = path.join(dir, "sub", String(Date.now()));
    const answers = await Promise.all(
      files.map(async (file, i) => {
        // Each copy works in its own empty folder and reads the repo: read-only never lets it edit the repo.
        const cwd = path.join(run, String(i + 1));
        mkdirSync(cwd, { recursive: true });
        const last = path.join(cwd, "answer.md");
        const own = spec.family === "codex" ? { ...spec, args: [...(spec.args || []), "-o", last] } : spec;
        let crashes = 0;
        const prompt = [
          `You are a subagent of the coordinator of ${path.basename(repo)} (repository: ${repo}). Answer the question below and stop.`,
          "You may read anything in the repository and run read-only commands. Change nothing: no edits, no commits, no messages to anyone.",
          "Your final message is the answer the coordinator reads: short, plain, with the file paths or commands it rests on.",
          "",
          "## The question",
          "",
          readFileSync(file, "utf8").trim(),
        ].join("\n");
        const res = await runAgent(
          { ...own, permission: "read-only" },
          {
            // Quick asks stay plain processes even inside Paseo: no chat or workspace for each.
            launcher: "cli",
            forceCli: true,
            name: `sub-${i + 1}`,
            title: `Subagent ${i + 1}`,
            label: "coordinator-sub",
            cwd,
            addDirs: [repo],
            prompt,
            profile: "analyst",
            timeoutMs: SUB_TIMEOUT_MS,
            logDir: cwd,
            registry: null,
            // A copy that crashes is tried again twice, then reported.
            isStopped: () => ++crashes >= 3,
          },
        );
        const text = existsSync(last) ? readFileSync(last, "utf8") : existsSync(res.logFile) ? readFileSync(res.logFile, "utf8") : "";
        const how = res.status === "timeout" ? " (stopped: it ran past 20 minutes)" : res.status === "error" ? ` (could not start: ${res.detail})` : res.code ? ` (exited with code ${res.code})` : "";
        return `### ${i + 1}. ${path.basename(file)}${how}\n\n${text.trim() || "(no answer)"}`;
      }),
    );
    say(`${files.length} subagent${files.length > 1 ? "s" : ""} (${spec.name || spec.model}${spec.effort ? `, ${spec.effort}` : ""}) answered:`);
    say("");
    say(answers.join("\n\n"));
    rmSync(run, { recursive: true, force: true });
  } else if (cmd === "debate" && (sub === "start" || sub === "stop")) {
    // Only when Andy asks. The Group Chat plugin in Paseo runs the debate: this leaves it a request,
    // which it takes when this chat's turn ends. Its seats become chats under this chat.
    beat();
    const parent = String(process.env.PASEO_AGENT_ID || "").trim();
    if (!parent) fail("a debate starts only from a Paseo chat (the coordinator, or one of its threads).");
    const home = path.resolve(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"));
    const reqDir = path.join(home, "groupchat", "requests");
    mkdirSync(reqDir, { recursive: true });
    const req = sub === "stop"
      ? { parent, stop: typeof flags.id === "string" ? flags.id : "latest" }
      : { parent, folder: repo, title: need("title", '"<a short title>"'), topic: textOf("topic") };
    const file = path.join(reqDir, `${Date.now()}-${process.pid}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(req, null, 2));
    renameSync(`${file}.tmp`, file);
    if (sub === "stop") say("asked to stop it. When your turn ends, no new round starts; the models write their summaries and you get them as usual.");
    else {
      say(`debate "${req.title}" asked for. It starts when your turn ends: tell Andy in one line that the models are debating it, and end your turn.`);
      say("You get a message with each model's summary when it ends. Do not wait for it or check on it.");
    }
  } else if (cmd === "heartbeat") {
    beat();
    say("ok");
  } else if (cmd === "status") {
    beat();
    const config = settings();
    const memory = loadMemory(repo);
    const { st, file } = load(repo);
    say(`Repository: ${repo}`);
    say(`Long-term memory: ${memory.file}${memory.exists ? "" : " (not written yet)"}`);
    say(`  change it with: node "${MEMORY}" --help`);
    const notes = noteFiles(repo);
    say(`Notes folder: ${notesDir(repo)} (${notes.length ? notes.join(", ") : "empty"})`);
    say(`Short-term memory: ${file}`);
    say("");
    say("Models (Arbiter panel, Coordinator tab):");
    for (const role of ["coordinator", "thread", "arbiter", "watcher"]) {
      const s = config.coordinator?.[role];
      say(`  ${CARD[role]}: ${s ? `${s.name || s.model}${s.effort ? `, ${s.effort}` : ""}` : role === "watcher" ? "not set (no thread is checked for hangs)" : "not set"}`);
    }
    const sa = config.coordinator?.subagent || config.coordinator?.thread;
    say(`  Subagent: ${config.coordinator?.subagentOn === false ? "off (call none)" : sa ? `${sa.name || sa.model}${sa.effort ? `, ${sa.effort}` : ""}${config.coordinator?.subagent ? "" : " (the Thread card's)"}, up to ${MAX_SUBAGENTS} at once` : "not set"}`);
    say("");
    say("Threads:");
    if (!st.threads.length) say("  (none)");
    for (const t of st.threads) say(`  ${t.id} [${t.kind}] ${t.title}\n      ${stateOf(t.agentId)}. Last note: ${t.note} (${t.date})`);
    say("");
    say("Waiting on Andy:");
    if (!st.waiting.length) say("  (nothing)");
    for (const w of st.waiting) say(`  ${w.id}${w.thread ? ` (${w.thread})` : ""} ${w.text} (${w.date})`);
  } else if (cmd === "thread" && sub === "start") {
    beat();
    const spec = modelFor(settings(), "thread");
    const title = need("title", '"<a short title>"');
    const brief = textOf("brief");
    // The line is written first, so the thread can read its own id from the brief.
    const { result: t } = await update(repo, (st) => addThread(st, { agentId: "starting", title, kind: "chat", note: "started" }));
    const promptFile = path.join(dir, "threads", `${t.id}.md`);
    mkdirSync(path.dirname(promptFile), { recursive: true });
    writeFileSync(promptFile, threadBrief({ repo, id: t.id, brief }));
    const agentId = await started(t, () => startChat({ spec, role: "thread", repo, title, label: `arbiter-thread=${path.basename(repo)}`, promptFile }));
    say(`started ${t.id}: "${title}" (${spec.name || spec.model}), Paseo chat ${agentId}.`);
    say(WAIT);
    say("You are told when it stops. Do not wait for it.");
  } else if (cmd === "run") {
    beat();
    const kind = sub;
    if (!["committee", "loop", "orchestration"].includes(kind)) fail("run committee, run loop or run orchestration");
    if (!existsSync(skillOf(kind === "loop" ? "arbiter-loop" : kind))) fail(`the ${kind} skill is not installed beside this one`);
    const role = kind === "orchestration" ? "orchestrator" : "arbiter";
    const spec = modelFor(settings(), role);
    const title = need("title", '"<a short title>"');
    const brief = textOf("brief");
    const name = kind === "committee" ? "Committee" : kind === "loop" ? "Arbiter Loop" : "Orchestration";
    const { result: t } = await update(repo, (st) => addThread(st, { agentId: "starting", title: `${name}: ${title}`, kind, note: "started" }));
    const promptFile = path.join(dir, "threads", `${t.id}.md`);
    mkdirSync(path.dirname(promptFile), { recursive: true });
    writeFileSync(promptFile, arbiterBrief({ repo, id: t.id, kind, brief }));
    const agentId = await started(t, () => startChat({ spec, role, repo, title: `${name}: ${title}`, label: `arbiter-thread=${path.basename(repo)}`, promptFile }));
    say(`started ${t.id}: ${name} "${title}" (${spec.name || spec.model}), Paseo chat ${agentId}.`);
    say(WAIT);
    say("You are told when it stops. Its questions are for Andy: show them to him, never answer them yourself.");
  } else if (cmd === "thread" && sub === "last") {
    beat();
    const t = findThread(load(repo).st, need("id", "<T1>"));
    const r = paseo(["logs", t.agentId, "--tail", String(Number(flags.lines) || 40)]);
    say(`${t.id} "${t.title}": ${stateOf(t.agentId)}`);
    say("");
    say(r.status === 0 ? String(r.stdout || "").trim() || "(no output yet)" : `Paseo could not read it: ${(r.stderr || "").trim().slice(0, 300)}`);
  } else if (cmd === "thread" && sub === "say") {
    beat();
    const t = findThread(load(repo).st, need("id", "<T1>"));
    send(t.agentId, textOf(), path.join(dir, "outbox"), true);
    say(`sent to ${t.id}.`);
  } else if (cmd === "thread" && sub === "answer") {
    // Andy's answer to what a thread asked him: it closes the thread's question cards, then goes
    // to the thread as a message, and ends the waiting line when one is named.
    beat();
    const t = findThread(load(repo).st, need("id", "<T1>"));
    const text = textOf();
    const closed = closeQuestions(t.agentId);
    send(t.agentId, text, path.join(dir, "outbox"), true);
    if (typeof flags.waiting === "string") await update(repo, (st) => endWaiting(st, flags.waiting));
    say(`sent Andy's answer to ${t.id}${closed ? ` and closed ${closed} question card${closed > 1 ? "s" : ""} in its chat` : ""}${typeof flags.waiting === "string" ? `; ${flags.waiting} is done` : ""}.`);
  } else if (cmd === "thread" && sub === "note") {
    beat();
    const id = need("id", "<T1>");
    const text = need("text", '"<where it stands>"');
    const { result: t } = await update(repo, (st) => noteThread(st, id, text));
    say(`noted ${t.id}.`);
  } else if (cmd === "thread" && sub === "drop") {
    beat();
    const id = need("id", "<T1>");
    const { result: t } = await update(repo, (st) => dropThread(st, id));
    say(`dropped ${t.id} "${t.title}" from the short-term memory.`);
  } else if (cmd === "waiting" && sub === "add") {
    beat();
    const text = need("text", '"<what Andy has to answer>"');
    const { result: w } = await update(repo, (st) => addWaiting(st, typeof flags.thread === "string" ? flags.thread : "", text));
    say(`waiting on Andy: ${w.id}.`);
  } else if (cmd === "waiting" && sub === "done") {
    beat();
    const id = need("id", "<Q1>");
    await update(repo, (st) => endWaiting(st, id));
    say("done.");
  } else {
    fail(`unknown command ${[cmd, sub].filter(Boolean).join(" ")}. Run with --help.`);
  }
} catch (e) {
  fail(e.message);
}
