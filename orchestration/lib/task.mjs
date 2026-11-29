// One task from branch to merged PR, and the scheduler that runs tasks side by side.
//
// Per task: a fresh worktree on its own branch, the Implementer, the runner's own run of the checks,
// then review rounds. Reviewer A fixes until it finds nothing; Reviewer B must then find nothing to
// change. The models are the user's choice (another family tends to catch more, but nothing requires it). A round "changed nothing" when
// HEAD did not move and the worktree is clean: the runner reads that from git. Each move from one
// reviewer to the other is a handoff, and the operator caps them. A task that passes is written up by
// the Merger, opened as a PR against the base branch and merged, one merge at a time.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { registerAgent, runAgent, takeRestartMark, unregisterAgent } from "../../committee/lib/launch.mjs";
import { changedFiles, commitAll, diffStat, dirty, gh, git, head, localHasBranch, merging, remoteHasBranch, runCheck } from "./git.mjs";
import { filesOverlap, undeclared } from "./plan.mjs";
import { implementerPrompt, mergerPrompt, reviewerPrompt } from "./prompts.mjs";

// An agent that stops without leaving a result (a crash, or the Orchestrator killing one it judged hung) is
// started again, every time. A crash never fails or stops a task. The pause keeps a model that
// cannot start at all from being relaunched in a tight loop; `stop` still ends the run.
const RESTART_PAUSE_MS = Number(process.env.ORCHESTRATION_RESTART_PAUSE_MS ?? 30_000);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const VIDEO = /\.(webm|mp4|mov)$/i;

const readIf = (f) => (existsSync(f) ? readFileSync(f, "utf8").replace(/^﻿/, "") : null);
const nonEmpty = (f) => Boolean((readIf(f) || "").trim());

export const taskDir = (dir, id) => path.join(dir, "tasks", id);
export const reportDir = (dir, id) => path.join(taskDir(dir, id), "report");

// A tiny lock so merges happen one at a time: each merge checks the base has not moved under it.
let chain = Promise.resolve();
function withMergeLock(fn) {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

function writeBrief(ctx, task) {
  const { dir, plan } = ctx;
  const lines = [
    `# ${task.id}: ${task.title}`,
    "",
    `What the user asked for, in full: ${path.join(dir, "request.md")}`,
    plan.intro ? `\n## The plan's overview\n\n${plan.intro.replace(/^# .*\n?/, "").trim()}` : "",
    "",
    "## This task",
    "",
    `Goal: ${task.goal}`,
    "",
    `Files it touches: ${task.files.join(", ")}`,
    "",
    "Checks (all must pass):",
    ...task.checks.map((c) => (c.command ? `- run: ${c.command}` : `- manual: ${c.manual}`)),
    "",
    task.context ? `## Context\n\n${task.context}` : "",
  ];
  const file = path.join(taskDir(dir, task.id), "brief.md");
  writeFileSync(file, lines.filter((l) => l !== null).join("\n").replace(/\n{3,}/g, "\n\n") + "\n");
  return file;
}

async function runChecks(ctx, task, wt) {
  const lines = [];
  let failed = 0;
  const commands = task.checks.filter((x) => x.command);
  for (const [i, c] of commands.entries()) {
    // Each check is in the registry while it runs, so the Orchestrator can restart one that hangs.
    const name = `orch${ctx.run.run}-${task.id}-check${i + 1}`;
    let r;
    do {
      r = await runCheck(c.command, wt, {
        logFile: path.join(taskDir(ctx.dir, task.id), `${name}.log`),
        onStart: (pid) => registerAgent(ctx.registry, { name, title: `Orchestration ${task.id} check: ${c.command}`, model: "check command", pid, log: path.join(taskDir(ctx.dir, task.id), `${name}.log`) }),
      });
      unregisterAgent(ctx.registry, name);
    } while (takeRestartMark(ctx.registry, name) && !ctx.stopped());
    if (r.code !== 0) failed += 1;
    lines.push(`$ ${c.command}`, `(exit ${r.code ?? r.signal}, ${r.seconds} s)`, r.out.trimEnd(), "");
  }
  const manual = task.checks.filter((x) => x.manual);
  if (manual.length) lines.push("Manual checks (for the reviewers):", ...manual.map((c) => `- ${c.manual}`), "");
  const text = `Commit ${head(wt)}\n${failed ? `${failed} check command(s) FAILED.` : "Every check command passed."}\n\n${lines.join("\n")}`;
  writeFileSync(path.join(taskDir(ctx.dir, task.id), "checks.txt"), text);
  return { failed };
}

function missingReport(dir, kinds) {
  const rd = path.join(dir, "report");
  if (!nonEmpty(path.join(rd, "report.md"))) return ["report.md"];
  const files = readdirSync(rd, { recursive: true }).map(String);
  const need = [];
  if (kinds.includes("screenshots") && !files.some((f) => IMAGE.test(f))) need.push("screenshots");
  if (kinds.includes("diagram") && !files.some((f) => /\.excalidraw$/i.test(f))) need.push("pipeline.excalidraw");
  if (kinds.includes("video") && !files.some((f) => VIDEO.test(f))) need.push("a video");
  return need;
}

async function agent(ctx, spec, opts) {
  const { run, orch, cfg } = ctx;
  return runAgent(spec, {
    launcher: cfg.launcher,
    label: `orch-${String(run.run).padStart(3, "0")}`,
    profile: "tester",
    permission: "full",
    // No time limit: the Orchestrator watches for a hung agent and restarts it.
    timeoutMs: null,
    ...opts,
  });
}

function uniqueBranch(repo, wanted) {
  let name = wanted;
  for (let i = 2; localHasBranch(repo, name) || remoteHasBranch(repo, name); i += 1) name = `${wanted}-${i}`;
  return name;
}

// Returns the state the task ended in. `st` is the task's entry in run.json; the caller saves it.
export async function runTask(ctx, task) {
  const { dir, run, orch, save } = ctx;
  const st = run.tasks[task.id];
  const td = taskDir(dir, task.id);
  rmSync(td, { recursive: true, force: true });
  mkdirSync(td, { recursive: true });
  const end = (state, reason) => {
    st.state = state;
    if (reason) st.reason = reason;
    st.ended = new Date().toISOString();
    save();
    return state;
  };
  const stopped = () => ctx.stopped();

  // 1. Branch and worktree from the newest base (or, for a Committee test build, from a given commit).
  let base = ctx.startFrom;
  if (!base) {
    const fetched = git(run.repo, ["fetch", "origin", run.base]);
    if (!fetched.ok) return end("failed", `could not fetch ${run.base} from origin: ${fetched.err.slice(0, 300)}`);
    base = git(run.repo, ["rev-parse", `origin/${run.base}`]).out;
  }
  st.branch = uniqueBranch(run.repo, ctx.branchName || `${run.prefix}/${task.id}${st.attempt > 1 ? `-${st.attempt}` : ""}`);
  st.worktree = path.join(dir, "worktrees", `${task.id}${st.attempt > 1 ? `-${st.attempt}` : ""}`);
  rmSync(st.worktree, { recursive: true, force: true });
  git(run.repo, ["worktree", "prune"]);
  const added = git(run.repo, ["worktree", "add", "-b", st.branch, st.worktree, base]);
  if (!added.ok) return end("failed", `could not create the worktree: ${added.err.slice(0, 300)}`);
  st.startBase = base;
  save();
  const wt = st.worktree;
  const briefPath = writeBrief(ctx, task);

  // 2. Implementer.
  const notesPath = path.join(td, "implementer.md");
  // An Implementer that is unsure asks the Orchestrator here instead of guessing.
  const questionPath = path.join(td, "question.md");
  rmSync(questionPath, { force: true });
  for (let attempt = 0; ; attempt += 1) {
    if (stopped()) return end("stopped");
    if (attempt) await pause(RESTART_PAUSE_MS);
    const res = await agent(ctx, orch.implementer, {
      name: `orch${run.run}-${task.id}-impl-${attempt}`,
      title: `Orchestration ${task.id} implementer`,
      cwd: wt,
      addDirs: [td],
      prompt: implementerPrompt({ task, briefPath, worktree: wt, notesPath, questionPath }),
    });
    st.restarts = (st.restarts || 0) + (res.restarts || 0);
    if (nonEmpty(notesPath) || nonEmpty(questionPath) || dirty(wt) || head(wt) !== base) break;
    st.restarts += 1;
    st.lastRestart = `the implementer stopped without a result (${res.status}${res.detail ? `: ${res.detail}` : ""}). Log: ${res.logFile}`;
    save();
  }
  if (stopped()) return end("stopped");
  if (nonEmpty(questionPath)) {
    writeFileSync(path.join(td, "escalation.md"), readIf(questionPath));
    return end("escalated", `the Implementer asked a question before building: ${path.join(td, "escalation.md")}`);
  }
  commitAll(wt, `${task.id}: ${task.title}`);
  if (head(wt) === base) return end("escalated", `the implementer built nothing. Its notes: ${notesPath}`);
  st.lastAuthor = "implementer";
  save();
  await runChecks(ctx, task, wt);

  // 3. Review rounds.
  const cross = orch.crossReview;
  const specOf = (letter) => (letter === "A" ? orch.reviewerA : orch.reviewerB);
  const seen = new Set();
  let cleanSince = new Set();
  let nextLetter = "A";
  let conflict = null;
  let previousNote = null;
  let runnerNote = null;
  let prFor = null;
  for (let round = 1; ; round += 1) {
    st.handoffs = round - 1;
    save();
    if (round - 1 > orch.handoffCap) return end("failed", `the handoff cap (${orch.handoffCap}) ran out before a reviewer finished with nothing to change. Last note: ${previousNote}`);
    if (stopped()) return end("stopped");
    const letter = cross ? (conflict === "conflict" ? "A" : nextLetter) : "A";
    const spec = specOf(letter);
    const rd = path.join(td, `review-${round}`);
    mkdirSync(rd, { recursive: true });
    if (runnerNote) {
      writeFileSync(path.join(rd, "from-runner.md"), runnerNote);
      previousNote = previousNote ? `${previousNote} and ${path.join(rd, "from-runner.md")}` : path.join(rd, "from-runner.md");
      runnerNote = null;
    }
    const before = head(wt);
    const prompt = reviewerPrompt({ task, letter, round, briefPath, worktree: wt, checksPath: path.join(td, "checks.txt"), previousNote, conflict, dir: rd, report: task.report });
    for (let attempt = 0; ; attempt += 1) {
      if (stopped()) return end("stopped");
      if (attempt) await pause(RESTART_PAUSE_MS);
      const res = await agent(ctx, spec, { name: `orch${run.run}-${task.id}-r${round}${letter}-${attempt}`, title: `Orchestration ${task.id} Reviewer ${letter} R${round}`, cwd: wt, addDirs: [rd, td], prompt });
      if (stopped()) return end("stopped");
      st.restarts = (st.restarts || 0) + (res.restarts || 0);
      if (nonEmpty(path.join(rd, "note.md")) || nonEmpty(path.join(rd, "escalate.md")) || dirty(wt) || head(wt) !== before) break;
      st.restarts += 1;
      st.lastRestart = `Reviewer ${letter} stopped without a note in round ${round} (${res.status}${res.detail ? `: ${res.detail}` : ""}). Log: ${res.logFile}`;
      save();
    }
    seen.add(letter);
    if (nonEmpty(path.join(rd, "escalate.md"))) {
      writeFileSync(path.join(td, "escalation.md"), readIf(path.join(rd, "escalate.md")));
      return end("escalated", `Reviewer ${letter} raised a question in round ${round}: ${path.join(td, "escalation.md")}`);
    }
    if (conflict === "conflict") {
      git(wt, ["add", "-A"]);
      const markers = git(wt, ["diff", "--cached", "--check"]).out;
      if (/conflict marker/i.test(markers)) {
        git(wt, ["merge", "--abort"]);
        git(wt, ["reset", "--hard", before]);
        runnerNote = "The previous reviewer left merge conflicts unresolved, so the runner undid that round. Merge the base branch again and resolve every conflict.";
        conflict = null;
        previousNote = null;
        nextLetter = "A";
        const merged = mergeBase(wt, run.base);
        conflict = merged;
        continue;
      }
    }
    const changed = head(wt) !== before || dirty(wt) || merging(wt);
    if (changed) commitAll(wt, `${task.id}: review round ${round} fixes`);
    const notePath = path.join(rd, "note.md");
    previousNote = nonEmpty(notePath) ? notePath : null;
    conflict = null;
    if (changed) {
      st.lastAuthor = letter;
      cleanSince = new Set();
      nextLetter = letter === "A" ? "B" : "A";
      save();
      await runChecks(ctx, task, wt);
      continue;
    }
    cleanSince.add(letter);
    nextLetter = letter === "A" ? "B" : "A";
    // A clean round passes only once both reviewers have looked (with cross-review on) and a reviewer
    // other than the one who made the last change has found nothing to change since it.
    const eligible = !cross || (seen.has("A") && seen.has("B") && [...cleanSince].some((f) => f !== st.lastAuthor || st.lastAuthor === "runner"));
    if (!eligible) continue;
    const missing = ctx.noMerge ? [] : missingReport(rd, task.report);
    if (missing.length) {
      runnerNote = `The previous reviewer changed nothing but did not leave the task report (missing: ${missing.join(", ")}). If you also change nothing, write the full report.`;
      continue;
    }
    const checks = await runChecks(ctx, task, wt);
    if (checks.failed) {
      runnerNote = `The runner's own run of the check commands failed on this commit (${checks.failed} failed). See ${path.join(td, "checks.txt")}.`;
      continue;
    }
    const extra = undeclared(changedFiles(wt, st.startBase), task.files);
    const clash = ctx.unfinished(task.id).filter((other) => filesOverlap(extra, other.files));
    if (clash.length) return end("escalated", `it changed files it did not declare (${extra.join(", ")}) that ${clash.map((c) => c.id).join(", ")} will also change`);
    st.extraFiles = extra;
    // A Committee test build stops here: the branch is kept and never merged.
    if (ctx.noMerge) return end("built");

    // 4. PR text, written once per commit, outside the merge lock.
    const prPath = path.join(td, "pr.md");
    if (prFor !== head(wt) || !nonEmpty(prPath)) {
      rmSync(prPath, { force: true });
      for (let attempt = 0; !nonEmpty(prPath); attempt += 1) {
        if (stopped()) return end("stopped");
        if (attempt) await pause(RESTART_PAUSE_MS);
        await agent(ctx, orch.merger, {
        name: `orch${run.run}-${task.id}-pr-${attempt}`,
        title: `Orchestration ${task.id} PR`,
        cwd: td,
        profile: "analyst",
        permission: "read-only",
        addDirs: [wt],
        prompt: mergerPrompt({ task, briefPath, reportPath: path.join(rd, "report", "report.md"), diffStat: diffStat(wt, st.startBase), language: orch.prLanguage, humanizer: orch.humanizer, prPath }),
        });
      }
      prFor = head(wt);
    }
    if (stopped()) return end("stopped");

    // 5. Merge, one task at a time. If the base moved, merge it in and review again.
    const outcome = await withMergeLock(() => mergeTask(ctx, task, st, wt, prPath));
    if (outcome === "merged") {
      const kept = path.join(reportDir(dir, task.id));
      rmSync(kept, { recursive: true, force: true });
      if (existsSync(path.join(rd, "report"))) cpDir(path.join(rd, "report"), kept);
      // The worktree goes; the branch stays, locally and on GitHub.
      git(run.repo, ["worktree", "remove", "--force", wt]);
      git(run.repo, ["worktree", "prune"]);
      st.reportRound = round;
      return end("merged");
    }
    if (outcome === "merged-base" || outcome === "conflict") {
      st.lastAuthor = "runner";
      cleanSince = new Set();
      conflict = outcome === "conflict" ? "conflict" : "merged";
      save();
      if (outcome === "merged-base") await runChecks(ctx, task, wt);
      continue;
    }
    return end("failed", outcome);
  }
}

function cpDir(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, name.name);
    const b = path.join(to, name.name);
    if (name.isDirectory()) cpDir(a, b);
    else writeFileSync(b, readFileSync(a));
  }
}

// Merges origin/<base> into the worktree. Returns null (nothing to do), "merged-base" or "conflict".
function mergeBase(wt, baseBranch) {
  git(wt, ["fetch", "origin", baseBranch]);
  if (git(wt, ["merge-base", "--is-ancestor", `origin/${baseBranch}`, "HEAD"]).ok) return null;
  const who = git(wt, ["config", "user.email"]).ok ? [] : ["-c", "user.name=Orchestration", "-c", "user.email=orchestration@localhost"];
  const m = git(wt, [...who, "merge", "--no-edit", `origin/${baseBranch}`]);
  return m.ok ? "merged-base" : "conflict";
}

function mergeTask(ctx, task, st, wt, prPath) {
  const { run, orch, env } = ctx;
  const moved = mergeBase(wt, run.base);
  if (moved) return moved;
  const push = git(wt, ["push", "-u", "origin", `HEAD:refs/heads/${st.branch}`]);
  if (!push.ok) return `could not push ${st.branch}: ${push.err.slice(0, 300)}`;
  const text = readIf(prPath).replace(/\r\n/g, "\n");
  const title = (/^#\s*(.+)$/m.exec(text) || [])[1]?.trim() || `${task.id}: ${task.title}`;
  const body = text.replace(/^#\s*.+\n+/, "");
  const bodyFile = path.join(path.dirname(prPath), "pr-body.md");
  writeFileSync(bodyFile, body);
  if (!st.pr) {
    const created = gh(run.repo, ["pr", "create", "--base", run.base, "--head", st.branch, "--title", title, "--body-file", bodyFile], env);
    if (!created.ok) return `could not open the PR: ${created.err.slice(0, 300)}`;
    st.pr = (created.out.match(/https?:\/\/\S+\/pull\/\d+/) || [created.out.split("\n").pop()])[0];
    ctx.save();
  } else {
    gh(run.repo, ["pr", "edit", st.pr, "--title", title, "--body-file", bodyFile], env);
  }
  const merged = gh(run.repo, ["pr", "merge", st.pr, `--${orch.mergeMethod}`], env);
  rmSync(bodyFile, { force: true });
  if (!merged.ok) return `the PR ${st.pr} could not be merged: ${merged.err.slice(0, 300)}`;
  return "merged";
}

// Runs every pending task: side by side up to the parallel limit, never two at once whose files
// overlap, a task only after the tasks it depends on have merged. A task whose dependency failed is
// skipped. The others keep going.
export async function runAll(ctx) {
  const { plan, run, orch, save } = ctx;
  const order = plan.tasks.map((t) => t.id);
  const byId = Object.fromEntries(plan.tasks.map((t) => [t.id, t]));
  const running = new Map();
  const done = (id) => ["merged", "failed", "escalated", "skipped", "stopped"].includes(run.tasks[id]?.state);
  ctx.unfinished = (self) => order.filter((id) => id !== self && !done(id)).map((id) => byId[id]);
  for (;;) {
    if (ctx.stopped()) {
      for (const id of order) if (run.tasks[id].state === "pending") run.tasks[id].state = "stopped";
      save();
    }
    for (const id of order) {
      const st = run.tasks[id];
      if (st.state !== "pending" || ctx.stopped()) continue;
      const task = byId[id];
      const deps = task.depends.map((d) => run.tasks[d]?.state || "merged");
      if (deps.some((s) => ["failed", "escalated", "skipped", "stopped"].includes(s))) {
        st.state = "skipped";
        st.reason = `it depends on ${task.depends.filter((d) => run.tasks[d]?.state !== "merged").join(", ")}, which did not merge`;
        save();
        continue;
      }
      if (deps.some((s) => s !== "merged")) continue;
      if (running.size >= orch.parallel) continue;
      // Overlapping tasks run in plan order: wait for every earlier unfinished task that overlaps.
      const earlier = order.slice(0, order.indexOf(id)).filter((o) => !done(o) && filesOverlap(byId[o].files, task.files));
      if (earlier.length) continue;
      if ([...running.keys()].some((o) => filesOverlap(byId[o].files, task.files))) continue;
      st.state = "running";
      st.started = new Date().toISOString();
      save();
      running.set(
        id,
        runTask(ctx, task)
          .catch((e) => {
            st.state = "failed";
            st.reason = `runner error: ${e.message}`;
            save();
          })
          .finally(() => running.delete(id)),
      );
    }
    if (!running.size) break;
    await Promise.race(running.values());
  }
}
