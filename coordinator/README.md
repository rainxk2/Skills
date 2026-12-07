# Coordinator

One chat per repo that Andy talks to about that repo. He opens it from the Coordinator screen in
Paseo (the `memory-plugin` in Paseo-Arbiter), which also lists the chats the coordinator started.

- It answers quick things itself and never changes code.
- Quick asks it answers itself or with copies of its subagent (the Subagent card, up to 10 at
  once, read-only). Code changes and long work go to threads: a close topic goes back to the
  thread it already has, a quite different one gets a new thread.
- It starts a Committee, an Orchestration, an Arbiter Loop or a debate only when Andy asks (a
  debate on "토론해서 정해" or /debate). The members of each are Paseo chats under the chat that
  runs it, and the Coordinator screen shows them nested under its row.
- A thread never waits in the middle: it checks the project memory, asks the coordinator, and goes
  on with its best guess. Only a step that goes against a decision or cannot be undone is left for
  Andy, and the coordinator shows him that question without answering it.
- Long-term memory is the repo's [project memory](../project-memory/README.md): the coordinator
  drafts all of it for Andy to check. Its short-term memory (`coordinator.md`, beside the project
  memory) holds its threads and what is waiting on Andy.
- It can write other files for agents into the `notes` folder beside the memory.
- The models come from the Coordinator tab of the Arbiter panel: the Coordinator card, the Thread
  card, the Arbiter card, the Watcher card and the Subagent card. Every chat it starts is a Paseo chat, started with
  the `paseo` CLI.
- Paseo's Memory plugin tells the coordinator when a chat it started stops. The Watcher restarts a
  coordinator that died or hung, and tells it about a thread that died without stopping properly.
  With a model on the Watcher card it also reads the latest output of every thread that is still
  working, every 5 minutes, and tells the coordinator when one looks hung.

Installed together with the committee (`node committee/install.mjs`). [SKILL.md](SKILL.md) is what
the coordinator follows; `node coordinator.mjs --help` lists the commands.
