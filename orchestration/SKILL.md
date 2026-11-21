---
name: orchestration
description: >-
  Implement a decided plan with API workers, accept complete independent-review evidence,
  require visual checks for frontend work or explicit requests, and escalate real design decisions.
user-invocable: true
---

# Orchestration

Run `/orchestration <verdict-file or task>`. The committee settles decisions; the Orchestrator
turns the decided work into bounded, independently reviewed changes. This also works directly,
without an Arbiter loop. Do not open a committee merely to run implementation or verification.

The conversation that types `/orchestration` is the Orchestrator; stay in it. Every worker below is
launched by `RUNNER` or `review-task.mjs` as its own Paseo agent. Never use the host's built-in
sub-agent tools (Codex `spawn_agent`, Claude's Task/Agent tool) for any part of this workflow, and
never start `loop-run.mjs` from here.

Ponytail is for Implementers only. If this conversation has Ponytail mode active (for example a
Claude Code session hook announced "PONYTAIL MODE ACTIVE"), it does not apply to you as
Orchestrator: ignore its rules for this workflow. It reaches Implementers through the
`workflowSkills.orchestration.ponytail` switch, never through this conversation.

## Keep the premium lead out of routine verification

The Orchestrator owns task boundaries, dependencies, acceptance criteria, important exceptions,
merges, and the final outcome. API workers inspect code, run tests, reproduce failures, fix what
they find, and inspect images. The Orchestrator checks **whether the evidence covers the request**
and runs the task's test commands once after the reviews pass (see Acceptance), not the work again.

Apart from that one test run and the final report's pictures, do not rerun tests, reopen diffs,
inspect screenshots, browse the application, or re-read full worker transcripts after reviews. Do not personally act as a third reviewer. Open narrow
supporting evidence only for a material ambiguity that a focused API follow-up cannot resolve.
Missing evidence normally goes back to an API worker, not to the subscription lead to recreate.

Do not change the operator's models, credentials, or billing profiles. The existing Finder,
Implementer, Reviewer, and independent Cross-review settings stay in `roles.json`. Visual checks
use those same reviewer profiles (Luna where configured), not a new subscription-backed model.
The Arbiter and its decision process are unchanged.

## Roles

| Role | Responsibility |
| --- | --- |
| Orchestrator | Read the request/verdict, define tasks and acceptance, read compact results, resolve exceptions, merge. Never edit product code. |
| Finder | Answer scoped repository questions read-only; cite files and lines. Findings can go directly to an implementer. |
| Implementer | Make one coherent change in its own worktree, run targeted checks, commit, and report. |
| Two API reviewers | Take turns on the task's worktree: run the required checks, fix what fails (at most 10 fix-and-test cycles), commit, and hand the work to the other reviewer with a note of facts. Include visual inspection when required. |
| `review-task.mjs` | Run the review rounds, alternating the two existing reviewer slots, validate sealed evidence and commit identity, return one compact result. No LLM or merge. |

Workers are fresh per task/review. The lead never surveys the repository to discover where code
lives: ask the Finder and use its findings. Read short summaries first, evidence on demand. Keep
logs, screenshots, full reports, and historical incident details outside the lead's normal context.

## Optional lead skills

For direct invocation, read `workflowSkills.orchestration` in `COMMITTEE_HOME/loop.json` or
`~/.committee/loop.json`. Absent switches mean off. For driver launches, follow the effective skills
in its prompt. Never use `grill-me`/`grilling` or ask implementation/review questions of the user.
Record reasonable assumptions. `iHaveAdhd` enables `i-have-adhd` only for lead-facing output.
`ponytail` enables `--ponytail` on Implementer launches only; never enable it for Finder/Reviewers.
Do not auto-use it as the lead; honor an explicit named `ponytail-*` request within the no-code role.

## Before dispatch

Create a new run directory outside the checkout; number it max-plus-one and never reuse a number.
Read `source-verdict.md` and/or `source-plan.md` when supplied. A source plan with no verdict is a
valid start: record downstream choices in `decisions.md` rather than opening a committee by default.

Split independent work into tasks; overlapping changes must be sequenced. One task is one branch
and one worktree, named by the existing runner as `rNNN-tNNN`. Write `tasks/tNNN/brief.md` with a
short Title Case heading, goal, known relevant paths, constraints, and a concrete definition of done.
Carry context, not micromanaged implementation instructions. Unknown paths call for a Finder query.

Run independent tasks in parallel whenever possible to shorten the run: dispatch their Implementers,
and later their reviews, at the same time instead of one after another. Memory is the limit: when
the runner refuses a launch with `memory_low`, wait for running work to finish or launch fewer at
once. Overlapping tasks are still sequenced, never parallel.

Permit and require targeted implementer self-tests before handoff. They are not independent
approval. Do not request repeated broad self-audits. Require a committed, clean worktree before review.

Write `tasks/tNNN/verification.json` **before implementation**. It is the acceptance contract:

```json
{
  "schemaVersion": 1,
  "baseCommit": "FULL_BASE_COMMIT_SHA_BEFORE_THIS_TASK",
  "frontend": true,
  "visualRequested": false,
  "checks": [
    { "id": "targeted-tests", "description": "Run the relevant test command and record its exit status and output.", "command": "npm test -- src/feature" },
    { "id": "requested-behavior", "description": "Verify the specific requested behavior and relevant non-regression constraints." }
  ]
}
```

Use the real full Git base SHA, not a branch name or the placeholder above. Replace the example
checks with task-specific, checkable requirements. Give every check that a shell command can settle
its `command` (run from the worktree root): you run exactly these after the reviews pass. List exact structural/mask/coordinate checks for
image pipelines when applicable; vision is not a replacement for deterministic checks.

**Set `frontend: true` for frontend/UI or rendered game/map/asset work. Set `visualRequested: true`
whenever the user explicitly asks for visual inspection, even for backend or visual-only work.**
Carry these requirements into reworks and integration checks. The helper additionally detects
common frontend/image paths in the actual diff; this is a safety net, not a complete classifier.
A false frontend declaration or an unusual file extension must not erase user intent.

## Execute and review

`RUNNER` is the installed `orchestration/run-role.mjs`; `CHECKER` is the adjacent `review-task.mjs`.
Use the same installed skills root, normally `~/.claude/skills` or `~/.codex/skills`.
Do not call provider CLIs or import model SDKs directly.

```text
node RUNNER --dir RUNDIR --run 1 --role finder --task f001 --brief findings/f001.brief.md --notify
node RUNNER --dir RUNDIR --run 1 --role implementer --task t001 --brief tasks/t001/brief.md --repo MAIN_REPO --worktree --notify
node CHECKER --dir RUNDIR --run 1 --task t001 --brief tasks/t001/brief.md --notify
```

**Waiting.** Start each `RUNNER` and `CHECKER` command in the background with `--notify`, then end
your turn (or start other independent work). When the role or the reviews end, the script sends
you a Paseo message such as `[runner] implementer for t001 (attempt 1) finished: complete. Output:
...`; that message starts your next turn. **Never write sleep, poll or wait loops** (`while`, `sleep
30`, repeated `--status` checks): they flood the run log the operator reads afterwards, and while
one runs you cannot answer the operator's messages. If no message arrives and you need the state,
run `node RUNNER --status` once. A worker's own permission requests are answered by the runner:
a request from an Implementer or a fixing Reviewer is approved unless it would damage the machine, and a destructive one
ends the role as `blocked_on_permission` for the operator.

**Safety check every 10 minutes.** The runner can miss a waiting request, so you are the backup.
Before the first dispatch, create one heartbeat and record its id in `decisions.md`:

```text
paseo heartbeat create --cron "*/10 * * * *" --expires-in 24h --name "orchestration check" "Orchestration safety check: do the 10-minute check from the orchestration skill, then end your turn."
```

Each time it fires, run `paseo permit ls --json` once. For every request from an Implementer or
Reviewer this run launched, run `paseo permit allow AGENT_ID REQUEST_ID` unless the command would
damage the machine; leave a destructive one pending and tell the operator. If a role should have
ended and no runner message came, run `node RUNNER --status` once. Then end your turn: one check
per beat, never a loop. Delete the heartbeat (`paseo heartbeat delete ID`) before writing
`outcome.md`.

The checker reads the recorded `.worktree`, verifies a clean commit, binds the policy and brief to
it, and runs **review rounds** with no lead turn between them:

1. Review-1 runs every check on the current commit. All pass: it changes nothing and accepts.
2. Otherwise it fixes the defect in the worktree, commits, and tests again, at most 10 times. Then
   it reports `fixed` (all checks pass on its commit) or `unfixed`, with a handoff note of facts.
3. The work goes to review-2 (`--independent`), which does the same on the new commit, reading
   only the earlier notes, never review-1's report. Then back to review-1, and so on.
4. The attempt is `accepted` once both reviewers have passed the same commit: a reviewer that fixed
   has passed its own fix, and the other must pass it without changes.

The operator caps the handoffs per attempt (`reviewer.handoffs`, 1-10, default 5; the Review
handoffs card in the Committee plugin). The checker freezes the cap and the cross-review switch
when an attempt starts. A new attempt on a commit a reviewer left (an earlier attempt was blocked)
starts with the other reviewer automatically; an Implementer's new commit starts at review-1. It reuses sealed reports on resume and never treats an unsealed report as
complete.

The operator can switch the cross-review off (`reviewer.independentEnabled: false` in `roles.json`,
the Cross-review card). Review-1 then checks and fixes alone, its own passing commit is accepted,
and an `unfixed` result is rework; the result says `"crossReview": false`. That is the operator's
choice, not a gap: wherever this skill says "both reviews", read "the configured reviews". Never
change either setting yourself.

Both reviewers perform applicable visual checks inside their existing API sessions. They must
inspect actual screenshots/images of the reviewed output, record observations and limitations,
and retain evidence. DOM text alone is not visual inspection. Unavailable image tools, an app that
cannot start, or missing screenshots means **blocked**, not visually approved.

Read the checker's compact JSON and `acceptance[-aN].json` summary, not every report by default:

- `accepted`: both reviewers passed the result's `commit`, all required checks and visual checks
  passed, and artifacts match. Check coverage against the original request, then run your tests
  (Acceptance below).
- `escalate`: a reviewer stopped because passing seems to need a different acceptance check or
  requirement, or a design decision nobody made. Read its `escalation` note and judge it yourself
  (Rework and exceptions).
- `rework`: the reviewers used the handoff cap without both passing one commit (`reason:
  handoff_limit_reached`), or a lone reviewer could not fix it. Their `notes` are the diagnosis for a
  new Implementer attempt.
- `blocked`: evidence is missing, invalid, stale, incomplete, or a check cannot run. Route a focused
  API investigation or resolve the machinery problem. Never waive a required check to obtain a pass.

To send finished reviews back for another round, write a short note in the task directory and rerun
the checker with `--note tasks/tNNN/note-N.md` (same attempt and brief). The next round starts at
review-1, both reviewers must pass again, and it counts as a handoff:

```text
node CHECKER --dir RUNDIR --run 1 --task t001 --brief tasks/t001/brief.md --note tasks/t001/note-1.md --notify
```

A file hash proves integrity, not semantic correctness or visual understanding. Two sessions using
the same model may share blind spots. Preserve independent review and use stronger judgement only
when concrete ambiguity warrants it; do not silently change the billing arrangement.

## Rework and exceptions

**Escalations are yours to judge.** A reviewer may escalate only when passing would need a change to
the acceptance checks or the brief's requirements, when requirements conflict, or when a design
decision nobody has made is needed. Read its note. If it is real, take the escalation path below.
If it is an ordinary defect after all, send it back with `--note` saying so; never let an escalation
excuse a defect the reviewers could fix.

A new Implementer attempt is for `rework`: write a repair brief from the reviewers' notes and
evidence. Do not personally reproduce every failure or re-derive the code change. A claimed defect that cannot be reproduced gets a focused API
investigation; the Orchestrator does not unilaterally override a rejection. A preference is not a
blocking defect. Contradictory requirements need a decision, not endless testing.

A fresh rework implementer uses the **same recorded worktree and branch**. Never pass `--worktree`
on rework. Increment the attempt so all earlier reports remain intact:

```text
node RUNNER --dir RUNDIR --run 1 --role implementer --task t001 --brief tasks/t001/rework-1.md --repo RECORDED_WORKTREE --attempt 2
node CHECKER --dir RUNDIR --run 1 --task t001 --brief tasks/t001/rework-1.md --attempt 2
```

The new attempt gets its own review rounds and handoff cap. Three attempts at the same defect is the
brake: original implementation plus two reworks, never a blind fourth.

Escalate only a question that changes what to build: an unsettled design choice, conflicting
requirements, or a contradicted premise. Missing facts go to Finder. Ordinary defects go to rework.
Library choice, naming, file placement, and other downstream choices are normally recorded in
`decisions.md` without escalation. Read `asked-questions.md` before escalating; never submit the same
question twice in one chain. Write the single question and existing evidence to `escalation-NNN.md`.

## Acceptance, integration, merge, and cleanup

**Your test run.** After `accepted`, run each check's `command` from `verification.json` yourself,
in the recorded worktree, once. Run them in the background with output to a file in the task
directory, and read only exit codes and the last lines of a failure. If one fails, write the
command, exit code and failing lines to `note-N.md` and send the reviews back with `--note`; never
fix code yourself. Checks with no `command` are covered by the reviewers' evidence.

Immediately before merging, run the same checker with `--check-only`. This launches **no agents**
and revalidates the current commit, clean worktree, sealed reports, policy, and artifacts. Require
exit code zero and `status: accepted`. Never rely on an old acceptance file alone. Merge only the
reviewed commit/branch. Any implementation or conflict-resolution change needs a new attempt and
both reviews; no approval carries across an unreviewed commit.

The lead may perform Git merge/abort operations, but never edit code. Abort a failed merge first;
use a Finder/API worker for conflict diagnosis, then a fresh implementer for the resolution and
both reviews again. Do not repair conflicts in the lead conversation.

When multiple tasks interact, assign API workers the required checks against the combined
integration checkout before declaring the run shipped. Include visual inspection of the combined
frontend when applicable. Separate task approvals alone do not establish integration correctness.

After a successful merge, record cleanup through the existing runner:

```text
node RUNNER --dir RUNDIR --run 1 --cleanup-task --task t001 --repo MAIN_REPO
```

Default cleanup keeps the branch, worktree, and workspace. Do not add `--archive` without an explicit
operator request. Do not edit `.workspace.json`. Preserve unresolved worktrees as evidence.
For cleanup failures, lifecycle details, and terminal-file formats, read
[operations.md](references/operations.md) **only when needed**. Do not load it as startup context.

**Final report.** Every run, whatever its status, ends with three things in the run directory:
`outcome.md`, the report PDF, and `report/report_1.png`, `report_2.png`, and so on (one picture
per task in order, then the diagram; the PDF has the same parts, one per page). The PDF is named
after the run's pull requests, smallest number first: `report/report-pr_143_144_145.pdf`. A run
with no pull request gets `report/report.pdf`. A task may also get
a video, `report/vreport_N` (see Video below). Before `outcome.md`, build the report yourself. Do not hand it to a
worker: you know the whole run. Write it in the language the operator speaks in this run (Korean
operator, Korean report; English operator, English report). A Korean report is written in 음슴체,
short note endings such as "구매함", "유지됨", "추가했음", never "~습니다" or "~해요". This is the one time you open evidence
pictures, and only the ones you put in the report. Write two working files in the run directory:

- `report.html`: the page the PDF and the pictures are made from. One `<section>` per task saying
  what was asked, what changed and the result, with the one to three pictures from that task's
  existing evidence that show it best (relative paths, no new screenshots, evidence files
  untouched). After the last task, an empty `<div id="diagram"></div>`: the diagram comes last.
  No title, opening or closing: only the task sections and the diagram are kept. The operator gets
  no HTML, so put everything in the sections themselves: no link to the diagram or to any file in
  the run directory.
  Look at each picture, then give it a circle around the thing to look at, in the colour that
  stands out most against that picture, and a one-line caption saying what the circle shows. Draw
  the circle as an overlay, never into the image:

  ```html
  <div style="position:relative;display:inline-block">
    <img src="tasks/t001/evidence/shot.png" style="display:block;max-width:100%">
    <div style="position:absolute;left:62%;top:40%;width:14%;aspect-ratio:1;transform:translate(-50%,-50%);border:4px solid #ff00ff;border-radius:50%"></div>
  </div>
  ```

  `left` and `top` are the circle's centre in percent of the picture's width and height; `width`
  is its diameter in percent of the picture's width.
- `report.excalidraw`: one diagram explaining the whole run, what was built and how the parts
  connect, made with the builder described in `~/.claude/skills/excalidraw/SKILL.md`. The operator
  wants Excalidraw's hand-drawn look: keep the builder's sketchy lines and handwriting font, and
  never set `roughness: 0` or another `fontFamily`. The build puts both back if you do.

Then build the report with the adjacent `build-report.mjs`, one command, never by hand. It needs a
connection and Edge or Chrome:

```text
node BUILD RUNDIR --pr 143 --pr 144 --pr 145
```

Give `--pr` once for every pull request the run opened, in any order; leave it out when there is
none. It draws the diagram into the page, writes the PDF and the numbered pictures, and removes the
two working files. Link the PDF from `outcome.md`. A report that fails does
not change the run's status: say so in `outcome.md` and finish.

**Video.** A video is optional. Ask for one when the operator requested video, or when you judge
that watching the thing work will help the operator understand what was made (interaction,
movement, animation, sound). Say so in the task's brief: the Reviewer records a short screen
recording (webm or mp4) of the finished behaviour into its evidence directory. It is extra
evidence, never a required check, so a recording that cannot be made does not block acceptance.
Give each recording to the build with the number of its task's part, and it lands in
`report/vreport_N` beside `report_N.png`:

```text
node BUILD RUNDIR --video 2=tasks/t002/evidence-review-1-a1/demo.webm
```

Write exactly one `outcome.md`. Its first line after the title is bare `status: shipped`,
`status: escalated`, `status: failed-procedural`, or `status: stopped`. Shipped means reviewed,
accepted, integrated, and merged, not merely implemented. Name the commits and acceptance artifacts.
Always include the `Leftovers` JSON block; use `{"tasks":[]}` when empty. Record cleanup refusals
without turning an otherwise shipped run into a failed-procedural result. Reserve stopped for an
operator stop; evidence or machinery failures are not permission to claim shipment.
