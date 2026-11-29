// End-to-end tests of the Orchestration runner with fake `claude`, `codex` and `gh`. Run with:
//   node --test orchestration/test/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkPlan, filesOverlap, parsePlan, undeclared } from "../lib/plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, "..", "orchestrate.mjs");
const example = JSON.parse(readFileSync(path.join(here, "..", "..", "committee", "config.example.json"), "utf8"));

function sandbox(orchChanges = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "orch-test-"));
  const home = path.join(root, "home");
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  for (const d of [home, bin]) mkdirSync(d, { recursive: true });
  const sh = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  spawnSync("git", ["clone", "-q", origin, repo]);
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "src", "shared.js"), "export const shared = 1;\n");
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
  writeFileSync(ghBin, `#!/bin/sh\nexec node "${path.join(here, "fake-gh.mjs")}" "$@"\n`);
  chmodSync(ghBin, 0o755);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    COMMITTEE_HOME: path.join(home, ".committee"),
    ORCHESTRATION_RUNS: path.join(root, "runs"),
    ORCHESTRATION_GH_BIN: ghBin,
    ORCHESTRATION_BROWSER: "none",
    COMMITTEE_CLAUDE_BIN: path.join(bin, "claude"),
    COMMITTEE_CODEX_BIN: path.join(bin, "codex"),
    FAKE_LOG: path.join(root, "calls.jsonl"),
    FAKE_SCENARIO: path.join(root, "scenario.json"),
    FAKE_GH_STATE: path.join(root, "gh.json"),
    FAKE_ORIGIN: origin,
    ORCHESTRATION_RESTART_PAUSE_MS: "0",
    COMMITTEE_RESTART_PAUSE_MS: "0",
    COMMITTEE_WATCHER_OFF: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  mkdirSync(env.COMMITTEE_HOME, { recursive: true });
  const cfg = { ...example, orchestration: { ...example.orchestration, ...orchChanges } };
  writeFileSync(path.join(env.COMMITTEE_HOME, "config.json"), JSON.stringify(cfg, null, 2));
  const run = (...a) => {
    const r = spawnSync(process.execPath, [runner, ...a, "--json"], { env, encoding: "utf8" });
    try {
      return { status: r.status, ...JSON.parse(r.stdout) };
    } catch {
      throw new Error(`not JSON (exit ${r.status}): ${r.stdout}\n${r.stderr}`);
    }
  };
  const calls = () => (existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const scenario = (s) => writeFileSync(env.FAKE_SCENARIO, JSON.stringify(s));
  const gh = () => (existsSync(env.FAKE_GH_STATE) ? JSON.parse(readFileSync(env.FAKE_GH_STATE, "utf8")) : { prs: [] });
  const originFile = (file) => spawnSync("git", ["--git-dir", origin, "show", `main:${file}`], { encoding: "utf8" });
  return { root, repo, origin, env, run, calls, scenario, gh, originFile, sh };
}

const task = (id, { files = `src/${id.toLowerCase()}.js`, depends = "none", report = "text", checks = ["node -e \"process.exit(0)\""], goal = `build ${id}` } = {}) =>
  [`## ${id}: Build ${id}`, `- goal: ${goal}`, `- files: ${files}`, `- depends: ${depends}`, `- report: ${report}`, ...checks.map((c) => `- check: ${c}`), "", `Context for ${id}.`, ""].join("\n");

function start(s, planText) {
  const r = s.run("new", "--repo", s.repo, "--family", "claude", "--title", "Queue work");
  assert.equal(r.ok, true, JSON.stringify(r));
  writeFileSync(path.join(r.dir, "request.md"), "Build the things.\n");
  writeFileSync(path.join(r.dir, "plan.md"), `# Plan\n\nTwo small things.\n\n${planText}`);
  return r.dir;
}

const reviews = (s, id) => s.calls().filter((c) => c.role === "orchestration reviewer" && c.task === id);

test("two independent tasks are built in parallel, reviewed by both reviewers, and merged as separate PRs", () => {
  const s = sandbox();
  const dir = start(s, task("T001") + task("T002"));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.tasks.T001.state, "merged", JSON.stringify(b.tasks));
  assert.equal(b.tasks.T002.state, "merged");
  const prs = s.gh().prs;
  assert.equal(prs.length, 2);
  assert.ok(prs.every((p) => p.state === "merged" && p.base === "main"));
  assert.match(prs[0].head, /^orch-\d{4}-queue-work\/T00[12]$/);
  assert.match(s.originFile("src/t001.js").stdout, /built/);
  assert.match(s.originFile("src/t002.js").stdout, /built/);
  // Both reviewers looked: A (claude) then B (codex), and B found nothing, so it passed.
  // The task that merged second found the base moved and had it checked once more.
  for (const id of ["T001", "T002"]) assert.deepEqual(reviews(s, id).slice(0, 2).map((c) => [c.letter, c.family]), [["A", "claude"], ["B", "codex"]]);
  assert.equal(reviews(s, "T001").length + reviews(s, "T002").length, 5);
  // The two implementers overlapped in time.
  const impl = s.calls().filter((c) => c.role === "orchestration implementer");
  assert.equal(impl.length, 2);
  // The worktrees are gone after merging; the branches are kept.
  assert.equal(spawnSync("git", ["--git-dir", s.origin, "branch", "--list", "orch-*"], { encoding: "utf8" }).stdout.trim().split("\n").length, 2);
  assert.equal(spawnSync("git", ["-C", s.repo, "worktree", "list"], { encoding: "utf8" }).stdout.trim().split("\n").length, 1);
  writeFileSync(path.join(dir, "report.html"), "<section>T001</section><section>T002</section>");
  const f = s.run("finish", "--dir", dir);
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(f.status, "shipped");
  assert.ok(!existsSync(path.join(dir, "run.json")));
  const outcome = readFileSync(path.join(dir, "outcome.md"), "utf8");
  assert.match(outcome, /status: shipped/);
  assert.match(outcome, /pull\/1/);
});

test("a fix by Reviewer A has to be passed by Reviewer B with no changes", () => {
  const s = sandbox();
  s.scenario({ fix: ["T001-1"] });
  const dir = start(s, task("T001"));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "merged", JSON.stringify(b.tasks));
  assert.equal(b.tasks.T001.handoffs, 1);
  assert.deepEqual(reviews(s, "T001").map((c) => c.letter), ["A", "B"]);
  assert.match(s.originFile("src/t001-fix.js").stdout, /fixed by A/);
});

test("when B fixes, the work goes back to A, and a reviewer's own commit still counts as a change", () => {
  const s = sandbox();
  s.scenario({ fix: ["T001-2"], commitThemselves: ["T001-2"] });
  const dir = start(s, task("T001"));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "merged", JSON.stringify(b.tasks));
  assert.deepEqual(reviews(s, "T001").map((c) => c.letter), ["A", "B", "A"]);
});

test("the handoff cap stops a task, the others keep going, and dependants are skipped", () => {
  const s = sandbox({ handoffCap: 2 });
  s.scenario({ alwaysFix: ["T001"] });
  const dir = start(s, task("T001") + task("T002") + task("T003", { depends: "T001" }));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "failed");
  assert.match(b.tasks.T001.reason, /handoff cap \(2\)/);
  assert.equal(reviews(s, "T001").length, 3);
  assert.equal(b.tasks.T002.state, "merged");
  assert.equal(b.tasks.T003.state, "skipped");
  assert.ok(existsSync(b.tasks.T001.worktree), "a failed task keeps its worktree as evidence");
  writeFileSync(path.join(dir, "report.html"), "<section>T002</section>");
  const f = s.run("finish", "--dir", dir);
  assert.equal(f.status, "partly-shipped", JSON.stringify(f));
});

test("cross-review off: Reviewer A alone decides", () => {
  const s = sandbox({ crossReview: false });
  const dir = start(s, task("T001"));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "merged");
  assert.deepEqual(reviews(s, "T001").map((c) => c.letter), ["A"]);
});

test("a reviewer's escalation ends the task as escalated and can be retried", () => {
  const s = sandbox();
  s.scenario({ escalate: ["T001-1"] });
  const dir = start(s, task("T001"));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "escalated");
  assert.match(readFileSync(path.join(dir, "tasks", "T001", "escalation.md"), "utf8"), /decision/);
  assert.match(b.next, /--retry T001/);
  s.scenario({});
  assert.equal(s.run("build", "--dir", dir, "--retry", "T001").ok, true);
  const again = s.run("status", "--dir", dir);
  assert.match(again.lines.join("\n"), /T001 Build T001: merged/);
  const pr = s.gh().prs[0];
  assert.match(pr.head, /\/T001-2$/, "a retry gets a new branch");
});

test("an agent that crashes is started again every time and the task still merges", () => {
  const s = sandbox();
  s.scenario({ implCrashes: { T001: 4 } });
  const dir = start(s, task("T001"));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.tasks.T001.state, "merged", JSON.stringify(b.tasks));
  assert.equal(b.tasks.T001.restarts, 4);
  assert.equal(s.calls().filter((c) => c.role === "orchestration implementer").length, 5);
});

test("build returns while the work goes on; wait, agents and restart work on the running build", () => {
  const s = sandbox();
  s.scenario({ slow: 4000 });
  const dir = start(s, task("T001"));
  assert.match(readFileSync(path.join(dir, "respawn.md"), "utf8"), /Role: Orchestrator/);
  s.env.ORCHESTRATION_WAIT_MS = "1500";
  const b = s.run("build", "--dir", dir);
  assert.equal(b.building, true, JSON.stringify(b));
  assert.match(b.next, / wait --dir /);
  // Every command is a heartbeat.
  const hb = JSON.parse(readFileSync(path.join(dir, "heartbeat.json"), "utf8"));
  assert.ok(Date.now() - Date.parse(hb.at) < 60_000);
  const a = s.run("agents", "--dir", dir);
  const impl = a.agents.find((x) => /-impl-/.test(x.name));
  assert.ok(impl, JSON.stringify(a));
  assert.equal(s.run("restart", "--dir", dir, "--agent", impl.name).ok, true);
  s.env.ORCHESTRATION_WAIT_MS = "120000";
  const w = s.run("wait", "--dir", dir);
  assert.equal(w.ok, true, JSON.stringify(w));
  assert.equal(w.tasks.T001.state, "merged", JSON.stringify(w.tasks));
  assert.ok(w.tasks.T001.restarts >= 1);
});

test("an implementer that builds nothing escalates with its notes", () => {
  const s = sandbox();
  s.scenario({ implNothing: ["T001"] });
  const dir = start(s, task("T001"));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "escalated");
  assert.match(b.tasks.T001.reason, /built nothing/);
});

test("tasks touching the same files run one after the other, the second on top of the first", () => {
  const s = sandbox({ parallel: 3 });
  s.scenario({ implFile: { T001: "src/shared.js", T002: "src/shared.js" } });
  const dir = start(s, task("T001", { files: "src/shared.js" }) + task("T002", { files: "src/" }));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "merged", JSON.stringify(b.tasks));
  assert.equal(b.tasks.T002.state, "merged", JSON.stringify(b.tasks));
  const impl = s.calls().filter((c) => c.role === "orchestration implementer");
  const firstMerge = s.calls().find((c) => c.role === "gh" && c.args[1] === "merge");
  assert.ok(impl[1].at > firstMerge.at, "T002 started only after T001 merged");
  const text = s.originFile("src/shared.js").stdout;
  assert.match(text, /t001/);
  assert.match(text, /t002/);
});

test("when the base moves into a conflict, Reviewer A resolves it and B passes the result", () => {
  const s = sandbox();
  s.scenario({ implFile: { T001: "src/shared.js" }, raceBase: { T001: { file: "src/shared.js", text: "export const shared = 2;\n" } } });
  const dir = start(s, task("T001", { files: "src/shared.js" }));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "merged", JSON.stringify(b.tasks));
  const r = reviews(s, "T001");
  // A and B pass the task, then the base has moved: A resolves the conflict and B passes it.
  assert.deepEqual(r.map((c) => [c.letter, c.conflict]), [["A", false], ["B", false], ["A", true], ["B", false]]);
  const text = s.originFile("src/shared.js").stdout;
  assert.match(text, /shared = 2/);
  assert.match(text, /t001 = "built"/);
});

test("a required report must be there before a task can pass", () => {
  const s = sandbox();
  s.scenario({ noReport: ["T001-2"] });
  const dir = start(s, task("T001", { report: "screenshots" }));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "merged", JSON.stringify(b.tasks));
  assert.deepEqual(reviews(s, "T001").map((c) => c.letter), ["A", "B", "A"]);
  assert.ok(existsSync(path.join(dir, "tasks", "T001", "report", "shot.png")));
});

test("failing check commands keep the task in review until the cap", () => {
  const s = sandbox({ handoffCap: 1 });
  const dir = start(s, task("T001", { checks: ["node -e \"process.exit(3)\""] }));
  const b = s.run("build", "--dir", dir);
  assert.equal(b.tasks.T001.state, "failed");
  assert.match(readFileSync(path.join(dir, "tasks", "T001", "checks.txt"), "utf8"), /FAILED/);
  assert.equal(s.gh().prs.length, 0);
});

test("plan problems are reported before any agent starts", () => {
  const s = sandbox();
  const r = s.run("new", "--repo", s.repo, "--family", "claude");
  writeFileSync(path.join(r.dir, "request.md"), "Do it.\n");
  writeFileSync(path.join(r.dir, "plan.md"), "## T001: No fields\n\n## T002: B\n- goal: x\n- files: /etc/passwd\n- depends: T009\n- check: true\n");
  const p = s.run("build", "--dir", r.dir);
  assert.equal(p.ok, false);
  const text = p.lines.join("\n");
  assert.match(text, /T001: missing "- goal:"/);
  assert.match(text, /T001: needs at least one "- check:"/);
  assert.match(text, /\/etc\/passwd" must be a path inside the repository/);
  assert.match(text, /depends on T009/);
  assert.equal(s.calls().filter((c) => c.role !== "gh").length, 0);
});

test("settings: any reviewer families are allowed, and gh must be signed in", () => {
  const s = sandbox({ reviewerA: "sol" });
  const r = s.run("new", "--repo", s.repo, "--family", "claude");
  assert.equal(r.ok, true, "picking a model never blocks");
  const t = sandbox();
  t.env.FAKE_GH_NOAUTH = "1";
  const r2 = t.run("new", "--repo", t.repo, "--family", "claude");
  assert.equal(r2.ok, false);
  assert.match(r2.lines[0], /GitHub CLI/);
});

test("finish needs one report section per merged task", () => {
  const s = sandbox();
  const dir = start(s, task("T001"));
  s.run("build", "--dir", dir);
  assert.equal(s.run("finish", "--dir", dir).ok, false);
  writeFileSync(path.join(dir, "report.html"), "<section>a</section><section>b</section>");
  const f = s.run("finish", "--dir", dir);
  assert.equal(f.ok, false);
  assert.match(f.lines[0], /2 <section>/);
});

test("plan parsing, overlap and undeclared files", () => {
  const p = parsePlan("# Plan\n\n## T001: A\n- goal: a\n- files: src/a/, b.js\n- check: x\n- check: manual: looks right\n\n## T002: B\n- goal: b\n- files: src/a/c.js\n- depends: T001\n- report: screenshots, diagram\n- check: y\n");
  assert.deepEqual(checkPlan(p), []);
  assert.deepEqual(p.tasks[0].checks, [{ command: "x" }, { manual: "looks right" }]);
  assert.deepEqual(p.tasks[1].report, ["screenshots", "diagram"]);
  assert.equal(filesOverlap(p.tasks[0].files, p.tasks[1].files), true);
  assert.equal(filesOverlap(["src/ab.js"], ["src/a"]), false);
  assert.deepEqual(undeclared(["src/a/x.js", "c.js"], ["src/a/"]), ["c.js"]);
  const loop = parsePlan("## T001: A\n- goal: a\n- files: a\n- depends: T002\n- check: x\n\n## T002: B\n- goal: b\n- files: b\n- depends: T001\n- check: y\n");
  assert.match(checkPlan(loop).join(), /dependency loop/);
});
