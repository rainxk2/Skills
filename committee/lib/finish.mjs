// The end of a judgement: the evidence run for a "needs-evidence" verdict, and the final audit.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claims, excerpt, norm, quoteIsReal } from "./checks.mjs";
import { registerAgent, runAgent, takeRestartMark, unregisterAgent } from "./launch.mjs";
import { auditorPrompt, interpreterPrompt, testerPrompt } from "./prompts.mjs";
import { loadRun, pad } from "./state.mjs";

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return null;
  }
}

// Runs a one-shot agent that answers in a JSON file, with one retry if it finishes without a good
// file. A crash is not a try: runAgent starts a crashed agent again. There is no time limit.
async function ask(spec, cfg, opts, answerPath, valid) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    rmSync(answerPath, { force: true });
    await runAgent(spec, { permission: "read-only", ...opts, launcher: cfg.launcher, name: `${opts.name}-a${attempt}`, timeoutMs: null });
    const answer = readJson(answerPath);
    if (answer && valid(answer)) {
      rmSync(answerPath, { force: true });
      return answer;
    }
  }
  rmSync(answerPath, { force: true });
  return null;
}

function git(repo, args) {
  return spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true });
}

// The runner, not an agent, runs the test, so its output cannot be summarised away or invented.
// It has no time limit. It is listed with the agents, so the Arbiter can restart it if it is hung:
// a run killed that way starts again.
async function runShell(command, cwd, registry, isStopped) {
  for (let n = 0; ; n += 1) {
    const name = n ? `evidence-test-restart${n}` : "evidence-test";
    const ran = await runShellOnce(command, cwd, registry, name);
    if (!takeRestartMark(registry, name) || isStopped()) return ran;
  }
}

function runShellOnce(command, cwd, registry, name) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, { cwd, shell: true, windowsHide: true, env: process.env, detached: process.platform !== "win32" });
    const log = path.join(tmpdir(), "committee-logs", `${path.basename(path.dirname(cwd))}-${name}-${process.pid}.log`);
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, "");
    if (child.pid) registerAgent(registry, { name, title: "evidence test command", model: "(the test command)", pid: child.pid, log });
    let out = "";
    const keep = (d) => {
      if (out.length < 2_000_000) out += d;
      appendFileSync(log, d);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("close", (code, signal) => {
      unregisterAgent(registry, name);
      resolve({ code, signal, out, seconds: ((Date.now() - started) / 1000).toFixed(1) });
    });
    child.on("error", (e) => {
      unregisterAgent(registry, name);
      resolve({ code: null, out: `could not start: ${e.message}`, seconds: "0" });
    });
  });
}

// Returns { state: "done", result, bonusRound } or { state: "failed", reason }.
export async function evidenceRun({ dir, run, cfg, fields, env }) {
  const erDir = path.join(dir, "evidence-run");
  mkdirSync(erDir, { recursive: true });
  const testPath = path.join(erDir, "test.md");
  const outputPath = path.join(erDir, "output.txt");
  const commandPath = path.join(erDir, "command.txt");
  writeFileSync(
    testPath,
    [`# Test`, "", fields.test, "", "## What each result means", "", `- If true: ${fields["if-true"]}`, `- If false: ${fields["if-false"]}`, "", "## Size", "", `${fields.size}: ${fields["size-reason"]}`, ""].join("\n"),
  );
  // A test that needs code goes through Orchestration's Implementer and reviewers on its own branch,
  // which is kept and never merged. Returns { command, cwd, cleanup } or a failed result.
  const build = async (reason) => {
    const lib = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "orchestration", "lib", "evidence.mjs");
    if (!existsSync(lib)) return { state: "failed", reason: `the test needs code built (${reason}), and the orchestration skill is not installed next to the committee skill` };
    const { buildForTest } = await import(pathToFileURL(lib).href);
    const built = await buildForTest({ repo: run.repo, workDir: path.join(erDir, "build"), judgement: run.judgement, testPath, env });
    if (built.state !== "built") return { state: "failed", reason: `the test needs code built (${reason}), and the build did not pass review: ${built.reason}` };
    appendFileSync(testPath, `\nThe code this test needed was built and reviewed on branch ${built.branch}, which is kept and not merged.\n`);
    return {
      command: built.command,
      cwd: built.worktree,
      cleanup: () => {
        git(run.repo, ["worktree", "remove", "--force", built.worktree]);
        git(run.repo, ["worktree", "prune"]);
        rmSync(path.join(erDir, "build"), { recursive: true, force: true });
      },
    };
  };

  let job;
  if (fields.size === "needs-build") job = await build(fields["size-reason"]);
  else {
    const worktree = path.join(tmpdir(), `committee-j${pad(run.judgement)}-test-${randomBytes(3).toString("hex")}`);
    const added = git(run.repo, ["worktree", "add", "--detach", worktree, "HEAD"]);
    if (added.status !== 0) return { state: "failed", reason: `could not make a throwaway worktree: ${(added.stderr || "").trim().slice(0, 200)}` };
    const cleanup = () => {
      git(run.repo, ["worktree", "remove", "--force", worktree]);
      git(run.repo, ["worktree", "prune"]);
      rmSync(worktree, { recursive: true, force: true });
    };
    let command = null;
    for (let attempt = 0; attempt < 2 && !command; attempt += 1) {
      rmSync(commandPath, { force: true });
      await runAgent(cfg.tester, {
        launcher: cfg.launcher,
        name: `j${pad(run.judgement)}-tester-a${attempt}`,
        permission: "full",
        title: `Committee j${pad(run.judgement)} tester`,
        label: `j${pad(run.judgement)}`,
        cwd: worktree,
        profile: "tester",
        addDirs: [erDir],
        prompt: testerPrompt({ worktree, testPath, commandPath }),
        timeoutMs: null,
        env,
      });
      if (existsSync(commandPath)) command = readFileSync(commandPath, "utf8").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || null;
    }
    rmSync(commandPath, { force: true });
    const reroute = command && /^needs-build\s*:\s*(.*)$/i.exec(command);
    if (!command) {
      cleanup();
      return { state: "failed", reason: "the tester agent did not name a command" };
    }
    if (reroute) {
      cleanup();
      appendFileSync(testPath, `\nThe tester found this needs code built: ${reroute[1]}\n`);
      job = await build(reroute[1]);
    } else job = { command, cwd: worktree, cleanup };
  }
  if (job.state === "failed") return job;
  const { command, cwd, cleanup } = job;
  try {
    const ran = await runShell(command, cwd, path.join(dir, "agents"), () => Boolean(loadRun(dir)?.stopped));
    writeFileSync(
      outputPath,
      `$ ${command}\n(run from a worktree of ${run.repo} at ${git(cwd, ["rev-parse", "--short", "HEAD"]).stdout.trim()}; exit code ${ran.code ?? ran.signal}; ${ran.seconds} s)\n----- output -----\n${ran.out}`,
    );
    const output = readFileSync(outputPath, "utf8");
    const answerPath = path.join(erDir, "interpretation.json");
    const answer = await ask(
      cfg.checker,
      cfg,
      {
        name: `j${pad(run.judgement)}-interpreter`,
        title: `Committee j${pad(run.judgement)} interpreter`,
        label: `j${pad(run.judgement)}`,
        cwd: erDir,
        prompt: interpreterPrompt({ testPath, outputPath, answerPath }),
        env,
      },
      answerPath,
      (a) => ["true", "false", "unclear"].includes(a.result),
    );
    let result = "unclear";
    let reason = "the interpreter gave no answer";
    let quotes = [];
    if (answer) {
      quotes = (answer.quotes || []).filter((q) => quoteIsReal(q, [output]));
      result = answer.result;
      reason = answer.reason || "";
      if (result !== "unclear" && !quotes.length) {
        result = "unclear";
        reason = "the interpreter's quotes were not found in the output";
      }
    }
    appendFileSync(
      testPath,
      ["", "## Result", "", `Result: ${result}. ${reason}`, "", "Read by a fresh model from the other family than the Arbiter. Lines it relied on, confirmed in output.txt:", "", ...quotes.map((q) => `> ${norm(q)}`), ""].join("\n"),
    );
    const last = Math.max(...Object.keys(run.rounds).map(Number));
    return { state: "done", result, bonusRound: last + 1 };
  } finally {
    cleanup();
  }
}

async function pool(limit, items, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

const WORD = { yes: "Supported", partly: "Partly supported", no: "Not supported" };

// One claim at a time, with only the evidence it cites, so nothing gets skimmed. A verdict on a
// claim counts only when the auditor's quotes are found in that evidence.
// `only` (a Set of claim numbers) re-audits just those claims: the one repair after a failed audit.
export async function audit({ dir, run, cfg, body, env, only = null }) {
  const list = claims(body).filter((c) => !only || only.has(c.n));
  const tmp = path.join(dir, ".audit");
  mkdirSync(tmp, { recursive: true });
  const ctx = { repo: run.repo, dir };
  try {
    const results = await pool(3, list, async (c) => {
      if (!c.refs.length) return { n: c.n, word: "Not checked", reason: "the claim cites no evidence" };
      const parts = c.refs.map((r) => ({ ref: r, ex: excerpt(r, ctx) }));
      const missing = parts.filter((p) => !p.ex).map((p) => p.ref);
      const found = parts.filter((p) => p.ex);
      if (!found.length) return { n: c.n, word: "Not checked", reason: `cited files not found: ${missing.join(", ")}` };
      const excerptsPath = path.join(tmp, `claim-${c.n}.md`);
      writeFileSync(excerptsPath, found.map((p) => `## ${p.ex.file} (lines ${p.ex.from}-${p.ex.to})\n\n\`\`\`\n${p.ex.text}\n\`\`\`\n`).join("\n"));
      const answerPath = path.join(tmp, `audit-${c.n}.json`);
      const answer = await ask(
        cfg.auditor,
        cfg,
        {
          name: `j${pad(run.judgement)}-audit-${c.n}`,
          title: `Committee j${pad(run.judgement)} audit ${c.n}`,
          label: `j${pad(run.judgement)}`,
          cwd: tmp,
          prompt: auditorPrompt({ claim: c.text, excerptsPath, answerPath }),
          env,
          },
        answerPath,
        (a) => Object.keys(WORD).includes(a.supported),
      );
      if (!answer) return { n: c.n, word: "Not checked", reason: "the auditor gave no answer" };
      // The excerpts show line numbers; an auditor that copies them along still quoted the line.
      const unnumber = (q) => String(q || "").replace(/^[ \t]*\d+ {2}/gm, "");
      const real = (answer.quotes || []).filter((q) => quoteIsReal(unnumber(q), found.map((p) => p.ex.raw)));
      if (!real.length) return { n: c.n, word: "Unconfirmed", reason: "the auditor's quotes were not found in the cited evidence, so its answer does not count" };
      const extra = missing.length ? ` (cited but not found: ${missing.join(", ")})` : "";
      return { n: c.n, word: WORD[answer.supported], reason: `${answer.reason || ""}${extra}` };
    });
    return { results };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function auditCounts(results) {
  const counts = {};
  for (const r of results) counts[r.word] = (counts[r.word] || 0) + 1;
  return counts;
}

export function auditSection(results, extra = []) {
  return [
    "## Audit",
    "",
    "Each claim was checked on its own by a fresh model from the other family than the Arbiter, against only the evidence the claim cites. An answer counts only when the lines it quotes are found in that evidence.",
    "",
    ...[...results].sort((a, b) => a.n - b.n).map((r) => `${r.n}. ${r.word}: ${r.reason}`),
    "",
    ...extra,
  ].join("\n");
}

// Research and Loop judgements run without time limits: research experiments can take hours, and
// the Loop runs unattended with nobody to rerun a round that ran out of time.
