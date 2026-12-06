// End-to-end tests of the runner with fake `claude`, `codex` and `agy` executables. Run with:
//   node --test committee/test/committee.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkCitations, checkQuotes, checkVerdict, citedRefs, claims, notCredible, parseHandoff, parseMetrics, parseVerdict, splitLines } from "../lib/checks.mjs";
import { attemptName, factCheck, withoutLocalLinks } from "../lib/research.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, "..", "committee.mjs");
const installer = path.join(here, "..", "install.mjs");

function sandbox(configChanges = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "committee-test-"));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  for (const d of [home, path.join(repo, "src"), bin]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(repo, "src", "queue.js"), "const queue = [];\nexport const push = (m) => queue.push(m);\nexport const pop = () => queue.shift();\n");
  writeFileSync(path.join(repo, "src", "worker.js"), "import { pop } from './queue.js';\nwhile (pop()) {}\n");
  const git = (...a) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  for (const fam of ["claude", "codex", "gemini"]) {
    const file = path.join(bin, fam);
    writeFileSync(file, `#!/bin/sh\nexec node "${path.join(here, "fake-agent.mjs")}" ${fam} "$@"\n`);
    chmodSync(file, 0o755);
  }
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    COMMITTEE_HOME: path.join(home, ".committee"),
    COMMITTEE_RESTART_PAUSE_MS: "0",
    COMMITTEE_WATCHER_OFF: "1",
    COMMITTEE_JUDGEMENTS: path.join(root, "judgements"),
    COMMITTEE_CLAUDE_BIN: path.join(bin, "claude"),
    COMMITTEE_CODEX_BIN: path.join(bin, "codex"),
    COMMITTEE_GEMINI_BIN: path.join(bin, "gemini"),
    FAKE_LOG: path.join(root, "calls.jsonl"),
    FAKE_SCENARIO: path.join(root, "scenario.json"),
    FAKE_REPO: repo,
    OPENAI_API_KEY: "sk-test",
  };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  const install = spawnSync(process.execPath, [installer], { env, encoding: "utf8" });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const cfgFile = path.join(env.COMMITTEE_HOME, "config.json");
  const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, ...configChanges }, null, 2));
  const run = (...a) => {
    const r = spawnSync(process.execPath, [runner, ...a, "--json"], { env, encoding: "utf8" });
    let out;
    try {
      out = JSON.parse(r.stdout);
    } catch {
      throw new Error(`not JSON (exit ${r.status}): ${r.stdout}\n${r.stderr}`);
    }
    return { status: r.status, ...out };
  };
  const calls = () => (existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const scenario = (s) => writeFileSync(env.FAKE_SCENARIO, JSON.stringify(s));
  return { root, home, repo, env, run, calls, scenario };
}

const read = (...p) => readFileSync(path.join(...p), "utf8");
const write = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const doc1 = "# Problem\n\nShould the queue stay in memory?\n\n## Evidence\n\n- src/queue.js\n- `src/worker.js`\n";
const positions = (a, b) =>
  `${doc1}\nThe members disagree on where the queue lives. One position is your own, the other is the other member's.\n\n## Position A\n\n> ${a}\n\n## Position B\n\n> ${b}\n`;
const C1 = "C1 recommends keeping the queue in memory because only the worker reads it";
const C2 = "C2 recommends moving the queue to SQLite because messages may be lost";

function start(s, title = "queue") {
  const r = s.run("new", "--repo", s.repo, "--arbiter", "claude", "--title", title);
  assert.equal(r.ok, true, r.lines.join("\n"));
  write(path.join(r.dir, "round-1", "document.md"), doc1);
  return r.dir;
}

test("a full judgement: rounds, handoff checks, evidence run, bonus round, audit", () => {
  const s = sandbox();
  s.scenario({ crashOnce: ["c1-r1"], badCitation: ["c2-r1"], ruledOutNoHow: ["c2-r1"], bomHandoff: ["c2-r1"] });
  const dir = start(s);
  assert.match(dir, /judgement-001$/);

  const r1 = s.run("round", "--dir", dir, "--round", "1");
  assert.equal(r1.ok, true, r1.lines.join("\n"));
  assert.deepEqual(r1.failures, { c1: 0, c2: 2 });
  const h1 = read(dir, "round-1", "c1", "handoff.md");
  assert.match(h1, /- Check: verified R1: checked Round 1 note from c1/);
  assert.doesNotMatch(h1, /R0/, "a member's own Check line never survives");
  const h2 = read(dir, "round-1", "c2", "handoff.md");
  assert.match(h2, /failed R1 \(runner\): cited file not found: src\/missing.js/);
  assert.match(h2, /failed R1 \(runner\): says "ruled out" without a "How:" line/);
  assert.match(h2, /### First note from c2\n- Source: src\/worker.js:1 \(the loop\)\n- Found: the worker pops.\n- Check: verified R1/, "a first heading after a byte-order mark is still checked");

  const calls1 = s.calls();
  const members = calls1.filter((c) => c.role === "committee member");
  assert.equal(members.length, 3, "C1 crashed once and was restarted");
  const claudeMember = members.find((c) => c.family === "claude");
  assert.ok(claudeMember.args.includes("dontAsk"));
  assert.ok(claudeMember.args.includes("Edit(./**)"));
  assert.ok(!claudeMember.args.some((a) => a.startsWith("Bash")), "members get no shell");
  assert.ok(claudeMember.args.includes(`Edit(/${path.join(dir, "round-1", "c1")}/**)`), "the seat folder is also allowed by absolute path");
  const codexMember = members.find((c) => c.family === "codex");
  assert.ok(!codexMember.args.includes("--add-dir"), "a Codex member gets no extra writable folder");
  assert.ok(codexMember.args.includes("service_tier=fast"));
  assert.ok(codexMember.args.includes("features.fast_mode=true"));
  assert.ok(!claudeMember.args.includes("--settings"), "Claude fast mode is never turned on");
  assert.ok(!claudeMember.args.includes("Skill"), "members read their rules from the runner, not from an installed skill");
  assert.equal(claudeMember.args[claudeMember.args.indexOf("--model") + 1], "claude-opus-5-5");
  const checkers = calls1.filter((c) => c.role === "handoff checker");
  assert.equal(checkers.length, 2, "each seat's notes are checked");
  assert.ok(checkers.every((c) => c.family === "codex"), "both seats use the one checker the user picked");
  const apiChecker = checkers.find((c) => c.family === "codex");
  assert.match(apiChecker.env.CODEX_HOME, /\.codex-api$/);
  assert.equal(apiChecker.env.OPENAI_API_KEY, "set", "an api seat keeps its key");
  assert.equal(codexMember.env.OPENAI_API_KEY, null, "a subscription seat never sees an API key");

  // Round 2: a paraphrased quote is refused before anyone starts.
  write(path.join(dir, "round-2", "document.md"), positions("C1 thinks memory is fine", C2));
  const bad = s.run("round", "--dir", dir, "--round", "2");
  assert.equal(bad.ok, false);
  assert.match(bad.lines[0], /Position A quote 1 .* is not word for word/);
  assert.match(bad.lines[0], /3 retries left/);
  write(path.join(dir, "round-2", "document.md"), positions(C1, C2));
  const r2 = s.run("round", "--dir", dir, "--round", "2");
  assert.equal(r2.ok, true, r2.lines.join("\n"));
  const h21 = read(dir, "round-2", "c1", "handoff.md");
  assert.match(h21, /### Round 1 note from c1\n- Source: src\/queue.js:1-3; ..\/document.md:1, 3-4\n- Found: the queue is an array.\n- Check: verified R1/, "a carried item keeps its mark");
  assert.match(h21, /### Round 2 note from c1[\s\S]*- Check: verified R2/);
  const checker2 = s.calls().filter((c) => c.role === "handoff checker").length;
  assert.equal(checker2, 4);

  // needs-evidence: the runner runs the test and the bonus round is allowed.
  write(
    path.join(dir, "verdict.md"),
    `---\nstatus: needs-evidence\nrounds: 2 of 5\ndecided-by: no movement. Both kept their positions.\ntest: count lost messages under load\nif-true: no loss, so Position A holds\nif-false: loss, so Position B holds\nsize: small\nsize-reason: one command\n---\n\nThe members split on durability.\n\n## Claims\n\n1. Only the worker reads the queue (src/worker.js:1-2).\n`,
  );
  const ev = s.run("finish", "--dir", dir);
  assert.equal(ev.ok, true, ev.lines.join("\n"));
  assert.match(ev.lines[0], /Evidence run done. Result: true/);
  assert.match(read(dir, "evidence-run", "output.txt"), /exit code 0[\s\S]*lost messages: 0/);
  assert.match(read(dir, "evidence-run", "test.md"), /## Result\n\nResult: true\./);
  const worktrees = spawnSync("git", ["-C", s.repo, "worktree", "list"], { encoding: "utf8" }).stdout.trim().split("\n");
  assert.equal(worktrees.length, 1, "the throwaway worktree is gone");

  const early = s.run("finish", "--dir", dir);
  assert.equal(early.ok, false);
  assert.match(early.lines[0], /extra round 3 has not run/);

  write(path.join(dir, "round-3", "document.md"), `${doc1}\nThe test came back true: see evidence-run/test.md and evidence-run/output.txt.\n`);
  const r3 = s.run("round", "--dir", dir, "--round", "3");
  assert.equal(r3.ok, true, r3.lines.join("\n"));
  assert.match(r3.lines[0], /the extra round after the evidence run/);
  const r4 = s.run("round", "--dir", dir, "--round", "4");
  assert.equal(r4.ok, false, "only one extra round");

  // A second needs-evidence is refused.
  const again = s.run("finish", "--dir", dir);
  assert.equal(again.ok, false);
  assert.match(again.lines.join("\n"), /already had its one evidence run/);

  write(
    path.join(dir, "verdict.md"),
    `---\nstatus: converged\nrounds: 3 of 5\ndecided-by: evidence. The test showed no lost messages.\n---\n\nKeep the queue in memory.\n\n## Plan\n\n1. agreed: Keep the queue in memory (claims 1, 2)\n\n## Claims\n\n1. Only the worker reads the queue (src/worker.js:1-2).\n2. The test lost no messages (evidence-run/output.txt).\n3. A claim with no citation.\n`,
  );
  const fin = s.run("finish", "--dir", dir);
  assert.equal(fin.ok, true, fin.lines.join("\n"));
  const verdict = read(dir, "verdict.md");
  const parsed = parseVerdict(verdict);
  assert.equal(parsed.fields.done, "true");
  assert.equal(parsed.fields.audit, "2 supported, 1 not checked");
  assert.equal(parsed.fields.plan, "1 to build, 0 waiting on the user");
  assert.match(verdict, /Plan check:\n\n- Built: item 1\./);
  assert.match(verdict, /## Audit[\s\S]*1\. Supported[\s\S]*3\. Not checked: the claim cites no evidence/);
  assert.ok(!existsSync(path.join(dir, "run.json")), "run.json is deleted on a clean finish");
  assert.ok(!existsSync(path.join(dir, ".audit")));
  const auditors = s.calls().filter((c) => c.role === "verdict auditor");
  assert.ok(auditors.length && auditors.every((c) => c.family === "codex"), "the one auditor the user picked audits");
  const status = s.run("status", "--dir", dir);
  assert.match(status.lines[0], /This judgement is finished/);
});

test("quotes that keep failing end the judgement", () => {
  const s = sandbox();
  const dir = start(s);
  assert.equal(s.run("round", "--dir", dir, "--round", "1").ok, true);
  write(path.join(dir, "round-2", "document.md"), positions(C1, C1));
  for (let i = 0; i < 3; i += 1) assert.match(s.run("round", "--dir", dir, "--round", "2").lines[0], /retr/);
  const last = s.run("round", "--dir", dir, "--round", "2");
  assert.match(last.lines[0], /No retries are left/);
  assert.match(last.next, /failed-procedural/);
  assert.match(s.run("round", "--dir", dir, "--round", "2").lines[0], /cannot continue/);
  write(path.join(dir, "verdict.md"), "---\nstatus: failed-procedural\nreason: the quotes could not be copied\n---\n\nStopped.\n");
  const fin = s.run("finish", "--dir", dir);
  assert.equal(fin.ok, true, fin.lines.join("\n"));
  assert.ok(existsSync(path.join(dir, "run.json")), "run.json is kept when a judgement fails");
});

test("changed evidence stops the judgement; the round limit holds", () => {
  const s = sandbox({ maxRounds: 3 });
  const dir = start(s);
  assert.equal(s.run("round", "--dir", dir, "--round", "1").ok, true);
  for (const n of [2, 3]) {
    write(path.join(dir, `round-${n}`, "document.md"), positions(C1, C2));
    const r = s.run("round", "--dir", dir, "--round", String(n));
    assert.equal(r.ok, true, r.lines.join("\n"));
  }
  assert.match(s.run("round", "--dir", dir, "--round", "3").lines[0], /already finished/);
  const cap = s.run("round", "--dir", dir, "--round", "4");
  assert.match(cap.lines[0], /above the round limit \(3\)/);

  const dir2 = start(s, "second");
  assert.match(dir2, /judgement-002$/);
  assert.equal(s.run("round", "--dir", dir2, "--round", "1").ok, true);
  writeFileSync(path.join(s.repo, "src", "queue.js"), "changed\n");
  write(path.join(dir2, "round-2", "document.md"), positions(C1, C2));
  const r = s.run("round", "--dir", dir2, "--round", "2");
  assert.match(r.lines[0], /changed or vanished after round 1/);
  assert.match(s.run("status", "--dir", dir2).next, /failed-procedural/, "a changed-evidence refusal ends the judgement");
});

test("a dropped evidence path, a skipped round and a stop are refused cleanly", () => {
  const s = sandbox();
  const dir = start(s);
  assert.match(s.run("round", "--dir", dir, "--round", "2").lines[0], /Round 1 has not finished/);
  assert.equal(s.run("round", "--dir", dir, "--round", "1").ok, true);
  write(path.join(dir, "round-2", "document.md"), positions(C1, C2).replace("- `src/worker.js`\n", ""));
  assert.match(s.run("round", "--dir", dir, "--round", "2").lines[0], /missing src\/worker.js/);
  assert.equal(s.run("stop", "--dir", dir).ok, true);
  assert.match(s.run("round", "--dir", dir, "--round", "2").lines[0], /it was stopped/);
  write(path.join(dir, "verdict.md"), "---\nstatus: stopped\nreason: the user stopped it\n---\n");
  assert.equal(s.run("finish", "--dir", dir).ok, true);
});

test("stop during a round kills the members and restarts none", async () => {
  const s = sandbox();
  s.scenario({ slow: ["c1-r1", "c2-r1"] });
  const dir = start(s);
  const round = spawn(process.execPath, [runner, "round", "--dir", dir, "--round", "1"], { env: s.env, stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  round.stdout.on("data", (d) => (out += d));
  const ended = new Promise((resolve) => round.on("close", resolve));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(s.run("stop", "--dir", dir).ok, true);
  await ended;
  assert.match(out, /Round 1 was stopped\.\nnext: write verdict.md with status stopped/, "the stopped round still answers its caller");
  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(s.calls().filter((c) => c.role === "committee member").length, 2, "no member was restarted after stop");
  assert.ok(!existsSync(path.join(dir, "round-1", "c1", "evidence.md")), "the killed member never finished");
  assert.match(s.run("round", "--dir", dir, "--round", "1").lines[0], /it was stopped/);
});

test("a member that stops without its evidence is restarted every time until it writes it", () => {
  const s = sandbox();
  s.scenario({ noEvidenceTimes: { "c2-r1": 5 } });
  const dir = start(s);
  const r = s.run("round", "--dir", dir, "--round", "1");
  assert.equal(r.ok, true, r.lines.join("\n"));
  assert.equal(s.calls().filter((c) => c.role === "committee member" && c.family === "codex").length, 6);
});

test("checker and auditor quotes that are not in the files do not count", () => {
  const s = sandbox();
  s.scenario({ checkerFakeQuotes: true, auditorFakeQuotes: true });
  const dir = start(s);
  const r = s.run("round", "--dir", dir, "--round", "1");
  assert.deepEqual(r.failures, { c1: 2, c2: 2 });
  assert.match(read(dir, "round-1", "c1", "handoff.md"), /failed R1: the checker's quotes were not found/);
  write(path.join(dir, "verdict.md"), "---\nstatus: converged\nrounds: 1 of 5\ndecided-by: agreement. Both agree.\n---\n\n## Plan\n\n1. agreed: Keep it (claims 1)\n\n## Claims\n\n1. The worker pops (src/worker.js).\n");
  const first = s.run("finish", "--dir", dir);
  assert.deepEqual(first.repair, [1], "an unconfirmed claim under an agreed item gets the one fix");
  assert.match(read(dir, "verdict.md"), /1\. Unconfirmed/);
  const fin = s.run("finish", "--dir", dir);
  assert.equal(fin.ok, true);
  const verdict = read(dir, "verdict.md");
  assert.match(verdict, /1\. Unconfirmed: .*after the Arbiter's one fix/);
  assert.match(verdict, /Waiting on the user: item 1, held by the audit: claim 1 unconfirmed/);
});

test("an auditor quote that keeps the line number still counts", () => {
  const s = sandbox();
  s.scenario({ auditorNumbered: true });
  const dir = start(s);
  assert.equal(s.run("round", "--dir", dir, "--round", "1").ok, true);
  write(path.join(dir, "verdict.md"), "---\nstatus: converged\nrounds: 1 of 5\ndecided-by: agreement. Both agree.\n---\n\n## Plan\n\nNothing to build.\n\n## Claims\n\n1. The worker pops (src/worker.js:1-2).\n");
  const fin = s.run("finish", "--dir", dir);
  assert.equal(fin.ok, true, fin.lines.join("\n"));
  assert.match(read(dir, "verdict.md"), /1\. Supported/);
});

test("the plan: each item agreed or waiting, built only when its claims pass the audit after one fix", () => {
  const s = sandbox();
  const dir = start(s);
  assert.equal(s.run("round", "--dir", dir, "--round", "1").ok, true);
  const head = "---\nstatus: conditional\nrounds: 1 of 5\ndecided-by: agreement on the queue; the retry limit depends on the user.\n---\n\nKeep the queue in memory.\n\n";
  const claimsText = (c2) => `## Claims\n\n1. Only the worker reads the queue (src/worker.js:1-2).\n2. ${c2} (src/queue.js:1-3).\n3. Retries are not configured (src/worker.js:1-2).\n`;
  const plan = "## Plan\n\n1. agreed: Keep the queue in memory (claims 1)\n2. agreed: Add a size cap (claims 1, 2)\n3. waiting: Choose the retry limit (claims 3)\n\n";
  write(path.join(dir, "verdict.md"), `${head}## Claims\n\n1. x (src/worker.js).\n`);
  assert.match(s.run("finish", "--dir", dir).lines.join("\n"), /add a "## Plan" section/);
  write(path.join(dir, "verdict.md"), `${head}## Plan\n\n1. agreed: Keep it (claims 4)\n2. Something\n\n## Claims\n\n1. x (src/worker.js).\n`);
  const bad = s.run("finish", "--dir", dir).lines.join("\n");
  assert.match(bad, /plan item 1 cites claim 4/);
  assert.match(bad, /plan item 2 must start with "agreed:"/);
  assert.match(bad, /needs at least one "waiting:"/);

  write(path.join(dir, "verdict.md"), `${head}${plan}${claimsText("The queue always keeps every message")}`);
  const first = s.run("finish", "--dir", dir);
  assert.equal(first.ok, true, first.lines.join("\n"));
  assert.deepEqual(first.repair, [2]);
  assert.match(first.next, /change only claim 2/);
  assert.ok(existsSync(path.join(dir, "run.json")), "the judgement stays open for the one fix");
  // The fix may touch only claim 2.
  write(path.join(dir, "verdict.md"), `${head.replace("Keep the queue", "Keep the whole queue")}${plan}${claimsText("The queue keeps every message")}`);
  assert.match(s.run("finish", "--dir", dir).lines[0], /changed outside claim 2/);
  write(path.join(dir, "verdict.md"), `${head}${plan}${claimsText("The queue keeps every message")}`);
  const before = s.calls().filter((c) => c.role === "verdict auditor").length;
  const fin = s.run("finish", "--dir", dir);
  assert.equal(fin.ok, true, fin.lines.join("\n"));
  assert.equal(s.calls().filter((c) => c.role === "verdict auditor").length - before, 1, "only the fixed claim is audited again");
  const verdict = read(dir, "verdict.md");
  assert.equal(parseVerdict(verdict).fields.plan, "2 to build, 1 waiting on the user");
  assert.match(verdict, /2\. Supported: .*after the Arbiter's one fix/);
  assert.match(verdict, /- Built: item 1, 2\./);
  assert.match(verdict, /- Waiting on the user: item 3\./);
  assert.ok(!existsSync(path.join(dir, "run.json")));
});

test("a claim still unsupported after the fix holds only its own item", () => {
  const s = sandbox();
  const dir = start(s);
  assert.equal(s.run("round", "--dir", dir, "--round", "1").ok, true);
  const v = "---\nstatus: converged\nrounds: 1 of 5\ndecided-by: agreement. Both agree.\n---\n\n## Plan\n\n1. agreed: Keep the queue in memory (claims 1)\n2. agreed: Add a size cap (claims 2)\n\n## Claims\n\n1. Only the worker reads the queue (src/worker.js:1-2).\n2. The queue always keeps every message (src/queue.js:1-3).\n";
  write(path.join(dir, "verdict.md"), v);
  assert.deepEqual(s.run("finish", "--dir", dir).repair, [2]);
  const fin = s.run("finish", "--dir", dir);
  assert.equal(fin.ok, true, fin.lines.join("\n"));
  const verdict = read(dir, "verdict.md");
  assert.match(verdict, /- Built: item 1\./);
  assert.match(verdict, /- Waiting on the user: item 2, held by the audit: claim 2 not supported \(the excerpt does not say always \(after the Arbiter's one fix\)\)/);
  assert.equal(parseVerdict(verdict).fields.plan, "1 to build, 1 waiting on the user");
});

test("a needs-build test is built and reviewed through Orchestration on a kept branch, then run", () => {
  const s = sandbox();
  const dir = start(s);
  assert.equal(s.run("round", "--dir", dir, "--round", "1").ok, true);
  write(path.join(dir, "verdict.md"), "---\nstatus: needs-evidence\nrounds: 1 of 5\ndecided-by: no movement. Split.\ntest: build a load harness\nif-true: A\nif-false: B\nsize: needs-build\nsize-reason: no harness exists\n---\n\n## Claims\n\n1. x (src/queue.js:1).\n");
  const r = s.run("finish", "--dir", dir);
  assert.equal(r.ok, true, r.lines.join("\n"));
  assert.match(r.lines[0], /Evidence run done. Result: true/);
  const test = read(dir, "evidence-run", "test.md");
  const branch = (/on branch (committee-j001-test-[0-9a-f]+)/.exec(test) || [])[1];
  assert.ok(branch, test);
  assert.match(read(dir, "evidence-run", "output.txt"), /\$ node harness\.js[\s\S]*lost messages: 0/);
  // The branch is kept with the harness on it; the worktree and build folder are gone.
  assert.equal(spawnSync("git", ["-C", s.repo, "show", `${branch}:harness.js`], { encoding: "utf8" }).status, 0);
  assert.equal(spawnSync("git", ["-C", s.repo, "worktree", "list"], { encoding: "utf8" }).stdout.trim().split("\n").length, 1);
  assert.ok(!existsSync(path.join(dir, "evidence-run", "build")));
  const roles = s.calls().map((c) => c.role);
  assert.ok(roles.includes("orchestration implementer") && roles.filter((x) => x === "orchestration reviewer").length === 2);
});

test("a Gemini seat runs agy with its prompt in a file", () => {
  const s = sandbox({ seats: { c1: "opus", c2: { use: "carbon", effort: "medium" } } });
  const dir = start(s);
  const r1 = s.run("round", "--dir", dir, "--round", "1");
  assert.equal(r1.ok, true, r1.lines.join("\n"));
  const gemini = s.calls().find((c) => c.family === "gemini" && c.role === "committee member");
  assert.ok(gemini, "the C2 seat ran on agy");
  assert.deepEqual(gemini.args.slice(0, 4), ["--model", "gemini-4-carbon", "--effort", "medium"]);
  assert.ok(!gemini.args.includes("--dangerously-skip-permissions"), "a read-only seat runs in agy's default mode");
  const file = /^-p=Your working folder is .*\. Read (.*) and do exactly what it says\.$/.exec(gemini.args.at(-1))?.[1];
  assert.ok(file, "the prompt is passed as a file");
  assert.equal(existsSync(file), false, "the prompt file is removed when the agent ends");
});

test("a Gemini model takes only its own reasoning levels and no home", () => {
  const example = JSON.parse(read(here, "..", "config.example.json"));
  const s = sandbox({ seats: { c1: { use: "carbon", effort: "xhigh" }, c2: "astra" }, models: { ...example.models, g2: { family: "gemini", model: "gemini-4-neon", home: "~/.g2" } } });
  const r = s.run("new", "--repo", s.repo, "--arbiter", "gemini", "--title", "queue");
  assert.equal(r.ok, false);
  const text = r.lines.join("\n");
  assert.match(text, /seats\.c1\.effort must be one of low, medium, high: carbon takes no other/);
  assert.match(text, /models\.g2\.home is not available for Gemini models/);
});

test("installer keeps an older committee skill unless told to replace it", () => {
  const s = sandbox();
  const old = path.join(s.home, ".claude", "skills", "committee");
  write(path.join(old, "SKILL.md"), "old");
  rmSync(path.join(old, "committee.mjs"));
  let r = spawnSync(process.execPath, [installer], { env: s.env, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /older committee skill/);
  r = spawnSync(process.execPath, [installer, "--replace-old"], { env: s.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
  assert.ok(existsSync(path.join(old, "committee.mjs")));
  assert.ok(!existsSync(path.join(old, "test")), "tests are not installed");
  r = spawnSync(process.execPath, [installer, "--check"], { env: s.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
});

test("installer removes retired skills and stale copies in ~/.agents/skills", () => {
  const s = sandbox();
  const stale = [
    path.join(s.home, ".claude", "skills", "orchestration-role"),
    path.join(s.home, ".codex", "skills", "committee-member"),
    path.join(s.home, ".agents", "skills", "orchestration"),
    path.join(s.home, ".agents", "skills", "committee"),
  ];
  const kept = path.join(s.home, ".agents", "skills", "something-else");
  for (const dir of [...stale, kept]) write(path.join(dir, "SKILL.md"), "old");
  let r = spawnSync(process.execPath, [installer, "--check"], { env: s.env, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /stale/);
  r = spawnSync(process.execPath, [installer], { env: s.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
  for (const dir of stale) assert.ok(!existsSync(dir), `${dir} removed`);
  assert.ok(existsSync(kept), "other skills stay");
});

test("config: named models, Claude fast locked off, fast needs the cli launcher", () => {
  const s = sandbox();
  const cfgFile = path.join(s.env.COMMITTEE_HOME, "config.json");
  const base = JSON.parse(readFileSync(cfgFile, "utf8"));
  const check = (changes) => {
    writeFileSync(cfgFile, JSON.stringify({ ...base, ...changes }));
    return s.run("new", "--repo", s.repo, "--arbiter", "claude");
  };
  assert.equal(check({}).ok, true);
  let r;
  assert.equal(check({ checker: "luna-subscription" }).ok, true, "Luna can still run on the subscription");
  assert.equal(check({ checker: "opus", auditor: "opus" }).ok, true, "picking a model never blocks, even the Arbiter's own family");
  assert.equal(check({ seats: { c1: { use: "astra", effort: "low", fast: false }, c2: "astra" } }).ok, true, "a role can set its own reasoning and Fast");
  r = check({ seats: { c1: { use: "opus", fast: true }, c2: "astra" } });
  assert.match(r.lines.join("\n"), /seats.c1.fast must be false/, "a role's own Fast is still checked");
  assert.equal(check({ checker: undefined, checkers: { claude: "luna", codex: "haiku" } }).ok, true, "an old per-family config still loads");
  r = check({ models: { ...base.models, opus: { ...base.models.opus, fast: true } } });
  assert.match(r.lines.join("\n"), /models.opus.fast must be false: fast mode is not available for Claude models/);
  assert.equal(r.lines.filter((l) => /fast must be false/.test(l)).length, 1, "a model's problem is reported once, not once per role");
  r = check({ seats: { c1: "gemini", c2: "astra" } });
  assert.match(r.lines.join("\n"), /seats.c1 names "gemini", which is not in models/);
  r = check({ launcher: "paseo" });
  assert.match(r.lines.join("\n"), /seats.c2: fast mode works only with the cli launcher/);
  r = check({ browserProfiles: { c1: "Same", c2: "Same" } });
  assert.match(r.lines.join("\n"), /must be different Profiles/);
});

test("mode: the panel's Research mode switch picks the mode", () => {
  const s = sandbox();
  const cfgFile = path.join(s.env.COMMITTEE_HOME, "config.json");
  const base = JSON.parse(readFileSync(cfgFile, "utf8"));
  assert.match(s.run("mode").lines[0], /Research mode is off/);
  writeFileSync(cfgFile, JSON.stringify({ ...base, researchMode: true, writer: "sonnet" }));
  assert.match(s.run("mode").lines[0], /Research mode is on/);
  const r = s.run("new", "--arbiter", "claude", "--title", "q");
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(readFileSync(path.join(r.dir, "run.json"), "utf8")).mode, "research");
  writeFileSync(cfgFile, JSON.stringify({ ...base, researchMode: "yes" }));
  assert.match(s.run("mode").lines.join("\n"), /researchMode must be true or false/);
});

test("plain checks", () => {
  assert.deepEqual(splitLines("src/a.ts:12-30"), { file: "src/a.ts", start: 12, end: 30, ranges: [[12, 30]] });
  assert.deepEqual(splitLines("src/a.ts#L5-L9"), { file: "src/a.ts", start: 5, end: 9, ranges: [[5, 9]] });
  assert.deepEqual(splitLines("C:\\x\\a.ts:4"), { file: "C:\\x\\a.ts", start: 4, end: 4, ranges: [[4, 4]] });
  assert.deepEqual(splitLines("../document.md:5-6, 17-18"), { file: "../document.md", start: 5, end: 18, ranges: [[5, 6], [17, 18]] });
  const s = sandbox();
  const ctx = { repo: s.repo, dir: s.root };
  const items = parseHandoff("# H\n\n### A\n- Source: src/queue.js:3\n- Found: x\n\n### B\n- Source: src/queue.js:9\n\n### C\n- Found: nothing\n\n### D\n- Source: src/; cmd: rg push\n- Ruled out: a writer\n- How: rg push, 1 result\n").items;
  assert.deepEqual(items.map((i) => checkCitations(i, ctx)), [null, "cited lines 9-9 are outside queue.js (3 lines)", "no source cited", null]);
  assert.deepEqual(checkQuotes(positions("a b", "c"), { c1: "x a  b y", c2: "c" }, 1), []);
  assert.match(checkQuotes("# x\n", { c1: "", c2: "" }, 1)[0], /needs a "## Position A"/);
  assert.deepEqual(citedRefs("Only (src/a.ts:1-3, round-1/c1/evidence.md) and `b/c.md` but not (see above)"), ["src/a.ts:1-3", "round-1/c1/evidence.md", "b/c.md"]);
  assert.equal(claims("## Claims\n\n1. one (a/b.ts)\n   continued\n2. two\n").length, 2);
  assert.deepEqual(checkVerdict(parseVerdict("no fields")), ["verdict.md must start with a --- block of fields (status, rounds, decided-by)"]);
  assert.ok(checkVerdict(parseVerdict("---\nstatus: needs-evidence\nrounds: 1 of 5\ndecided-by: x\nsize: big\n---\n## Claims\n1. a (x/y.md)\n")).some((p) => /size must be/.test(p)));
});

const researchVerdict = ({ target = "reached", figure = true, extra = "" } = {}) =>
  `---\nstatus: converged\nrounds: 2\ntarget: ${target}\ndecided-by: agreement. Both measured Method A best.\n---\n\n# Best OCR method\n\nUse Method A.\n\n## The question\n\nWhich OCR method reads receipts best? Target: accuracy >= 90.\n\n## Outcome\n\nMethod A scored 0.91.\n${figure ? "\n![All methods](figures/comparison.png)\n" : ""}\n## Journal\n\n### Round 1\n\nThe members read the docs.\n\n### Round 2\n\n#### Method A\n\n| Method | Accuracy |\n| --- | --- |\n| A | 0.91 |\n\n## Conclusion\n\nMethod A.\n${extra}\n## Claims\n\n1. Method A scored 0.91 (work/c1/runs/002-bench-r2.txt:4).\n`;
const hasPandoc = spawnSync("sh", ["-c", "command -v pandoc"]).status === 0;
const hasChrome = spawnSync("sh", ["-c", "command -v google-chrome || command -v chromium || command -v chromium-browser"]).status === 0;

test("research checks: credible sources, Derived steps, metrics targets, attempt names, the Writer's fact check", () => {
  const item = (extra) => ({ sources: ["https://www.reddit.com/r/ocr/1"], ruledOut: false, how: false, derived: false, steps: false, ...extra });
  assert.match(checkCitations(item(), { research: true }), /reddit\.com is not a credible source/);
  assert.equal(notCredible("https://arxiv.org/abs/2401.1"), null);
  // Word and PDF never link to a file on this computer; web links and images stay.
  assert.equal(withoutLocalLinks("[record](work/a/report.md) [paper](https://arxiv.org/abs/1) ![g](figures/c.png)"), "record [paper](https://arxiv.org/abs/1) ![g](figures/c.png)");
  assert.equal(notCredible("https://user.medium.com/post"), "user.medium.com");
  assert.match(checkCitations(item({ sources: ["src/a.js"], derived: true }), {}), /Derived" without a "Steps:"/);
  const h = parseHandoff("### Own method\n- Source: a.md:1\n- Derived: new\n- Steps:\n  1. x\n");
  assert.equal(h.items[0].derived && h.items[0].steps, true);
  assert.deepEqual(parseMetrics("---\ntargets: F1 score >= 90; accuracy >= 95%\n---\n").targets, [{ name: "f1-score", op: ">=", value: 90 }, { name: "accuracy", op: ">=", value: 95 }]);
  assert.deepEqual(parseMetrics("---\ntargets: none\n---\n").targets, []);
  assert.equal(parseMetrics("# no block").ok, false);
  assert.match(parseMetrics("---\ntargets: fast please\n---\n").problem, /must look like/);
  const targets = parseMetrics("---\ntargets: f1-score >= 90; accuracy >= 95\n---\n").targets;
  assert.equal(attemptName({ round: 2, method: "Tesseract 5 + threshold", status: "ok", metrics: { "F1 score": 47.1, accuracy: 88 } }, targets), "f1-score-47.1_accuracy-88__r2-tesseract-5-threshold");
  assert.equal(attemptName({ round: 2, method: "X", status: "ok", metrics: { accuracy: 88 } }, targets), "f1-score-na_accuracy-88__r2-x");
  assert.equal(attemptName({ round: 3, method: "X", status: "failed" }, targets), "failed__r3-x");
  assert.equal(attemptName({ round: 3, method: "X", status: "ok" }, []), "r3-x");
  const src = "# T\n\nScored 0.91 and 12 ms.\n\n![g](figures/a.png)\n\n## Claims\n\n1. It scored 0.91 (work/c1/runs/001-a.txt:4).\n";
  assert.deepEqual(factCheck(src, src.replace("Scored", "It got"), "en"), []);
  const lost = factCheck(src, "# T\n\nScored well.\n\n## Claims\n\n1. It scored 0.91.\n", "en");
  assert.match(lost.join("\n"), /lost these numbers: 12/);
  assert.match(lost.join("\n"), /lost these citations: work\/c1\/runs\/001-a.txt:4/);
  assert.match(lost.join("\n"), /dropped these figures/);
  assert.deepEqual(factCheck(src, "", "ko"), ["ko is missing or empty"]);
  // The committee-writer's report names no file: references and the numbers in them are not required,
  // and a draft that still names one is refused.
  assert.deepEqual(factCheck(src, "# T\n\nScored 0.91 and 12 ms [1].\n\n![g](figures/a.png)\n\n1. It scored 0.91, evaluation run.\n", "ko", { citations: false }), []);
  assert.match(factCheck(src, "0.91 12 ![g](figures/a.png) `work/c1/runs/001-a.txt:4`", "ko", { citations: false }).join("\n"), /names files on this computer.*work\/c1\/runs\/001-a.txt:4/);
});

test("research mode: targets after round 1, attempts, recorded runs, saved pages, the Writer, the output folder", () => {
  const s = sandbox({ writer: "sonnet" });
  s.scenario({ urlOnly: ["c2-r1"], forgedRun: ["c2-r1"], editRun: ["c2-r2"], writerDropsNumberOnce: true });
  const out = path.join(s.root, "started-here");
  mkdirSync(out);
  const r = s.run("new", "--mode", "research", "--arbiter", "claude", "--title", "Best OCR method", "--out", out);
  assert.equal(r.ok, true, r.lines.join("\n"));
  assert.equal(r.mode, "research");
  const dir = r.dir;
  write(path.join(dir, "round-1", "document.md"), "# Question\n\nWhich OCR method is best for receipts?\n");
  const r1 = s.run("round", "--dir", dir, "--round", "1");
  assert.equal(r1.ok, true, r1.lines.join("\n"));
  assert.match(r1.next, /metrics\.md/);
  assert.match(r1.next, /offer to finish now/);
  assert.deepEqual(r1.failures, { c1: 0, c2: 2 }, "a bare URL and a typed run output both fail");
  const h2 = read(dir, "round-1", "c2", "handoff.md");
  assert.match(h2, /### Only a link[\s\S]*failed R1 \(runner\): a web page is cited without its saved copy/);
  assert.match(h2, /### A typed result[\s\S]*900-typed.txt was not recorded by the runner/);
  assert.match(h2, /### Method A scores 0.87[\s\S]*Check: verified R1/);
  assert.match(read(dir, "work", "c1", "runs", "001-bench-r1.txt"), /^\$ node -e[\s\S]*exit code 0[\s\S]*accuracy: 0.91/);

  const members = s.calls().filter((c) => c.role === "committee member");
  const claude = members.find((c) => c.family === "claude");
  assert.ok(claude.args.includes("Bash") && claude.args.includes("WebFetch") && claude.args.includes("Skill"), "research members get a shell, the web and skills");
  assert.ok(!claude.args.includes("dontAsk"));
  const codex = members.find((c) => c.family === "codex");
  assert.equal(codex.args[codex.args.indexOf("-s") + 1], "danger-full-access");
  const checkers = s.calls().filter((c) => c.role === "handoff checker");
  assert.ok(checkers.length && checkers.every((c) => c.args.includes("sandbox_workspace_write.network_access=true")), "a research checker may re-open cited pages");

  // Round 2 needs metrics.md with a targets line, and metrics.md is fixed once round 2 starts.
  write(path.join(dir, "round-2", "document.md"), "# Measure\n\nTest Method A and Method B on accuracy.\n");
  assert.match(s.run("round", "--dir", dir, "--round", "2").lines[0], /metrics\.md is missing/);
  write(path.join(dir, "metrics.md"), "# Metrics\n\n- Accuracy on 50 receipts, as a table.\n");
  assert.match(s.run("round", "--dir", dir, "--round", "2").lines[0], /targets: line/);
  write(path.join(dir, "metrics.md"), "---\ntargets: accuracy >= 90\n---\n# Metrics\n\n- Accuracy on 50 receipts, as a table.\n");
  const r2 = s.run("round", "--dir", dir, "--round", "2");
  assert.equal(r2.ok, true, r2.lines.join("\n"));
  assert.match(r2.lines.join("\n"), /Attempts this round: 2 \(C1 1, C2 1\)/);
  assert.match(r2.next, /work\/c1\/attempts/);
  assert.match(read(dir, "round-2", "c1", "evidence.md"), /Metrics from .*metrics\.md/);
  assert.match(read(dir, "round-2", "c2", "handoff.md"), /### Method A scores 0.87[\s\S]*\d{3}-bench-r2.txt changed after the runner recorded it/);

  // needs-evidence, missing sections, a written Tested environment and a missing graph are refused.
  write(path.join(dir, "verdict.md"), "---\nstatus: needs-evidence\nrounds: 2 of 5\ndecided-by: x\n---\n\n## Tested environment\n\nx\n\n## Claims\n\n1. a (metrics.md)\n");
  const bad = s.run("finish", "--dir", dir);
  assert.equal(bad.ok, false);
  assert.match(bad.lines.join("\n"), /research mode has no evidence run/);
  assert.match(bad.lines.join("\n"), /needs a "## Journal" section/);
  assert.match(bad.lines.join("\n"), /the runner adds it/);
  write(path.join(dir, "verdict.md"), researchVerdict({ figure: false }));
  assert.match(s.run("finish", "--dir", dir).lines.join("\n"), /needs its comparison graph/);
  write(path.join(dir, "verdict.md"), researchVerdict());
  assert.match(s.run("finish", "--dir", dir).lines.join("\n"), /these figures do not exist: figures\/comparison.png/);
  assert.equal(s.run("finish", "--dir", dir, "--approve").ok, false, "--approve comes after the Writer");

  write(path.join(dir, "figures", "comparison.png"), "png");
  const fin = s.run("finish", "--dir", dir);
  assert.equal(fin.ok, true, fin.lines.join("\n"));
  assert.match(fin.next, /--approve/);
  assert.match(fin.lines.join("\n"), /keep every number, citation and figure/);
  const writers = s.calls().filter((c) => c.role === "report writer");
  assert.equal(writers.length, 2, "a draft that lost a number is retried once by the runner");
  assert.ok(writers[0].args.includes("dontAsk") && writers[0].args.includes("Skill") && !writers[0].args.includes("Bash"));
  const source = read(dir, "writing", "source.md");
  assert.match(source, /^# Best OCR method\n\n> Status: converged · Target: reached · Rounds: 2 · Audit: 1 supported/);
  assert.match(source, /## Tested environment[\s\S]*### Machine[\s\S]*### Software and versions[\s\S]*- Lean 4\.15\.0 \(elan\)\n[\s\S]*### Installed system-wide during this research\n\n- Lean 4\.15\.0 \(elan\)\n\n## Audit/);
  assert.equal((source.match(/node\.js 22\.11\.0/gi) || []).length, 1, "the same tool from both seats is listed once");
  assert.match(s.run("finish", "--dir", dir).next, /--approve/, "a plain finish only repeats the next step");

  const done = s.run("finish", "--dir", dir, "--approve");
  assert.equal(done.ok, true, done.lines.join("\n"));
  const folder = path.join(out, "research-001-best-ocr-method");
  assert.equal(done.out, folder);
  assert.match(read(folder, "report.md"), /Method A is the one to use\./);
  assert.ok(!existsSync(path.join(folder, "report.ko.md")), "only the chosen language (English by default) ships");
  assert.ok(!/^---\nstatus/.test(read(folder, "report.md")), "the field block does not ship");
  if (hasPandoc) assert.ok(existsSync(path.join(folder, "report.docx")), done.lines.join("\n"));
  if (hasPandoc && hasChrome) assert.ok(existsSync(path.join(folder, "report.pdf")), done.lines.join("\n"));
  assert.ok(existsSync(path.join(folder, "figures", "comparison.png")));
  const best = path.join(folder, "work", "accuracy-91__r2-method-a");
  assert.match(read(best, "report.md"), /## Results/);
  assert.ok(existsSync(path.join(best, "code", "bench.js")) && existsSync(path.join(best, "runs", "002-bench-r2.txt")) && !existsSync(path.join(best, "attempt.md")));
  assert.ok(existsSync(path.join(folder, "work", "accuracy-87__r2-method-a", "report.md")));
  for (const f of ["round-1/document.md", "round-2/c1/evidence.md", "metrics.md", "verdict.md", "runs.jsonl", "c1/sources/docs.md", "c2/runs/001-bench-r1.txt"]) assert.ok(existsSync(path.join(folder, "work", "rounds", f)), f);
  assert.match(read(dir, "verdict.md"), /^---\n[\s\S]*done: true/);
  assert.ok(!existsSync(path.join(dir, "run.json")));

  // Changing metrics.md after round 2 started ends a judgement.
  const r3 = s.run("new", "--mode", "research", "--arbiter", "codex", "--out", out);
  const dir3 = r3.dir;
  write(path.join(dir3, "round-1", "document.md"), "# Q\n\nx\n");
  assert.equal(s.run("round", "--dir", dir3, "--round", "1").ok, true);
  write(path.join(dir3, "metrics.md"), "---\ntargets: speed >= 3\n---\n");
  write(path.join(dir3, "round-2", "document.md"), "# Measure\n");
  assert.equal(s.run("round", "--dir", dir3, "--round", "2").ok, true);
  write(path.join(dir3, "metrics.md"), "---\ntargets: accuracy >= 90\n---\n");
  write(path.join(dir3, "round-3", "document.md"), "# Measure\n\n## Position A\n\n> C1 measured Method A at accuracy 0.91\n\n## Position B\n\n> C2 measured Method A at accuracy 0.87\n");
  assert.match(s.run("round", "--dir", dir3, "--round", "3", "--improved", "yes").lines[0], /metrics.md changed after round 2 started/);
});

test("research mode has no round limit, stops after 3 rounds in a row without improvement, and ships the Arbiter's version when the Writer is stuck", () => {
  const s = sandbox({ maxRounds: 3, writer: "haiku" });
  s.scenario({ writerKeepsChanging: true, badAttempt: ["c1-r4"] });
  const r = s.run("new", "--mode", "research", "--arbiter", "claude", "--out", s.root);
  assert.match(r.lines[1], /No round limit/);
  const dir = r.dir;
  write(path.join(dir, "round-1", "document.md"), "# Q\n");
  assert.match(s.run("round", "--dir", dir, "--round", "1").next, /ask the user: suggest which metrics to target/);
  write(path.join(dir, "metrics.md"), "---\ntargets: accuracy >= 95\n---\n");
  const go = (n, ...extra) => {
    write(path.join(dir, `round-${n}`, "document.md"), "# Beat the best result\n");
    return s.run("round", "--dir", dir, "--round", String(n), ...extra);
  };
  assert.match(go(2).next, /compare their numbers with the targets/);
  assert.match(go(3).lines[0], /--improved yes or --improved no/);
  for (const [n, imp] of [[3, "yes"], [4, "yes"], [5, "no"], [6, "no"], [7, "yes"], [8, "no"], [9, "no"]]) {
    const res = go(n, "--improved", imp);
    assert.equal(res.ok, true, `round ${n} runs (past maxRounds 3)`);
    if (n === 4) assert.match(res.lines.join("\n"), /Warning: work\/c1\/attempts\/broken: attempt.json is missing/);
  }
  const stop = go(10, "--improved", "no");
  assert.equal(stop.ok, false);
  assert.match(stop.lines[0], /Rounds 7 to 9 brought no improvement/);
  assert.match(stop.next, /target: not reached/);
  write(path.join(dir, "figures", "comparison.png"), "png");
  write(path.join(dir, "verdict.md"), researchVerdict().replace("target: reached\n", ""));
  assert.match(s.run("finish", "--dir", dir).lines.join("\n"), /needs target: reached, target: not reached, or target: none/);
  write(path.join(dir, "verdict.md"), researchVerdict({ target: "not reached" }));
  const fin = s.run("finish", "--dir", dir);
  assert.equal(fin.ok, true, fin.lines.join("\n"));
  assert.match(fin.lines.join("\n"), /2 more revisions allowed/);
  assert.match(s.run("finish", "--dir", dir, "--revise").lines[0], /There is no .*feedback\.md/);
  for (let i = 0; i < 2; i += 1) {
    write(path.join(dir, "writing", "feedback.md"), "The recommendation changed from Method A to Method B.\n");
    assert.equal(s.run("finish", "--dir", dir, "--revise").ok, true);
  }
  write(path.join(dir, "writing", "feedback.md"), "Still Method B.\n");
  const shipped = s.run("finish", "--dir", dir, "--revise");
  assert.equal(shipped.ok, true, shipped.lines.join("\n"));
  assert.match(shipped.lines.join("\n"), /stuck after 3 drafts/);
  assert.equal(s.calls().filter((c) => c.role === "report writer").length, 3);
  const folder = shipped.out;
  const report = read(folder, "report.md");
  assert.match(report, /Arbiter's own version, unpolished/);
  assert.match(report, /Use Method A\./);
  assert.ok(existsSync(path.join(folder, "writing")) === false && existsSync(path.join(dir, "writing", "feedback-1.md")));
  assert.ok(existsSync(path.join(folder, "work", "failed__r3-method-a")), "a failed attempt keeps its folder");
  assert.ok(existsSync(path.join(folder, "work", "unsorted", "c1-broken")), "an attempt without attempt.json is kept as unsorted");
  assert.ok(existsSync(path.join(folder, "work", "accuracy-87__r9-method-a")));
});

test("research mode: nothing to measure, an early finish after round 1, and a stopped research", () => {
  const s = sandbox({ writer: "haiku" });
  const out = path.join(s.root, "here");
  mkdirSync(out);
  // A simple lookup: the sources settle it in round 1, so there are no targets and no graph.
  const a = s.run("new", "--mode", "research", "--arbiter", "claude", "--title", "Lookup", "--out", out).dir;
  write(path.join(a, "round-1", "document.md"), "# Q\n");
  assert.equal(s.run("round", "--dir", a, "--round", "1").ok, true);
  write(path.join(a, "verdict.md"), researchVerdict({ target: "none", figure: false }));
  assert.equal(s.run("finish", "--dir", a).ok, true);
  const early = s.run("finish", "--dir", a, "--approve");
  assert.equal(early.ok, true, early.lines.join("\n"));
  assert.ok(existsSync(path.join(early.out, "report.md")) && existsSync(path.join(early.out, "work", "rounds", "round-1")));

  // targets: none — no --improved, the research ends on agreement, and folders are named by method.
  const b = s.run("new", "--mode", "research", "--arbiter", "claude", "--title", "Survey", "--out", out).dir;
  write(path.join(b, "round-1", "document.md"), "# Q\n");
  s.run("round", "--dir", b, "--round", "1");
  write(path.join(b, "metrics.md"), "---\ntargets: none\n---\n");
  write(path.join(b, "round-2", "document.md"), "# Compare\n");
  assert.match(s.run("round", "--dir", b, "--round", "2").next, /Nothing is measured/);
  write(path.join(b, "round-3", "document.md"), "# Compare\n");
  assert.equal(s.run("round", "--dir", b, "--round", "3").ok, true, "no --improved without targets");
  assert.equal(s.run("stop", "--dir", b).ok, true);
  const writersBefore = s.calls().filter((c) => c.role === "report writer").length;
  write(path.join(b, "verdict.md"), "---\nstatus: stopped\nreason: the user stopped it\n---\n\n# Survey\n\nStopped after round 3.\n");
  const st = s.run("finish", "--dir", b);
  assert.equal(st.ok, true, st.lines.join("\n"));
  assert.equal(s.calls().filter((c) => c.role === "report writer").length, writersBefore, "a stopped research skips the Writer");
  assert.match(read(st.out, "report.md"), /> Status: stopped[\s\S]*## Tested environment/);
  assert.ok(existsSync(path.join(st.out, "work", "r2-method-a")) && existsSync(path.join(st.out, "work", "r2-method-a-2")), "same names get -2");
  assert.ok(existsSync(path.join(b, "run.json")), "run.json is kept when a research is stopped");

  // Research needs a Writer seat.
  const cfgFile = path.join(s.env.COMMITTEE_HOME, "config.json");
  writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(read(cfgFile)), writer: null }));
  const none = s.run("new", "--mode", "research", "--arbiter", "claude", "--out", out);
  assert.equal(none.ok, false);
  assert.match(none.next, /Writer card/);
});

test("exp keeps the runner's own options apart from the command, and refuses decision judgements", () => {
  const s = sandbox({ writer: "haiku" });
  const dir = start(s);
  // s.run puts --json last, which would land in the command; exp takes it before the --.
  const exp = (...a) => {
    const cut = a.indexOf("--");
    const r = spawnSync(process.execPath, [runner, "exp", ...a.slice(0, cut), "--json", ...a.slice(cut)], { env: s.env, encoding: "utf8" });
    return JSON.parse(r.stdout);
  };
  const r = exp("--dir", dir, "--seat", "c1", "--", "echo", "hi");
  assert.equal(r.ok, false);
  assert.match(r.lines[0], /research judgements only/);
  const res = s.run("new", "--mode", "research", "--arbiter", "claude", "--out", s.root);
  const e = exp("--dir", res.dir, "--seat", "c2", "--name", "Echo Test", "--", "echo", "--json", "--seat", "c9");
  assert.equal(e.ok, true, e.lines.join("\n"));
  assert.equal(e.file, "work/c2/runs/001-echo-test.txt");
  assert.match(read(res.dir, e.file), /^\$ echo --json --seat c9\n[\s\S]*----- output -----\n--json --seat c9\n$/);
  const ledger = read(res.dir, "runs.jsonl").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].file, e.file);
  assert.equal(s.run("new", "--arbiter", "claude").ok, false, "a decision still needs --repo");
});
