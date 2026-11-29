#!/usr/bin/env node
// A stand-in for `claude` and `codex` in the Orchestration tests. It reads the prompt from stdin,
// finds its role from the first line, and does what a real agent would to the worktree and files.
// FAKE_LOG gets one JSON line per call; FAKE_SCENARIO (a JSON file) bends the behaviour.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const task = grab(/task (T\d{3})/);
const log = (extra = {}) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify({ family, role, task, at: Date.now(), ...extra }) + "\n");
const git = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });
const has = (key, value) => Array.isArray(scenario[key]) ? scenario[key].includes(value) : false;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

if (role === "orchestration implementer") {
  const wt = grab(/Your worktree: (.*?)\. Work only/);
  const notes = grab(/Your notes file: (.*)$/m);
  log({ wt });
  if (scenario.slow) sleep(scenario.slow);
  // Crash (quit with nothing done) the first N times for this task.
  const crashes = (scenario.implCrashes || {})[task] || 0;
  if (crashes) {
    const marker = `${notes}.crashes`;
    const seen = existsSync(marker) ? Number(readFileSync(marker, "utf8")) : 0;
    if (seen < crashes) {
      writeFileSync(marker, String(seen + 1));
      process.exit(1);
    }
  }
  if (has("implNothing", task)) {
    writeFileSync(notes, "The brief contradicts itself, so I built nothing.\n");
    process.exit(0);
  }
  const file = (scenario.implFile || {})[task] || `src/${task.toLowerCase()}.js`;
  mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
  const before = existsSync(path.join(wt, file)) ? readFileSync(path.join(wt, file), "utf8") : "";
  writeFileSync(path.join(wt, file), `${before}export const ${task.toLowerCase()} = "built";\n`);
  // Someone else changes the base branch while this task is in review.
  const race = (scenario.raceBase || {})[task];
  if (race) {
    const tmp = `${wt}-race`;
    spawnSync("git", ["clone", "-q", process.env.FAKE_ORIGIN, tmp]);
    mkdirSync(path.dirname(path.join(tmp, race.file)), { recursive: true });
    writeFileSync(path.join(tmp, race.file), race.text);
    git(tmp, "add", "-A");
    git(tmp, "-c", "user.email=o@o", "-c", "user.name=other", "commit", "-qm", "someone else");
    git(tmp, "push", "-q", "origin", "HEAD:main");
  }
  writeFileSync(notes, `Built ${file}.\n`);
  process.exit(0);
}

if (role === "orchestration reviewer") {
  const wt = grab(/The worktree \(the work to review; you may edit it\): (.*)$/m);
  const letter = grab(/You are Reviewer ([AB])/);
  const round = Number(grab(/review round (\d+)/));
  const note = grab(/is writing (.*note\.md)/);
  const reportDir = grab(/write the task report in (.*?) \(outside/);
  const escalate = grab(/write the question and your evidence to (.*escalate\.md)/);
  const key = `${task}-${round}`;
  log({ letter, round, conflict: /Resolve every conflict/.test(prompt) });
  if (has("escalate", key)) {
    writeFileSync(escalate, "Passing needs a decision: should the queue persist?\n");
    process.exit(0);
  }
  if (/Resolve every conflict/.test(prompt)) {
    const out = git(wt, "diff", "--name-only", "--diff-filter=U").stdout.split("\n").filter(Boolean);
    for (const f of out) {
      const text = readFileSync(path.join(wt, f), "utf8").replace(/^(<<<<<<<|=======|>>>>>>>).*\n/gm, "");
      writeFileSync(path.join(wt, f), text);
    }
    writeFileSync(note, `Resolved conflicts in ${out.join(", ")}.\n`);
    process.exit(0);
  }
  const fix = has("alwaysFix", task) || has("fix", key);
  if (fix) {
    const f = path.join(wt, "src", `${task.toLowerCase()}-fix.js`);
    mkdirSync(path.dirname(f), { recursive: true });
    appendFileSync(f, `// fixed by ${letter} in round ${round}\n`);
    if (has("commitThemselves", key)) {
      git(wt, "add", "-A");
      git(wt, "-c", "user.email=r@r", "-c", "user.name=r", "commit", "-qm", "reviewer commit");
    }
    writeFileSync(note, `Fixed a defect in round ${round}.\n`);
    process.exit(0);
  }
  if (!has("noReport", key)) {
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(path.join(reportDir, "report.md"), `# ${task}\n\nIt works.\n`);
    if (/screenshots of the changed result/.test(prompt)) writeFileSync(path.join(reportDir, "shot.png"), "png");
    if (/pipeline\.excalidraw/.test(prompt)) writeFileSync(path.join(reportDir, "pipeline.excalidraw"), JSON.stringify({ elements: [{ type: "rectangle" }] }));
  }
  writeFileSync(note, `Checked everything in round ${round}; nothing to fix.\n`);
  process.exit(0);
}

if (role === "pr writer") {
  log();
  const pr = grab(/^Write (.*pr\.md) and nothing else/m);
  writeFileSync(pr, `# Add ${task}\n\nThis adds ${task}.\n`);
  process.exit(0);
}

process.stderr.write(`fake agent: unknown role ${role}\n`);
process.exit(1);
