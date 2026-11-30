#!/usr/bin/env node
// committee-writer on its own: rewrites a finished research report for a reader outside the work,
// from the Arbiter's audited report, and makes the Word and PDF files. The report is written by the
// Writer model chosen in the Arbiter panel, the same seat the committee uses at the end of research.
//
//   node writer.mjs run <folder> [--language korean|english] [--feedback <file>]
//
// <folder> is a judgement folder (with verdict.md) or a delivered research-NNN-... folder (with
// work/rounds/verdict.md). Nothing already in it is changed: everything goes to <folder>/writer/.
// --feedback names a file listing facts the last draft changed; the Writer fixes exactly those.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const committee = path.join(here, "..", "committee", "lib");
const load = (name) => import(pathToFileURL(path.join(committee, name)).href);
const { parseVerdict } = await load("checks.mjs");
const { convert, factCheck, findBrowser, findPandoc, shippable } = await load("research.mjs");
const { loadConfig } = await load("config.mjs");
const { runAgent } = await load("launch.mjs");
const { writerPrompt } = await load("prompts.mjs");

const say = (line) => process.stdout.write(`${line}\n`);

function fail(lines) {
  for (const l of lines) say(l);
  process.exit(1);
}

function paths(folder, language) {
  const out = path.join(folder, "writer");
  const lang = language === "korean" ? "ko" : "en";
  return { out, source: path.join(out, "source.md"), draft: path.join(out, `report.${lang}.md`), figures: path.join(folder, "figures"), agents: path.join(out, "agents") };
}

// The Arbiter's report: the one handed to the Writer if there is one, else the verdict as it ships.
function arbiterReport(folder) {
  const handed = path.join(folder, "writing", "source.md");
  if (existsSync(handed)) return readFileSync(handed, "utf8");
  const verdict = [path.join(folder, "verdict.md"), path.join(folder, "work", "rounds", "verdict.md")].find(existsSync);
  if (!verdict) return null;
  const { fields, body } = parseVerdict(readFileSync(verdict, "utf8"));
  return shippable(fields, body);
}

async function run(folder, language, feedback) {
  const source = arbiterReport(folder);
  if (!source) fail([`No Arbiter report in ${folder}: expected writing/source.md, verdict.md or work/rounds/verdict.md.`]);
  const cfg = loadConfig();
  if (!cfg.ok) fail(["The committee config could not be read:", ...cfg.errors.map((e) => `- ${e}`)]);
  const c = cfg.config;
  if (!c.writer) fail(["No Writer model is set.", "next: ask the user to choose one in the Arbiter panel (Committee tab, Writer card), then run this again."]);
  const lang = language || c.reportLanguage || "english";
  if (!["english", "korean"].includes(lang)) fail([`--language must be korean or english, not ${lang}.`]);
  const p = paths(folder, lang);
  mkdirSync(p.out, { recursive: true });
  writeFileSync(p.source, source);
  const feedbackPath = feedback ? path.resolve(feedback) : null;
  if (feedbackPath && !existsSync(feedbackPath)) fail([`No feedback file at ${feedbackPath}.`]);
  say(`Writer: ${c.writer.model || "the panel's Writer"} (${lang}). This can take a while.`);
  // One draft, and one more if the runner's check (numbers, figures, no local files) fails.
  let problems = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt === 0 && !feedbackPath) rmSync(p.draft, { force: true });
    await runAgent(c.writer, {
      launcher: c.launcher,
      name: `writer-${Date.now()}-${attempt}`,
      permission: "full",
      title: "Committee writer",
      label: "writer",
      cwd: p.out,
      addDirs: [folder],
      profile: "writer",
      registry: p.agents,
      prompt: writerPrompt({ sourcePath: p.source, draftPath: p.draft, language: lang, feedbackPath: attempt === 0 ? feedbackPath : null, problems, humanizerSkill: c.humanizerSkill, figuresDir: p.figures }),
      timeoutMs: null,
    });
    problems = factCheck(source, existsSync(p.draft) ? readFileSync(p.draft, "utf8") : null, path.basename(p.draft), { citations: false });
    if (!problems.length) break;
  }
  if (problems.length) fail([`The Writer's draft (${p.draft}) still fails the check:`, ...problems.map((x) => `- ${x}`), "No Word or PDF file was made."]);
  const made = convert(p.draft, { pandoc: findPandoc(), browser: findBrowser(), resourcePath: folder, outBase: path.join(p.out, "report") });
  say(`Arbiter's report: ${p.source}`);
  say(`Draft: ${p.draft}`);
  for (const f of made.files) say(`made ${f}`);
  if (made.problems.length) fail(["Problems:", ...made.problems.map((x) => `- ${x}`)]);
  say("next: compare the draft with the Arbiter's report. If a fact changed meaning, list each change in a file and run again with --feedback <file>. Otherwise tell the user where the Word and PDF files are.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, folderArg] = process.argv.slice(2);
  const opt = (name) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : null;
  };
  if (cmd !== "run" || !folderArg) fail(["usage: node writer.mjs run <folder> [--language korean|english] [--feedback <file>]"]);
  await run(path.resolve(folderArg), opt("--language"), opt("--feedback"));
}
