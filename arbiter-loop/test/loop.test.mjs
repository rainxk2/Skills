// End-to-end tests of the Loop runner with fake `claude`, `codex` and `gh`. Run with:
//   node --test arbiter-loop/test/loop.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const loopRunner = path.join(here, "..", "loop.mjs");
const committee = path.join(here, "..", "..", "committee", "committee.mjs");
const example = JSON.parse(readFileSync(path.join(here, "..", "..", "committee", "config.example.json"), "utf8"));

function sandbox(loopChanges = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "loop-test-"));
  const home = path.join(root, "home");
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  for (const d of [home, bin]) mkdirSync(d, { recursive: true });
  const sh = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  spawnSync("git", ["clone", "-q", origin, repo]);
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "src", "queue.js"), "const queue = [];\nexport const push = (m) => queue.push(m);\nexport const pop = () => queue.shift();\n");
  writeFileSync(path.join(repo, "src", "worker.js"), "import { pop } from './queue.js';\nwhile (pop()) {}\n");
  sh(repo, "checkout", "-q", "-b", "main");
  sh(repo, "add", ".");
  sh(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  sh(repo, "push", "-q", "origin", "main");
  for (const fam of ["claude", "codex"]) {
    const file = path.join(bin, fam);
    writeFileSync(file, `#!/bin/sh\nexec node "${path.join(here, "fake-agent.mjs")}" ${fam} "$@"\n`);
    chmodSync(file, 0o755);
  }
  const ghBin = path.join(bin, "gh");
  writeFileSync(ghBin, `#!/bin/sh\nexec node "${path.join(here, "..", "..", "orchestration", "test", "fake-gh.mjs")}" "$@"\n`);
  chmodSync(ghBin, 0o755);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    COMMITTEE_HOME: path.join(home, ".committee"),
    COMMITTEE_JUDGEMENTS: path.join(root, "judgements"),
    ORCHESTRATION_RUNS: path.join(root, "runs"),
    ARBITER_LOOPS: path.join(root, "loops"),
    ORCHESTRATION_GH_BIN: ghBin,
    COMMITTEE_CLAUDE_BIN: path.join(bin, "claude"),
    COMMITTEE_CODEX_BIN: path.join(bin, "codex"),
    FAKE_LOG: path.join(root, "calls.jsonl"),
    FAKE_SCENARIO: path.join(root, "scenario.json"),
    FAKE_GH_STATE: path.join(root, "gh.json"),
    FAKE_ORIGIN: origin,
    FAKE_REPO: repo,
    OPENAI_API_KEY: "sk-test",
  };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  mkdirSync(env.COMMITTEE_HOME, { recursive: true });
  writeFileSync(path.join(env.COMMITTEE_HOME, "config.json"), JSON.stringify({ ...example, loop: { ...example.loop, ...loopChanges } }, null, 2));
  const call = (script) => (...a) => {
    const r = spawnSync(process.execPath, [script, ...a, "--json"], { env, encoding: "utf8" });
    try {
      return { status: r.status, ...JSON.parse(r.stdout) };
    } catch {
      throw new Error(`not JSON (exit ${r.status}): ${r.stdout}\n${r.stderr}`);
    }
  };
  const calls = () => (existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const scenario = (s) => writeFileSync(env.FAKE_SCENARIO, JSON.stringify(s));
  return { root, repo, env, loop: call(loopRunner), committee: call(committee), calls, scenario };
}

const read = (...p) => readFileSync(path.join(...p), "utf8");
const write = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const doc1 = "# Problem\n\nShould the queue stay in memory?\n\n## Evidence\n\n- src/queue.js\n- src/worker.js\n";
const conditional = "---\nstatus: conditional\nrounds: 1 of 5\ndecided-by: agreement on the queue; the retry limit depends on the user.\n---\n\nKeep the queue in memory.\n\n## Plan\n\n1. agreed: Keep the queue in memory (claims 1)\n2. agreed: Add a size cap (claims 2)\n3. waiting: Choose the retry limit (claims 3)\n\n## Claims\n\n1. Only the worker reads the queue (src/worker.js:1-2).\n2. The queue always keeps every message (src/queue.js:1-3).\n3. Retries are not configured (src/worker.js:1-2).\n";
const converged = "---\nstatus: converged\nrounds: 1 of 5\ndecided-by: agreement. Both agree.\n---\n\nUse one global cap.\n\n## Plan\n\n1. agreed: Make the cap global (claims 1)\n\n## Claims\n\n1. Only the worker reads the queue (src/worker.js:1-2).\n";

// Round 1, then the verdict and finish, as the Arbiter would.
function judge(s, dir, verdict) {
  write(path.join(dir, "round-1", "document.md"), doc1);
  const r = s.committee("round", "--dir", dir, "--round", "1");
  assert.equal(r.ok, true, r.lines.join("\n"));
  write(path.join(dir, "verdict.md"), verdict);
  let fin = s.committee("finish", "--dir", dir);
  assert.equal(fin.ok, true, fin.lines.join("\n"));
  if (fin.repair) fin = s.committee("finish", "--dir", dir);
  assert.equal(fin.ok, true, fin.lines.join("\n"));
}

// The Arbiter leading the run, as `next` tells it to: optionally a question, then outcome.md.
function lead(s, n, { ask = false } = {}) {
  assert.equal(n.ok, true, n.lines.join("\n"));
  assert.match(n.next, /lead this Orchestration run yourself/);
  const question = /write it to (.*question\.md):/.exec(n.next)[1];
  if (ask) write(question, "Should the cap be per queue or global?\n\nThe worker reads one queue (src/worker.js).\n");
  write(path.join(n.run, "outcome.md"), "# Orchestration run\n\nstatus: shipped\n\n- T001 Build it: merged (https://github.com/test/repo/pull/1)\n");
  return read(n.run, "request.md");
}

test("a Loop: agreed items are built, held and waiting ones go to the user, a question opens one more judgement", () => {
  const s = sandbox();
  const made = s.loop("new", "--repo", s.repo, "--arbiter", "claude", "--title", "queue");
  assert.equal(made.ok, true, made.lines.join("\n"));
  assert.match(made.next, /round-1/);
  assert.match(made.next, /loop\.mjs" next/);
  const loopDir = made.dir;
  assert.match(read(made.judgement, "run.json"), /"loop":/);
  assert.equal(s.loop("next", "--dir", loopDir).ok, false, "the judgement has not finished yet");

  judge(s, made.judgement, conditional);
  const members = s.calls().filter((c) => c.role === "committee member");
  assert.ok(members.length >= 2);

  const h1 = s.loop("next", "--dir", loopDir);
  assert.equal(s.calls().filter((c) => c.role === "orchestration lead").length, 0, "no agent is started to lead");
  const early = s.loop("next", "--dir", loopDir);
  assert.equal(early.ok, false, "the run has not finished yet");
  assert.match(early.next, /lead this Orchestration run yourself/);
  const request = lead(s, h1, { ask: true });
  assert.match(request, /^1\. Keep the queue in memory$/m);
  assert.doesNotMatch(request, /size cap/, "an item the audit held is not built");
  assert.match(request, /Do not build plan item 2, 3/);
  const n1 = s.loop("next", "--dir", loopDir);
  assert.equal(n1.ok, true, n1.lines.join("\n"));
  const waiting = read(loopDir, "waiting.md");
  assert.match(waiting, /Item 3: Choose the retry limit/);
  assert.match(waiting, /Item 2: Add a size cap Held by the audit: claim 2 not supported/);
  assert.match(n1.next, /ask the user nothing/);
  assert.match(n1.lines.join("\n"), /Judgement 2 of 3/);

  judge(s, n1.judgement, converged);
  lead(s, s.loop("next", "--dir", loopDir));
  const n2 = s.loop("next", "--dir", loopDir);
  assert.equal(n2.ok, true, n2.lines.join("\n"));
  assert.match(n2.ended, /finished \(shipped\) with no question/);
  const state = JSON.parse(read(loopDir, "loop.json"));
  assert.equal(state.steps.length, 2);
  assert.deepEqual(state.steps[0].build, [1]);
  assert.deepEqual(state.steps[0].waiting, [2, 3]);
  assert.equal(state.steps[1].outcome, "shipped");
  assert.match(s.loop("next", "--dir", loopDir).lines[0], /already ended/);
});

test("the judgement cap: a question past it goes to the user", () => {
  const s = sandbox({ maxJudgements: 1 });
  const made = s.loop("new", "--repo", s.repo, "--arbiter", "claude", "--title", "queue");
  judge(s, made.judgement, converged);
  lead(s, s.loop("next", "--dir", made.dir), { ask: true });
  const n = s.loop("next", "--dir", made.dir);
  assert.match(n.ended, /had used its 1 judgements/);
  assert.match(read(made.dir, "waiting.md"), /Should the cap be per queue or global\?/);
});

test("nothing to build or a failed judgement ends the Loop, and stop ends it mid-run", () => {
  const s = sandbox();
  const a = s.loop("new", "--repo", s.repo, "--arbiter", "codex", "--title", "a");
  judge(s, a.judgement, "---\nstatus: converged\nrounds: 1 of 5\ndecided-by: agreement. Nothing to change.\n---\n\n## Plan\n\nNothing to build.\n\n## Claims\n\n1. Only the worker reads the queue (src/worker.js:1-2).\n");
  assert.match(s.loop("next", "--dir", a.dir).ended, /left nothing to build/);
  assert.equal(s.calls().filter((c) => c.role === "orchestration lead").length, 0);

  const b = s.loop("new", "--repo", s.repo, "--arbiter", "claude", "--title", "b");
  write(path.join(b.judgement, "verdict.md"), "---\nstatus: failed-procedural\nreason: the members never finished\n---\n");
  assert.equal(s.committee("finish", "--dir", b.judgement).ok, true);
  assert.match(s.loop("next", "--dir", b.dir).ended, /ended failed-procedural: the members never finished/);

  const c = s.loop("new", "--repo", s.repo, "--arbiter", "claude", "--title", "c");
  judge(s, c.judgement, converged);
  assert.equal(s.loop("next", "--dir", c.dir).ok, true);
  assert.equal(s.loop("stop", "--dir", c.dir).ok, true);
  assert.match(s.loop("next", "--dir", c.dir).ended, /it was stopped/);
});

test("research mode cannot join a Loop, and an old loop.lead key is ignored", () => {
  const s = sandbox({ lead: "nobody" });
  const r = s.loop("new", "--repo", s.repo, "--arbiter", "codex", "--title", "x");
  assert.equal(r.ok, true, r.lines.join("\n"));
  const research = s.committee("new", "--mode", "research", "--arbiter", "claude", "--loop", s.root);
  assert.equal(research.ok, false);
});
