#!/usr/bin/env node
// A stand-in for `claude` and `codex` in the Loop tests. The Orchestration lead is faked here: it
// checks the request, writes outcome.md (and a question when the scenario asks). Every other role is
// handed to the Committee's fake agent.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const [family, ...args] = process.argv.slice(2);
const prompt = args.includes("--version") ? "" : readFileSync(0, "utf8");
const role = (/^Role: (.*)$/m.exec(prompt) || [])[1];
if (role !== "orchestration lead") {
  const r = spawnSync(process.execPath, [path.join(here, "..", "..", "committee", "test", "fake-agent.mjs"), family, ...args], { input: prompt, stdio: ["pipe", "inherit", "inherit"] });
  process.exit(r.status ?? 1);
}
const grab = (re) => (re.exec(prompt) || [])[1];
const scenario = existsSync(process.env.FAKE_SCENARIO || "") ? JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8")) : {};
const runDir = grab(/Your run folder, already created: (.*?)\. request\.md/);
const question = grab(/write it to (.*question\.md):/);
const request = readFileSync(path.join(runDir, "request.md"), "utf8");
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ family, role, args, request, runDir, question }) + "\n");
const pass = Number(/pass-(\d+)/.exec(question)[1]);
if ((scenario.leadCrashes || []).includes(pass) && !existsSync(path.join(runDir, "crashed-once"))) {
  writeFileSync(path.join(runDir, "crashed-once"), "");
  process.exit(1);
}
if ((scenario.askAfter || []).includes(pass)) writeFileSync(question, "Should the cap be per queue or global?\n\nThe worker reads one queue (src/worker.js).\n");
writeFileSync(path.join(runDir, "outcome.md"), `# Orchestration run\n\nstatus: shipped\n\n- T001 Build it: merged (https://github.com/test/repo/pull/${pass})\n`);
