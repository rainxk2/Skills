---
name: orchestration
description: >-
  Build a decided plan as separate, reviewed PRs: the Orchestrator splits the work into tasks, each task
  is built and fixed by two reviewers until one finds nothing to change, then merged as its own PR.
user-invocable: true
---

# Orchestration

Run `/orchestration <what to build>` in Claude or `$orchestration <what to build>` in Codex. The
request can be a Committee verdict, a plan, or plain words. This conversation is the **Orchestrator** and
stays the Orchestrator to the end. You read the code, split the work into tasks, write each task's checks,
judge escalations and write the final report. You never edit the repository yourself.

The runner is `orchestrate.mjs` in this skill's folder. Call it as
`node <this skill's folder>/orchestrate.mjs`. It starts every other agent, runs the check commands
itself, commits, opens and merges the PRs, and ends each answer with a `next:` line. Do what
`next:` says. When a command fails, its answer says why and what to do.

Rules that hold the whole time:

- Never start agents with your own sub-agent tools (Task, Agent, `spawn_agent`). Only the runner
  starts agents.
- Never edit, commit, push or merge in the repository, and never open PRs yourself.
- Never open `~/.committee/config.json`. Models and limits are the user's settings.
- Ask the user only at the start. After `build` starts, decide downstream choices (names, file
  placement, small library choices) yourself and write them into the plan.

## Project memory

The repo may have a project memory: its goal, where each part lives and how to reach it, the
decisions already made and the work in progress. It is the `project-memory` skill installed beside
this one (`../project-memory/SKILL.md`); read that skill once. Before you ask the user anything, run
`node <project-memory skill>/memory.mjs show --repo <path>` and read it. Every Implementer, Reviewer
and Merger is told where the memory is, so you need not copy it into the plan.

You are one of the three that may change it. The runner keeps this run's line in Ongoing work
itself. When the goal changes or you settle a decision, record it with `--as orchestrator --by
run-NNN`. Before `build` starts, ask the user when it goes against an earlier entry (`--confirmed`).
After `build` starts nobody is asked, so go with the new decision (`--unattended`) and name it in
the final report.

## 1. Ask, then start

Ask the user every question whose answer would change what gets built: what "done" means, what
must not change, which branch the PRs go into if it is not the usual one. Wait for the answers.

Then start the run, naming the repository, your own family (`claude` if you are a Claude model,
`codex` if you are a Codex/GPT model, `gemini` if you are a Gemini model) and a short title:

```text
node <skill>/orchestrate.mjs new --repo <path> --family claude --title "<short title>" [--base <branch>]
```

It prints the run folder, the base branch and the branch names.

## 2. Request and plan

Read the code yourself until you know where each change goes. Then write two files in the run folder.

`request.md`: what the user asked for, in their words, and their answers to your questions.

`plan.md`: a short overview, then one section per task:

```markdown
# Plan

One or two lines on the whole change.

## T001: Add retry to the queue worker
- goal: failed jobs are retried up to 3 times with backoff, then moved to the dead-letter list
- files: src/worker.ts, src/queue/, test/worker.test.ts
- depends: none
- report: text
- check: npm test -- test/worker.test.ts
- check: manual: a job that always fails ends in the dead-letter list after exactly 3 retries

Context the agents need: where the retry count lives, what must not change.
```

- **One task, one PR.** Split separate jobs (a refactor and a bug fix) into separate tasks, even if
  they are small. Keep one job in one task.
- **files:** every file or folder (ending with `/`) the task will touch. The runner never runs two
  tasks at once whose files overlap; it runs them in plan order, the later one on top of the earlier.
- **depends:** tasks that must merge first. A task whose dependency fails is skipped.
- **report:** what the task report must show, besides text:
  - `screenshots` when something visual changes,
  - `diagram` when a pipeline or flow changes (an Excalidraw scene of before, after and what changed),
  - `video` when watching it work is the clearest proof (interaction, movement, animation).
  Several are allowed (`report: screenshots, video`); `text` means none of them.
- **check:** at least one. A check with a command is run by the runner on every candidate commit;
  the task cannot merge while one fails. Write checks that fail if the task is done wrong or only
  half done. `manual:` checks are for what no command can settle; the reviewers do them.

## 3. Build

```text
node <skill>/orchestrate.mjs build --dir <run folder>
```

It first checks `request.md` and the plan's format and lists any problem to fix. The work runs in
the background and can take hours. `build` returns after at most 14 minutes: either with every
task's result, or with "Still building" and where each task stands. Then run
`wait --dir <folder>`, and keep running `wait` until it gives the results. For each task the runner:

1. makes a worktree on the task's own branch from the newest base,
2. has the Implementer build it, then commits and runs the check commands,
3. runs review rounds: Reviewer A fixes until it finds nothing,
   then Reviewer B must find nothing to change. If B fixes something, it goes
   back to A. Git decides whether a reviewer changed anything. The user's handoff cap limits the
   rounds,
4. has the Merger write the PR, opens it against the base branch and merges it. If the base moved,
   it merges the base in first and the reviewers check again.

### While it builds: heartbeat, hung agents, the Watcher

- Every runner command you run is your heartbeat to the Watcher, and `wait` returns within 14
  minutes, so running `wait` in a row keeps it going. If you do anything else for longer (writing
  the report, reading code), run `heartbeat --dir <folder>` at least every 15 minutes. With no
  heartbeat for over 20 minutes while you are working, the Watcher takes you for hung and starts a
  new Orchestrator in your place. Waiting for the user's answer is fine: that never counts.
- The heartbeat also checks on the Watcher and starts it again if it is not running.
- A crashed agent is started again by the runner, every time. Nothing stops for a crash.
- The Watcher checks every running agent every 5 minutes. When one looks hung, it sends you a
  message naming the agent, why, and the `restart` command. Look for yourself with
  `agents --dir <folder>` (each agent's log, how long since it last changed, its last lines). If
  you agree it is hung, run `restart --dir <folder> --agent <name>`; the runner starts it again.
  An agent busy with a long build or test run is not hung.
- If the Watcher tells you the build runner itself died, run `build --dir <folder>` again: it
  picks up the unfinished tasks.

## 4. Escalations and failures

`build` lists every task's result. For an escalated task, read `tasks/<id>/escalation.md` (or the
reason on its line):

- An Implementer or Reviewer that was unsure is asking you. Look in the project memory first, then
  the plan and the code, and decide. Write the answer into the task in `plan.md`, then run
  `build --dir <folder> --retry <id>`: a fresh agent continues with your answer. If the answer is a
  decision, also add it to the memory's Decisions.
- An ordinary defect or a gap in the plan: fix the task in `plan.md`, then run
  `build --dir <folder> --retry <id>`. A retry starts from a fresh branch.
- A question only the user or the Committee can answer: leave it escalated. It goes into the outcome.

A failed task (handoff cap) can be retried the same way after you change its plan. Never
retry without changing something. Other tasks keep going whatever happens to one task.

## 5. Final report and finish

When nothing is left to build, write `report.html` in the run folder from the task reports in
`tasks/<id>/report/`. Write it in the language the user speaks (a Korean report uses 음슴체 endings
such as "추가했음", "유지됨", never "~습니다" or "~해요").

- One `<section>` per merged task, in plan order: what was asked, what changed and the result. No
  title, opening or closing outside the sections.
- Put in the one to three screenshots from the task's report that show it best, with relative paths
  (`tasks/T001/report/shot.png`). Look at each picture first, then mark the thing to look at with a
  circle drawn as an overlay, and add a one-line caption:

  ```html
  <div style="position:relative;display:inline-block">
    <img src="tasks/T001/report/shot.png" style="display:block;max-width:100%">
    <div style="position:absolute;left:62%;top:40%;width:14%;aspect-ratio:1;transform:translate(-50%,-50%);border:4px solid #ff00ff;border-radius:50%"></div>
  </div>
  ```

  `left` and `top` are the circle's centre in percent of the picture; `width` is its diameter.
- For a task with a diagram, place it where it belongs in the section:
  `<div data-excalidraw="tasks/T001/report/pipeline.excalidraw"></div>`.
- Optionally, `report.excalidraw` in the run folder: one diagram of the whole run. It goes after the
  sections (or where you put `<div id="diagram"></div>`).

Then run:

```text
node <skill>/orchestrate.mjs finish --dir <run folder>
```

It builds the PDF, a Word file (.docx) with the same pages, and one picture per part into
`report/` (videos are copied beside them), deletes
the task reports, and writes `outcome.md` with every task's result and PR. Building the report needs
Edge or Chrome and a connection; if it cannot, `report.html` is kept and the run still finishes.
Tell the user the result: every PR, and every task that did not merge with its reason.

## When something fails

- `status --dir <folder>` shows where a run stands; `agents --dir <folder>` shows the agents
  working now.
- If the user wants to stop, run `stop --dir <folder>`, then `finish`. Merged PRs stay merged.
- Failed tasks keep their worktree and branch; `outcome.md` lists them under Leftovers.
