# Committee

A second opinion that argues with itself. You give the Committee a plan or a technical question
about a repository. Two fresh agents study it on their own, a
script checks their work, and the chat you started it from (the **Arbiter**) writes a verdict.
A fresh auditor model then audits each of the verdict's claims. Nothing in the repository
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
- Every run removes the retired `committee-member` and `orchestration-role` skills, and any copy of
  these skills in `~/.agents/skills`. Codex reads that folder as well, and an old orchestration skill
  there once ran instead of the current one, giving every task its own Paseo workspace.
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
| `maxRounds`     | `5`                | Round limit for decisions, 3 to 10. The extra round after an evidence run does not count. Research mode has no round limit. |
| `assumeGrowth`  | `true`             | Tiebreak for "how to build it" disputes. On: the option open to change wins unless clearly overbuilt, then the simpler. Off: the simpler wins. |
| `judgementsDir` | `~/Documents/Committee` | Where judgements are written. `COMMITTEE_JUDGEMENTS` also sets it.                                  |
| `browserProfiles` | `{"c1": "Committee Seat 1", "c2": "Committee Seat 2"}` | Research mode: the ego lite Profile each seat browses in, one per seat. Keep them signed out of every site. |
| `models`        |                    | Every model you can use, by a short name. The roles below pick from it. `cost` (optional) is a relative price: the settings screen lists models from most to least expensive. |
| `watcher`       |                    | Optional. The cheap model the Watcher uses every 5 minutes to judge whether a running agent is hung; it messages the Arbiter. Without one, only the Arbiter itself is watched. |
| (any role)      |                    | A model's short name (`"sol"`), or `{ "use": "sol", "effort": "medium", "fast": false, "permission": "full" }` to give this role its own reasoning, Fast and permission. Two roles on one model never share these. `permission` is `read-only`, `edit` (Claude Accept edits, Codex Workspace-write), `full` (Claude Bypass, Codex Full access), or `auto` for C1/C2 (read-only in a decision, full in research). Left out, the role's default: full for the Implementer, Reviewers, Tester, Writer, Watcher and Orchestrator; read-only for the Checker, Auditor and Merger; auto for C1/C2. Codex read-only is workspace-write limited to the agent's own folder, since Codex has no read-only mode that still lets an agent write its notes. |
| `seats.c1`, `seats.c2` |             | The two members. Any models; two families tend to give more independent views.                           |
| `checker`       |                    | Checks each seat's handoff notes, and reads the evidence-run output. Any model.                         |
| `auditor`       |                    | Audits the verdict. Any model; use a strong one. A model from another company than the Arbiter tends to catch more, but nothing requires it. |
| `tester`        |                    | Prepares the evidence-run test in a throwaway copy of the repository.                                    |
| `researchMode` | `false`           | The Research mode switch in the Arbiter panel. On: `/committee` runs research mode (section 8 of the skill); off: a decision. The Loop always runs decisions. |
| `writer`        | `null`             | Research mode: rewrites the final report for a reader outside the work, in English or Korean (the committee-writer rules). Any family. Research mode needs it. |
| `reportLanguage` | `"english"`       | Research mode: the language of the final report, `"english"` or `"korean"`. A judgement keeps the language it started with. |
| `humanizerSkill` | `""`              | Research mode: the skill the Writer uses for a Korean report (for example `k-humanizer`), so it reads as natural Korean. Empty: none. |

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

- `family`: `claude`, `codex` or `gemini` (run by the Antigravity CLI, `agy`). `model`: the name the CLI takes with `--model` / `-m`.
- `efforts` (optional): the reasoning levels the model takes, when it takes fewer than all five. agy refuses any other, so set it for Gemini models (Gemini 4 Carbon: `low`, `medium`, `high`). A Gemini model has no `fast` and no `home`.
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

When a Codex agent on a subscription sign-in stops with "You've hit your usage limit", the runner
redeems one of that account's banked usage resets (through `codex app-server`, in the model's
`home`) and restarts the agent, without asking. A reset only applies while a usage window is below
80% remaining, so a run that stopped for another reason spends nothing. The app-server methods are
not a public API (checked on codex-cli 0.172.0); if a Codex update renames them, the reset fails and
the agent restarts as for any crash. The code is `lib/reset.mjs`.

## How a judgement runs

1. **Questions.** The Arbiter asks you whatever would change the analysis, then runs
   `committee.mjs new`.
2. **Round 1.** The Arbiter writes `round-1/document.md`: the problem and an `## Evidence` list of
   files. The runner fingerprints those files and starts two new members, C1 and C2, on the same
   document. Each writes `evidence.md` (its answer, with a file and line for every claim) and
   `handoff.md` (research notes for the next member in its seat).
3. **Handoff check.** The runner rejects any note with no source, a source that does not exist, or a
   "ruled out" with no "how". A fresh checker then checks each new note
   against the repository, quoting the lines it used; the runner confirms the quotes exist and
   writes `- Check: verified` or `- Check: failed` under the note. Verified notes keep their mark
   in later rounds. A checker that gives no answer (it crashed, or could not open a shell) is
   started again until it answers; a note it still did not answer is marked `not checked`, never
   just failed. The report's status line counts every note: verified, failed and not checked.
4. **Reading.** The Arbiter reads both evidence files (never the handoffs) and looks for real
   disagreement: one member saying X and the other not-X.
5. **Later rounds.** Each round has two new members. The document quotes each side word for word
   under `## Position A` and `## Position B`; the runner checks the quotes against the evidence
   files before it starts anyone, and gives the Arbiter 3 retries. Each member gets its own seat's
   checked handoff. Members must state the other side at its strongest, change position only on
   new evidence, and from round 3 say what we would observe if each side were right.
6. **End.** Agreement, a round that moved nothing, or the round limit. Disputes about how to build
   something are settled by the growth rule.
7. **Verdict.** The Arbiter writes `verdict.md` with a `## Plan` (numbered items, each `agreed:`
   or `waiting:` on the user, each naming the claims it rests on) and a numbered `## Claims` list,
   each citing its files, and runs `finish`. The auditor
   audits each claim alone, against only the lines it cites; answers whose quotes are not found do
   not count. If a claim under an agreed item is not Supported, the Arbiter gets one fix of that
   claim's wording or citation and only it is audited again; an item still resting on a weak claim
   waits for the user. The audit and the plan check are added to the bottom of `verdict.md`.

### Needs evidence

When the disagreement comes down to something a test can show, the Arbiter writes a
`needs-evidence` verdict with the test and what each result will mean, decided before it runs.
`finish` then:

1. makes a throwaway `git worktree` of the repository,
2. has a fresh tester agent prepare the test and name the command,
3. runs the command itself and saves the raw output,
4. has the checker read the output against the meanings decided in advance,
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

## Research mode

For an open question instead of a plan: finding and comparing options, trying several
methodologies, measuring which works best. The Arbiter picks it when you ask for research, and asks
if it cannot tell. It keeps the two families, the checked handoffs, the word-for-word positions and
the audit, and changes the rest:

1. **Round 1 researches.** Both members read up on the topic from credible sources, list the
   methodologies worth testing, and each proposes target metrics and a format to compare them.
2. **You choose the targets.** The Arbiter stops after round 1 and suggests which metrics to target
   (one or more), the values and why. Your answer goes into `metrics.md`, whose `targets:` line the
   runner reads (`targets: f1-score >= 90; accuracy >= 95`, or `none`). The runner refuses round 2
   without it and stops the judgement if it changes later, so nobody picks the metric that flatters
   their favourite after seeing results. For a simple lookup the Arbiter may offer to finish right
   after round 1, and research with nothing to measure ends when the members agree or stop moving.
3. **Later rounds measure and improve.** One round can test several methodologies. Each is an
   attempt folder (`work/<seat>/attempts/<id>/`: `attempt.json` with its metrics, the member's
   report `attempt.md`, and `code/`, `proof/`, `figures/`), handed to the next member in that seat.
   When no methodology exists, members develop their own: a "Derived" note gives the premises and
   each reasoning step, the checker follows every step, and math needs a Lean proof that compiles.
   There is no round limit. The target is reached when every target metric meets its value, and a
   round counts as improved when any one beats its best so far. It stops as soon as the target is
   reached, or after 3 rounds in a row with no improvement (the Arbiter reports each round with
   `--improved yes|no`, and the runner refuses the next round after the third "no").
4. **The report** reads like a research journal without dates: The question, Outcome (up front,
   with one graph comparing every methodology), Journal (round by round, each attempt with its
   method, reason, idea source, test, results, lessons and next step), Conclusion (the
   recommendation, with detail graphs for it only), Claims, then the Tested environment the runner
   adds (machine, versions, anything installed system-wide) and the Audit. The Arbiter makes the
   graphs from the recorded numbers only.
5. **The Writer** rewrites the report for a reader outside the work, following
   [committee-writer](../committee-writer/README.md): a summary first, `[n]` citations in the body,
   and every claim with its source and audit result in an evidence appendix. It writes in the chosen
   language: English, or Korean (with `humanizerSkill`, when set). The runner checks that every
   number and figure survived and that no file on this computer is named, then the Arbiter compares the draft with its own report and sends them back (`finish --revise`)
   until no fact changed (`finish --approve`). After 3 drafts that still change facts, the
   Arbiter's own version ships, unpolished, with a note.
6. **The folder.** The runner builds `research-NNN-<title>/` in the folder you started from:

   ```text
   report.docx, report.pdf                     in the chosen language (Word to edit, PDF to share;
                                               report.md only if one could not be made)
   figures/                                    the graphs in the report
   work/f1-score-47.1_accuracy-88__r2-<method>/  one folder per attempt, by score, round and method:
       report.md, code/, proof/, figures/, runs/  everything it tried, winner or not
   work/failed__r3-<method>/                   attempts that could not be measured
   work/rounds/                                every round's raw files, saved pages and outputs
   ```

   Word and PDF need pandoc (installed with winget on Windows when missing) and Edge or Chrome for
   the PDF. `COMMITTEE_PANDOC_BIN` and `COMMITTEE_BROWSER_BIN` point at other copies.

Sources must be credible: papers, official documentation, the project's own repository and its
maintainers, standards and official benchmarks. Forums, social media, personal or Medium-style
blogs, SEO pages and a tool maker's own blog posts are not: the runner fails notes citing forums
and social sites, and the checker fails the rest.

What members may do, unattended: use a shell, the web and their skills, install anything (system
wide too; members record every tool and version in `environment.md` for the report), and run experiments.
They never edit the repository. Claude members get `acceptEdits` with Bash, PowerShell, WebFetch,
WebSearch and Skill allowed; Codex members run with `danger-full-access`, which the network and
system installs need. With the `paseo` launcher, give research seats a full-access `paseoMode`.

How the checks still hold:

- **Saved pages.** A member saves the text of every page it cites in `work/<seat>/sources/` and
  cites that file beside the URL. A URL without its saved copy fails the handoff check.
- **Experiment outputs.** Members run experiments through `committee.mjs exp`, which runs the
  command and itself writes the command, exit code and output to `work/<seat>/runs/NNN-<name>.txt`,
  with a fingerprint in `runs.jsonl`. A cited output the runner did not record, or one edited after
  it, fails. This catches typed or edited results; it is not a lock, since members have full
  access. A Lean proof counts when its run shows exit code 0.
- **Checkers** do not redo the research. They read the saved copies and outputs and check that each
  says what the note claims, that numbers match exactly, and that the source is good enough for the
  claim. They also re-open a few of the most important cited URLs and fail a note whose live page
  clearly contradicts its saved copy. They read pages only (Claude checkers get WebFetch, Codex
  checkers get network access in their sandbox) and still have no shell.

**No time limit.** No agent and no evidence test has a time limit. A crashed agent is started again
every time; the Arbiter reads `agents` and restarts one it judges hung. `exp --timeout` still sets
a limit on a member's own experiment when the member wants one.

### Browsing with ego lite

Members browse with [ego lite](https://github.com/citrolabs/ego-lite) through its `ego-browser`
skill. Set it up once:

1. Install ego lite. When it asks whether to import your Chrome data, say no.
2. Create two Profiles, `Committee Seat 1` and `Committee Seat 2` (or the names in
   `browserProfiles`), and never sign in to anything in them. ego lite's Spaces are not separate
   logins, so separate Profiles are what keep members away from your accounts and from each other.
3. The app adds the `ego-browser` skill to the usual skills folders. A seat that runs from its own
   `home` (for example `~/.claude-school`) needs it there too: `npx skills add citrolabs/ego-lite`
   with that home set.

Members only read and browse: they never sign in, submit forms, post, buy or change settings,
because the browsing still comes from your connection. Without ego lite, members fall back to their
own web tools under the same rules.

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

A research judgement also has:

```text
  metrics.md                  the methodologies, metrics and format, fixed before round 2
  work/c1/sources/            pages C1 saved and cited
  work/c1/runs/001-<name>.txt experiment outputs written by the runner
  work/c1/...                 C1's code and anything it built; kept for every round
  runs.jsonl                  fingerprints of every recorded output
  work/c1/attempts/<id>/      one methodology C1 tried: attempt.json, attempt.md, code/, proof/, figures/
  environment.md              tools and versions the members used ([system-wide] marks installs)
  figures/                    graphs the Arbiter made for the report
  writing/                    the Arbiter's report (source.md), the Writer's drafts and feedback
```

`run.json` is kept when a judgement fails or is stopped, so you can see where it ended. Agent logs
go to your temp folder under `committee-logs/`.

## Runner commands

The Arbiter calls these; you can too. Every answer ends with a `next:` line. Add `--json` for
machine-readable output.

```sh
node committee.mjs mode                     # decision or research, from the panel's Research mode switch
node committee.mjs new    --repo <path> --arbiter claude|codex|gemini [--title <text>] [--out <folder>]
node committee.mjs round  --dir <judgement folder> --round N --improved yes|no   (research, from round 3)
node committee.mjs round  --dir <judgement folder> [--round N]
node committee.mjs finish --dir <judgement folder> [--revise | --approve]   (research: the Writer loop)
node committee.mjs status --dir <judgement folder>
node committee.mjs stop   --dir <judgement folder>
node committee.mjs agents --dir <judgement folder>                    # the agents running now
node committee.mjs restart --dir <judgement folder> --agent <name>    # restart one judged hung
node committee.mjs heartbeat --dir <judgement folder>                 # the Arbiter's heartbeat, every 15 minutes
node committee.mjs exp    --dir <judgement folder> --seat c1|c2 --name <slug> [--timeout 30m] [--cwd <folder>] -- <command>
```

## Tests

```sh
node --test committee/test/committee.test.mjs
```

The tests use fake `claude` and `codex` programs (`test/fake-agent.mjs`), so they cost nothing and
need no login. They run on Linux and macOS.
