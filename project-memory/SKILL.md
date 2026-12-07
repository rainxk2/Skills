---
name: project-memory
description: >-
  The repo's project memory: its goal, where each part lives and how to reach it (Map and Access),
  the decisions made and the work in progress. Read it before you start work in a repo. Only the
  Orchestrator, the Arbiter and the coordinator change it, with memory.mjs.
user-invocable: false
---

# Project memory

Each repo has one memory file, outside the repo, at `Documents\.arbiter-memory\<repo folder name>\memory.md`.
Every agent reads it. Only the **Orchestrator**, the **Arbiter** and the **coordinator** change it, and
only with the command in this folder: `node <this skill's folder>/memory.mjs`. Never edit the file by
hand. Andy edits it in Paseo, on the Memory screen in the sidebar.

If you are any other agent (an Implementer, a Reviewer, a Committee seat, a normal chat), stop here:
read the memory, never change it. When it does not answer something you are unsure about, ask the
Orchestrator or the Arbiter the way your instructions say.

## What goes where

- **Goal**: what the project is for and what "done" means.
- **Map**: where each part lives and how the parts connect. **Access** sits inside Map: how to reach
  each machine or service, and where its key is kept. Never the key, password or token itself; the
  command refuses anything that looks like one.
- **Decisions**: what was decided and why. Pass `--by` with the run or judgement that decided it.
- **Notes**: other files written for agents, in the `notes` folder beside the memory, one line each
  saying what the file is for. Read the one that fits your work. Only the coordinator writes them
  (`note`, `unnote`).
- **Ongoing work**: what is being worked on now. The Committee and Orchestration runners add, update
  and remove their own line themselves; of the agents, only the Orchestrator and the Arbiter may touch it.
  Andy can delete a line on the Memory screen, such as one a stopped run left behind.

## Commands

```text
node memory.mjs show   --repo <repo>
node memory.mjs goal   --repo <repo> --as <role> --by <run> --text "..."          (only when there is none)
node memory.mjs add    --repo <repo> --as <role> --by <run> --section map|access|decisions --text "..."
node memory.mjs change --repo <repo> --as <role> --by <run> --id <D3|M2|A1|goal> --text "..." <how>
node memory.mjs remove --repo <repo> --as <role> --by <run> --id <D3|M2|A1> <how>
```

`<role>` is `orchestrator`, `arbiter` or `coordinator`. `<run>` is your run or judgement, like
`run-016` or `judgement-007`.

## When something changes

Read the memory at the start. When the goal or a decision changes during the work, update it
yourself; you do not need to ask for that. Replacing or removing an entry needs one of these `<how>`
flags, which say how you judged it:

- `--consistent`: the new text does not go against the old one (a correction, more detail).
- `--confirmed`: it goes against the old one, you asked the user in the chat, and they said yes.
  When the user is there, always ask first.
- `--unattended`: it goes against the old one and nobody can be asked (an Arbiter Loop, or an
  Orchestration run after `build` started). Go with the new decision. The command keeps the old text
  and flags the change for Andy, and you mention it in your final report.
