# Arbiter Loop

Runs a problem through a regular Committee judgement, then builds what it agreed with Orchestration,
unattended. Research mode does not run in the Loop.

Run `/arbiter-loop <problem>` in Claude or `$arbiter-loop <problem>` in Codex. It is installed with
the committee: `node committee/install.mjs`.

## How it runs

1. **Ask.** The Arbiter asks the user its questions once, at the start. After that nobody is asked
   anything.
2. **Judge.** A regular Committee judgement, with no time limits. Its verdict has a `## Plan`:
   numbered items, each `agreed:` or `waiting:` on the user, each resting on numbered claims.
3. **Hand on.** `loop.mjs next` builds only the agreed items whose claims all passed the audit
   (after the Arbiter's one fix). Waiting items and items the audit held go to `waiting.md`.
   A fresh Orchestrator (the `orchestration.orchestrator` model, set on the Orchestration tab) builds the rest as reviewed PRs. If the
   Committee's evidence test built code on a kept branch, the Orchestrator may reuse it or start fresh.
4. **Repeat only on a question.** If a task escalates on a question the Committee can judge, the
   Orchestrator writes it to `pass-N/question.md` and the Loop opens the next judgement on it. Without a
   question the Loop ends. It never holds more than `loop.maxJudgements` judgements; a question past
   that goes to `waiting.md`.

## Config

The `loop` section of `~/.committee/config.json`. The Orchestrator is `orchestration.orchestrator`,
picked on the Arbiter panel's Orchestration tab.

| Key             | Default            | What it does                                                         |
| --------------- | ------------------ | -------------------------------------------------------------------- |
| `maxJudgements` | `3`                | Most judgements one Loop may hold, 1 to 10.                           |
| `loopsDir`      | `~/Documents/Loop` | Where Loop folders are written. `ARBITER_LOOPS` also sets it.         |

There are no time limits. Orchestration's own agents keep the limits in the Orchestration settings.

## Files

```text
Loop/<repo>/loop-NNN/
  loop.json        each judgement, what it built, the Orchestration run and its outcome
  waiting.md       what the Loop did not build and why: it needs the user
  pass-N/question.md   the Orchestrator's question for the next judgement, when there is one
```

Judgements and Orchestration runs stay in their own folders (`Committee/`, `Orchestration/`).

## Runner commands

```text
node loop.mjs new    --repo <path> --arbiter claude|codex --title <text> [--base <branch>]
node loop.mjs next   --dir <loop folder>
node loop.mjs status --dir <loop folder>
node loop.mjs stop   --dir <loop folder>
```

## Tests

```sh
node --test arbiter-loop/test/loop.test.mjs
```
