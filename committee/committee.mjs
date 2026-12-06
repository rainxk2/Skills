#!/usr/bin/env node
// The Committee runner. The Arbiter (the chat where /committee was typed) calls it; it starts every
// other agent, runs the checks that need no model, and ends each answer with one `next:` line.
//
//   node committee.mjs mode                       (decision or research: the user's switch in the panel)
//   node committee.mjs new    --repo <path> --arbiter claude|codex [--title <text>]
//   node committee.mjs round  ... --improved yes|no   (research, from round 3: did the last round improve?)
//   node committee.mjs round  --dir <judgement folder> [--round N]
//   node committee.mjs finish --dir <judgement folder> [--revise | --approve]   (research: the Writer loop)
//   node committee.mjs status --dir <judgement folder>
//   node committee.mjs stop   --dir <judgement folder>
//   node committee.mjs agents --dir <judgement folder>            (the agents running now, to spot a hung one)
//   node committee.mjs restart --dir <judgement folder> --agent <name>   (restart a hung agent)
//   node committee.mjs heartbeat --dir <judgement folder>         (the Arbiter's heartbeat, every 15 minutes)
//   node committee.mjs exp    --dir <judgement folder> --seat c1|c2 --name <slug> -- <command>
//
// Add --json to any command (before a --) for a machine-readable answer.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCitations, checkQuotes, checkVerdict, claims, planStatus, withoutSections, evidenceList, norm, parseHandoff, parseMetrics, parseVerdict, positionQuotes, quoteIsReal, readIfExists, readLedger, renderHandoff, renderVerdict, resolveFile, sha256 } from "./lib/checks.mjs";
import { FAMILIES, judgementsRoot, loadConfig, parseDuration, seatFingerprint } from "./lib/config.mjs";
import { audit, auditCounts, auditSection, evidenceRun } from "./lib/finish.mjs";
import { heartbeat, watchOff } from "./lib/watcher.mjs";
import { agentLines, killAll, killTree, listAgents, restartAgent, runAgent, trackStarts, useRegistry } from "./lib/launch.mjs";
import { checkerPrompt, memberPrompt, writerPrompt } from "./lib/prompts.mjs";
import { buildOutput, environmentPath, environmentSection, factCheck, findBrowser, findPandoc, listAttempts, shippable, withSection, writingDir } from "./lib/research.mjs";
import { acquire, alive, createJudgementDir, deleteRun, evidencePath, handoffPath, lastCompleteRound, ledgerPath, loadRun, pad, release, roundDir, roundState, saveRun, seatDir, workDir } from "./lib/state.mjs";

const SELF = fileURLToPath(import.meta.url);

// The repo's project memory: a judgement keeps its line in Ongoing work while it runs. A memory that
// cannot be written never stops the judgement.
const memory = await import(new URL("../project-memory/lib/store.mjs", import.meta.url).href).catch(() => null);
function trackWork(dir, run, text) {
  if (!memory) return;
  const repo = memory.repoRoot(run.repo);
  if (!repo) return;
  const who = memory.byLabel("arbiter", `judgement-${pad(run.judgement)}`);
  memory.update(repo, (m) => (text === null ? memory.endWork(m, dir) : memory.work(m, dir, text, who))).catch((e) => console.error(`project memory: ${e.message}`));
}
// A finished judgement comes off Ongoing work.
function finishedRun(dir, run) {
  trackWork(dir, run, null);
  deleteRun(dir);
}
const MEMBER_RULES = path.join(path.dirname(SELF), "member.md");
const SEATS = ["c1", "c2"];
const RETRIES = 3;
// Research has no round cap. It stops when the target is reached, or after this many measuring
// rounds in a row that did not beat the best result so far (the Arbiter reports each with --improved).
const PLATEAU = 3;
// The Writer and the Arbiter go back and forth this many times at most; then the Arbiter's own
// version ships, unpolished, with a note.
const WRITER_TRIES = 3;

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
const registryDir = (dir) => path.join(dir, "agents");
const cmdLine = (sub, dir, extra = "") => `node "${SELF}" ${sub} --dir "${dir}"${extra}`;
const isResearch = (run) => run.mode === "research";
const metricsPath = (dir) => path.join(dir, "metrics.md");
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
  useRegistry(registryDir(dir), () => stopped(dir, run));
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
  const r = spawnSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

// ---- new --------------------------------------------------------------------------------------

// The user picks the mode with the Research mode switch in the Arbiter panel (researchMode in the
// config). The Loop always runs decisions. --mode still overrides, for the tests.
const modeOf = (cfg) => opt("mode") || (opt("loop") ? "decision" : cfg.researchMode ? "research" : "decision");

function cmdMode() {
  const cfg = config();
  if (!cfg) return;
  const mode = modeOf(cfg);
  if (mode === "research")
    return answer(true, ["Research mode is on (the user's switch in the Arbiter panel)."], cfg.writer ? "run this judgement in research mode: committee skill section 8." : "research mode needs a Writer: ask the user to choose one in the Arbiter panel (Committee tab, Writer card) before you start. Do not open the config yourself.");
  return answer(true, ["Research mode is off: this is a decision."], "run this judgement as a decision: committee skill sections 1 to 7.");
}

// What a replacement Arbiter is told when the Watcher starts one because this one died or hung.
function startWatching(dir, run) {
  const loop = run.loop ? ` It is part of the Arbiter Loop in ${run.loop}: when finish has run, run: node "${path.join(path.dirname(SELF), "..", "arbiter-loop", "loop.mjs")}" next --dir "${run.loop}"` : "";
  writeFileSync(
    path.join(dir, "respawn.md"),
    [
      `You are the Arbiter of Committee judgement ${run.judgement} in ${dir}. The previous Arbiter stopped responding, so you take over.`,
      `Read the committee skill (${path.join(path.dirname(SELF), "SKILL.md")}) and follow it as the Arbiter.${loop}`,
      `Start with: ${cmdLine("status", dir)}. Read the documents, evidence and verdict already in the folder, and continue from where the judgement stands. Do not start over and do not start a second round while one is running.`,
      "",
    ].join("\n"),
  );
  heartbeat(dir, "committee");
}

function cmdNew() {
  const cfg = config();
  if (!cfg) return;
  const mode = modeOf(cfg);
  if (!["decision", "research"].includes(mode)) return answer(false, ["--mode must be decision or research."], "run new again with --mode research, or leave --mode out for a decision.");
  // A research question may not be about any repository: the folder defaults to where it was started.
  const repo = path.resolve(opt("repo") || (mode === "research" ? process.cwd() : ""));
  const arbiter = opt("arbiter");
  if ((!opt("repo") && mode !== "research") || !existsSync(repo) || !statSync(repo).isDirectory()) return answer(false, [`No folder at ${opt("repo") || "(none given)"}.`], "pass --repo with the folder the problem is about.");
  if (!FAMILIES.includes(arbiter)) return answer(false, ["--arbiter must be claude, codex or gemini: the family of the model you are."], "run new again with --arbiter claude, --arbiter codex or --arbiter gemini.");
  if (mode === "research" && !cfg.writer) return answer(false, ["Research mode needs a Writer seat (it polishes the final report, or writes it in Korean), and none is set."], "ask the user to choose a Writer model in the Arbiter panel (Committee tab, Writer card), then run new again. Do not open the config yourself.");
  const { n, dir } = createJudgementDir(path.join(judgementsRoot(cfg), path.basename(repo)));
  mkdirSync(roundDir(dir, 1));
  if (opt("loop") && mode === "research") return answer(false, ["Research mode does not run in the Arbiter Loop."], "start a regular judgement for the Loop.");
  const run = { version: 1, judgement: n, repo, title: opt("title") || "", arbiter, mode, loop: opt("loop") ? path.resolve(opt("loop")) : null, maxRounds: cfg.maxRounds, assumeGrowth: cfg.assumeGrowth, seats: seatFingerprint(cfg), evidence: {}, rounds: {}, quoteFailures: {}, verdictFailures: 0, evidenceRun: null, created: new Date().toISOString() };
  if (mode === "research") {
    // The report is copied here at the end: the folder the user started the Committee from.
    run.out = path.resolve(opt("out") || process.cwd());
    run.maxRounds = null;
    run.improved = {};
    run.reportLanguage = cfg.reportLanguage;
    for (const seat of SEATS) mkdirSync(path.join(workDir(dir, seat), "sources"), { recursive: true });
    saveRun(dir, run);
    startWatching(dir, run);
    trackWork(dir, run, `Committee research ${n}${run.title ? `: ${run.title}` : ""}.`);
    return answer(
      true,
      [
        `Research judgement ${n} created: ${dir}`,
        `No round limit. After round 1 you suggest target metrics to the user and they choose; it ends when every target is reached, or after ${PLATEAU} measuring rounds in a row without improvement.`,
        `The report will be written in ${run.reportLanguage === "korean" ? "Korean" : "English"} (the user's choice) and copied to ${run.out} when it finishes.`,
      ],
      `write ${path.join(roundDir(dir, 1), "document.md")}: the question, the user's answers, and what round 1 must do (research the topic from credible sources, list the methodologies worth testing (or say none exists and how one could be developed), propose target metrics and a format for comparing them). An "## Evidence" list is optional. Then run: ${cmdLine("round", dir, " --round 1")}`,
      { dir, judgement: n, maxRounds: null, mode, out: run.out },
    );
  }
  saveRun(dir, run);
  startWatching(dir, run);
  trackWork(dir, run, `Committee judgement ${n}${run.title ? `: ${run.title}` : ""}.`);
  const growth = cfg.assumeGrowth
    ? "on: in a dispute about how to build something, the option that stays open to change wins unless it is clearly overbuilt; then the simpler one"
    : "off: in a dispute about how to build something, the simpler option wins";
  return answer(
    true,
    [`Judgement ${n} created: ${dir}`, `Round limit: ${cfg.maxRounds}.`, `Growth rule: ${growth}.`, ...(run.loop ? ["Part of an Arbiter Loop: no time limits."] : [])],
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
    if (!existsSync(metrics) || !readFileSync(metrics, "utf8").trim()) return { stop: false, msg: `${metrics} is missing: write what the user chose from your suggestion (targets, methodologies, how each metric is measured, the format) first` };
    const parsed = parseMetrics(readFileSync(metrics, "utf8"));
    if (!parsed.ok) return { stop: false, msg: `${metrics}: ${parsed.problem}` };
    run.targets = parsed.targets;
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
  const { dir, run, cfg, n, bonus, st } = ctx;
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
          environmentPath: environmentPath(dir),
          attempts: path.join(workDir(dir, seat), "attempts"),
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
      // "auto" (the panel's Automatic): read-only for a decision, full access for research.
      permission: "auto",
      autoPermission: isResearch(run) ? "full" : "read-only",
      prompt,
      timeoutMs: null,
    });
    if (done()) break;
    s.log = res.logFile;
    // `stop` marks run.json on disk; never restart a member it killed.
    if (stopped(dir, run)) return (s.state = "stopped");
    // A command that cannot start is a setup problem for the user; anything else starts again.
    if (res.status === "error" && /not found|not supported/.test(res.detail || "")) {
      s.detail = res.detail;
      return (s.state = "failed");
    }
    s.restarts += 1 + (res.restarts || 0);
  }
  s.state = "done";
  s.at = new Date().toISOString();
  return s.state;
}

// The handoff check: free citation checks first, then a fresh checker from the other family looks
// at this round's new notes only. Notes carried forward unchanged keep their earlier mark.
// What a note shows when its checker never answered, so it is not mistaken for a note found wrong.
const NOT_CHECKED = "not checked: the checker gave no answer for this note";

// Every handoff note of the judgement, by what its check found. The report shows it, so a reader
// sees how much of the members' work, their own reasoning included, another model confirmed.
function handoffCounts(dir) {
  const out = { total: 0, verified: 0, failed: 0, unchecked: 0 };
  for (const entry of readdirSync(dir)) {
    const m = /^round-(\d+)$/.exec(entry);
    if (!m) continue;
    for (const seat of SEATS) {
      const text = readIfExists(handoffPath(dir, Number(m[1]), seat));
      if (!text) continue;
      for (const item of parseHandoff(text).items) {
        out.total += 1;
        if (!item.check) continue;
        if (item.check.startsWith("verified")) out.verified += 1;
        else if (item.check.includes(NOT_CHECKED) || item.check.includes("the checker gave no answer")) out.unchecked += 1;
        else out.failed += 1;
      }
    }
  }
  return out;
}

const countsLine = (c) => `${c.verified} of ${c.total} verified, ${c.failed} failed, ${c.unchecked} not checked`;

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
  let unchecked = 0;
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
    // A checker that gives no answer (it crashed, or could not open a shell) is started again until
    // it answers: a crash never ends the judgement, and an unchecked note must not pass as failed.
    for (let attempt = 0; !reply && !stopped(dir, run); attempt += 1) {
      rmSync(answerPath, { force: true });
      await runAgent(cfg.checker, {
        launcher: cfg.launcher,
        name: `j${pad(run.judgement)}-r${n}-${seat}-check-${attempt}`,
        permission: "read-only",
        title: `Committee j${pad(run.judgement)} check ${seat.toUpperCase()} R${n}`,
        label: `j${pad(run.judgement)}`,
        cwd: seatDir(dir, n, seat),
        addDirs: research ? [run.repo, dir] : [run.repo],
        profile: research ? "web-checker" : "analyst",
        prompt: checkerPrompt({ repo: run.repo, handoffPath: file, items: fresh, answerPath, research: research ? { judgementDir: dir } : null }),
        timeoutMs: null,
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
      if (!a || !["verified", "failed"].includes(a.result)) item.check = `failed R${n}: ${NOT_CHECKED}`;
      else if (a.result === "failed") item.check = `failed R${n}: ${reason || "the checker found it wrong"}`;
      else {
        const real = (a.quotes || []).some((q) => {
          const f = q && q.file && resolveFile(String(q.file), { repo: run.repo, dir, cwd: seatDir(dir, n, seat) });
          return f && quoteIsReal(q.text, [readFileSync(f, "utf8")]);
        });
        item.check = real ? `verified R${n}: ${reason}` : `failed R${n}: the checker's quotes were not found in the files it named`;
      }
      if (item.check.startsWith("failed")) failed += 1;
      if (item.check.includes(NOT_CHECKED)) unchecked += 1;
    });
  }
  writeFileSync(file, renderHandoff(handoff));
  return { failed, unchecked, missing: !handoff.items.length };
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
  // Research with targets, from round 3: the Arbiter says whether the last round beat the best
  // result so far on any target metric. Research with nothing to measure ends on agreement instead.
  if (isResearch(run) && n >= 3 && (run.targets || []).length) {
    const said = opt("improved");
    if (!["yes", "no"].includes(said)) return answer(false, [`Round ${n} did not start: say whether round ${n - 1} beat the best result so far, with --improved yes or --improved no.`], `run: ${cmdLine("round", dir, ` --round ${n} --improved yes|no`)}`);
    run.improved[n - 1] = said;
    saveRun(dir, run);
    let flat = 0;
    for (let r = n - 1; r >= 3 && run.improved[r] === "no"; r -= 1) flat += 1;
    if (flat >= PLATEAU) return answer(false, [`Rounds ${n - PLATEAU} to ${n - 1} brought no improvement over the best result, so the research stops here.`], `make the figures, write the report (verdict.md) with target: not reached and the best result reached, then run: ${cmdLine("finish", dir)}`);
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
  const ctx = { dir, run, cfg, n, bonus, st };
  try {
    await Promise.all(SEATS.map((seat) => (st.seats[seat].state === "done" ? null : runMember(ctx, seat))));
    saveRun(dir, run);
    if (run.stopped) return answer(false, [`Round ${n} was stopped.`], `write verdict.md with status stopped and a reason: line, then run: ${cmdLine("finish", dir)}`);
    const bad = SEATS.filter((s) => st.seats[s].state !== "done");
    if (bad.length) {
      const lines = bad.map((s) => {
        const x = st.seats[s];
        return `${s.toUpperCase()} could not start: ${x.detail}. Log: ${x.log}`;
      });
      return answer(false, [`Round ${n} is not complete.`, ...lines], `tell the user which command is missing and wait for them to fix it. Then run: ${cmdLine("round", dir, ` --round ${n}`)} (finished members are kept). A crash never ends the judgement.`);
    }
    const checks = {};
    await Promise.all(SEATS.map(async (seat) => (checks[seat] = await checkHandoff(ctx, seat))));
    if (stopped(dir, run)) return answer(false, [`Round ${n} was stopped.`], `write verdict.md with status stopped and a reason: line, then run: ${cmdLine("finish", dir)}`);
    st.failures = { c1: checks.c1.failed, c2: checks.c2.failed };
    st.checked = true;
    const after = repoChanges(run.repo);
    const lines = [`Round ${n}${bonus ? " (the extra round after the evidence run)" : limit ? ` of ${limit}` : ""}: both members finished.`];
    const failed = checks.c1.failed + checks.c2.failed;
    const unchecked = checks.c1.unchecked + checks.c2.unchecked;
    lines.push(`Handoff check: ${failed} ${failed === 1 ? "note" : "notes"} failed (C1 ${checks.c1.failed}, C2 ${checks.c2.failed}).${unchecked ? ` ${unchecked} of them were never checked: the checker gave no answer. Say so to the user.` : ""}${SEATS.filter((s) => checks[s].missing).map((s) => ` ${s.toUpperCase()} wrote no handoff notes.`).join("")}`);
    if (isResearch(run)) lines.push(...attemptLines(dir, n));
    if (before !== null && after !== before) lines.push(`Warning: the repository changed during this round. Members must not edit it. git status now shows:\n${after}`);
    const files = SEATS.map((s) => path.relative(dir, evidencePath(dir, n, s))).join(" and ");
    const unmeasured = isResearch(run) && n >= 2 && !(run.targets || []).length;
    const next = isResearch(run) && n === 1
      ? `read ${files}. Then ask the user: suggest which metrics to target (one or more), the target values and why, from the members' proposals, and wait for their answer. If the sources already settle the question (a simple lookup), also offer to finish now instead. To finish, write the report with target: none and run: ${cmdLine("finish", dir)}. Otherwise write what they chose in ${metricsPath(dir)} (a --- block with a targets: line such as "targets: f1-score >= 90; accuracy >= 95", or "targets: none" when there is nothing to measure; then the methodologies, how each metric is measured, and the format; it is fixed once round 2 starts). Then write round-2/document.md telling the members to run those tests, and run: ${cmdLine("round", dir, " --round 2")}`
      : unmeasured
      ? `read ${files} and the attempt reports in work/c1/attempts/ and work/c2/attempts/. Nothing is measured, so the research ends when the members agree or a round moves nothing: then write the report (target: none) and run: ${cmdLine("finish", dir)}. Otherwise write round-${n + 1}/document.md and run: ${cmdLine("round", dir, ` --round ${n + 1}`)}`
      : bonus
      ? `read ${files}, then rewrite verdict.md: rule by the meaning decided before the test (evidence-run/test.md), note any member's objection, or use status conditional if the result was unclear. Then run: ${cmdLine("finish", dir)}`
      : limit && n >= limit
        ? `read ${files}. This was the last round the limit allows: write verdict.md, then run: ${cmdLine("finish", dir)}`
        : isResearch(run) && n >= 2
        ? `read ${files} and the attempt reports in work/c1/attempts/ and work/c2/attempts/, and compare their numbers with the targets in metrics.md and the best result so far. If every target is reached, make the figures, write the report (target: reached) and run: ${cmdLine("finish", dir)}. Otherwise write round-${n + 1}/document.md asking the members to beat the best result, and run: ${cmdLine("round", dir, ` --round ${n + 1} --improved yes|no`)} (yes if any target metric beat its best so far)`
        : `read ${files}. If a real disagreement remains and this round moved something, write round-${n + 1}/document.md and run: ${cmdLine("round", dir, ` --round ${n + 1}`)}. Otherwise write verdict.md and run: ${cmdLine("finish", dir)}`;
    return answer(true, lines, next, { round: n, failures: st.failures });
  } finally {
    release(dir, run);
  }
}

// Research: what each seat recorded as attempts this round, and any attempt the runner cannot sort.
function attemptLines(dir, n) {
  const all = listAttempts(dir);
  const mine = all.filter((a) => a.meta && a.meta.round === n);
  const lines = [];
  if (n >= 2 || mine.length) {
    const per = SEATS.map((s) => `${s.toUpperCase()} ${mine.filter((a) => a.seat === s).length}`).join(", ");
    lines.push(`Attempts this round: ${mine.length} (${per}).${mine.map((a) => `\n- work/${a.seat}/attempts/${a.id}: ${a.meta.method}, ${a.meta.status === "failed" ? "failed" : Object.entries(a.meta.metrics || {}).map(([k, v]) => `${k} ${v}`).join(", ") || "no metrics"}`).join("")}`);
  }
  for (const a of all.filter((x) => x.problem)) lines.push(`Warning: work/${a.seat}/attempts/${a.id}: ${a.problem}. It will be filed as unsorted.`);
  return lines;
}

// ---- finish -----------------------------------------------------------------------------------

// What the one fix after the audit may not change: the fields, everything outside the claims, and
// every claim but the ones being fixed.
function frozen(fields, body, fixing) {
  const keep = { ...fields };
  delete keep.audit;
  delete keep.done;
  const others = claims(body).filter((c) => !fixing.includes(c.n)).map((c) => [c.n, norm(c.text)]);
  return createHash("sha256").update(JSON.stringify({ keep, outside: norm(withoutSections(body, ["Claims", "Audit"])), others })).digest("hex");
}

// The plan check under the audit: which items are built and which wait for the user, and why.
function planLines(plan) {
  const out = ["Plan check:", ""];
  if (plan.build.length) out.push(`- Built: item ${plan.build.map((it) => it.n).join(", ")}. Every claim they rest on is supported.`);
  for (const it of plan.waiting) out.push(`- Waiting on the user: item ${it.n}.`);
  for (const it of plan.held) out.push(`- Waiting on the user: item ${it.n}, held by the audit: ${it.why}.`);
  if (!plan.build.length && !plan.waiting.length && !plan.held.length) out.push("- Nothing to build.");
  out.push("");
  return out;
}

async function cmdFinish() {
  const cfg = config();
  if (!cfg) return;
  const { dir, run } = judgement();
  if (!dir) return;
  const verdictPath = path.join(dir, "verdict.md");
  // Research: once the Writer has started, finish only moves the Writer loop on.
  if (isResearch(run) && run.writing) return finishWriting(dir, run, cfg);
  if (argv.includes("--revise") || argv.includes("--approve")) return answer(false, ["The Writer has not started: --revise and --approve come after the first finish."], `run: ${cmdLine("finish", dir)}`);
  const text = readIfExists(verdictPath);
  if (!text) return answer(false, ["There is no verdict.md yet."], `write ${verdictPath}, then run this again.`);
  const parsed = parseVerdict(text);
  const er = run.evidenceRun;
  if (er && er.state === "done" && !run.rounds[er.bonusRound]?.checked) {
    return answer(false, [`The evidence run is done, but its extra round ${er.bonusRound} has not run.`], `write round-${er.bonusRound}/document.md with the test result, then run: ${cmdLine("round", dir, ` --round ${er.bonusRound}`)}`);
  }
  const problems = checkVerdict(parsed, { afterEvidence: Boolean(er), research: isResearch(run) });
  if (isResearch(run) && !["failed-procedural", "stopped"].includes(parsed.fields.status)) problems.push(...figureProblems(dir, parsed));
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
    delete fields.audit;
    let body = parsed.body.replace(/\n## Audit\n[\s\S]*$/, "\n");
    let lines = [`Verdict: ${status}.`];
    const audited = !["failed-procedural", "stopped"].includes(status);
    if (audited) {
      const repair = run.repair;
      if (repair && frozen(fields, body, repair.claims) !== repair.frozen) {
        run.verdictFailures += 1;
        saveRun(dir, run);
        return answer(false, [`verdict.md changed outside claim ${repair.claims.join(", ")}. The one fix after the audit may change only those claims' wording or citations.`], `put everything else back as it was, then run: ${cmdLine("finish", dir)}`);
      }
      const { results: fresh } = await audit({ dir, run, cfg, body, only: repair ? new Set(repair.claims) : null });
      const results = repair ? [...repair.results.filter((r) => !repair.claims.includes(r.n)), ...fresh.map((r) => ({ ...r, reason: `${r.reason} (after the Arbiter's one fix)` }))] : fresh;
      const byClaim = new Map(results.map((r) => [r.n, r]));
      const plan = isResearch(run) ? null : planStatus(body, byClaim);
      // One chance to fix a claim an agreed plan item rests on, then a second audit of only those.
      const weak = plan && !repair ? [...new Set(plan.held.flatMap((it) => it.weak))].sort((a, b) => a - b) : [];
      if (weak.length) {
        run.repair = { claims: weak, frozen: frozen(fields, body, weak), results };
        saveRun(dir, run);
        writeFileSync(verdictPath, renderVerdict({ fields, body: `${body.trimEnd()}\n\n${auditSection(results)}` }));
        return answer(
          true,
          [`Verdict: ${status}. The audit did not support every claim an agreed plan item rests on:`, ...weak.map((n) => `- claim ${n}: ${byClaim.get(n).word}. ${byClaim.get(n).reason}`), ...plan.held.map((it) => `  plan item ${it.n} rests on it.`)],
          `you get one fix: in verdict.md change only claim ${weak.join(", ")}, its wording (say only what the cited lines show) or its citation (cite the lines that show it). Change nothing else. A claim you cannot support, leave as it is: the items resting on it will wait for the user. Then run: ${cmdLine("finish", dir)}`,
          { status, repair: weak },
        );
      }
      const extra = plan ? planLines(plan) : [];
      body = `${body.trimEnd()}\n\n${auditSection(results, extra)}`;
      const summary = Object.entries(auditCounts(results)).map(([k, v]) => `${v} ${k.toLowerCase()}`).join(", ");
      fields.audit = summary;
      lines.push(`Audit: ${summary}.`);
      const counts = handoffCounts(dir);
      if (counts.total) {
        fields.checks = countsLine(counts);
        lines.push(`Handoff checks: ${fields.checks}.${counts.unchecked ? " Tell the user that these notes, the members' own reasoning among them, were never checked by another model." : ""}`);
      }
      if (plan) {
        fields.plan = `${plan.build.length} to build, ${plan.waiting.length + plan.held.length} waiting on the user`;
        lines.push(...extra.filter(Boolean));
      }
    }
    if (isResearch(run)) {
      // The runner, not the Arbiter, writes the tested environment, so it is never left out.
      body = withSection(body, environmentSection(dir), "Tested environment");
      if (!audited) {
        // A failed or stopped research skips the Writer: what there is ships as it is.
        fields.done = "true";
        writeFileSync(verdictPath, renderVerdict({ fields, body }));
        return deliver(dir, run, { report: shippable(fields, body) }, lines, { keepRun: true });
      }
      writeFileSync(verdictPath, renderVerdict({ fields, body }));
      mkdirSync(writingDir(dir), { recursive: true });
      writeFileSync(path.join(writingDir(dir), "source.md"), shippable(fields, body));
      run.writing = { tries: 0 };
      saveRun(dir, run);
      const problems = await runWriter(dir, run, cfg, null);
      return writerAnswer(dir, run, [...lines, ...writerLines(problems)]);
    }
    fields.done = "true";
    writeFileSync(verdictPath, renderVerdict({ fields, body }));
    if (!audited) {
      // A failed or stopped judgement comes off Ongoing work too.
      trackWork(dir, run, null);
      release(dir, run);
    } else finishedRun(dir, run);
    return answer(true, lines, `tell the user the result: ${verdictPath}.${audited ? ' Mention any audit line that is not "Supported".' : ""}`, { status });
  } finally {
    if (existsSync(path.join(dir, "run.json"))) release(dir, run);
  }
}

// ---- research: figures, the Writer, the output folder ------------------------------------------

// A report with targets must show its comparison graph, made from the recorded numbers.
function figureProblems(dir, parsed) {
  const metrics = parseMetrics(readIfExists(metricsPath(dir)) || "");
  if (!metrics.ok || !metrics.targets.length || parsed.fields.target === "none") return [];
  const images = [...parsed.body.matchAll(/!\[[^\]]*\]\(([^)\s]+)[^)]*\)/g)].map((m) => m[1]);
  if (!images.some((p) => /^figures\//.test(p))) return ["a research report with targets needs its comparison graph: put the image in figures/ and link it under ## Outcome, like ![All methods](figures/comparison.png)"];
  const missing = images.filter((p) => /^figures\//.test(p) && !existsSync(path.join(dir, ...p.split("/"))));
  return missing.length ? [`these figures do not exist: ${missing.join(", ")}`] : [];
}

// The judgement keeps the language it started with, so a change in the panel mid-run changes nothing.
const reportLanguage = (run) => run.reportLanguage || "english";
const draftPaths = (dir, run) => {
  const lang = reportLanguage(run) === "korean" ? "ko" : "en";
  return { source: path.join(writingDir(dir), "source.md"), draft: path.join(writingDir(dir), `report.${lang}.md`), draftName: `report.${lang}.md`, feedback: path.join(writingDir(dir), "feedback.md") };
};

function draftProblems(dir, run) {
  const p = draftPaths(dir, run);
  return factCheck(readFileSync(p.source, "utf8"), readIfExists(p.draft), p.draftName, { citations: false });
}

// One Writer draft, with one automatic retry when the runner's own check (numbers, citations,
// figures) fails. `feedback` is the Arbiter's file of changed facts, on a revision.
async function runWriter(dir, run, cfg, feedback) {
  const p = draftPaths(dir, run);
  let problems = [];
  for (let attempt = 0; attempt < 2 && !stopped(dir, run); attempt += 1) {
    // A first draft starts clean; a revision edits the drafts the Arbiter just read.
    if (attempt === 0 && !feedback) rmSync(p.draft, { force: true });
    await runAgent(cfg.writer, {
      launcher: cfg.launcher,
      name: `j${pad(run.judgement)}-writer-${run.writing.tries}-${attempt}`,
      permission: "full",
      title: `Committee j${pad(run.judgement)} writer`,
      label: `j${pad(run.judgement)}`,
      cwd: writingDir(dir),
      addDirs: [dir],
      profile: "writer",
      prompt: writerPrompt({ sourcePath: p.source, draftPath: p.draft, language: reportLanguage(run), feedbackPath: feedback, problems, humanizerSkill: cfg.humanizerSkill, figuresDir: path.join(dir, "figures") }),
      timeoutMs: null,
    });
    problems = draftProblems(dir, run);
    if (!problems.length) break;
  }
  run.writing.tries += 1;
  saveRun(dir, run);
  return problems;
}

const writerLines = (problems) => (problems.length ? ["The runner's check of the Writer's draft found:", ...problems.map((x) => `- ${x}`)] : ["The Writer's draft keeps every number and figure and names no file on this computer (the runner checked)."]);

function writerAnswer(dir, run, lines) {
  const p = draftPaths(dir, run);
  const left = WRITER_TRIES - run.writing.tries;
  const korean = reportLanguage(run) === "korean";
  return answer(
    true,
    [...lines, `Writer draft (${korean ? "Korean" : "English"}): ${p.draft}. ${left > 0 ? `${left} more ${left === 1 ? "revision" : "revisions"} allowed.` : "No revisions are left: another --revise ships your own version."}`],
    `compare the draft with your report (${p.source}). The draft is rewritten for a reader outside the work, with [n] citations in the body and every claim in an evidence appendix, so its order and wording differ by design: judge only the facts. No fact, number, result or recommendation may change meaning${korean ? ", and the Korean must say exactly what your English says" : ""}. If something changed, write ${p.feedback} listing each change and run: ${cmdLine("finish", dir, " --revise")}. If nothing changed, run: ${cmdLine("finish", dir, " --approve")}`,
    { draft: p.draft, language: reportLanguage(run), triesLeft: left },
  );
}

async function finishWriting(dir, run, cfg) {
  const p = draftPaths(dir, run);
  const revise = argv.includes("--revise");
  const approve = argv.includes("--approve");
  if (!revise && !approve) return writerAnswer(dir, run, ["The Writer has already drafted this report."]);
  const locked = acquire(dir, run, "finish");
  if (locked) return answer(false, [`finish did not start: ${locked}.`], "wait for it to finish.");
  track(dir, run);
  try {
    const { fields } = parseVerdict(readFileSync(path.join(dir, "verdict.md"), "utf8"));
    const lines = [`Verdict: ${fields.status}.`];
    if (approve) {
      const problems = draftProblems(dir, run);
      if (problems.length) return answer(false, ["The draft cannot ship yet:", ...problems.map((x) => `- ${x}`)], `write ${p.feedback} with these problems and run: ${cmdLine("finish", dir, " --revise")}`);
      return deliver(dir, run, { report: readFileSync(p.draft, "utf8") }, lines);
    }
    const feedback = readIfExists(p.feedback);
    if (!feedback || !feedback.trim()) return answer(false, [`There is no ${p.feedback}.`], `write in it each fact the drafts changed, then run: ${cmdLine("finish", dir, " --revise")}`);
    // Each revision's feedback is kept, so the next one starts from an empty file.
    const kept = path.join(writingDir(dir), `feedback-${run.writing.tries}.md`);
    writeFileSync(kept, feedback);
    rmSync(p.feedback, { force: true });
    if (run.writing.tries >= WRITER_TRIES) {
      // Stuck. English: the Arbiter's own version ships. Korean: the last Korean draft ships, marked
      // as not approved, if the runner's check passes; otherwise the Arbiter's English version.
      const source = readFileSync(p.source, "utf8");
      const note = `> Note: after ${WRITER_TRIES} drafts the Writer's polished version still changed facts, so this is the Arbiter's own version, unpolished.`;
      const ko = reportLanguage(run) === "korean" ? readIfExists(p.draft) : null;
      if (ko && !factCheck(source, ko, p.draftName, { citations: false }).length) {
        lines.push(`The Writer was stuck after ${WRITER_TRIES} drafts, so its last Korean draft ships, marked as not approved.`);
        return deliver(dir, run, { report: withNote(ko, "> 참고: 이 보고서는 Writer의 마지막 초안이며, Arbiter가 사실 변경 여부를 승인하지 않았습니다.") }, lines);
      }
      lines.push(`The Writer was stuck after ${WRITER_TRIES} drafts, so your own English version ships, unpolished.${reportLanguage(run) === "korean" ? " The Korean draft failed the runner's check, so no Korean report was made." : ""}`);
      return deliver(dir, run, { report: withNote(source, note) }, lines);
    }
    const problems = await runWriter(dir, run, cfg, kept);
    return writerAnswer(dir, run, [...lines, ...writerLines(problems)]);
  } finally {
    if (existsSync(path.join(dir, "run.json"))) release(dir, run);
  }
}

function withNote(text, note) {
  const title = /^#\s+.+\n/.exec(text);
  return title ? `${title[0]}\n${note}\n${text.slice(title[0].length)}` : `${note}\n\n${text}`;
}

// Builds research-NNN-<title>/ in the folder the user started from, marks the verdict done, and
// tells the Arbiter what to say.
function deliver(dir, run, reports, lines, { keepRun = false } = {}) {
  const verdictPath = path.join(dir, "verdict.md");
  const parsed = parseVerdict(readFileSync(verdictPath, "utf8"));
  if (parsed.fields.done !== "true") writeFileSync(verdictPath, renderVerdict({ fields: { ...parsed.fields, done: "true" }, body: parsed.body }));
  let out;
  try {
    out = buildOutput({ dir, run, reports, figuresDir: path.join(dir, "figures"), pandoc: findPandoc(), browser: findBrowser() });
  } catch (e) {
    lines.push(`The output folder could not be made in ${run.out}: ${e.message}. Everything stays in ${dir}.`);
    if (keepRun) {
      // A failed or stopped judgement comes off Ongoing work too.
      trackWork(dir, run, null);
      release(dir, run);
    } else finishedRun(dir, run);
    return answer(true, lines, `tell the user the result is in ${verdictPath}, and why the folder was not made.`, { status: parsed.fields.status });
  }
  lines.push(`Output folder: ${out.target}`, ...out.files.map((f) => `- ${path.relative(out.target, f)}`));
  if (out.problems.length) lines.push("Problems:", ...out.problems.map((x) => `- ${x}`));
  if (keepRun) {
    // A failed or stopped judgement comes off Ongoing work too.
    trackWork(dir, run, null);
    release(dir, run);
  } else finishedRun(dir, run);
  const pdf = out.files.find((f) => /report\.pdf$/.test(f));
  return answer(
    true,
    lines,
    `tell the user the result and where the folder is (${out.target}${pdf ? `; the PDF is ${pdf}` : ""}). Mention any audit line that is not "Supported", anything the Tested environment section says was installed system-wide, and any problem above.`,
    { status: parsed.fields.status, out: out.target, files: out.files },
  );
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

// ---- agents and restart -----------------------------------------------------------------------

// The agents of this judgement running now, for the Arbiter to judge whether one is hung.
function cmdAgents() {
  const { dir } = judgement();
  if (!dir) return;
  const agents = listAgents(registryDir(dir));
  return answer(true, agentLines(agents), agents.length ? `if one of them is hung (its log has stopped changing and it is not waiting on a command that is still working), run: ${cmdLine("restart", dir, " --agent <name>")}. Otherwise keep waiting for the running command.` : "wait for the running command, or continue as its answer says.", { agents });
}

// Kills one hung agent; the running command starts it again.
function cmdRestart() {
  const { dir } = judgement();
  if (!dir) return;
  const name = opt("agent");
  if (!name || !restartAgent(registryDir(dir), name)) return answer(false, [`No running agent named ${name || "(none given)"}.`], `see the running agents: ${cmdLine("agents", dir)}`);
  return answer(true, [`${name} was stopped; the runner starts it again.`], "keep waiting for the running command.");
}

// The Arbiter's heartbeat (every command the Arbiter runs sends one too). It also starts the Watcher
// again if it is not running.
function cmdHeartbeat() {
  const { dir } = judgement();
  if (!dir) return;
  return answer(true, ["Heartbeat sent; the Watcher is running."], "carry on; send the next heartbeat in 15 minutes while a command runs.");
}

const commands = { heartbeat: cmdHeartbeat, mode: cmdMode, new: cmdNew, round: cmdRound, finish: cmdFinish, status: cmdStatus, stop: cmdStop, exp: cmdExp, agents: cmdAgents, restart: cmdRestart };
if (!commands[command]) {
  process.stdout.write(readFileSync(SELF, "utf8").split("\n").slice(1, 16).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n");
  process.exitCode = 2;
} else {
  // Every command the Arbiter runs on a judgement is a heartbeat. `exp` is run by members, so it is not.
  const hbDir = opt("dir") && path.resolve(opt("dir"));
  if (hbDir && ["round", "finish", "status", "agents", "restart", "heartbeat"].includes(command) && existsSync(path.join(hbDir, "run.json"))) heartbeat(hbDir, "committee");
  await commands[command]();
  // A judgement that is finished or stopped needs no Watcher.
  if (hbDir && (command === "stop" || parseVerdict(readIfExists(path.join(hbDir, "verdict.md")) || "").fields.done === "true")) watchOff(hbDir);
}
