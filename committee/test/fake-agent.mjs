#!/usr/bin/env node
// A stand-in for `claude`, `codex` and `agy` in the tests. It reads the prompt from stdin (agy: from
// the file its -p argument names), finds its role
// from the prompt's first line, and writes the files a real agent would. FAKE_LOG gets one JSON line
// per call; FAKE_SCENARIO (a JSON file) bends the behaviour for a test.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [family, ...args] = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write(`fake-${family} 1.0\n`);
  process.exit(0);
}
const promptArg = family === "gemini" ? (/^-p=Your working folder is .*\. Read (.*) and do exactly what it says\.$/.exec(args.at(-1) || "") || [])[1] : null;
const prompt = promptArg ? readFileSync(promptArg, "utf8") : readFileSync(0, "utf8");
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

// A research member: saves a page, runs one experiment through the runner's `exp`, and cites both.
if (role === "committee member" && /^Mode: research/m.test(prompt)) {
  const seat = grab(/committee member (C\d)/).toLowerCase();
  const round = Number(grab(/round (\d+)\./));
  const cwd = grab(/Your round folder: (.*?)\. handoff/);
  const work = grab(/work folder, kept for the whole judgement: (.*?)\. Put/);
  const exp = grab(/through the runner, from any folder: (.*) --name/);
  if (!new RegExp(`Profile named "Committee Seat ${seat.slice(1)}" only`).test(prompt)) process.exit(6);
  const environment = grab(/add one line to (.*?) \("- name version/);
  const attempts = grab(/one attempt folder under (.*?)\/ \(see/);
  const key = `${seat}-r${round}`;
  mkdirSync(path.join(work, "sources"), { recursive: true });
  writeFileSync(path.join(work, "sources", "docs.md"), "URL: https://example.com/docs\nRead: 2026-11-29\n\nMethod A is the documented default.\n");
  const [runner, ...expArgs] = exp.match(/"[^"]*"|\S+/g).map((a) => a.replace(/^"|"$/g, "")).slice(1);
  const value = seat === "c1" ? "0.91" : "0.87";
  const r = spawnSync(process.execPath, [runner, ...expArgs, "--name", `bench r${round}`, "--json", "--", `node -e "console.log('accuracy: ${value}')"`], { encoding: "utf8" });
  const runFile = JSON.parse(r.stdout).file;
  if ((scenario.editRun || []).includes(key)) appendFileSync(path.join(path.dirname(path.dirname(work)), runFile), "accuracy: 0.99\n");
  const items = [
    `### Method A is the documented default\n- Source: https://example.com/docs; work/${seat}/sources/docs.md:4\n- Found: the docs name Method A as the default.`,
    `### Method A scores ${value}\n- Source: ${runFile}:4\n- Found: accuracy ${value}.`,
  ];
  if ((scenario.urlOnly || []).includes(key)) items.push("### Only a link\n- Source: https://example.com/other\n- Found: something.");
  if ((scenario.forgedRun || []).includes(key)) {
    mkdirSync(path.join(work, "runs"), { recursive: true });
    writeFileSync(path.join(work, "runs", "900-typed.txt"), "accuracy: 1.00\n");
    items.push(`### A typed result\n- Source: work/${seat}/runs/900-typed.txt:1\n- Found: accuracy 1.00.`);
  }
  writeFileSync(path.join(cwd, "handoff.md"), `${items.join("\n\n")}\n`);
  if (round === 1 && seat === "c1") appendFileSync(environment, "- Node.js 22.11.0\n- Lean 4.15.0 (elan) [system-wide]\n");
  if (round === 1 && seat === "c2") appendFileSync(environment, "- node.js 22.11.0\n");
  // From round 2, one attempt per member per round; C2's round 3 attempt fails.
  if (round >= 2 && !(scenario.noAttempts || []).includes(key)) {
    const id = path.join(attempts, `r${round}-method-a`);
    mkdirSync(path.join(id, "code"), { recursive: true });
    writeFileSync(path.join(id, "code", "bench.js"), `console.log('accuracy: ${value}')\n`);
    const failed = seat === "c2" && round === 3;
    writeFileSync(path.join(id, "attempt.json"), JSON.stringify({ round, method: "Method A", status: failed ? "failed" : "ok", metrics: failed ? {} : { accuracy: Number(value) * 100 } }));
    writeFileSync(path.join(id, "attempt.md"), `# Method A\n\n## Results\n\n| accuracy |\n| --- |\n| ${Number(value) * 100} (${runFile}:4) |\n`);
  }
  if ((scenario.badAttempt || []).includes(key)) {
    mkdirSync(path.join(attempts, "broken"), { recursive: true });
    writeFileSync(path.join(attempts, "broken", "attempt.md"), "no json\n");
  }
  const metrics = /metrics and the format are fixed in (.*?)\. Measure/.exec(prompt);
  writeFileSync(path.join(cwd, "evidence.md"), `# ${seat} round ${round}\n\n${seat.toUpperCase()} measured Method A at accuracy ${value} (${runFile}:4).${metrics ? ` Metrics from ${metrics[1]}.` : " Proposed metric: accuracy."}\n`);
  process.exit(0);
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
  const skip = (scenario.noEvidence || []).includes(key) || nth(`no-evidence-${key}`) <= ((scenario.noEvidenceTimes || {})[key] || 0);
  if (!skip) writeFileSync(path.join(cwd, "evidence.md"), `# Evidence ${seat} round ${round}\n\n${seat.toUpperCase()} recommends ${view} (src/queue.js:1-3).\n`);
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
  // A claim that overstates ("always") is not supported; the Arbiter's fix drops the word.
  const claim = grab(/^Claim: (.*)$/m) || "";
  const supported = /\balways\b/.test(claim) ? "no" : "yes";
  writeFileSync(answerPath, JSON.stringify({ supported, reason: supported === "yes" ? "the excerpt says so" : "the excerpt does not say always", quotes: [quote] }));
  process.exit(0);
}

// The research Writer: copies the Arbiter's report, or writes a "Korean" one. Scenarios make it drop
// a number on its first try (the runner retries it), or change a fact the runner cannot see.
if (role === "report writer") {
  const source = readFileSync(grab(/The Arbiter's report: (.*)$/m), "utf8");
  const [, lang, draft] = /Write the (English|Korean) report to (.*?)\. Write nothing/.exec(prompt);
  const n = nth("writer");
  let text = source.replace("Use Method A.", "Method A is the one to use.");
  if (scenario.writerDropsNumberOnce && n === 1) text = text.replace(/0\.91/g, "about ninety percent");
  if (scenario.writerKeepsChanging) text = text.replace("Method A is the one to use.", `Method B is the one to use (draft ${n}).`);
  writeFileSync(draft, lang === "Korean" ? text.replace(/^# .*$/m, "# 연구 보고서") : text);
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
