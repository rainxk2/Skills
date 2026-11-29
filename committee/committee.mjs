#!/usr/bin/env node
// The Committee runner. The Arbiter (the chat where /committee was typed) calls it; it starts every
// other agent, runs the checks that need no model, and ends each answer with one `next:` line.
//
//   node committee.mjs new    --repo <path> --arbiter claude|codex [--title <text>]
//   node committee.mjs round  --dir <judgement folder> [--round N] [--timeout 90m]
//   node committee.mjs finish --dir <judgement folder>
//   node committee.mjs status --dir <judgement folder>
//   node committee.mjs stop   --dir <judgement folder>
//
// Add --json to any command for a machine-readable answer.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCitations, checkQuotes, checkVerdict, evidenceList, norm, parseHandoff, parseVerdict, positionQuotes, quoteIsReal, readIfExists, renderHandoff, renderVerdict, resolveFile, sha256 } from "./lib/checks.mjs";
import { FAMILIES, judgementsRoot, loadConfig, parseDuration, seatFingerprint } from "./lib/config.mjs";
import { audit, evidenceRun } from "./lib/finish.mjs";
import { killAll, killTree, runAgent, trackStarts } from "./lib/launch.mjs";
import { checkerPrompt, memberPrompt } from "./lib/prompts.mjs";
import { acquire, alive, createJudgementDir, deleteRun, evidencePath, handoffPath, lastCompleteRound, loadRun, pad, release, roundDir, roundState, saveRun, seatDir } from "./lib/state.mjs";

const SELF = fileURLToPath(import.meta.url);
const MEMBER_RULES = path.join(path.dirname(SELF), "member.md");
const SEATS = ["c1", "c2"];
const RESTARTS = 3;
const RETRIES = 3;

const argv = process.argv.slice(2);
const command = argv[0];
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const asJson = argv.includes("--json");
const cmdLine = (sub, dir, extra = "") => `node "${SELF}" ${sub} --dir "${dir}"${extra}`;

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
  const repo = opt("repo") && path.resolve(opt("repo"));
  const arbiter = opt("arbiter");
  if (!repo || !existsSync(repo) || !statSync(repo).isDirectory()) return answer(false, [`No folder at ${repo || "(none given)"}.`], "pass --repo with the folder the problem is about.");
  if (!FAMILIES.includes(arbiter)) return answer(false, ["--arbiter must be claude or codex: the family of the model you are."], "run new again with --arbiter claude or --arbiter codex.");
  const { n, dir } = createJudgementDir(path.join(judgementsRoot(cfg), path.basename(repo)));
  mkdirSync(roundDir(dir, 1));
  const run = { version: 1, judgement: n, repo, title: opt("title") || "", arbiter, maxRounds: cfg.maxRounds, assumeGrowth: cfg.assumeGrowth, seats: seatFingerprint(cfg), evidence: {}, rounds: {}, quoteFailures: {}, verdictFailures: 0, evidenceRun: null, created: new Date().toISOString() };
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
  if (bonus && !q.A.length && !q.B.length) return null;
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
  for (const item of handoff.items) {
    if (marks.has(item.key)) {
      item.check = marks.get(item.key);
      continue;
    }
    const problem = checkCitations(item, { repo: run.repo, dir, cwd: seatDir(dir, n, seat) });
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
        addDirs: [run.repo],
        prompt: checkerPrompt({ repo: run.repo, handoffPath: file, items: fresh, answerPath }),
        timeoutMs: parseDuration(cfg.memberTimeout),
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
  if (n > run.maxRounds && !bonus) return answer(false, [`Round ${n} is above the round limit (${run.maxRounds}).`], `write verdict.md from what you have, then run: ${cmdLine("finish", dir)}`);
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
  const ctx = { dir, run, cfg, n, bonus, st, timeoutMs: parseDuration(opt("timeout") || cfg.memberTimeout) };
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
    const lines = [`Round ${n}${bonus ? " (the extra round after the evidence run)" : ` of ${run.maxRounds}`}: both members finished.`];
    const failed = checks.c1.failed + checks.c2.failed;
    lines.push(`Handoff check: ${failed} ${failed === 1 ? "note" : "notes"} failed (C1 ${checks.c1.failed}, C2 ${checks.c2.failed}).${SEATS.filter((s) => checks[s].missing).map((s) => ` ${s.toUpperCase()} wrote no handoff notes.`).join("")}`);
    if (before !== null && after !== before) lines.push(`Warning: the repository changed during this round. Members must not edit it. git status now shows:\n${after}`);
    const files = SEATS.map((s) => path.relative(dir, evidencePath(dir, n, s))).join(" and ");
    const next = bonus
      ? `read ${files}, then rewrite verdict.md: rule by the meaning decided before the test (evidence-run/test.md), note any member's objection, or use status conditional if the result was unclear. Then run: ${cmdLine("finish", dir)}`
      : n >= run.maxRounds
        ? `read ${files}. This was the last round the limit allows: write verdict.md, then run: ${cmdLine("finish", dir)}`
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
  const problems = checkVerdict(parsed, { afterEvidence: Boolean(er) });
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
    fields.done = "true";
    writeFileSync(verdictPath, renderVerdict({ fields, body }));
    if (["failed-procedural", "stopped"].includes(status)) release(dir, run);
    else deleteRun(dir);
    const audited = !["failed-procedural", "stopped"].includes(status);
    return answer(true, lines, `tell the user the result: ${verdictPath}.${audited ? ' Mention any audit line that is not "Supported".' : ""}`, { status });
  } finally {
    if (existsSync(path.join(dir, "run.json"))) release(dir, run);
  }
}

// ---- status and stop --------------------------------------------------------------------------

function cmdStatus() {
  const { dir, run } = judgement();
  if (!dir) return;
  const lines = [`Judgement ${run.judgement}, round limit ${run.maxRounds}.`];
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

const commands = { new: cmdNew, round: cmdRound, finish: cmdFinish, status: cmdStatus, stop: cmdStop };
if (!commands[command]) {
  process.stdout.write(readFileSync(SELF, "utf8").split("\n").slice(1, 12).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n");
  process.exitCode = 2;
} else {
  await commands[command]();
}
