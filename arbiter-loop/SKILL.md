---
name: arbiter-loop
description: >-
  Run a problem through a regular Committee judgement, then build what it agreed with
  Orchestration, unattended. A new judgement opens only when the Orchestrator writes down a
  question the Committee must judge, up to the user's limit of judgements.
user-invocable: true
---

# Arbiter Loop

Run `/arbiter-loop <problem>` in Claude or `$arbiter-loop <problem>` in Codex. This conversation is
the **Arbiter** of every judgement in the Loop, exactly as in the committee skill, and stays the
Arbiter to the end. Each Orchestration run is run by a fresh Orchestrator agent the runner starts, on the model set in
the settings; you never run one and never read code.

The runner is `loop.mjs` in this skill's folder. Call it as `node <this skill's folder>/loop.mjs`.
Like the other runners it ends each answer with a `next:` line. Do what `next:` says.

Rules that hold the whole time:

- Everything in the committee skill holds for every judgement. Read it now: it is the `committee`
  skill installed beside this one (`../committee/SKILL.md`). Only regular judgements run in the
  Loop; research mode does not.
- Never start agents with your own sub-agent tools. Only the runners start agents.
- Never open `~/.committee/config.json`.
- The committee skill's "Project memory" section holds for you too. The Loop is unattended after
  the first judgement starts, so a change that goes against an earlier memory entry is recorded with
  `--unattended` and named in your end summary.
- Ask the user questions only before the first judgement. After that the Loop runs unattended:
  nobody answers, so decide with what you have.

## 1. Ask, then start

Ask the user every question the committee skill's section 1 asks for, and also anything that
changes what gets built: what "done" means and what must not change. Wait for the answers. Then:

```text
node <skill>/loop.mjs new --repo <path> --arbiter claude --title "<short title>" [--base <branch>]
```

It creates the Loop folder and judgement 1, and prints the judgement folder. Run that judgement as
the committee skill says, from section 2 to `finish`.

## 2. The plan decides what gets built

Your verdict's `## Plan` (committee skill, section 6) is what the Loop hands on.
The Orchestrator gets the whole verdict, unfiltered: every item (agreed or waiting), the claims and
the audit with each rating, plus read access to the judgement folder. It weighs the ratings and
decides how to build. Mark an item `waiting:` when it depends on the user's choice, so it knows.

## 3. Hand on, and repeat only on a question

After `finish`, run:

```text
node <skill>/loop.mjs next --dir <loop folder>
```

- It reads the verdict. A `failed-procedural` or `stopped` verdict, or a plan with nothing to
  build, ends the Loop.
- Otherwise it starts an Orchestration run for the agreed items, led by a fresh Orchestrator, and
  returns when the run has finished. This can take hours, and there is no time limit. Run `next`
  in the background (as the committee skill says for rounds) and every few minutes run
  `loop.mjs agents --dir <loop folder>`. If you judge the Orchestrator hung (its log has stopped
  changing and nothing is still working), run `loop.mjs restart --dir <loop folder> --agent <name>`.
  A crashed or restarted Orchestrator is started again and carries on the same run. Never end the
  Loop because something crashed.
- If the Orchestrator wrote down a question for the Committee, `next` opens the next judgement. Judge it
  the same way, from the question and the facts the Orchestrator gave, without asking the user anything.
  Then run `next` again.
- The Loop ends when a run finishes with no question, or when it has used the user's number of
  judgements. A question past that limit goes to the user.

## 4. The end

Tell the user how the Loop ended, in a few lines: each judgement's result, every PR from the
Orchestration outcome files, and any question that waits for them.

## When something fails

- `status --dir <loop folder>` shows where the Loop stands.
- If the user wants to stop, run `stop --dir <loop folder>`. A running judgement then needs a
  `stopped` verdict and `finish`, as the committee skill says. Merged PRs stay merged.
- When `next` says Orchestration could not start (for example, the GitHub CLI is not signed in),
  tell the user what to fix, and run `next` again once they have.
