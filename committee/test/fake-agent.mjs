#!/usr/bin/env node
// A stand-in for `claude` and `codex` in the tests. It reads the prompt from stdin, finds its role
// from the prompt's first line, and writes the files a real agent would. FAKE_LOG gets one JSON line
// per call; FAKE_SCENARIO (a JSON file) bends the behaviour for a test.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [family, ...args] = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write(`fake-${family} 1.0\n`);
  process.exit(0);
}
const prompt = readFileSync(0, "utf8");
const scenario = process.env.FAKE_SCENARIO && existsSync(process.env.FAKE_SCENARIO) ? JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8")) : {};
const role = (/^Role: (.*)$/m.exec(prompt) || [])[1] || "unknown";
const grab = (re) => (re.exec(prompt) || [])[1];
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ family, role, args, cwd: process.cwd(), env: { CODEX_HOME: process.env.CODEX_HOME || null, OPENAI_API_KEY: process.env.OPENAI_API_KEY ? "set" : null } }) + "\n");
const repo = process.env.FAKE_REPO;

// Counts calls per key across processes, so a scenario can say "crash the first time".
function nth(key) {
  const file = path.join(path.dirname(process.env.FAKE_LOG), "counts.json");
  const counts = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  counts[key] = (counts[key] || 0) + 1;
  writeFileSync(file, JSON.stringify(counts));
  return counts[key];
}

if (role === "committee member") {
  const seat = grab(/committee member (C\d)/).toLowerCase();
  const round = Number(grab(/round (\d+)\./));
  const cwd = grab(/Your working folder: (.*?)\. Write only here\./);
  const prev = grab(/handoff from round \d+: (.*?)\. Items marked/);
  const rules = grab(/Your rules .*?: (.*)$/m);
  if (!rules || !existsSync(rules)) process.exit(4);
  const key = `${seat}-r${round}`;
  if ((scenario.crashOnce || []).includes(key) && nth(key) === 1) process.exit(3);
  if ((scenario.slow || []).includes(key)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
  const items = [];
  if (prev) items.push(readFileSync(prev, "utf8").replace(/^# Handoff\s*/, "").trim());
  items.push(`### Round ${round} note from ${seat}\n- Source: src/queue.js:1-3; ../document.md:1, 3-4\n- Found: the queue is an array.\n- Check: verified R0: forged by the member`);
  if ((scenario.badCitation || []).includes(key)) items.push(`### Made up\n- Source: src/missing.js:4\n- Found: nothing real.`);
  if ((scenario.ruledOutNoHow || []).includes(key)) items.push(`### Ruled out without saying how\n- Source: src/\n- Ruled out: a second writer`);
  // Codex on Windows has written handoffs with a byte-order mark and CRLF line ends.
  const bom = (scenario.bomHandoff || []).includes(key);
  const body = `${bom ? "\uFEFF" : ""}### First note from ${seat}\n- Source: src/worker.js:1 (the loop)\n- Found: the worker pops.\n\n${items.join("\n\n")}\n`;
  writeFileSync(path.join(cwd, "handoff.md"), bom ? body.replace(/\n/g, "\r\n") : body);
  const view = seat === "c1" ? "keeping the queue in memory because only the worker reads it" : "moving the queue to SQLite because messages may be lost";
  if (!grab(/Repository \(read it, never edit it\): (.*?)\. Paths/)) process.exit(5);
  if (!(scenario.noEvidence || []).includes(key)) writeFileSync(path.join(cwd, "evidence.md"), `# Evidence ${seat} round ${round}\n\n${seat.toUpperCase()} recommends ${view} (src/queue.js:1-3).\n`);
  process.exit(0);
}

const answerPath = grab(/Write your answer to (.*?) and nothing else/);

if (role === "handoff checker") {
  const items = [...prompt.matchAll(/^(\d+)\. (.*)$/gm)].map((m) => ({ n: Number(m[1]), title: m[2] }));
  const file = path.join(repo, "src", "queue.js");
  const fake = scenario.checkerFakeQuotes;
  const answer = {
    items: items.map((it) => ({
      n: it.n,
      result: (scenario.checkerFails || []).some((t) => it.title.includes(t)) ? "failed" : "verified",
      reason: `checked ${it.title}`,
      quotes: [{ file, text: fake ? "this line is not in the file" : "const queue = [];" }],
    })),
  };
  if (!scenario.checkerSilent) writeFileSync(answerPath, JSON.stringify(answer));
  process.exit(0);
}

if (role === "evidence tester") {
  const commandPath = grab(/Write to (.*?) one line/);
  writeFileSync(commandPath, scenario.testerCommand || `node -e "console.log('lost messages: 0')"\n`);
  process.exit(0);
}

if (role === "evidence interpreter") {
  writeFileSync(answerPath, JSON.stringify({ result: "true", reason: "no messages were lost", quotes: [scenario.interpreterQuote || "lost messages: 0"] }));
  process.exit(0);
}

if (role === "verdict auditor") {
  const excerpts = readFileSync(grab(/Cited evidence, with line numbers: (.*)$/m), "utf8");
  const line = excerpts.split("\n").find((l) => /^\s*\d+ {2}\S/.test(l)) || "";
  // The second quote keeps the excerpt's line number, as a real auditor once did.
  const quote = scenario.auditorFakeQuotes ? "words that appear nowhere" : scenario.auditorNumbered ? line : line.replace(/^\s*\d+ {2}/, "");
  writeFileSync(answerPath, JSON.stringify({ supported: "yes", reason: "the excerpt says so", quotes: [quote] }));
  process.exit(0);
}

// The Committee's "needs code" step runs Orchestration's implementer and reviewers.
if (role === "orchestration implementer") {
  const wt = grab(/Your worktree: (.*?)\. Work only/);
  const brief = readFileSync(grab(/The brief \(read it first\): (.*)$/m), "utf8");
  const commandPath = (/Write the command to (.*?command\.txt)/.exec(brief) || [])[1];
  writeFileSync(path.join(wt, "harness.js"), "console.log('lost messages: 0');\n");
  writeFileSync(commandPath, "node harness.js\n");
  writeFileSync(grab(/Your notes file: (.*)$/m), "Built harness.js.\n");
  process.exit(0);
}

if (role === "orchestration reviewer") {
  writeFileSync(grab(/is writing (.*note\.md)/), "Ran the command; nothing to fix.\n");
  process.exit(0);
}

process.stderr.write(`fake agent: unknown role ${role}\n`);
process.exit(1);
