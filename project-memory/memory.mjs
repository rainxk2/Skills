#!/usr/bin/env node
// The project memory command. Every write to a repo's memory goes through here (or through the
// Memory section in Paseo's Project settings), under one lock, with the key guard.
//
//   node memory.mjs where  --repo <path>
//   node memory.mjs show   --repo <path>
//   node memory.mjs goal   --repo <path> --as <role> [--by <label>] --text "..."
//   node memory.mjs add    --repo <path> --as <role> [--by <label>] --section map|access|decisions --text "..."
//   node memory.mjs change --repo <path> --as <role> [--by <label>] --id <D3|M2|A1|goal> --text "..." (--consistent | --confirmed | --unattended)
//   node memory.mjs remove --repo <path> --as <role> [--by <label>] --id <D3|M2|A1> (--consistent | --confirmed | --unattended)
//   node memory.mjs work   --repo <path> --as orchestrator|arbiter [--by <label>] --ref <run or judgement folder> --text "..."
//   node memory.mjs done   --repo <path> --as orchestrator|arbiter --ref <run or judgement folder>
//
// <role> is orchestrator, arbiter or coordinator. Nobody else writes the memory.
import path from "node:path";
import { WORK_WRITERS, WRITERS, add, byLabel, endWork, load, memoryFile, render, repoRoot, replace, setGoal, update, work } from "./lib/store.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i += 1) {
  const a = rest[i];
  if (!a.startsWith("--")) continue;
  const key = a.slice(2);
  const next = rest[i + 1];
  if (next === undefined || next.startsWith("--")) flags[key] = true;
  else {
    flags[key] = next;
    i += 1;
  }
}

const fail = (msg) => {
  process.stderr.write(`memory: ${msg}\n`);
  process.exit(1);
};

if (!cmd || cmd === "help" || cmd === "--help" || flags.help) {
  process.stdout.write(`${readUsage()}\n`);
  process.exit(0);
}

if (typeof flags.repo !== "string") fail("--repo <path> is required: the repo (or one of its worktrees) the memory belongs to");
const repo = repoRoot(path.resolve(flags.repo)) || path.resolve(flags.repo);

if (cmd === "where") {
  process.stdout.write(`${memoryFile(repo)}\n`);
  process.exit(0);
}
if (cmd === "show") {
  const { file, mem, exists } = load(repo);
  process.stdout.write(exists ? render(mem) : `No memory yet for ${repo}. It will be created at ${file} on the first write.\n`);
  process.exit(0);
}

const as = String(flags.as || "").toLowerCase();
if (!WRITERS.includes(as)) fail(`--as must be ${WRITERS.join(", ")}: only they change the memory. Every other agent only reads it.`);
const who = byLabel(as, typeof flags.by === "string" ? flags.by : "");
const text = typeof flags.text === "string" ? flags.text : null;
const mode = flags.consistent ? "consistent" : flags.confirmed ? "confirmed" : flags.unattended ? "unattended" : null;

try {
  const { file, result } = await update(repo, (mem) => {
    switch (cmd) {
      case "goal":
        if (!text) throw new Error("--text is required");
        return setGoal(mem, text, who);
      case "add":
        if (!text) throw new Error("--text is required");
        return add(mem, String(flags.section || "").toLowerCase(), text, who);
      case "change":
        if (!text) throw new Error("--text is required");
        return replace(mem, String(flags.id || ""), text, who, mode);
      case "remove":
        return replace(mem, String(flags.id || ""), null, who, mode);
      case "work":
      case "done": {
        if (!WORK_WRITERS.includes(as)) throw new Error("only the Orchestrator and the Arbiter change Ongoing work");
        if (typeof flags.ref !== "string") throw new Error("--ref <run or judgement folder> is required");
        if (cmd === "done") return endWork(mem, flags.ref);
        if (!text) throw new Error("--text is required");
        return work(mem, flags.ref, text, who);
      }
      default:
        throw new Error(`unknown command ${cmd}. Run with --help.`);
    }
  });
  const flagged = cmd === "change" || cmd === "remove" ? (mode === "unattended" ? " It is flagged for Andy with the old text." : "") : "";
  const id = result && typeof result === "object" && result.id ? ` (${result.id})` : "";
  process.stdout.write(`saved${id}: ${file}.${flagged}\n`);
} catch (e) {
  fail(e.message);
}

function readUsage() {
  return [
    "Project memory: one file per repo that every agent reads.",
    "",
    "  where  --repo <path>                          print the memory file's path",
    "  show   --repo <path>                          print the memory",
    "  goal   --repo <path> --as <role> --text ...   write the goal when there is none",
    "  add    --repo <path> --as <role> --section map|access|decisions --text ...",
    "  change --repo <path> --as <role> --id <D3|M2|A1|goal> --text ... (--consistent | --confirmed | --unattended)",
    "  remove --repo <path> --as <role> --id <D3|M2|A1> (--consistent | --confirmed | --unattended)",
    "  work   --repo <path> --as orchestrator|arbiter --ref <run folder> --text ...   add or update Ongoing work",
    "  done   --repo <path> --as orchestrator|arbiter --ref <run folder>             take it off Ongoing work",
    "",
    "<role>: orchestrator, arbiter or coordinator. Add --by <label> (run-016, judgement-007) to say which run wrote it.",
  ].join("\n");
}
