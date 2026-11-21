# Verification evidence contract (version 2)

Read this only when dispatched to review with a `review-context[-aN].json`. The helper uses the
existing `roles.json` reviewer and independent-reviewer profiles unchanged. In the operator's Luna
setup these are API sessions; the helper adds no model selection or paid visual-review slot.

## Worker output

Write the report file your dispatch names (`review-1.md`, `review-2-a2.md`, or a later round such
as `review-1-r3.md`). Write a compact summary, what you found and fixed, and evidence links.
Include exactly one fenced block tagged `orchestration-review`, containing valid JSON in this shape:

```orchestration-review
{
  "schemaVersion": 2,
  "task": "t001",
  "attempt": 1,
  "round": 1,
  "commit": "COPY_FULL_COMMIT_FROM_CONTEXT",
  "contextSha256": "COPY_CONTEXT_SHA256_FROM_CONTEXT",
  "reviewer": "review-1",
  "verdict": "fixed",
  "fixCycles": 2,
  "resultCommit": "FULL_SHA_OF_YOUR_LAST_FIX_COMMIT",
  "handoff": {
    "path": "tasks/t001/evidence-review-1-r1/handoff.md",
    "sha256": "ACTUAL_HANDOFF_SHA256"
  },
  "summary": "The empty-list case threw; fixed in list.ts. All required checks pass on the fix.",
  "checks": [
    {
      "id": "COPY_CHECK_ID_FROM_CONTEXT",
      "status": "pass",
      "observation": "Actual command, exit status, and observed result.",
      "evidence": {
        "path": "tasks/t001/evidence-review-1-a1/targeted-test.log",
        "sha256": "ACTUAL_ARTIFACT_SHA256"
      }
    }
  ],
  "visual": {
    "status": "pass",
    "observation": "Actual build commit, route or scene, viewport/state, coverage and limitations.",
    "images": [
      {
        "path": "tasks/t001/evidence-review-1-a1/render.png",
        "sha256": "ACTUAL_IMAGE_SHA256",
        "observation": "Specific observed features and defects in this image."
      }
    ]
  }
}
```

All placeholders must be replaced with actual values. Copy `task`, `attempt`, `round`, `commit`,
`reviewer`, and every check ID from the context exactly. `reviewer` identifies the slot, not the
provider/model. Never read the other reviewer's report or evidence; read only the notes the brief
lists. Write artifacts under your own unique reviewer/attempt/round directory, relative to the run
root. Paths escaping the run (including symlinks)
are refused. Do not store secrets or unrelated personal information in evidence.

`verdict`:

- `accept`: every check passed on `commit` and you changed nothing. `fixCycles` is 0; no
  `resultCommit` or `handoff`.
- `fixed`: you committed fixes and every check passes on `resultCommit`, a descendant of `commit`.
  `fixCycles` is 1-10. The checks and visual evidence describe `resultCommit`.
- `unfixed`: after up to 10 cycles a check still fails. `resultCommit` is your last commit (or
  `commit` if you kept nothing). The checks describe what still fails.
- `escalate`: passing would need a different acceptance check or requirement, conflicting
  requirements must be resolved, or a design decision is missing. `handoff` holds the question.
- `blocked`: you could not perform a required check (tools, access, an app that will not start).

`fixed`, `unfixed` and `escalate` require `handoff`: your note of facts for the next reviewer or the
Orchestrator, with its actual SHA-256. Each check status: `pass`, `fail`, or `blocked`.
Non-blocked checks need a nonempty evidence file and its actual SHA-256, not just a command you
intend to run. Include commands, outputs, environment, and outcomes in those artifacts. A blocked
check still needs an observation explaining what is missing. Any one artifact may be up to 2 GB,
but prefer a readable summary (counts, first failures) over a raw multi-megabyte dump.

Visual status: `pass`, `fail`, `blocked`, or `not-required`. Visual pass/fail needs at least one
actual PNG/JPEG/WebP/GIF artifact and per-image observations. `not-required` is allowed only when
the context does not require visual inspection. Use `{"status":"not-required","images":[]}`.
Unavailable browser/image capability must produce a blocked verdict, not a visual pass or waiver.
An image inspection that discovers a real defect is a visual fail: fix it like any other defect.

`accept` and `fixed` need every check passed and required visual inspection passed. A blocked
required check or visual inspection in an `unfixed` report makes the result `blocked`, not a
handoff: do not spend fix cycles on unavailable browser, image, or test access.
Keep the summary under 2,000 characters; the lead sees a bounded excerpt and artifact paths.

## Visual evidence quality

Render the actual reviewed worktree, not a stale dev server or a different task's checkout.
Inspect full views and relevant detail crops. For transformation work, compare the original and
result side by side and include the referenced source/result artifacts. Record what was actually
inspected and what could not be verified. A screenshot file being created is not proof it was viewed.
DOM/accessibility snapshots can support behavior checks but never replace image inspection.
Use programmatic checks for exact dimensions, protected pixels, masks, coordinates and topology.

The helper checks completion, schema, coverage, commit/context identity, artifact existence, hashes,
and image signatures. It cannot prove a model correctly perceived an image or independently
reasoned about a defect; that remains the API reviewer's responsibility. Separate sessions do not
enforce filesystem isolation or eliminate correlated errors when both use Luna.

## Sealing and retries

Commit your fixes and leave the worktree clean, then write artifacts, then the completed Markdown
report, then `<report>.done` last. Do not edit any sealed report or another review's artifacts. Each
round's context and generated brief are immutable. Each round reviews exactly the commit the
previous round left; any other commit (or a changed brief or policy) requires a new attempt.

The helper owns `review-seals[-aN].json`, the attempt's ledger of rounds and Orchestrator notes,
with the cross-review switch and handoff cap frozen at the attempt's start. It records each
sealed report's SHA-256 when first observed, before validation or the next reviewer dispatch, and
never replaces that hash on later evaluations. This includes rejected or invalid sealed reports.
Do not create, edit, or delete this ledger. Both normal resume and `--check-only` compare current
reports with these original hashes, independently of the replaceable acceptance summary.
`--check-only` cannot establish a missing hash. Missing, malformed, or mismatched ledgers block
verification; legacy attempts without a ledger require a new attempt rather than rebaselining old
reports. The ledger is a protocol integrity record, not protection against an actor able to rewrite
both reports and the ledger on the filesystem.

The code writes `acceptance[-aN].json` and prints a compact result. Exit zero means `accepted`;
nonzero means `blocked` or `rework`. Full reports and evidence remain available on disk. The
Orchestrator must rerun `--check-only` immediately before merging; a previous acceptance file is
not a durable permission to merge arbitrary later changes.

This is an evidence gate used by the orchestration protocol, not an OS sandbox, a GitHub branch
protection rule, or a merge service. Existing raw `run-role` dispatches remain available; bypassing
the helper does not satisfy the new orchestration acceptance policy.
