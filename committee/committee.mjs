#!/usr/bin/env node
// The Committee runner. The Arbiter (the chat where /committee was typed) calls it; it starts every
// other agent, runs the checks that need no model, and ends each answer with one `next:` line.
//
//   node committee.mjs new    --repo <path> --arbiter claude|codex [--title <text>] [--mode research]
//   node committee.mjs round  ... --improved yes|no   (research, from round 3: did the last round improve?)
//   node committee.mjs round  --dir <judgement folder> [--round N] [--timeout 90m]
//   node committee.mjs finish --dir <judgement folder>
//   node committee.mjs status --dir <judgement folder>
//   node committee.mjs stop   --dir <judgement folder>
//   node committee.mjs exp    --dir <judgement folder> --seat c1|c2 --name <slug> -- <command>
//
// Add --json to any command (before a --) for a machine-readable answer.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCitations, checkQuotes, checkVerdict, evidenceList, norm, parseHandoff, parseVerdict, positionQuotes, quoteIsReal, readIfExists, readLedger, renderHandoff, renderVerdict, resolveFile, sha256 } from "./lib/checks.mjs";
import { FAMILIES, judgementsRoot, loadConfig, parseDuration, seatFingerprint } from "./lib/config.mjs";
import { audit, evidenceRun } from "./lib/finish.mjs";
import { killAll, killTree, runAgent, trackStarts } from "./lib/launch.mjs";
import { checkerPrompt, memberPrompt } from "./lib/prompts.mjs";
import { acquire, alive, createJudgementDir, deleteRun, evidencePath, handoffPath, lastCompleteRound, ledgerPath, loadRun, pad, release, roundDir, roundState, saveRun, seatDir, workDir } from "./lib/state.mjs";

const SELF = fileURLToPath(import.meta.url);
const MEMBER_RULES = path.join(path.dirname(SELF), "member.md");
const SEATS = ["c1", "c2"];
const RESTARTS = 3;
const RETRIES = 3;
// Research has no round cap. It stops when the target is reached, or after this many measuring
// rounds in a row that did not beat the best result so far (the Arbiter reports each with --improved).
const PLATEAU = 3;

// Everything after a lone `--` is the experiment command of `exp`, never the runner's own options.
const all = process.argv.slice(2);
const cut = all.indexOf("--");
const argv = cut >= 0 ? all.slice(0, cut) : all;
const rest = cut >= 0 ? all.slice(cut + 1) : [];
const command = argv[0];
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const asJson = argv.includes("--json");
const cmdLine = (sub, dir, extra = "") => `node "${SELF}" ${sub} --dir "${dir}"${extra}`;
const isResearch = (run) => run.mode === "research";
const metricsPath = (dir) => path.join(dir, "metrics.md");
const installedPath = (dir) => path.join(dir, "installed.md");
// The last round allowed: the config's round limit for a decision; research has none.
const roundLimit = (run) => (isResearch(run) ? null : run.maxRounds);

// Every answer is a few plain lines and a `next:` line the Arbiter acts on.
function answer(ok, lines, next, data = {}) {
  if (asJson) process.stdout.write(JSON.stringify({ ok, ...data, lines, next }, null, 2) + "\n");
  else process.stdout.write([...lines, `next: ${next}`].join("\n") + "\n");
  process.exitCode = ok ? 0 : 1;
  return ok;
}

function config() {
  const loaded = loadConfig();
  if (!loaded.ok) {
    answer(false, ["The committee config has problems:", ...loaded.errors.map((e) => `- ${e}`)], `ask the user to fix ${loaded.file}, then run the same command again. Do not open the file yourself.`);
    return null;
  }
  return loaded.config;
}

function judgement() {
  const dir = opt("dir") && path.resolve(opt("dir"));
  if (!dir || !existsSync(dir)) {
    answer(false, [`No judgement folder at ${dir || "(none given)"}.`], "pass --dir with the folder that `new` printed.");
    return {};
  }
  const run = loadRun(dir);
  if (!run) {
    const done = parseVerdict(readIfExists(path.join(dir, "verdict.md")) || "").fields.done === "true";
    answer(false, [done ? "This judgement is finished." : "This folder has no run.json, so it is not a running judgement."], done ? "tell the user the result in verdict.md." : "check the folder path.");
    return {};
  }
  return { dir, run };
}

// Record every agent pid in run.json as it starts. Reads the file first so a `stop` written by
// another process is never overwritten.
function track(dir, run) {
  trackStarts((pid) => {
    const disk = loadRun(dir);
    if (disk?.stopped) run.stopped = true;
    run.agents = [...(run.agents || []), pid];
    saveRun(dir, run);
  });
}

const stopped = (dir, run) => {
  if (loadRun(dir)?.stopped) run.stopped = true;
  return Boolean(run.stopped);
};

function repoChanges(repo) {
  const r = spawnSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

// ---- new --------------------------------------------------------------------------------------

function cmdNew() {
  const cfg = config();
  if (!cfg) return;
  const mode = opt("mode") || "decision";
  if (!["decision", "research"].includes(mode)) return answer(false, ["--mode must be decision or research."], "run new again with --mode research, or leave --mode out for a decision.");
  // A research question may not be about any repository: the folder defaults to where it was started.
  const repo = path.resolve(opt("repo") || (mode === "research" ? process.cwd() : ""));
  const arbiter = opt("arbiter");
  if ((!opt("repo") && mode !== "research") || !existsSync(repo) || !statSync(repo).isDirectory()) return answer(false, [`No folder at ${opt("repo") || "(none given)"}.`], "pass --repo with the folder the problem is about.");
  if (!FAMILIES.includes(arbiter)) return answer(false, ["--arbiter must be claude or codex: the family of the model you are."], "run new again with --arbiter claude or --arbiter codex.");
  const { n, dir } = createJudgementDir(path.join(judgementsRoot(cfg), path.basename(repo)));
  mkdirSync(roundDir(dir, 1));
  const run = { version: 1, judgement: n, repo, title: opt("title") || "", arbiter, mode, maxRounds: cfg.maxRounds, assumeGrowth: cfg.assumeGrowth, seats: seatFingerprint(cfg), evidence: {}, rounds: {}, quoteFailures: {}, verdictFailures: 0, evidenceRun: null, created: new Date().toISOString() };
  if (mode === "research") {
    // The report is copied here at the end: the folder the user started the Committee from.
    run.out = path.resolve(opt("out") || process.cwd());
    run.maxRounds = null;
    run.improved = {};
    for (const seat of SEATS) mkdirSync(path.join(workDir(dir, seat), "sources"), { recursive: true });
    saveRun(dir, run);
    return answer(
      true,
      [
        `Research judgement ${n} created: ${dir}`,
        `No round limit. After round 1 you suggest targets to the user and they choose; it ends when the target is reached or after ${PLATEAU} measuring rounds in a row without improvement.`,
        `The report will be copied to ${run.out} when it finishes.`,
      ],
      `write ${path.join(roundDir(dir, 1), "document.md")}: the question, the user's answers, and what round 1 must do (research the topic, list the methodologies worth testing, propose metrics and a format for comparing them). An "## Evidence" list is optional. Then run: ${cmdLine("round", dir, " --round 1")}`,
      { dir, judgement: n, maxRounds: null, mode, out: run.out },
    );
  }
  saveRun(dir, run);
  const growth = cfg.assumeGrowth
    ? "on: in a dispute about how to build something, the option that stays open to change wins unless it is clearly overbuilt; then the simpler one"
    : "off: in a dispute about how to build something, the simpler option wins";
  return answer(
    true,
    [`Judgement ${n} created: ${dir}`, `Round limit: ${cfg.maxRounds}.`, `Growth rule: ${growth}.`],
    `write ${path.join(roundDir(dir, 1), "document.md")}: the problem in your own words, with a "## Evidence" list of the files that matter. Then run: ${cmdLine("round", dir, " --round 1")}`,
    { dir, judgement: n, maxRounds: cfg.maxRounds, assumeGrowth: cfg.assumeGrowth },
  );
}

// ---- round ------------------------------------------------------------------------------------

// Returns a refusal message, or null when the document may go to members.
function checkDocument(dir, run, n, bonus) {
  const docPath = path.join(roundDir(dir, n), "document.md");
  const doc = readIfExists(docPath);
  if (!doc || !doc.trim()) return { stop: false, msg: `${docPath} is missing or empty: write it first` };
  const ctx = { repo: run.repo, dir };
  // Research: the metrics are chosen after round 1 and fixed before anyone measures, so nobody can
  // pick the metric that flatters their favourite after seeing the results.
  if (isResearch(run) && n > 1) {
    const metrics = metricsPath(dir);
    if (!existsSync(metrics) || !readFileSync(metrics, "utf8").trim()) return { stop: false, msg: `${metrics} is missing: decide the methodologies, metrics and format from the round 1 proposals and write it first` };
    if (!run.metrics) run.metrics = sha256(metrics);
    else if (sha256(metrics) !== run.metrics) {
      run.failed = "metrics.md changed after round 2 started";
      return { stop: true, msg: `${run.failed}; the metrics are fixed once members start measuring` };
    }
  }
  if (n === 1) {
    const listed = evidenceList(doc);
    const missing = listed.filter((p) => !resolveFile(p, ctx));
    if (missing.length) return { stop: false, msg: `these evidence files do not exist: ${missing.join(", ")}` };
    run.evidence = Object.fromEntries(listed.map((p) => [p, sha256(resolveFile(p, ctx))]));
    return null;
  }
  for (const [p, hash] of Object.entries(run.evidence)) {
    const full = resolveFile(p, ctx);
    if (!full || sha256(full) !== hash) {
      run.failed = `evidence file ${p} changed or vanished after round 1`;
      return { stop: true, msg: `${run.failed}, so the rounds would no longer examine the same material` };
    }
    if (!doc.includes(p)) return { stop: false, msg: `document.md must repeat the round 1 evidence list; it is missing ${p}` };
  }
  const q = positionQuotes(doc);
  // Research rounds measure and try to beat the best result; they are not always a dispute, so
  // positions are optional there (and checked when given).
  if ((bonus || (isResearch(run) && n >= 2)) && !q.A.length && !q.B.length) return null;
  const prev = n - 1;
  const problems = checkQuotes(doc, { c1: readIfExists(evidencePath(dir, prev, "c1")) || "", c2: readIfExists(evidencePath(dir, prev, "c2")) || "" }, prev);
  if (!problems.length) return null;
  run.quoteFailures[n] = (run.quoteFailures[n] || 0) + 1;
  const left = RETRIES + 1 - run.quoteFailures[n];
  if (left <= 0) {
    run.failed = `the Position A/B quotes for round ${n} failed the word-for-word check ${run.quoteFailures[n]} times`;
    return { stop: true, msg: `${problems.join("; ")}. No retries are left` };
  }
  return { stop: false, msg: `${problems.join("; ")}. Copy the members' words exactly. ${left} ${left === 1 ? "retry" : "retries"} left` };
}

async function runMember(ctx, seat) {
  const { dir, run, cfg, n, bonus, timeoutMs, st } = ctx;
  const spec = cfg.seats[seat];
  const cwd = seatDir(dir, n, seat);
  mkdirSync(cwd, { recursive: true });
  const done = () => {
    const text = readIfExists(evidencePath(dir, n, seat));
    return Boolean(text && text.trim());
  };
  const prevHandoff = n > 1 ? handoffPath(dir, n - 1, seat) : null;
  const prompt = memberPrompt({
    seat,
    judgement: run.judgement,
    round: n,
    rulesPath: MEMBER_RULES,
    repo: run.repo,
    docPath: path.join(roundDir(dir, n), "document.md"),
    cwd,
    handoffPath: prevHandoff && existsSync(prevHandoff) ? prevHandoff : null,
    bonus,
    testPath: path.join(dir, "evidence-run", "test.md"),
    outputPath: path.join(dir, "evidence-run", "output.txt"),
    research: isResearch(run)
      ? {
          seat,
          work: workDir(dir, seat),
          judgementDir: dir,
          expCommand: `node "${SELF}" exp --dir "${dir}" --seat ${seat}`,
          metricsPath: n > 1 ? metricsPath(dir) : null,
          installedPath: installedPath(dir),
          browserProfile: cfg.browserProfiles[seat],
        }
      : null,
  });
  const s = st.seats[seat];
  while (!done()) {
    const res = await runAgent(spec, {
      launcher: cfg.launcher,
      name: `j${pad(run.judgement)}-r${n}-${seat}-${s.restarts}`,
      title: `Committee j${pad(run.judgement)} ${seat.toUpperCase()} R${n}`,
      label: `j${pad(run.judgement)}`,
      cwd,
      addDirs: [run.repo, dir],
      profile: isResearch(run) ? "researcher" : "analyst",
      prompt,
      timeoutMs,
    });
    if (done()) break;
    s.log = res.logFile;
    // `stop` marks run.json on disk; never restart a member it killed.
    if (stopped(dir, run)) return (s.state = "stopped");
    if (res.status === "timeout") return (s.state = "timeout");
    if (res.status === "error" && /not found|not supported/.test(res.detail || "")) {
      s.detail = res.detail;
      return (s.state = "failed");
    }
    if (s.restarts >= RESTARTS) return (s.state = "failed");
    s.restarts += 1;
  }
  s.state = "done";
  s.at = new Date().toISOString();
  return s.state;
}

// The handoff check: free citation checks first, then a fresh checker from the other family looks
// at this round's new notes only. Notes carried forward unchanged keep their earlier mark.
async function checkHandoff(ctx, seat) {
  const { dir, run, cfg, n } = ctx;
  const file = handoffPath(dir, n, seat);
  const text = readIfExists(file);
  if (!text) return { failed: 0, missing: true };
  const handoff = parseHandoff(text);
  const prevText = n > 1 ? readIfExists(handoffPath(dir, n - 1, seat)) : null;
  const marks = new Map(prevText ? parseHandoff(prevText).items.filter((i) => i.check).map((i) => [i.key, i.check]) : []);
  const fresh = [];
  let failed = 0;
  const research = isResearch(run);
  const ledger = research ? readLedger(ledgerPath(dir)) : [];
  for (const item of handoff.items) {
    if (marks.has(item.key)) {
      item.check = marks.get(item.key);
      continue;
    }
    const problem = checkCitations(item, { repo: run.repo, dir, cwd: seatDir(dir, n, seat), research, ledger });
    item.check = problem ? `failed R${n} (runner): ${problem}` : null;
    if (problem) failed += 1;
    else fresh.push(item);
  }
  if (fresh.length) {
    const answerPath = path.join(seatDir(dir, n, seat), "check.json");
    let reply = null;
    for (let attempt = 0; attempt < 2 && !reply && !stopped(dir, run); attempt += 1) {
      rmSync(answerPath, { force: true });
      await runAgent(cfg.checkers[cfg.seats[seat].family], {
        launcher: cfg.launcher,
        name: `j${pad(run.judgement)}-r${n}-${seat}-check-${attempt}`,
        title: `Committee j${pad(run.judgement)} check ${seat.toUpperCase()} R${n}`,
        label: `j${pad(run.judgement)}`,
        cwd: seatDir(dir, n, seat),
        addDirs: research ? [run.repo, dir] : [run.repo],
        profile: research ? "web-checker" : "analyst",
        prompt: checkerPrompt({ repo: run.repo, handoffPath: file, items: fresh, answerPath, research: research ? { judgementDir: dir } : null }),
        timeoutMs: research ? null : parseDuration(cfg.memberTimeout),
      });
      try {
        const parsed = JSON.parse(readFileSync(answerPath, "utf8").replace(/^﻿/, ""));
        if (Array.isArray(parsed.items)) reply = parsed.items;
      } catch {
        /* missing or not JSON: try once more */
      }
    }
    rmSync(answerPath, { force: true });
    fresh.forEach((item, i) => {
      const a = (reply || []).find((x) => Number(x.n) === i + 1);
      const reason = norm((a && a.reason) || "").slice(0, 300);
      if (!a || !["verified", "failed"].includes(a.result)) item.check = `failed R${n}: the checker gave no answer for this note`;
      else if (a.result === "failed") item.check = `failed R${n}: ${reason || "the checker found it wrong"}`;
      else {
        const real = (a.quotes || []).some((q) => {
          const f = q && q.file && resolveFile(String(q.file), { repo: run.repo, dir, cwd: seatDir(dir, n, seat) });
          return f && quoteIsReal(q.text, [readFileSync(f, "utf8")]);
        });
        item.check = real ? `verified R${n}: ${reason}` : `failed R${n}: the checker's quotes were not found in the files it named`;
      }
      if (item.check.startsWith("failed")) failed += 1;
    });
  }
  writeFileSync(file, renderHandoff(handoff));
  return { failed, missing: !handoff.items.length };
}

async function cmdRound() {
  const cfg = config();
  if (!cfg) return;
  const { dir, run } = judgement();
  if (!dir) return;
  if (run.failed || run.stopped) return answer(false, [`This judgement cannot continue: ${run.failed || "it was stopped"}.`], `write verdict.md with status ${run.stopped ? "stopped" : "failed-procedural"} and a reason: line, then run: ${cmdLine("finish", dir)}`);
  if (seatFingerprint(cfg) !== run.seats) return answer(false, ["The seats in the committee config changed after this judgement started, so its rounds would not be comparable."], "ask the user to put the seats back, or start a new judgement.");
  const done = lastCompleteRound(run);
  const n = opt("round") ? Number(opt("round")) : done + 1;
  const bonus = Boolean(run.evidenceRun && run.evidenceRun.state === "done" && run.evidenceRun.bonusRound === n);
  if (!Number.isInteger(n) || n < 1) return answer(false, ["--round must be a whole number from 1."], `run: ${cmdLine("round", dir, ` --round ${done + 1}`)}`);
  if (n <= done) return answer(false, [`Round ${n} is already finished.`], `read its evidence files, then continue with round ${done + 1} or write verdict.md.`);
  if (n > done + 1) return answer(false, [`Round ${done + 1} has not finished yet, so round ${n} cannot start.`], `run: ${cmdLine("round", dir, ` --round ${done + 1}`)}`);
  if (run.evidenceRun && !bonus) return answer(false, ["After the evidence run only its one extra round may run."], `run round ${run.evidenceRun.bonusRound}, or write verdict.md and run finish.`);
  const limit = roundLimit(run);
  if (limit && n > limit && !bonus) return answer(false, [`Round ${n} is above the round limit (${limit}).`], `write verdict.md from what you have, then run: ${cmdLine("finish", dir)}`);
  // Research from round 3: the Arbiter says whether the last round beat the best result so far.
  if (isResearch(run) && n >= 3) {
    const said = opt("improved");
    if (!["yes", "no"].includes(said)) return answer(false, [`Round ${n} did not start: say whether round ${n - 1} beat the best result so far, with --improved yes or --improved no.`], `run: ${cmdLine("round", dir, ` --round ${n} --improved yes|no`)}`);
    run.improved[n - 1] = said;
    saveRun(dir, run);
    let flat = 0;
    for (let r = n - 1; r >= 3 && run.improved[r] === "no"; r -= 1) flat += 1;
    if (flat >= PLATEAU) return answer(false, [`Rounds ${n - PLATEAU} to ${n - 1} brought no improvement over the best result, so the research stops here.`], `write the report (verdict.md) with target: not reached and the best result reached, then run: ${cmdLine("finish", dir)}`);
  }
  if (!existsSync(MEMBER_RULES)) return answer(false, [`The member rules are missing: ${MEMBER_RULES}.`], "ask the user to reinstall the committee skill, then run this round again.");
  const docProblem = checkDocument(dir, run, n, bonus);
  saveRun(dir, run);
  if (docProblem) {
    return answer(false, [`Round ${n} did not start: ${docProblem.msg}.`], docProblem.stop ? `write verdict.md with status failed-procedural and reason: ${run.failed || docProblem.msg}, then run: ${cmdLine("finish", dir)}` : `fix ${path.join(roundDir(dir, n), "document.md")}, then run: ${cmdLine("round", dir, ` --round ${n}`)}`);
  }
  const locked = acquire(dir, run, `round ${n}`);
  if (locked) return answer(false, [`Round ${n} did not start: ${locked}.`], "wait for it to finish; do not start a second one.");
  track(dir, run);
  const before = repoChanges(run.repo);
  const st = roundState(run, n);
  // Research mode has no time limit unless --timeout asks for one: experiments can take hours.
  const timeLimit = opt("timeout") || (isResearch(run) ? null : cfg.memberTimeout);
  const ctx = { dir, run, cfg, n, bonus, st, timeoutMs: timeLimit ? parseDuration(timeLimit) : null };
  try {
    await Promise.all(SEATS.map((seat) => (st.seats[seat].state === "done" ? null : runMember(ctx, seat))));
    saveRun(dir, run);
    if (run.stopped) return answer(false, [`Round ${n} was stopped.`], `write verdict.md with status stopped and a reason: line, then run: ${cmdLine("finish", dir)}`);
    const bad = SEATS.filter((s) => st.seats[s].state !== "done");
    if (bad.length) {
      const lines = bad.map((s) => {
        const x = st.seats[s];
        const why = x.state === "timeout" ? `ran out of time (${opt("timeout") || cfg.memberTimeout})` : x.detail ? x.detail : `stopped without writing evidence.md after ${x.restarts} restarts`;
        return `${s.toUpperCase()} ${why}. Log: ${x.log}`;
      });
      const timedOut = bad.some((s) => st.seats[s].state === "timeout");
      return answer(false, [`Round ${n} is not complete.`, ...lines], timedOut ? `run: ${cmdLine("round", dir, ` --round ${n} --timeout 90m`)} (finished members are kept), or write verdict.md with status failed-procedural.` : `write verdict.md with status failed-procedural and a reason: line, then run: ${cmdLine("finish", dir)}`);
    }
    const checks = {};
    await Promise.all(SEATS.map(async (seat) => (checks[seat] = await checkHandoff(ctx, seat))));
    if (stopped(dir, run)) return answer(false, [`Round ${n} was stopped.`], `write verdict.md with status stopped and a reason: line, then run: ${cmdLine("finish", dir)}`);
    st.failures = { c1: checks.c1.failed, c2: checks.c2.failed };
    st.checked = true;
    const after = repoChanges(run.repo);
    const lines = [`Round ${n}${bonus ? " (the extra round after the evidence run)" : limit ? ` of ${limit}` : ""}: both members finished.`];
    const failed = checks.c1.failed + checks.c2.failed;
    lines.push(`Handoff check: ${failed} ${failed === 1 ? "note" : "notes"} failed (C1 ${checks.c1.failed}, C2 ${checks.c2.failed}).${SEATS.filter((s) => checks[s].missing).map((s) => ` ${s.toUpperCase()} wrote no handoff notes.`).join("")}`);
    if (before !== null && after !== before) lines.push(`Warning: the repository changed during this round. Members must not edit it. git status now shows:\n${after}`);
    const files = SEATS.map((s) => path.relative(dir, evidencePath(dir, n, s))).join(" and ");
    const next = isResearch(run) && n === 1
      ? `read ${files}. Then ask the user: suggest which metrics to target, the target values and why, from the members' proposals, and wait for their answer. Write what they chose in ${metricsPath(dir)}: the methodologies to test, each metric and how it is measured, the target, and the format of the Performance section (it is fixed once round 2 starts). Then write round-2/document.md telling the members to run those tests, and run: ${cmdLine("round", dir, " --round 2")}`
      : bonus
      ? `read ${files}, then rewrite verdict.md: rule by the meaning decided before the test (evidence-run/test.md), note any member's objection, or use status conditional if the result was unclear. Then run: ${cmdLine("finish", dir)}`
      : limit && n >= limit
        ? `read ${files}. This was the last round the limit allows: write verdict.md, then run: ${cmdLine("finish", dir)}`
        : isResearch(run) && n >= 2
        ? `read ${files} and compare the results with the target in metrics.md and the best result so far. If the target is reached, write the report (target: reached) and run: ${cmdLine("finish", dir)}. Otherwise write round-${n + 1}/document.md asking the members to beat the best result, and run: ${cmdLine("round", dir, ` --round ${n + 1} --improved yes|no`)} (yes if this round beat the best result so far)`
        : `read ${files}. If a real disagreement remains and this round moved something, write round-${n + 1}/document.md and run: ${cmdLine("round", dir, ` --round ${n + 1}`)}. Otherwise write verdict.md and run: ${cmdLine("finish", dir)}`;
    return answer(true, lines, next, { round: n, failures: st.failures });
  } finally {
    release(dir, run);
  }
}

// ---- finish -----------------------------------------------------------------------------------

async function cmdFinish() {
  const cfg = config();
  if (!cfg) return;
  const { dir, run } = judgement();
  if (!dir) return;
  const verdictPath = path.join(dir, "verdict.md");
  const text = readIfExists(verdictPath);
  if (!text) return answer(false, ["There is no verdict.md yet."], `write ${verdictPath}, then run this again.`);
  const parsed = parseVerdict(text);
  const er = run.evidenceRun;
  if (er && er.state === "done" && !run.rounds[er.bonusRound]?.checked) {
    return answer(false, [`The evidence run is done, but its extra round ${er.bonusRound} has not run.`], `write round-${er.bonusRound}/document.md with the test result, then run: ${cmdLine("round", dir, ` --round ${er.bonusRound}`)}`);
  }
  const problems = checkVerdict(parsed, { afterEvidence: Boolean(er), research: isResearch(run) });
  if (problems.length) {
    run.verdictFailures += 1;
    saveRun(dir, run);
    const left = RETRIES + 1 - run.verdictFailures;
    if (left <= 0 && parsed.fields.status !== "failed-procedural") return answer(false, ["verdict.md still has problems and no retries are left:", ...problems.map((p) => `- ${p}`)], `rewrite verdict.md with status failed-procedural and reason: the verdict could not be completed, then run: ${cmdLine("finish", dir)}`);
    return answer(false, ["verdict.md has problems:", ...problems.map((p) => `- ${p}`), `${Math.max(left, 0)} ${left === 1 ? "retry" : "retries"} left.`], `fix verdict.md, then run: ${cmdLine("finish", dir)}`);
  }
  const status = parsed.fields.status;
  const locked = acquire(dir, run, "finish");
  if (locked) return answer(false, [`finish did not start: ${locked}.`], "wait for it to finish.");
  track(dir, run);
  try {
    if (status === "needs-evidence") {
      const result = await evidenceRun({ dir, run, cfg, fields: parsed.fields });
      run.evidenceRun = result;
      saveRun(dir, run);
      if (result.state !== "done") {
        return answer(true, [`The evidence run could not finish: ${result.reason}.`], `rewrite verdict.md with status conditional, naming this as the reason, then run: ${cmdLine("finish", dir)}`);
      }
      return answer(
        true,
        [`Evidence run done. Result: ${result.result}. See evidence-run/test.md and evidence-run/output.txt.`],
        `write round-${result.bonusRound}/document.md for one extra round: the round 1 evidence list, the test and its result (point to evidence-run/test.md and evidence-run/output.txt), and Position A/B quotes from round ${result.bonusRound - 1}. Then run: ${cmdLine("round", dir, ` --round ${result.bonusRound}`)}`,
      );
    }
    const fields = { ...parsed.fields };
    let body = parsed.body.replace(/\n## Audit\n[\s\S]*$/, "\n");
    let lines = [`Verdict: ${status}.`];
    if (!["failed-procedural", "stopped"].includes(status)) {
      const result = await audit({ dir, run, cfg, body });
      body = `${body.trimEnd()}\n\n${result.section}`;
      const summary = Object.entries(result.counts).map(([k, v]) => `${v} ${k.toLowerCase()}`).join(", ");
      fields.audit = summary;
      lines.push(`Audit: ${summary}.`);
    }
    if (isResearch(run)) body = withInstalled(body, dir);
    fields.done = "true";
    writeFileSync(verdictPath, renderVerdict({ fields, body }));
    if (isResearch(run)) {
      const copied = copyReport(dir, run, verdictPath);
      lines.push(copied ? `Report copied to ${copied}.` : `The report could not be copied to ${run.out}; it stays in ${verdictPath}.`);
    }
    if (["failed-procedural", "stopped"].includes(status)) release(dir, run);
    else deleteRun(dir);
    const audited = !["failed-procedural", "stopped"].includes(status);
    const where = isResearch(run) ? (lines.at(-1).match(/^Report copied to (.*)\.$/) || [])[1] || verdictPath : verdictPath;
    return answer(true, lines, `tell the user the result: ${where}.${audited ? ' Mention any audit line that is not "Supported".' : ""}${isResearch(run) ? " Also say what was installed on their PC (the report lists it)." : ""}`, { status });
  } finally {
    if (existsSync(path.join(dir, "run.json"))) release(dir, run);
  }
}

// Research: the runner, not the Arbiter, adds what members installed outside their work folders, so
// the list is never left out of the report.
function withInstalled(body, dir) {
  const lines = (readIfExists(installedPath(dir)) || "").split("\n").map((l) => l.trim().replace(/^[-*]\s*/, "")).filter(Boolean);
  const section = ["## Installed on your PC", "", ...(lines.length ? lines.map((l) => `- ${l}`) : ["Nothing was installed outside the work folders."]), ""].join("\n");
  const clean = body.replace(/\n## Installed on your PC\n[\s\S]*?(?=\n## |$)/, "\n");
  const audit = clean.search(/\n## Audit\n/);
  return audit >= 0 ? `${clean.slice(0, audit).trimEnd()}\n\n${section}${clean.slice(audit)}` : `${clean.trimEnd()}\n\n${section}`;
}

// The finished report goes to the folder the user started from, as research-NNN-<title>/report.md,
// with the judgement's figures/ folder beside it. Returns the report path, or null.
function copyReport(dir, run, verdictPath) {
  try {
    const slug = (run.title || "research").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "research";
    let target = path.join(run.out, `research-${pad(run.judgement)}-${slug}`);
    for (let i = 2; existsSync(target); i += 1) target = path.join(run.out, `research-${pad(run.judgement)}-${slug}-${i}`);
    mkdirSync(target, { recursive: true });
    const text = readFileSync(verdictPath, "utf8");
    writeFileSync(path.join(target, "report.md"), `${text.trimEnd()}\n\n---\nFull judgement (rounds, saved sources, experiment outputs): ${dir}\n`);
    if (existsSync(path.join(dir, "figures"))) cpSync(path.join(dir, "figures"), path.join(target, "figures"), { recursive: true });
    return path.join(target, "report.md");
  } catch {
    return null;
  }
}

// ---- exp ----------------------------------------------------------------------------------------

// A research member runs each experiment through here. The runner, not the member, writes the
// command, exit code and full output to work/<seat>/runs/NNN-<name>.txt and records its fingerprint
// in runs.jsonl, so a cited result is one that really ran.
async function cmdExp() {
  const dir = opt("dir") && path.resolve(opt("dir"));
  const run = dir && existsSync(dir) ? loadRun(dir) : null;
  if (!run) return answer(false, [`No running judgement at ${dir || "(none given)"}.`], "pass --dir with the judgement folder from your prompt.");
  if (!isResearch(run)) return answer(false, ["exp is for research judgements only."], "do not run experiments in a decision judgement.");
  const seat = opt("seat");
  if (!SEATS.includes(seat)) return answer(false, ["--seat must be c1 or c2: your own seat."], "run exp again with your --seat.");
  const name = String(opt("name") || "run").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "run";
  const shellCommand = rest.join(" ").trim();
  if (!shellCommand) return answer(false, ["No command after --."], 'run: exp --dir <folder> --seat <seat> --name <name> -- <command>');
  // No time limit unless --timeout asks for one.
  const timeoutMs = opt("timeout") ? parseDuration(opt("timeout")) : null;
  const runs = path.join(workDir(dir, seat), "runs");
  mkdirSync(runs, { recursive: true });
  let file;
  for (let i = readdirSync(runs).length + 1; ; i += 1) {
    file = path.join(runs, `${pad(i)}-${name}.txt`);
    try {
      writeFileSync(file, "", { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  const cwd = opt("cwd") ? path.resolve(opt("cwd")) : workDir(dir, seat);
  const started = Date.now();
  const ran = await new Promise((resolve) => {
    const child = spawn(shellCommand, { cwd, shell: true, windowsHide: true, env: process.env });
    let out = "";
    const keep = (d) => {
      if (out.length < 2_000_000) out += d;
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = timeoutMs == null ? null : setTimeout(() => killTree(child.pid), timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, out: `could not start: ${e.message}` });
    });
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const exit = ran.code ?? ran.signal ?? "none";
  writeFileSync(file, `$ ${shellCommand}\n(run by the committee runner for ${seat.toUpperCase()} in ${cwd}; exit code ${exit}; ${seconds} s; ${new Date().toISOString()})\n----- output -----\n${ran.out}`);
  const rel = path.relative(dir, file).split(path.sep).join("/");
  appendFileSync(ledgerPath(dir), JSON.stringify({ file: rel, sha256: sha256(file), seat, command: shellCommand, exit, at: new Date().toISOString() }) + "\n");
  const tail = ran.out.length > 4000 ? `…\n${ran.out.slice(-4000)}` : ran.out;
  return answer(ran.code === 0, [`Exit code ${exit} after ${seconds} s. Output saved as ${rel} (cite it by that path, with lines).`, "----- output -----", tail.trimEnd()], "cite the saved output for any result you use; never edit it.", { file: rel, exit });
}

// ---- status and stop --------------------------------------------------------------------------

function cmdStatus() {
  const { dir, run } = judgement();
  if (!dir) return;
  const lines = [`Judgement ${run.judgement}, ${roundLimit(run) ? `round limit ${roundLimit(run)}` : "no round limit"}.`];
  for (const [n, r] of Object.entries(run.rounds)) lines.push(`Round ${n}: C1 ${r.seats.c1.state}, C2 ${r.seats.c2.state}${r.checked ? `, handoff failures C1 ${r.failures.c1} C2 ${r.failures.c2}` : ""}.`);
  if (run.evidenceRun) lines.push(`Evidence run: ${run.evidenceRun.state}${run.evidenceRun.result ? `, result ${run.evidenceRun.result}` : ""}.`);
  if (run.lock) lines.push(`Running now: ${run.lock.command}.`);
  const n = lastCompleteRound(run);
  if (run.failed || run.stopped) {
    lines.push(`It cannot continue: ${run.failed || "it was stopped"}.`);
    return answer(true, lines, `write verdict.md with status ${run.stopped ? "stopped" : "failed-procedural"} and a reason: line, then run: ${cmdLine("finish", dir)}`);
  }
  return answer(true, lines, run.lock ? "wait for the running command." : `continue with round ${n + 1}, or write verdict.md and run finish.`);
}

function cmdStop() {
  const { dir, run } = judgement();
  if (!dir) return;
  // Mark first, so the runner restarts nothing, then kill its agents. The runner then sees the mark
  // and answers its own caller with a next: line; it is killed only if it has not exited in 15 s.
  const { lock, agents = [] } = run;
  run.stopped = true;
  run.agents = [];
  saveRun(dir, run);
  for (const pid of agents) killTree(pid);
  if (lock && lock.pid !== process.pid) {
    const until = Date.now() + 15000;
    while (alive(lock.pid) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    if (alive(lock.pid)) killTree(lock.pid);
    const after = loadRun(dir) || run;
    after.stopped = true;
    delete after.lock;
    after.agents = [];
    saveRun(dir, after);
  }
  return answer(true, ["Every agent of this judgement was stopped."], `write verdict.md with status stopped and a reason: line, then run: ${cmdLine("finish", dir)}`);
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    killAll();
    process.exit(130);
  });
}

const commands = { new: cmdNew, round: cmdRound, finish: cmdFinish, status: cmdStatus, stop: cmdStop, exp: cmdExp };
if (!commands[command]) {
  process.stdout.write(readFileSync(SELF, "utf8").split("\n").slice(1, 13).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n");
  process.exitCode = 2;
} else {
  await commands[command]();
}
