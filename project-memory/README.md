# Project memory

One memory per repo, so work in that repo doesn't start from zero every time. It holds the goal,
where each part lives and how to reach it (Map, with Access inside it), the decisions made, and the
work in progress.

- The file: `Documents\.arbiter-memory\<repo folder name>\memory.md`, outside the repo, so server
  details never get committed. A worktree uses the memory of its main repo. Set `ARBITER_MEMORY_HOME`
  to use another folder.
- Every agent reads it. The Committee, Orchestration and Arbiter Loop runners tell each agent they
  start where it is and let it read that folder. In Paseo, the Arbiter panel plugin hands it to every
  chat that opens in the repo.
- Only the Orchestrator, the Arbiter and the coordinator change it, through `memory.mjs`. It takes a
  lock so two writers never overwrite each other, records who changed what and when, refuses
  anything that looks like a key, password or token, and flags changes made during unattended runs
  that replaced an earlier entry.
- Andy edits it in Paseo, on the Memory screen in the sidebar.
- The coordinator can write other files for agents into the `notes` folder beside the memory. Each
  gets one line in the memory that says what it is for, and the same key guard applies.
- Ongoing work is kept by the runners: a judgement or Orchestration run adds its line when it starts,
  updates it as tasks merge, and takes it off when it ends, failed and stopped runs included.

Installed together with the committee (`node committee/install.mjs`). Run `node memory.mjs --help` for
the commands; [SKILL.md](SKILL.md) says when to use each one.
