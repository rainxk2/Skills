# Orchestration

Builds a decided plan as separate pull requests. You give it a Committee verdict, a plan or plain
words. The chat you start it from (the **lead**) reads the code, splits the work into tasks and
writes each task's checks. A model from the other family checks those checks before anything is
built. Then, for each task:

1. the **Implementer** builds it on its own branch, and the runner runs the checks itself,
2. **Reviewer A** (the other family) fixes until it finds nothing left,
3. **Reviewer B** (the other family again, fresh) must find nothing to change. If it fixes
   something, the work goes back to A. Git decides whether a reviewer changed anything,
4. the **Merger** writes the PR in your language and style, and the runner opens and merges it.

Tasks run side by side unless they touch the same files. A task that fails or escalates does not
stop the others. At the end the lead combines the task reports (screenshots, Excalidraw diagrams,
videos) into one PDF report.

It needs Node 18+, git, the `claude` and/or `codex` command-line tools, and the GitHub CLI (`gh`)
signed in. Building the PDF needs Edge or Chrome and a connection.

## Install

It is installed with the Committee, from the same folder:

```sh
node committee/install.mjs
```

Both skills must sit side by side: Orchestration uses the Committee's launcher and config.

## Use

In Claude Code: `/orchestration <what to build>`. In Codex: `$orchestration <what to build>`.

## Settings

The `orchestration` section of `~/.committee/config.json` (edited from the settings screen):

| Setting | Means |
| --- | --- |
| `implementer`, `reviewerA`, `reviewerB`, `merger` | A model from `models`. Reviewer A must be from the other family than the Implementer, and Reviewer B from the other family than A. |
| `planCheckers` | Who checks the plan, by the lead's family: `claude` names the model that checks a Claude lead (a Codex model), and the other way round. |
| `crossReview` | `false` lets Reviewer A decide alone. Default `true`. |
| `handoffCap` | How many times work may pass between the reviewers before the task stops. |
| `parallel` | How many tasks may build at once. |
| `baseBranch` | Where PRs go unless the request names another branch. |
| `mergeMethod` | `squash`, `merge` or `rebase`. |
| `prLanguage`, `humanizer` | The PR text's language, and a skill the Merger runs on it. |
| `agentTimeout`, `checkTimeout`, `runsDir` | Time limits, and where run folders go (default `Documents/Orchestration`). |

## Files

A run lives in `Documents/Orchestration/<repo>/run-NNN/`: `request.md`, `plan.md`, `plan-check.md`,
a folder per task while it runs, and at the end `outcome.md` and `report/`. Merged tasks keep only
their report until the final report is built; failed tasks keep their worktree and notes.

## Tests

```sh
node --test orchestration/test/*.test.mjs
```
