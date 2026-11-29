// The Committee's "needs code" step: build what a test needs, through the same Implementer and
// review rounds as any task, on its own branch. Nothing is pushed, no PR is opened, nothing merges.
// The Committee's runner then runs the command from the kept worktree and interprets the output.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadOrchestration } from "./config.mjs";
import { git } from "./git.mjs";
import { runTask, taskDir } from "./task.mjs";

// Returns { state: "built", branch, worktree, command } or { state: "failed", reason }.
export async function buildForTest({ repo, workDir, judgement, testPath, env = process.env, stopped = () => false }) {
  const loaded = loadOrchestration(env);
  if (!loaded.ok) return { state: "failed", reason: `the orchestration settings have problems: ${loaded.errors.join("; ")}` };
  mkdirSync(workDir, { recursive: true });
  writeFileSync(path.join(workDir, "request.md"), readFileSync(testPath, "utf8"));
  const id = "T001";
  const commandPath = path.join(taskDir(workDir, id), "command.txt");
  const task = {
    id,
    title: "Build what the Committee's test needs",
    goal: "Write the code the test in request.md needs, so it can be run with one shell command. Do not change how the product behaves beyond what the test needs.",
    files: ["."],
    depends: [],
    report: [],
    checks: [{ manual: `${commandPath} holds one line: the shell command, run from the worktree root, that runs the test and prints what it measures` }],
    context: `The test exists to settle a disagreement, so it must measure honestly: never make it pass or fail on purpose. Write the command to ${commandPath} (one line, nothing else).`,
  };
  const run = { run: judgement, repo, base: null, prefix: null, tasks: { [id]: { state: "running", attempt: 1 } } };
  const head = git(repo, ["rev-parse", "HEAD"]);
  if (!head.ok) return { state: "failed", reason: `${repo} has no commit to build from` };
  const ctx = {
    dir: workDir,
    run,
    plan: { intro: "", tasks: [task] },
    orch: loaded.orch,
    cfg: loaded.config,
    env,
    save: () => {},
    stopped,
    unfinished: () => [],
    startFrom: head.out,
    branchName: `committee-j${String(judgement).padStart(3, "0")}-test-${randomBytes(3).toString("hex")}`,
    noMerge: true,
  };
  const state = await runTask(ctx, task);
  const st = run.tasks[id];
  if (state !== "built") return { state: "failed", reason: `the test build ${state}: ${st.reason || "no reason given"}`, branch: st.branch || null };
  const command = existsSync(commandPath) ? readFileSync(commandPath, "utf8").split(/\r?\n/).map((l) => l.trim()).find(Boolean) : null;
  if (!command) return { state: "failed", reason: "the test build passed review but left no command", branch: st.branch };
  return { state: "built", branch: st.branch, worktree: st.worktree, command };
}
