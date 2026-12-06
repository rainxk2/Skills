---
name: committee
description: >-
  Judge a plan or a technical question with two fresh, independent members per round, fresh
  checks of their notes, verbatim positions, an optional evidence run, and a per-claim audit of
  the verdict. Research mode instead investigates an open question: members browse, run
  experiments on this computer, and the result is a research report with a recommendation and
  measured performance. Nothing in the repository is changed.
user-invocable: true
---

# Committee

Run `/committee <problem>` in Claude or `$committee <problem>` in Codex. Everything after the
command is the problem. This conversation is the **Arbiter** and stays the Arbiter to the end. You
frame the problem, read what the members write, find the real disagreements, and write the verdict.
You never research the problem yourself beyond what framing it needs.

The runner is `committee.mjs` in this skill's folder. Call it as `node <this skill's folder>/committee.mjs`.
It starts every other agent, runs every check that needs no model, and ends each answer with a
`next:` line. Do what `next:` says. When a command fails, its answer says why and what to do.

Rules that hold the whole time:

- Never start members, checkers or anything else with your own sub-agent tools (Task, Agent,
  `spawn_agent`). Only the runner starts agents.
- Never open the committee config (`~/.committee/config.json`). You are not told which models sit
  in which seat, and the verdict must not depend on it.
- Never edit the repository, and never ask a member to. The committee judges a plan; it does not
  build one.
- Never read a member's handoff. You judge only from the evidence files.

## Project memory

The repo may have a project memory: its goal, where each part lives and how to reach it, the
decisions already made and the work in progress. It is the `project-memory` skill installed beside
this one (`../project-memory/SKILL.md`); read that skill once. Before you frame the problem, run
`node <project-memory skill>/memory.mjs show --repo <path>` and read it. Every member and checker
is told where the memory is, so you need not copy it into the document.

You are one of the three that may change it. The runner keeps this judgement's line in Ongoing work
itself. When the verdict changes the goal or settles a decision, record it with `--as arbiter --by
judgement-NNN`. If it goes against an earlier entry, ask the user first while they are there
(`--confirmed`); in an Arbiter Loop nobody can be asked, so go with the new decision (`--unattended`)
and say so in your summary.

## 0. Decision or research

There are two modes. Sections 1 to 7 describe a **decision**: the user has a plan or a question
about a repository and wants it judged. Section 8 describes **research** mode: an open question
investigated by finding and comparing options and measuring which works best.

The user picks the mode with the **Research mode** switch in the Arbiter panel, never by wording.
Before anything else, run:

```text
node <skill>/committee.mjs mode
```

and follow its `next:` line. Do not guess the mode from the request, and do not pass `--mode`.

## 1. Ask, then start

Before anything else, ask the user every question whose answer would change the analysis: what
"done" means, which constraint is fixed, which option they have already ruled out. Ask as many as
you need, in one message if you can. Do not ask about future plans: the growth rule below covers
that. Wait for the answers.

Then start the judgement, naming the folder the problem is about and your own family (`claude` if
you are a Claude model, `codex` if you are a Codex/GPT model, `gemini` if you are a Gemini model):

```text
node <skill>/committee.mjs new --repo <path> --arbiter claude --title "<short title>"
```

It prints the judgement folder, the round limit, and the growth rule. Keep all three.

## 2. The round 1 document

Write `round-1/document.md` in the judgement folder. Both members get this same file.

- The problem in your own words, keeping every path, name and number the user gave.
- The user's answers to your questions, as facts.
- What you want from the members: their recommendation and the evidence for it.
- A `## Evidence` section: a bullet list of the files that matter, one path per bullet, relative to
  the repository or absolute. The runner checks they exist and fingerprints them. If one changes
  before the judgement ends, the judgement stops, because the rounds would no longer be looking at
  the same material.

Do not put model names, seat names or your own leanings in the document.

Then run the round:

```text
node <skill>/committee.mjs round --dir <judgement folder> --round 1
```

It returns when both members have finished and their notes are checked. It can take a long time,
and there is no time limit, so watch it (see "Watching the agents" below). It tells you how many
handoff notes failed their check. You need nothing else from the handoffs.

## 3. Read and find the real conflicts

Read both `round-N/c1/evidence.md` and `round-N/c2/evidence.md`. Work out what each member would
actually do, then compare those actions.

A real disagreement is one member saying X and the other saying not-X: both cannot be acted on.

- Silence is not disagreement. If one member never mentions a point, it has not disputed it.
- Different ways of breaking the problem down are not disagreement. If both sets of
  recommendations can be carried out together, there is nothing to resolve.
- When the members agree on the facts but would build it differently, that is an **architecture
  dispute**. You settle it by the growth rule in section 5, not by more rounds.

If there is no real disagreement, go to section 5 and write the verdict.

## 4. Later rounds

Open round N+1 only when a real disagreement remains, the last round moved something, and the
round limit allows it. A round **moved something** when a member changed a conclusion and named
the new evidence that changed it. Write `round-<N+1>/document.md`:

1. Repeat the round 1 `## Evidence` section exactly. The runner refuses a document that drops a path.
2. Say in one or two neutral lines what the remaining disagreement is about.
3. Add `## Position A` and `## Position B`. Under each, quote one member's own words as `> `
   blockquotes, copied word for word from their last evidence file. Position A quotes one member
   only and Position B the other. Copy, never paraphrase: the runner checks every quote against
   the evidence files before it starts anyone, and refuses the round if one is not exact. You get
   3 retries per round; then the judgement fails.
4. Say once that one position is the reader's own and the other is the other member's. Never label
   them "yours" or "the other member's": both members get the same file.
5. Never give a path to a member's evidence or handoff file. Members see the other side only
   through the quotes you chose.
6. From round 3, ask both members to answer:
   1. State the remaining disagreement in one sentence.
   2. If you are right, what would we observe?
   3. If the other member is right, what would we observe?
7. In an architecture dispute, ask each member what future changes its option makes easy and what
   it makes hard.

Run `round --dir <folder> --round <N+1>` and go back to section 3.

What the round 3 answers mean:

| The answers                                                    | Means                                     |
| -------------------------------------------------------------- | ----------------------------------------- |
| They predict different, observable results                     | A test can settle it: `needs-evidence`.   |
| They predict the same results                                  | The split was verbal: treat as agreement. |
| The difference depends on what the user wants, not on any fact | Record it: `conditional`.                 |

Never force agreement. A disagreement narrowed to one decidable question is a good result.

## 5. Ending

The judgement ends at the first of these:

1. **Agreement.** No real disagreement remains. Status `converged`, or `no-real-disagreement` if
   the split was only in words.
2. **An architecture dispute settled by rule.** Both options would work and the dispute is about how
   to build it, not about a fact. Decide it yourself by the growth rule `new` printed:
   - Growth rule on: the option that stays open to change wins, unless it is clearly overbuilt for
     the problem. If that does not decide it, the simpler option wins.
   - Growth rule off: the simpler option wins.
   Status `converged`. Say which rule decided and why the other option lost. A factual dispute is
   never settled by this rule.
3. **No movement.** A round moved nothing and a real factual disagreement remains.
4. **The round limit.** The runner refuses a round above it.

For 3 and 4, record the open disagreement: `needs-evidence` when a test can settle it,
`conditional` when it depends on what the user wants.

## 6. The verdict

Write `verdict.md` in the judgement folder. It starts with a block of fields, one line each:

```markdown
---
status: converged
rounds: 2 of 5
decided-by: agreement. Both members recommend keeping the queue in memory.
---
```

- `status`: `converged`, `no-real-disagreement`, `conditional`, `needs-evidence`,
  `failed-procedural` or `stopped`.
- `rounds`: rounds run, "of", and the round limit.
- `decided-by`: `agreement`, `growth rule`, `simplicity`, `evidence`, `no movement` or
  `round limit`, then one sentence.
- `failed-procedural` and `stopped` need only `status` and `reason:` (one line on what happened).

The body says what was decided, which files it touches, and any condition left to the user. For an
open disagreement, give both conclusions and the evidence for each.

A `converged`, `no-real-disagreement` or `conditional` verdict then has a `## Plan` section: what to
do, as a numbered list. Each item starts with `agreed:` or `waiting:` and ends with the claims it
rests on:

```markdown
## Plan

1. agreed: Keep the queue in memory and cap it at 10,000 messages (claims 1, 2)
2. waiting: Choose the retry limit; it depends on whether the user prefers speed or safety (claims 3)
```

- `agreed:` both members' evidence supports it, and nothing open changes it.
- `waiting:` it depends on the user. Also mark an agreed-looking item `waiting:` when the answer
  to a waiting item could undo it.
- A `converged` or `no-real-disagreement` verdict has only agreed items; a `conditional` one has at
  least one waiting item. When nothing needs doing, write `Nothing to build.` under the heading.

Then a `## Claims` section: a numbered list of every claim the verdict rests on, each citing in
parentheses the files it comes from, with lines where you can:

```markdown
## Claims

1. The queue is only read by the worker (round-2/c1/evidence.md:14-30, src/worker.ts:40-58).
2. Both members agree the retry limit stays at 3 (round-2/c1/evidence.md:5, round-2/c2/evidence.md:9).
```

Paths may be relative to the repository or to the judgement folder. Cite what the claim really
rests on: each claim is checked alone against only the lines it cites.

Then run:

```text
node <skill>/committee.mjs finish --dir <judgement folder>
```

`finish` checks the fields and the plan (you get 3 retries), then has every claim audited by a
fresh auditor model. Each claim gets `Supported`, `Partly supported`,
`Not supported`, `Unconfirmed` (the auditor's quotes were not found, so its answer does not count)
or `Not checked` (no citation, or the cited files are missing).

If a claim that an agreed item rests on is not `Supported`, `finish` stops and names it. You get
**one** fix: change only that claim, its wording (say only what the cited lines show) or its
citation (cite the lines that do show it), and run `finish` again. Nothing else in `verdict.md` may
change. Only the fixed claims are audited again. An item whose claim still fails waits for the user,
with the auditor's reason; the other agreed items stand.

The audit and a plan check (which items can be built, which wait for the user) are added to the
bottom of `verdict.md`. Tell the user the result, any claim that was not "Supported", and any item
that waits for them. The folder then holds only the documents, the evidence and the verdict.

## 7. Needs evidence

When the disagreement comes down to something a test can show, write a `needs-evidence` verdict
and decide what each result means **before** the test runs. Add these fields, one line each:

```markdown
test: run the queue tests with 50 parallel writers and count lost messages
if-true: no messages are lost, so Position A holds and the in-memory queue stays
if-false: messages are lost, so Position B holds and the queue moves to SQLite
size: small
size-reason: one script against the existing test helpers
```

`size` is `small` (a command, a short script or a small test file) or `needs-build` (new code has
to be written first). Keep the `## Claims` section as usual; the `## Plan` comes when you rewrite
the verdict after the test.

`finish` then runs the evidence run itself: a fresh agent prepares the test in a throwaway copy of
the repository, the runner runs it and records the raw output in `evidence-run/output.txt`, and a
fresh checker model reads the output against your meanings. The result goes into
`evidence-run/test.md`.

After it, there is **one** extra round, outside the round limit. Write its `document.md` with the
evidence list, the test, its result, a pointer to `evidence-run/test.md` and
`evidence-run/output.txt`, and the positions from the last round. Run it. Then rewrite
`verdict.md` and rule by the meaning you decided in advance. Note any member's objection, but do
not reopen the question. If the result was `unclear`, or the evidence run failed, the status is
`conditional`. There is never a second evidence run.

A `needs-build` test goes through Orchestration's Implementer and two reviewers on a branch of its
own, which is kept and never merged; then the runner runs it the same way. If that build cannot pass
review, `finish` tells you so; rewrite the verdict as `conditional`, naming the test.

## 8. Research mode

Research mode keeps everything above (two fresh members per round, checked handoffs, word-for-word
positions, the audit) and changes what the members do and what you write at the end. Members
use credible sources only: papers, official documentation, the project's own repository, standards
and official benchmarks; never forums, social media, blogs or a tool maker's own blog posts. Members
browse the web, install what they need and run experiments on this computer, unattended. You
still never research or run anything yourself, apart from the plotting script in step 5.

1. **Ask, then start.** Ask your questions as in section 1, then start the same way as a decision;
   the runner reads the switch.
   `--repo` is optional: give it when the question is about a folder, otherwise leave it out. The
   report is copied at the end to the folder you run `new` from, so run it from the folder the user
   started you in.

   ```text
   node <skill>/committee.mjs new --arbiter claude --title "<short title>"
   ```

   Research mode has **no round limit**.

2. **Round 1 researches.** Write `round-1/document.md`: the question in your own words, the user's
   answers as facts, and what round 1 must deliver: what is known about the topic, the
   methodologies worth testing, and a proposal for the metrics that would show which one is best
   and the format to compare them in (a table, a graph, ...), each with its reason. The
   `## Evidence` list is optional; when you give one, it works as in section 2.
3. **Ask the user for the targets.** After round 1, stop and ask the user. From the members'
   proposals, suggest the metrics to target (one or more, for example accuracy and F1), a target
   value for each, and why. Wait for the answer; the user decides. Two other endings are possible
   here, and you offer them when they fit:
   - **The sources settle it.** For a simple lookup (what a law says, which option a standard
     requires), offer to finish now. If the user agrees, write the report with `target: none`.
   - **Nothing to measure.** Some research has no metric (a design question, a survey of options).
     Then the targets are `none`, and the research ends on agreement or when a round moves nothing,
     as in section 5.

   Then write `metrics.md` in the judgement folder. It starts with a block of fields holding the
   targets in the user's order, then says the methodologies to test, exactly how each metric is
   measured, and the format of the comparison:

   ```markdown
   ---
   targets: f1-score >= 90; accuracy >= 95
   ---
   ```

   (`targets: none` when nothing is measured.) The runner refuses round 2 without it, and stops the
   judgement if it changes once round 2 has started.
4. **Later rounds measure and improve.** From round 2, the members test methodologies against
   `metrics.md` and try to reach the targets. One round can test several methodologies; each is
   one attempt folder (`work/<seat>/attempts/<id>/`, with `attempt.json`, the member's report in
   `attempt.md`, and `code/`, `proof/`, `figures/`), and the runner lists each round's attempts and
   their numbers. When no methodology exists, members may develop their own (a "Derived" note,
   checked step by step; Lean for math). After every round, compare the results with the targets
   and with the best result so far, from either member:
   - The target is **reached** only when every target metric meets its value. A round **improved**
     when any target metric beat its best value so far.
   - **Target reached:** stop right away and write the report.
   - **Not yet:** write the next document. Give the best result so far and how it was reached
     (quote the member's words), and ask both members to beat it. Position A/B are optional in
     research rounds; use them when the members genuinely disagree, and then the round 3 questions
     apply as usual.
   - With targets, start each round from round 3 with `--improved yes` if the round before beat the
     best result so far, or `--improved no` if it did not. After **3 rounds in a row** with no
     improvement, the runner refuses the next round: stop and write the report with the best
     result reached.

   There is no `needs-evidence` in research mode: when a test would settle something, ask for it in
   the next round, because the members can run it themselves. Research rounds have no time limit,
   so a round can run for hours: let it run.
5. **The figures.** With targets, make the graphs yourself from the recorded numbers only (the
   `metrics` in each `attempt.json`, which the members cited to run outputs). You may write and run
   a small plotting script for this; it is the one thing you run. Put the images in `figures/` in
   the judgement folder: one graph comparing every methodology tried on the target metrics, and
   detail graphs only for the methodology you recommend (a member's own figures from its attempt
   folder may be copied in). The graphs of the others stay in their attempt folders.
6. **The report.** It reads like a research journal, progressing round by round, with no dates.
   Write `verdict.md` with the same block of fields (status `converged`, `no-real-disagreement`,
   `conditional`, `failed-procedural` or `stopped`; `rounds:` is just the number of rounds run),
   plus `target: reached`, `target: not reached`, or `target: none`. Then these sections, in this
   order:
   - `## The question`: the question, the targets and why the user chose them.
   - `## Outcome`: up front, whether the targets were reached, the best result and the methodology
     that reached it, and the comparison graph (`![All methodologies](figures/comparison.png)`).
     With targets, the runner refuses a report without a graph in `figures/`.
   - `## Journal`: round 1's research, then each round as `### Round N`, and in it each attempt as
     `#### <method>`: the method, why it was tried, where the idea came from (a cited source, or
     "new, developed by the members" for a Derived method), how it was tested, a results table of
     the target metrics, what was learned, and what was tried next. Point to its attempt folder.
     This is the story of what the members went through; take it from their attempt reports.
   - `## Conclusion`: the recommendation, when another methodology would be the better choice, and
     the detail graphs of the recommended one.
   - `## Claims`, as in section 6. Every number in the report must appear in a claim that cites its
     run output (`work/<seat>/runs/...`); cite the saved pages (`work/<seat>/sources/...`) too.

   Do not write a "Tested environment" section: the runner adds it (the machine and the versions
   the members recorded, including anything installed system-wide), before the audit.
7. **The Writer.** Run `finish`. It audits every claim, adds the Tested environment, then a Writer
   (a separate seat) rewrites your report for a reader outside the work, following the
   committee-writer rules (`committee-writer/writing.md`): a summary first, findings in the order a
   reader needs them, `[n]` citations in the body and every claim with its source and audit result
   in an evidence appendix. It writes in the language the user chose in the panel: English, or
   Korean worded with the humanizer skill. `new` and `finish` tell you which. Its order and wording
   differ from yours by design; only the facts must match. The runner checks that every number
   and figure survived and that the draft names no file on this computer. Then you compare the draft with your report (`writing/source.md`):
   if a fact, a result or a recommendation changed meaning, or the Korean says something your
   English does not, list each change in
   `writing/feedback.md` and run `finish --revise`. When nothing changed, run `finish --approve`.
   After 3 drafts that still change facts, the next `--revise` ships your own version, unpolished,
   with a note.
8. **The folder.** On approval the runner builds `research-NNN-<title>/` in the folder you started
   from: `report.docx` and `report.pdf` in the chosen language (`report.md` only when one of them
   could not be made; links to local files become plain text in both), `figures/`, and `work/` with one folder per attempt named by its scores, round and
   method (`f1-score-47.1_accuracy-88__r2-tesseract`, `failed__r3-...`; by method only when nothing
   was measured), each with its report, code, proofs, figures and the run outputs it cites, plus
   `work/rounds/` with every round's raw files. Tell the user where it is, what it recommends,
   anything the Tested environment says was installed system-wide, any claim the audit did not
   mark "Supported", and any problem the runner listed (for example a missing PDF).

## Watching the agents

Nothing has a time limit, and a crash never ends a judgement: the runner starts a crashed agent
again, every time. Whether an agent is hung is yours to judge.

- Run `round` and `finish` in the background (in Claude Code, with `run_in_background`; elsewhere,
  as a separate process whose answer you read when it ends), so you can keep watching.
- The Watcher runs in the background from `new` until the judgement ends. Every 5 minutes it looks
  at every running agent, and at you. It stays quiet while everything is fine. When an agent looks
  hung it sends you a message naming it. If you stop responding, it starts a new Arbiter in your
  place, on the same model, which carries on from the judgement folder. Waiting for the user's
  answer is never treated as hung.
- Every 15 minutes while a command runs, send your heartbeat:
  `node <skill>/committee.mjs heartbeat --dir <folder>`. It also starts the Watcher again if it has
  stopped. Every other command you run counts as a heartbeat too.
- When the Watcher reports an agent, or whenever you want to look, run
  `node <skill>/committee.mjs agents --dir <folder>`. It lists each running agent with its log, how
  long ago the log last changed and its last lines.
- You decide whether an agent is hung: its log has stopped changing for a long time and its last
  lines show no work still going on (a long command, a download, an experiment). Then run
  `node <skill>/committee.mjs restart --dir <folder> --agent <name>`. The runner starts it again.
- Never stop a judgement, or write `failed-procedural`, because an agent crashed or hung.

## When something fails

- When `round` says a command could not start (a CLI is missing), tell the user what to fix and run
  the same round again once they have. Finished members are kept.
- When the runner says the judgement cannot continue (for example the Position quotes failed their
  check too many times), write a `failed-procedural` verdict with a `reason:` and run `finish`.
- If the user wants to stop, run `node <skill>/committee.mjs stop --dir <folder>`, then write a
  `stopped` verdict and run `finish`.
- `status --dir <folder>` shows where a judgement stands.
- Never treat a disagreement as a failure. Two members who read the same evidence and still
  disagree is a result.
