# Committee

A second opinion that argues with itself. You give the Committee a plan or a technical question
about a repository. Two fresh agents from different model families study it on their own, a
script checks their work, and the chat you started it from (the **Arbiter**) writes a verdict.
A model from the other family then audits each of the verdict's claims. Nothing in the repository
is changed.

It runs anywhere Node 18+ and the `claude` and/or `codex` command-line tools are installed. Paseo is
optional.

## Install

```sh
git clone https://github.com/rainxk2/Skills
cd Skills/committee
node install.mjs
```

This copies the `committee` and `orchestration` skills into `~/.claude/skills` and
`~/.codex/skills` (and into `CLAUDE_CONFIG_DIR` and `CODEX_HOME` when they are set), then creates
`~/.committee/config.json` from `config.example.json` if you have none. A config without an
`orchestration` section gets the example's added; nothing else in it is changed. Only the Arbiter uses the installed skill. Members
are told by the runner to read `member.md` from the same folder, so an older `committee-member`
skill left on the computer is ignored and a seat with its own `home` needs nothing installed.

- `node install.mjs --check` changes nothing and reports what is installed (`old` marks an older
  version), whether the config is valid, and whether `claude`, `codex` and `gh` are found.
- Older committee and orchestration skills (the ones with `spawn-round.mjs` and `run-role.mjs`) are
  kept unless you run `node install.mjs --replace-old`. The `arbiter-loop` skill still calls the
  old ones, so replace them only when you no longer need it.
- Run the installer again after you pull changes.

## Use

In Claude Code: `/committee <the problem>`. In Codex: `$committee <the problem>`.

The Arbiter asks you its questions first. Answer them, then leave it running: a judgement takes
from a few minutes to an hour or more, depending on the models and the number of rounds.

## Config

`~/.committee/config.json`. Only the runner reads it; the Arbiter is told never to open it, so it
does not know which model sits in which seat. Set `COMMITTEE_CONFIG` to use another file.

| Key             | Default            | What it does                                                                                             |
| --------------- | ------------------ | -------------------------------------------------------------------------------------------------------- |
| `launcher`      | `cli`              | `cli` runs `claude -p` and `codex exec` directly. `paseo` runs every agent as a Paseo agent.             |
| `maxRounds`     | `5`                | Round limit, 3 to 10. The extra round after an evidence run does not count.                              |
| `assumeGrowth`  | `true`             | Tiebreak for "how to build it" disputes. On: the option open to change wins unless clearly overbuilt, then the simpler. Off: the simpler wins. |
| `memberTimeout` | `45m`              | How long one member, checker or auditor may run.                                                         |
| `testTimeout`   | `10m`              | How long the evidence-run command may run.                                                               |
| `judgementsDir` | `~/Documents/Committee` | Where judgements are written. `COMMITTEE_JUDGEMENTS` also sets it.                                  |
| `models`        |                    | Every model you can use, by a short name. The roles below pick from it.                                  |
| `seats.c1`, `seats.c2` |             | The two members. Use one Claude and one Codex model for independent views.                               |
| `checkers.claude`, `checkers.codex` | | Checks a seat's handoff notes. `checkers.claude` checks the Claude seat, so it must be a Codex model, and the other way round. |
| `auditors.claude`, `auditors.codex` | | Audits the verdict. `auditors.claude` is used when the Arbiter is Claude, so it must be a Codex model. Use a strong model. |
| `tester`        |                    | Prepares the evidence-run test in a throwaway copy of the repository.                                    |

A role names a model from `models`, so switching a seat is a one-word change:

```json
"models": {
  "astra": { "family": "codex", "model": "gpt-6.2-astra", "effort": "high", "fast": true },
  "luna": { "family": "codex", "model": "gpt-6-luna", "fast": true, "auth": "api", "home": "~/.codex-api" },
  "opus": { "family": "claude", "model": "claude-opus-5-5", "effort": "high" }
},
"seats": { "c1": "opus", "c2": "astra" }
```

`config.example.json` lists Astra, Sol, Luna, Opus, Sonnet, Haiku and Fable. Luna is listed
twice: `luna` on the API key (the default for the checker) and `luna-subscription` on your Codex
login. A role can also hold a model object directly instead of a name.

Each model has:

- `family`: `claude` or `codex`. `model`: the name the CLI takes with `--model` / `-m`.
- `effort`: `low`, `medium`, `high`, `xhigh` or `max`. Left out, the CLI's default.
- `fast`: Codex only. Turns on the Codex fast tier (`-c service_tier=fast`, with
  `features.fast_mode=true` so a user setting cannot quietly switch it off). Claude fast mode turns
  on without usage credits but does nothing, so `fast: true` on a Claude model is refused. Fast
  works with the `cli` launcher only; the `paseo` launcher refuses it.
- `auth`: `subscription` (default) or `api`. A subscription agent never sees `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY` or `CODEX_API_KEY`, even if they are set, so it cannot
  fall onto API billing by accident. An `api` agent keeps them.
- `home`: a separate login folder, set as `CLAUDE_CONFIG_DIR` (Claude) or `CODEX_HOME` (Codex). Use
  it to run a model on an API key while the rest use your subscription. Set it up once with
  `CODEX_HOME=~/.codex-api codex login --with-api-key`; your normal `~/.codex` login is untouched.
- `env`: extra environment variables. `${NAME}` is filled from your own environment, so keys stay
  out of the file: `"env": { "OPENAI_API_KEY": "${MY_WORK_KEY}" }`.
- `args`: extra command-line arguments, added at the end.
- `paseoProvider`, `paseoMode`: with the `paseo` launcher, the provider and mode names Paseo uses
  when they differ from the family.

Check the model names against what your `claude` and `codex` accept before the first judgement.

## How a judgement runs

1. **Questions.** The Arbiter asks you whatever would change the analysis, then runs
   `committee.mjs new`.
2. **Round 1.** The Arbiter writes `round-1/document.md`: the problem and an `## Evidence` list of
   files. The runner fingerprints those files and starts two new members, C1 and C2, on the same
   document. Each writes `evidence.md` (its answer, with a file and line for every claim) and
   `handoff.md` (research notes for the next member in its seat).
3. **Handoff check.** The runner rejects any note with no source, a source that does not exist, or a
   "ruled out" with no "how". A fresh checker from the other family then checks each new note
   against the repository, quoting the lines it used; the runner confirms the quotes exist and
   writes `- Check: verified` or `- Check: failed` under the note. Verified notes keep their mark
   in later rounds.
4. **Reading.** The Arbiter reads both evidence files (never the handoffs) and looks for real
   disagreement: one member saying X and the other not-X.
5. **Later rounds.** Each round has two new members. The document quotes each side word for word
   under `## Position A` and `## Position B`; the runner checks the quotes against the evidence
   files before it starts anyone, and gives the Arbiter 3 retries. Each member gets its own seat's
   checked handoff. Members must state the other side at its strongest, change position only on
   new evidence, and from round 3 say what we would observe if each side were right.
6. **End.** Agreement, a round that moved nothing, or the round limit. Disputes about how to build
   something are settled by the growth rule.
7. **Verdict.** The Arbiter writes `verdict.md` with a numbered `## Claims` list, each citing its
   files, and runs `finish`. A strong model from the other family than the Arbiter audits each
   claim alone, against only the lines it cites; answers whose quotes are not found do not count.
   The audit is added to the bottom of `verdict.md`.

### Needs evidence

When the disagreement comes down to something a test can show, the Arbiter writes a
`needs-evidence` verdict with the test and what each result will mean, decided before it runs.
`finish` then:

1. makes a throwaway `git worktree` of the repository,
2. has a fresh tester agent prepare the test and name the command,
3. runs the command itself and saves the raw output,
4. has a model from the other family read the output against the meanings decided in advance,
5. deletes the worktree.

One extra round follows with the result, and the Arbiter rules by the meaning it decided. There is
at most one evidence run per judgement. An unclear result ends as `conditional`.

Tests that need new code built (`size: needs-build`) go through Orchestration: its Implementer
builds what the test needs and its two reviewers check it, on a branch of its own
(`committee-j001-test-…`). Nothing is pushed or merged, and the branch is kept. The runner then runs
the command from that branch and the result is read as above.

### Verdict statuses

| Status                 | Means                                                                 |
| ---------------------- | --------------------------------------------------------------------- |
| `converged`            | One plan, agreed or settled by rule or evidence.                      |
| `no-real-disagreement` | The members only disagreed in words.                                  |
| `conditional`          | The answer depends on something only you can decide, or a test was unclear. |
| `needs-evidence`       | Only while the evidence run is pending; never a final status.        |
| `failed-procedural`    | The process broke (a member never finished, evidence changed, quotes failed). |
| `stopped`              | You stopped it.                                                       |

## Files

```text
~/Documents/Committee/<repo name>/judgement-001/
  verdict.md                  status, rounds, decided-by, the verdict, claims, audit
  round-1/document.md         what the Arbiter gave both members
  round-1/c1/evidence.md      C1's answer
  round-1/c1/handoff.md       C1's notes, with Check marks
  round-1/c2/...
  round-2/...
  evidence-run/test.md        the test, what each result means, and the result
  evidence-run/output.txt     the raw command and output
  run.json                    runner state; deleted when the judgement finishes cleanly
```

`run.json` is kept when a judgement fails or is stopped, so you can see where it ended. Agent logs
go to your temp folder under `committee-logs/`.

## Runner commands

The Arbiter calls these; you can too. Every answer ends with a `next:` line. Add `--json` for
machine-readable output.

```sh
node committee.mjs new    --repo <path> --arbiter claude|codex [--title <text>]
node committee.mjs round  --dir <judgement folder> [--round N] [--timeout 90m]
node committee.mjs finish --dir <judgement folder>
node committee.mjs status --dir <judgement folder>
node committee.mjs stop   --dir <judgement folder>
```

## Tests

```sh
node --test committee/test/committee.test.mjs
```

The tests use fake `claude` and `codex` programs (`test/fake-agent.mjs`), so they cost nothing and
need no login. They run on Linux and macOS.
