---
name: arbiter-loop
description: >-
  Run a problem all the way through: committee decides, orchestration builds, and an escalation
  reopens the committee unattended, until something ships or a brake fires.
user-invocable: true
---

# Arbiter loop

Run `/arbiter-loop <problem>`. The name is not `/loop`: that one is taken by Claude Code's own
recurring-interval skill.

The loop joins the two halves that already exist. The committee decides *what is right*;
orchestration makes it real; an escalation sends a question that turned out to be a decision back
to the committee. It runs to completion with **nobody in the middle** -- no approval gate on a
merge, an escalation, or a decision.

For Route A's first judgement, read the `workflowSkills.loop` and
`workflowSkills.committee` preferences from
`~/.committee/loop.json` (or `COMMITTEE_HOME/loop.json`). If `grillMe` is true in either,
use the installed `grill-me` and `grilling` skills **before** D1. Ask interview questions in your
normal chat reply, never through `request_user_input_async` or another question tool; finish every
question round and wait for the user's confirmation. If this conversation already completed
that interview, do not repeat it. Put the agreed decisions in the problem file. After that,
ask no further user questions in this or any later Committee or Orchestration stage; record
assumptions instead. If `iHaveAdhd` is true in the Loop or Committee preference, read and follow
the installed `i-have-adhd/SKILL.md` for this first Arbiter's user-facing output only. It does
not add questions. Do not auto-use `ponytail` for the Arbiter, even if an older Committee preference
still enables it. Honor an explicit user request for a named `ponytail-*` skill within the
analysis-only Arbiter role, without passing it to C1 or C2. A true `ponytail` in the Loop or Orchestration preference applies only to
later Implementers, not to the Orchestrator. Ignore any older
`workflowSkills.orchestration.grillMe` preference; Orchestrators never use Grill-me.
Never read `seats.json` or pins to discover preferences. The driver passes the effective skill
settings to every Orchestrator stage it starts.

## Three entry routes

A chain has three supported starting routes. In Route A the invoking conversation arbitrates and
the driver runs each Orchestrator; Routes B and C are operator-started detached drivers.

### Route A: the invoking conversation is the Arbiter; each run goes to an Orchestrator agent

When a conversation types `/arbiter-loop <problem>`, that conversation **is the Arbiter of every
judgement in the chain** -- the first and every reopened one. It never hands a judgement to a new
Arbiter session. Each verdict's **run** is handed to a new Orchestrator agent configured from the
`orchestrator` slot in `loop.json` (`node LOOP --orchestrate`), and this conversation waits for its
outcome. The other agents in the chain are the ones the stage scripts launch -- C1 and C2 through
`SPAWN`; the Finder, Implementer and Reviewers through the Orchestrator's `RUNNER`. Never use the
host's built-in sub-agent tools (Codex `spawn_agent`, Claude's Task/Agent tool) for any stage, and
never start a `--problem`, `--from-plan` or `--from-judgement` driver from a chat unless the user
asks for a detached chain by name. If this conversation has Ponytail mode active (for example a
Claude Code session hook announced "PONYTAIL MODE ACTIVE"), ignore its rules for the whole chain:
you are the Arbiter, and Ponytail reaches Implementers only through the
`workflowSkills.orchestration.ponytail` switch.

Resolve `LOOP` (see "What the driver does") and use `<Documents>/Committee/<project>/` as the chain
directory. Then repeat, counting judgements against the cap (`--max-judgements`, default 3):

1. **Judgement.** Resolve `SPAWN` as the committee skill directs. Allocate
   `<Documents>/Committee/<project>/judgement-NNN/` with the max-plus-one mkdir-lock rule: choose
   the next number, attempt `mkdir`, and retry the next number on a collision. Creating the
   directory is the lock; never reuse a number. Run D1 and the rounds through the committee skill's
   normal invoking-session protocol, seeded with the problem on the first pass and with the latest
   escalation or handoff file afterwards. Finish with exactly one terminal file, then run
   `node SPAWN --dir DIR --judgement N --disclose-seats`.
2. **Route on the terminal file.** `jNNN-error.md`: stop. `jNNN-verdict-handoff.md`: the next
   judgement's seed is that file; go back to step 1 if the cap allows, otherwise stop.
   `jNNN-verdict.md`: go to step 3.
3. **Hand the run to an Orchestrator.** Run
   `node LOOP --orchestrate --verdict <absolute jNNN-verdict.md> --repo <repo> --project <project> --asked <chain dir>/asked-questions.txt`.
   It allocates `<Documents>/Orchestration/<project>/run-NNN/`, starts the Orchestrator agent from
   the `orchestrator` slot, and returns at once with `"status": "started"` and `runDir`. Tell the user
   in one line that Orchestrator RNNN is running as its own agent. Do not do the orchestration
   yourself, and do not start a second one for the same verdict.
4. **Wait for the run:** `node LOOP --wait-run --run-dir RUNDIR`. Each call waits up to 8 minutes
   and prints `status`; run it again while it says `running` (nothing else to do in between). Then:
   - `shipped`: stop -- the work is merged.
   - `shipped-unverified`: stop and tell the user which tasks merged without review-2.
   - `escalated`: run `node LOOP --check-escalation RUNDIR <chain dir>/asked-questions.txt`. If it
     prints `"repeat": true`, stop: the committee already answered that question. Otherwise the
     escalation file is the next judgement's seed; go back to step 1 if the cap allows.
   - anything else (`failed-procedural`, `stopped`, `no_outcome`, `unknown`): stop, and name the
     run's `orchestrator-stage.log` if the status was `no_outcome`.

Report the chain's end to the user in one short summary: each judgement and run directory, the
final status, and why it stopped. The brakes are the driver's code, not this conversation's
judgement: never skip `--wait-run` or `--check-escalation`, and never reopen a judgement past the
cap. `node LOOP --audit-run RUNDIR` gives the same verdict as a finished `--wait-run` without waiting.

**Detached continuation, only on request.** If the user asks to finish the chain unattended after
a judgement, write `DIR/adoption-intent.md` before round 1 with these canonical lines:

```text
Problem: <absolute problem file>
Repo: <absolute repository path>
Project: <project>
Judgement: <N>
Cap: <max-judgements>
Nonce: <fresh non-empty nonce>
```

`Nonce:` is **mandatory** (`adoption_intent_nonce_unreadable` otherwise); keep the six lines plain
`Key: value`. After the terminal file and seat disclosure, write `jNNN-ready.json` atomically with
exactly `judgementNumber`, `terminalFilename`, `terminalSha256` (sha-256 of the finalized terminal
bytes) and `intentNonce` (the `Nonce:` value), then run:

```text
node LOOP --detach --from-judgement <absolute dir> --problem <problem file> --repo <repo path> --project <project>
```

From there the driver runs every later stage as a new agent configured from `loop.json`; say so to
the user before running it. Adoption is idempotent: it refuses with `adopted_judgement_already_used`
when a run directory already references that judgement.

### Route B: the driver opens the first judgement

The plugin no longer has a Start tab. An operator can still run `node LOOP --detach --problem <file>
--repo <repo>` from a terminal; the driver then creates the first judgement and spawns its Arbiter
as a new agent. The rule is: *the driver arbitrates the first judgement unless someone hands it
one.* A chat agent does not take this route on its own (see Route A).

### Route C: a plan with nothing to judge

```text
node LOOP --detach --from-plan <absolute file> --repo <repo path> [--project <project>]
```

Route C has no opening Committee Arbiter, so it does not run Grill-me or require
`--preflight-complete`, even when the Loop or Committee switch is on. Once detached,
neither Orchestration nor a later Committee asks the user anything.

Some work has nothing to decide: a plan already worked out, a decision already taken elsewhere,
mechanical work with no fork in it. Use this route only when the user asks for it; it runs the
Orchestrator as a new agent from the `orchestrator` slot in `loop.json`. Running `/orchestration`
in the user's own chat remains the default for plan-shaped work.

`--from-plan` **replaces** `--problem` rather than accompanying it. Passing both is refused with
`plan_and_problem_conflict`, and passing it with `--from-judgement` is refused with
`plan_and_judgement_conflict` -- through `main()` and through `runChain` alike. All three name
iteration 1's input, and quietly preferring one of them is how a flag comes to accept a value and
change nothing -- the same shape as the bug this route was added to fix.

The driver copies the plan to `run-NNN/source-plan.md` itself, **before the orchestrator launches**
-- the same launch-time discipline the brake list has, through the same writer, with the same
contained failure (`run_inputs_unwritable` ends the chain through the ordinary finish, never a
stack trace) -- and does so for every run of the chain rather than only the first. The driver
writes it rather than asking the orchestrator to, because a chain that never had a verdict has
nothing else on disk saying what it was about: a run directory left empty by a stage that died
early would be unreconstructable. The name is load-bearing -- a run that came from no judgement
must not carry a file named for a verdict that does not exist.

**Every copy is the bytes the chain was hashed from**, held from validation, not a fresh read of the
caller's path at each iteration. A chain runs on the plan it was started with: that is what the
chain log's `sha256=` and the outcome record's `plan` link describe, and the artifacts are how a
chain is reconstructed. Re-reading shipped work nobody recorded -- a plan edited between run 1 and
run 2 left two files named `source-plan.md` holding different text, with the recorded hash matching
only the first and the chain reporting `shipped`. Refusing instead was the other option and is
worse: the chain's own merge can rewrite a plan that lives inside the repository, so a re-hash gate
would kill chains for doing their job, hours in, after run 1 had already merged. If the caller's
file has diverged, the chain log says so as a warning **at the point of detection, before the stage
that follows** -- a warning logged after the stage is a warning nobody could have acted on -- and
the chain continues:

```text
warning: the plan file at <path> has changed since the chain started (sha256 <now>); run 2 carries the bytes the chain was hashed from (sha256 <frozen>)
```

`is no longer readable` takes the place of `has changed` when the file has been moved, renamed, or
locked. That read is contained: a plan that disappeared mid-chain used to throw `ENOENT` straight
out of the driver, ending the chain log at the last judgement with no `chain end:` line, no links,
no outcome record, and an empty run directory that had already consumed its run number.

**A plan start spends iteration 1**, exactly as an adopted Route-A judgement does. So with
`--max-judgements N`, a plan chain allows at most N orchestration runs and at most N-1 judgements.
`--max-judgements 1` with `--from-plan` therefore means *run the plan, and never open a committee*:
an escalation lands on the cap and stops the chain. Pass at least 2 to let it reach one.

## What the driver does, and what it does not

`loop-run.mjs` spawns two kinds of agent and reads files between them. It makes **no judgements**:
every decision belongs to the arbiter or the orchestrator. The driver decides only when to stop,
and it decides that from files on disk -- never from what an agent says about itself.

```text
node LOOP --problem <file> --repo <path> [--project <name>]
          [--max-judgements 3] [--judgement-timeout <duration>] [--run-timeout <duration>]
node LOOP --detach --from-judgement <absolute-dir> --problem <file> --repo <path> [--project <name>]
node LOOP --detach --from-plan <absolute-file> --repo <path> [--project <name>]
```

`LOOP` is whichever exists: `~/.claude/skills/arbiter-loop/loop-run.mjs` or the same path under
`~/.codex/skills/`.

`--detach` is the lifetime boundary for the driver process. Route A uses it only after its session
judgement has been finalized. Route B's plugin spawns the driver as its own already-detached child
process (never passing `--detach`), so the validate-then-relaunch and env-scrub behavior is specific
to the CLI's own `--detach` flag and does not run on that path; a Route-B startup failure surfaces
only in the chain log. The CLI's `--detach` validates the arguments, re-launches this script as a
process of its own, and returns immediately:

```json
{ "result": "detached", "pid": 31084, "log": "<problem file>.log" }
```

Report the log path to whoever started the chain. A detached process has nowhere else to say that it
failed, and the chain log inside the judgement directory only exists once the chain gets that far.
For a direct CLI launch, omit `--detach` only when something else already owns the process for its
whole life -- a test harness, or a wrapper that intends to block. Route B's plugin launch is already
detached by its own child-process boundary.

The problem file is prose: what is wrong, what you want, what you already know. It becomes the
arbiter's input for D1. Write it as if for a colleague who has not seen the code.

## The stages

**1. Committee.** A driver-owned stage creates `judgement-NNN`, spawns an Arbiter with the committee
skill, and waits for exactly one terminal file **and** its `jNNN-ready.json` marker. A Route-A
judgement is already finalized and enters here through explicit adoption. Then:

| Terminal file | What the driver does |
| ------------- | -------------------- |
| `jNNN-verdict.md` | hand it to orchestration |
| `jNNN-verdict-handoff.md` (`needs-evidence`) | seed the next judgement with it -- the check stays inside the committee |
| `jNNN-error.md` | stop; the machinery failed or a human ended it |

The terminal alone is not the readiness signal. The marker binds the exact terminal filename and
its SHA-256, and carries a non-empty `intentNonce`; adoption additionally cross-checks the intent
file's project and nonce.

**2. Orchestration.** The driver creates `run-NNN`, spawns an orchestrator with the orchestration
skill and the verdict path, and waits for exactly one `outcome.md`. Then:

| Status | What the driver does |
| ------ | -------------------- |
| `shipped` | stop -- the work is merged; `shipped-unverified` if a merged task lacks review-2 |
| `escalated` | read the question and go back to the committee, **if the question is new** |
| `failed-procedural`, `stopped` | stop |

**3. Back to the committee.** A new judgement opened after an escalation is driver-spawned. The
escalation file seeds it, and its new Arbiter writes its own D1 rather than inheriting the
orchestrator's framing.

### Escalating out of a chain that has judged nothing

**In a plan chain the escalation is the problem, not the seed.** A judgement opened in a chain
started with `--from-plan` receives the escalation file as *the problem to judge*, with the plan
named only as standing context and an explicit instruction to judge the question and not the plan.

The ordinary reopen framing does the opposite: it puts the standing problem file first and demotes
the escalation to evidence. That is correct when the problem file has already been judged once and
produced the verdict being implemented, because the standing frame holds and the escalation refines
it. In a plan chain nothing has been judged, and a plan is a document written for an implementer --
"here is what to build". Hand it to a committee as the problem and the committee judges whether to
build it. Worst case it returns a verdict contradicting the plan the caller passed `--from-plan`
precisely to declare settled, and the next run implements and merges that unattended. The failure
mode we chose instead is the visible one: a chain can forget part of a plan, which shows up as work
that did not happen, rather than shipping work nobody asked for.

**The context the committee is given is the frozen copy, never the caller's live path.** The prompt
names the latest run's `source-plan.md` -- the bytes every run implements -- not the file the
caller passed. Seeding the committee with the live path meant that after a mid-chain edit the
committee read the drifted text while the implementation implemented the frozen one: the driver had
decided which bytes were authoritative and then sent the committee to the ones it rejected.

**Only the first committee a plan chain opens is told it is the first.** "No committee has judged
this chain" is true exactly once, and the old branch said it to every committee a plan chain
opened, because the sentence was gated on the plan alone. At judgement 2 the arbiter was told the
chain was unjudged while judgement-001 sat beside it, and was never told what that judgement had
decided -- so two committees in one chain could rule against each other on overlapping ground and
the next run would merge the second unattended. Every later committee is told instead how many
judgements the chain has already had and which directory holds the latest of them, named as a
sibling of its own directory rather than by absolute path: the plan-chain arbiter prompt is the
longest arbiter prompt the driver builds (every orchestrator shape is longer, since that prompt
carries the finder-first and two-review rules), and it is measured against its per-stage budget in
`test-runners.mjs` --
the sentence has a fixed cost however many committees the chain opens. A needs-evidence handoff
counts as a judgement here exactly as a verdict does.

**Escalation is not forbidden in a plan chain, and forbidding it would not work.** An escalation is
the orchestrator's finding that the work has stopped being implementation and become a decision that
changes what to build -- which is evidence a committee is now warranted, not evidence it is not. And
the orchestration skill already says to proceed on the orchestrator's own judgement when a verdict is
missing or unclear, so an orchestrator told it may never escalate does not stop; it decides the
design question itself and merges it. That converts a visible stop into a silent quality regression
on exactly the cases reserved for a judge. A plan start therefore **defers** the committee rather
than skipping it: the first escalation opens the chain's first judgement, and from there the chain
is ordinary. A caller who really does want "no committee, ever" gets it as a setting --
`--max-judgements 1`.

Run 2 of a plan chain is told, alongside its verdict, that the plan is still the standing work and
that the verdict settles one question inside it rather than the whole of it. Without that clause the
run implements the answer to the escalated question and drops the rest of what the caller asked for.

### Adoption validation and readiness recovery

`--from-judgement <absolute-dir>` is the only continuation entry; the driver has no resume logic.
Before adopting, it requires the absolute directory to exist and be named `judgement-NNN`, to be
the highest-numbered judgement directory in its project, and to contain exactly one non-empty
terminal whose number matches `NNN`. It then requires `jNNN-ready.json` with the matching judgement
number and terminal filename, a 64-hex `terminalSha256` matching the finalized terminal bytes, and
a non-empty `intentNonce`. Finally, `adoption-intent.md` must exist, its `Project:` must match the
project derived from the directory, and its readable `Nonce:` must equal the marker nonce. A run
directory that already references the judgement is refused with `adopted_judgement_already_used`.
The adopted judgement is iteration 1 of `--max-judgements`.

That reference scan reads a run's own record and skips the two files the driver copies into a run
verbatim from text it did not author: `source-plan.md` and `asked-questions.md`. The scan is a
substring search for names as short as `j007-verdict.md`, so without the exclusion a plan containing
the ordinary sentence "Implement the split described in j007-verdict.md." made a later, legitimate
`--from-judgement judgement-007` fail, naming a run that implemented nothing of the sort -- and
there was no remedy inside the tool, because the scan is permanent and the run record is
append-only. Naming the verdict a plan came from is the most likely sentence in a plan. Neither
excluded file ever says what a run implemented, so the check loses nothing: a run that really did
implement a judgement records it in `source-verdict.md`, which is still scanned, and by hash as
well as by name.

`--from-plan <absolute-file>` is checked far more thinly, on purpose. The file must be absolute,
exist, be a file, be readable, and be non-empty: `plan_not_absolute`, `plan_missing`,
`plan_not_file`, `plan_unreadable`, `plan_empty`, and `plan_unsafe` for a path the entry-time
character validation refuses. There is **no marker, no nonce, and no already-used check.** Adoption
needs all three because a finalized judgement is numbered state *inside* a chain, so two chains
claiming iteration 1 of the same judgement is a duplicate orchestrator on decided work. A plan is
caller-supplied input, like `--problem`, which has never had a reuse check -- re-running a plan
after a chain failed is the normal way to retry it. Because nothing else on disk binds a plan, the
driver reads it exactly once at validation, records its SHA-256 in the chain log and in the outcome
record's `plan` link, and writes every `source-plan.md` from that carried buffer.

For a driver-run committee stage, readiness requires the terminal and marker together. If the stage
has failed after leaving its terminal, the driver re-polls for the marker for a bounded 30-second
grace, polling about once per second. If the marker still does not arrive, it discards the terminal,
names that terminal in the chain log, and fails the chain with the readiness reason.

The driver-side marker mechanism is the driver's own Arbiter stage prompt in `loop-run.mjs`: it
instructs marker-writing with the intent nonce when present, otherwise a fresh non-empty nonce. This
applies to every driver-run committee stage, including Route B's first judgement and reopened
judgements, which do not have an intent file.

## Detached environment and entry safety

At the detached boundary, `relaunchDetached` removes `PASEO_AGENT_ID`, `PASEO_AGENT_CWD`, and
`PASEO_WORKSPACE_ID` from the child environment, while keeping `PASEO_CLI`. These are caller-binding
values: retaining the invoking conversation's agent, cwd, or workspace would bind a detached
driver's later stages to that conversation's parentage and location. The scrub belongs at the
relaunch boundary; it is not a blanket scrub of the driver's nested stage calls.

Before either route runs, the driver resolves `--repo` and refuses it when it is inside
`~/.paseo/worktrees/`, with the named reason `repo_inside_paseo_worktrees`. This prevents a chain
from treating an ephemeral task worktree as its repository. The `weak-bedbug` incident is the
reason this is explicit: a chain run against a worktree created `Committee/weak-bedbug/`,
`Orchestration/weak-bedbug/`, and `pins/weak-bedbug/` namespace trees.

`--judgement-timeout` is the deadline for driver-run Arbiter stages. Orchestrator stages have no
default time limit; `--run-timeout` adds one when explicitly passed. Route A's first judgement is
run by a person in the invoking session, not by a driver stage timer; after finalization, its
adopted continuation and any reopened judgements are driver-run.

The judgement deadline is hard. The driver's nested-agent liveness probe only keeps an idle
arbiter from being failed early while its members are still working; it never extends the
deadline. When the deadline fires the chain ends `failed` with the arbiter and any members left
running — nothing archives them — so a live judgement keeps spending tokens until someone runs the
committee script's `--stop-round`. The default scales with the seat file's `maxRounds`: 55 minutes
per round, so `165m` at the default cap of 3, `275m` at 5, and `550m` at 10. That allows the
per-round member ceiling (`45m`) plus roughly ten minutes of Arbiter work; D1 and the close may
need more time. A judgement expected to exceed that budget needs an explicit
`--judgement-timeout` (`9h` is accepted; durations take `s`, `m`, or `h`). An explicit value is
never overridden. The plugin's Start tab passes no `--judgement-timeout`, so a plugin-started chain
always runs on the scaled default. A seat file whose `maxRounds` is invalid fails the driver at
entry as `seats_config_invalid`, before anything detaches, exactly where the committee script would
fail its first spawn.

## The brakes

Nothing here waits for a human, so the brakes are structural.

- **The same question never goes to the committee twice.** Before each run the driver writes every
  question already escalated in this chain to `run-NNN/asked-questions.md`, and the orchestrator's
  prompt names that path and tells it to decide those itself. If the orchestrator escalates one
  anyway, the driver refuses to open a judgement for it and stops. A committee that has already
  answered a question will answer it the same way; asking again spends a judgement and returns to
  the same place.
- **The list travels as a file, and that is not a downgrade.** The half of this brake that is
  guaranteed has always been the driver's own refusal, which reads the escalation file the
  orchestrator wrote and never depended on the orchestrator having read anything. The prompt half
  was always advice. What changed is that the advice is now deliverable: a question is
  agent-authored free text, and interpolating it into an argument vector meant one `%` refused the
  whole stage launch on Windows and one `undefined` refused it everywhere, under a reason naming a
  driver bug that does not exist. A path costs the same whether the list holds one question or
  fifty, and the questions reach the file byte for byte.
- **Question matching errs toward "same".** Two questions match on loose word overlap, not exact
  text. A false match costs one orchestrator decision; a false miss costs a whole judgement and
  risks the ping-pong the brake exists to prevent.
- **An iteration cap**, three by default. Reaching it stops the chain. `--max-judgements` counts
  iterations rather than judgements: an adopted Route-A judgement and a Route-C plan start each
  spend one without the driver running a committee, so a chain can reach the cap having opened
  fewer judgements than the number names. The flag keeps that name because Route A's recorded
  continuation command, this file, and the plugin's start vector all use it; the finish message
  says how many judgements the driver actually ran, so the log does not repeat the flag's claim.
  It counted the adopted one too at first, which made it repeat the claim exactly on Route A --
  "reached the 3-iteration cap after 3 judgement(s)" against two arbiter stages -- so an adoption
  is named separately instead of counted, and the message under-reports nothing either:

  ```text
  reached the 3-iteration cap after 2 judgement(s); judgement-007 was adopted, not opened by this chain
  ```
- **In a plan chain the repeat brake is calibrated slightly differently, and fails closed.** The
  matcher errs toward "same" because a false match costs one orchestrator decision while a false
  miss costs a whole judgement. That trade assumes the recorded question was already answered by a
  committee. The first question recorded in a plan chain was answered by nothing at the time it
  entered the list, so a plan chain is marginally likelier to stop on a false match. Stopping is
  the safe direction, but it is a different calibration and worth knowing before reading a log.
- **Most forks never escalate at all.** The orchestration skill decides technology choices, naming,
  decomposition, and anything else that does not change what the verdict asked for.

## Where things land

```text
<Documents>/Committee/<project>/judgement-001/ -- decisions
  adoption-intent.md       Route A only, before round 1
  j001-ready.json           readiness marker after terminal and disclosure
<Documents>/Committee/<project>/chain-YYYY-MM-DD.md -- every step, appended as it happens
<Documents>/Orchestration/<project>/run-001/ -- facts and code
  source-plan.md            Route C only: the plan the chain started from, copied by the driver
                            from the validated bytes, before the stage launches, in every run
  asked-questions.md        written by the driver before the stage launches, when the chain
                            has already escalated something; absent on the first run
```

The chain is reconstructed from the artifacts: a run's `source-verdict.md` names the judgement it
came from, a run that came from no judgement carries `source-plan.md` instead, and a judgement
seeded by an escalation names that file. A Route-C chain that never escalates therefore leaves
`Committee/<project>/` holding a chain log and no judgement directories at all; that absence is
itself the record. The outcome record of a plan chain begins with a `plan` link -- the caller's
path, the SHA-256 of the validated bytes, and `no-verdict` -- so the chain is walkable even after
the caller's file changes or disappears. The chain log is for a human reading afterwards, not a
source of truth.

### Where a chain appears in Paseo

Paseo groups agents by project, and a project is the exact directory a workspace was created at —
so a stage launched in its own judgement or run directory used to mint a project named
`judgement-001` or `run-001` beside the repository's, and every member and role it spawned
followed it there. The driver now launches each stage into a workspace whose directory is the
repository: a judgement's arbiter and its members go into `Committee - NNN`; a run's orchestrator
with its finders and reviewers into `Orchestration - NNN`; each task's implementer works in a
worktree workspace titled `Orchestration - NNN - TNNN (summary)`, the summary being the brief's
heading. All of it sits under the repository's project in the sidebar, and task rows stay after
their merge — cleanup keeps the worktree, branch, and workspace; the operator archives them by
hand. The stage directories above are unchanged — the prompt still names them and the driver
still watches them; only the launch cwd moved to the repository. The workspace is found by title
and repository path, so two chains run on one repository under different `--project` names share
`Committee - 001` and `Orchestration - 001`; keep one project name per repository. When the workspace cannot be
listed, resolved, or created, the stage launches in its stage directory as before and the chain
log says so: `warning: stage "Orchestration - 001" could not be placed under the repository (...)`.

In-chat Route A (`node LOOP --orchestrate` from this conversation) places the run differently: the
Orchestrator is launched as this conversation's child, so it and its finders and reviewers open in
the conversation's own workspace rather than a new `Orchestration - NNN` one. Only each task's
implementer worktree still gets its own workspace under the repository's project, because a
worktree is a separate checkout of that repository.

## Configuration

`~/.committee/loop.json`, optional -- both roles default to claude/opus-5 at high effort:

```json
{
  "arbiter":      { "provider": "claude", "model": "claude-opus-5", "thinking": "high", "mode": "bypassPermissions", "fast": false },
  "orchestrator": { "provider": "claude", "model": "claude-opus-5", "thinking": "high", "mode": "bypassPermissions", "fast": false }
}
```

Seats and roles are configured separately, in `~/.committee/seats.json` and `roles.json`. The loop
does not touch either: the arbiter reads neither, and the orchestrator reads only roles. `fast` is
optional on both loop slots, must be a boolean when present, and absent means off. The merged
fallback shape supplies `fast: false`; a present non-boolean is rejected after that merge with
`loop_config_fast_invalid`, before detach or a stage launch.

## Rules the driver enforces itself

- **Two reviews per attempt are audited from the files.** On `shipped`, the driver names in the
  chain log every task whose latest attempt has no sealed `review-2[-aN][-rN].md`. The merge has already
  happened by then, so the chain finishes as `shipped-unverified` (exit 1), never as `shipped`.
- **Committee completion is two files.** A driver-run committee stage is finished only when its
  exactly-one terminal file and its `jNNN-ready.json` marker pass validation. An orchestration stage
  is finished when its `outcome.md` exists.
- **Idle is not finished.** An Arbiter that starts a committee round in the background ends its turn
  to wait for it, and is idle -- correctly -- for the whole round. Reading idle as "stopped without
  producing anything" failed a live chain seventy-five seconds in, while the judgement it gave up on
  went on to complete a full verdict. Idle only counts alongside a stage directory that has stopped
  changing, because a file appearing is what progress actually looks like. A quiet directory alone
  is still not enough: a role works in a worktree and touches nothing in the run directory until it
  finishes, which is how run-003 was failed thirteen minutes into a run that went on to ship. So
  before declaring an idle, quiet stage dead, the driver asks `paseo ls` for the stage's own nested
  agents by the labels the runners put on them (`repo`/`judgement` for seats, `project`/`run` for
  roles -- read-only, never a duplicate-launch sweep); anything running keeps the stage alive, an
  unanswerable listing counts as alive, and only a readable listing with nothing running, held for
  the idle grace plus an extra margin, ends the stage. The margin exists because a role that dies
  without output is discovered by its own runner on the same idle-grace clock, and that recovery
  must win the race.
- **Every role runs non-interactively.** The loop config uses `bypassPermissions`, and the committee
  and orchestration role configs use modes that do not prompt. The per-stage auto-approver was
  removed because a stalled approver could silently halt a run.
- **`paseo run` permission is a named failure.** If an agent reaches `permission` anyway, the
  transport gives it a short grace window and then records `blocked_on_permission`; the driver does
  not wait indefinitely for an approver or fence the state as healthy.
- **Every launch rides the payload-file bridge.** Fast or not, a stage's prompt travels in a
  mode-0600 payload file, the bridge child is spawned shell:false through Paseo's own runtime, and
  the daemon creates the agent in-process; `fast` is a feature flag inside the payload, never a
  routing decision. Prompt text crosses neither a shell nor a command line, so
  `argument_contains_newline`, `argument_contains_percent`, and `command_line_too_long` no longer
  occur for launches. A bridge failure is a named, creation-time refusal — `fast_bridge_*`,
  `fast_creation_rejected`, `fast_workspace_*`, `fast_payload_invalid`, `paseo_cli_missing`,
  `paseo_runtime_*` — and it never silently falls back to a CLI launch (the `fast_` prefix on
  those reasons is wire compatibility, not a sign the slot was configured fast). A slot with
  `fast === true` additionally requires the exact provider/model capability and may return
  `fast_mode_unsupported`, `fast_mode_unsupported_provider`, `fast_mode_unsupported_model`, or
  `fast_mode_capability_unanswerable`; the capability probe never runs for a fast-off slot.
- **A stage can be refused for memory before it launches** — `memory_low`, `memory_brake_held`,
  `memory_floor_unreachable`, `memory_limit_invalid`. The shared brake reads free memory
  immediately before every launch and refuses when what is left would not carry the new runtime
  above the floor. It waits, bounded, before giving up, and the wait sits before the stage deadline
  so it is never billed to the stage. A `memory_low` refusal means no agent was created and the
  machine is full: it is **not** a reason to relaunch. An arbiter launched into 0.8 GB free is the
  launch that took a machine down.
- **`assertPromptSane` still runs on every stage prompt** before the bridge — it guards the
  prompts this driver builds against interpolation bugs. The command-line guard is gone from this
  driver entirely: its remaining CLI vectors (inspect, archive, the label-ANDed `ls -g` probes)
  carry only machine-generated arguments — agent ids, fixed verbs, labels this driver itself
  stamps — quoted by the transport. What protects them is entry-time validation: directory and
  project names are checked for `%` and newlines before any vector is built, so nothing
  caller-shaped reaches cmd.exe unchecked. (The guard function itself survives in the role
  runner, at its two sites.)
- **Nested runners never share a label set.** The driver's agents carry `chain`/`stage`; committee
  members carry `judgement`/`seat`/`round`; orchestration roles carry `run`/`role`/`task`. An outer
  runner's label sweep must never find an inner runner's agent, or it will refuse its own launch as a
  duplicate. `paseo ls --label` is AND, which is what makes this hold.
- **Structural controls are the boundary.** An agent is constrained by its working directory, the
  reviews, the diff, and the repository cleanliness gate; there is no allow-list or approver standing
  between a worker and a tool request.
- **Agents are told nobody is watching.** Both prompts say so explicitly, because a guide that
  permits asking the user will otherwise stall a run that has no user.

## Tests

`node ~/.committee/tests/run-all.mjs` -- four suites, no agents spawned, no tokens spent. Run it
after touching the transport library, a runner, or this driver.

The transport suite runs against **real captured CLI output** rather than hand-written JSON, which
is the point: a parser bug lived here for hours doing damage while nothing raised an error, and it
survived because any check written from imagination would have used the shape its author already had
in mind. `paseo inspect --json` is nested four levels deep and answers for a missing agent with a
valid `{"error":...}` object. Neither is something you invent.

## Status

**Six live chains, the last of them on a real codebase rather than a fixture.** Problem file ->
judgement (verdict) -> run (finder, implementer in its own worktree, review, fresh cross-review
session, merge) -> merged commit, tests green, source checkout untouched until the
merge.

The sixth is the one worth reading. Three committee rounds -- the first time R3 has opened on a real
question -- with a seat that synthesised test clips and measured rather than argued, dissolving its
own position. The verdict split into two parallel tasks. Four defects then surfaced *after* an
implementer reported its task complete, and two of those were found only by the cross-review, on a
branch the first reviewer had passed as clean. Both tasks cleared on their first rework.

It is also the chain that showed the driver dying with its launcher: an agent archived mid-run took
`loop-run.mjs` with it, which is what `--detach` exists to prevent.

Twelve defects have surfaced across these chains and are fixed:

- the finder was never told where the repository is, and reported every file as absent;
- the implementer was never told to commit, so the branch a merge would take stayed empty;
- a rework had nowhere to write: outputs were keyed by task alone, so the second attempt aimed at
  the sealed file it was meant to replace and the runner refused it forever;
- a reviewer was denied the tool it needed to write its own output and deadlocked;
- the per-stage approver was shut down while its agent was still working, stranding it;
- a run that merged its work wrote its status as a markdown heading and was recorded as `unknown`;
- a falsely-reported reviewer failure suppressed the marker that formerly made the cross-review
  swap providers, which would have voided that run's provider-diversity rule silently;
- the permission allow-list stalled runs on tool names nobody had enumerated;
- a JSON parser read from the last brace, so `paseo inspect` returned nothing and two callers
  silently stopped working;
- a reviewer was never told which worktree held the change, and rejected a correct one as absent;
- `idle` was read as finished, failing a chain while its judgement went on to complete;
- the driver died with the agent that launched it, ending a run that had implemented everything and
  reviewed none of it.

Two of them were found by a run's own orchestrator auditing the machinery it was running on. The
rest came from running the thing and looking at what actually happened.

**The reopen path is verified deterministically rather than live.** `test-reopen.mjs` drives the
real `runChain` with stubbed stages: an escalation opens a second judgement, the new arbiter is
seeded with the escalation file and told to write its own D1, a repeated question is refused, a
genuinely different one is allowed, the judgement cap stops the chain, and the log records it all.
Only the two agent spawns are stubbed; every decision the driver makes is production code.

**Route C is verified the same way**, including the decisions easiest to get wrong: a plan start
ships without opening a judgement and spends iteration 1; an escalation opens the chain's first
committee with the *escalation* in the problem position and the FROZEN copy -- not the caller's
live path -- as context (both asserted negatively, because either can silently regress to the plan
or to the live file); the frozen bytes survive a mid-chain edit with the drift on record before the
committee that follows it; and a deleted plan degrades to a named finish. The plan-chain launches
are measured against their own per-stage prompt budgets in `test-runners.mjs`, and the conflicts
are refused through both `runChain` and the CLI entry point.

No live chain has escalated yet, and that is the system working rather than a gap: the committee
settled every question it was given, including one whose problem statement made a false claim about
the code that it caught in D1. Escalation is rare by construction.
