# Orchestration operations reference

Load only the relevant section for an exceptional state. Normal planning/review behavior is in
`SKILL.md`; worker evidence is in `verification.md`. No incident history needs to be loaded into
the premium lead for an ordinary task.

## Files and identity

A run lives outside the checkout, e.g. `<Documents>/Orchestration/<repo>/run-001/`:

- `run.md`, `decisions.md`, `source-verdict.md`, optional driver-written `source-plan.md` and
  `asked-questions.md`. Do not modify driver-owned source copies.
- `findings/fNNN-*.md` and task `brief.md`/`rework-N.md`.
- Task `.worktree` contains the checkout path; `.workspace.json` is runner-owned launch/cleanup
  identity. Never fabricate or hand-edit it.
- `result.md`, `review-1.md`, `review-2.md` and their `.done` sentinels. Attempt 2 uses `result-a2.md`,
  `review-1-a2.md`, `review-2-a2.md`. Each attempt survives independently. Review rounds after the
  first two carry their number: `review-1-r3.md`, `review-2-a2-r4.md`.
- New task `verification.json`, generated `review-context[-aN][-rN].json`,
  `review-brief[-aN][-rN].md`, the `review-seals[-aN].json` ledger, `acceptance[-aN].json`,
  Orchestrator `note-N.md` files, bounded `review-dispatch-N[-aN].log` tails and worker-owned evidence.
- Optional `blocker.md`, `escalation-NNN.md`, and terminal `outcome.md`.

The first Implementer call uses `--repo MAIN_REPO --worktree`; rework uses
`--repo RECORDED_WORKTREE --attempt N` without `--worktree`. The existing runner selects the
recorded workspace automatically. A new worktree on rework would silently discard the earlier branch.

## Completion, failures, and safe resumption

Completion is a nonempty, non-stub report plus `.done`, never launcher text or a UI status alone.
Always recheck output before declaring an agent dead. `alreadyComplete` means a sealed result
exists; do not destroy it. `alreadyRunning` means inspect the existing dispatch, not create another.
The checker likewise reuses sealed reports and refuses stale attempt contexts.

For an invalid sealed evidence record, create a new review attempt after checking no worker remains
active; do not remove `.done` and rewrite history. An incomplete/unsealed dispatch needs diagnosis
before a retry. Keep the same base/policy and correct brief unless requirements genuinely changed.
The three-implementation-attempt brake is not permission for unlimited reviewer retries.

There is no default working-time limit for Finder/Implementer/Reviewers. An explicit `--timeout`
is forwarded to the existing role runner. A timeout is not proof the underlying agent stopped;
inspect output and agent liveness before resuming. This change does not add daemon-level cancellation.
Memory/permission/idle guards and runtime reaping remain owned by `run-role.mjs` and its transport.

`memory_low` is not a retry signal: wait for existing work to finish or reduce concurrency.
`memory_brake_held` is an operator hold. `memory_floor_unreachable`, `memory_limit_invalid`, missing
config, bridge failures, and invalid providers need machinery/configuration diagnosis, not another
blind agent launch. Keep provider-specific model identifiers in operator settings, not skill text.

The runner uses the payload-file bridge, resolves `roles.json`, and owns reservations/staggering.
Do not replace it with direct provider CLI calls. A malformed `fast`/`independentFast` setting is
refused before launch. Detailed `fast_bridge_*`/`paseo_*` errors belong in diagnostic evidence, not
routine lead context. No silent model/provider fallback is allowed.

## Merge conflicts

Abort the target merge before doing anything else. Have API workers diagnose conflicting files,
hunks, and intended behavior. A fresh implementer resolves the conflict in its worktree. Resolution
is a new code change: new attempt, both reviews, required visuals, check-only acceptance, then merge.
The Orchestrator never edits product files, including conflict markers or one-line fixes.

## Cleanup

After a successful merge:

```text
node RUNNER --dir RUNDIR --run N --cleanup-task --task tNNN --repo MAIN_REPO
```

Default cleanup verifies that the recorded branch is merged into the main repository's HEAD and
records a keep result. Worktree, branch, and sidebar workspace remain. `--repo` must not be the task's
own checkout: checking a branch against its own HEAD would establish nothing about integration.

Normal results: `kept`, `already-kept`, or `already-clean` (a prior explicit archive). A kept task
with `worktreeMissing: true` needs a Leftovers entry with reason `worktreeMissing`.
A refused cleanup keeps resources and names the reason, e.g. `branch_not_merged`,
`workspace_record_missing`, `workspace_record_unreadable`, `workspace_record_incomplete`,
`branch_merge_check_failed`, or `cleanup_record_failed`. A premature cleanup must follow a real merge.

`--archive` is an explicit operator reclaim, never the protocol default. It archives the workspace,
prunes worktrees, and safely deletes the branch. Outcomes include `cleaned`, `already-clean`, or
`refused`, with recorded `archive`, `prune`, and `branch` phases. `agent_alive` means keep the resources;
never stop another agent just to clean. Preserve `lingeringCwd` as a leftover when reported.

Before final outcome, sweep merged tasks lacking a successful cleanup record. Do not clean away
unmerged evidence for escalated/failed/stopped tasks. Runtime reaping remains separate: the existing
runner exports transcripts and reaps only agents it can establish are finished. Do not bypass its
liveness and output checks or globally delete unrelated agent sessions.

## Terminal outcome

Exactly one `outcome.md`; the first line after its title is bare lowercase `status: VALUE`, with no
Markdown decoration. Values are `shipped`, `escalated`, `failed-procedural`, `stopped`.
Shipped requires acceptance, required integration checks, merge, and a recorded cleanup attempt.
Escalated names the one question and escalation file. Missing/lost evidence or machinery failure is
failed-procedural. Stopped is an operator stop, not a user confirmation the lead waits for.

A cleanup refusal on an otherwise shipped run belongs in Leftovers; it does not itself make the
run failed-procedural. Preserve unresolved task identity and evidence.

Always include a `Leftovers` heading and one fenced JSON object. Empty:

```json
{"tasks":[]}
```

Otherwise add one entry per unresolved cleanup or deliberately retained unmerged task:

```json
{
  "tasks": [{
    "task": "t001",
    "branch": "r001-t001",
    "worktree": "RECORDED_PATH_OR_NULL",
    "workspaceId": "RECORDED_ID_OR_NULL",
    "phases": {"archive": null, "prune": null, "branch": null},
    "reason": "branch_not_merged"
  }]
}
```

Use actual JSON null, not placeholder strings, when identity is unavailable. Copy phase statuses
from the runner; keep-mode results have no archive/prune/delete phases. A deliberately retained
unmerged task uses the terminal status as its reason. Normal successfully kept tasks are not leftovers.
