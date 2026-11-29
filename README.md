# Skills

Skills that I use the most.

| Skill | What it does |
| --- | --- |
| [committee](committee/README.md) | Two independent agents judge a plan or a technical question; the verdict is checked and audited. Install with `node committee/install.mjs`. |
| [orchestration](orchestration/README.md) | Builds a decided plan as separate PRs: each task is built, fixed by reviewers from two model families until one finds nothing to change, and merged. Installed together with the committee. |
| [arbiter-loop](arbiter-loop/README.md) | Runs a problem through a Committee judgement, then builds the agreed plan items with Orchestration, unattended. A new judgement opens only on a question from the Orchestrator, up to 3. Installed together with the committee. |
| [project-memory](project-memory/README.md) | One memory per repo (goal, where everything is and how to reach it, decisions, work in progress) that every agent reads. Only the Orchestrator, the Arbiter and the coordinator change it. Installed together with the committee. |
| [korea-price-comp](korea-price-comp/README.md) | Compares current Korean prices, new and used. |
