#!/usr/bin/env node
// committee-writer on its own: rewrites a finished research report for a reader outside the work,
// from the Arbiter's audited report, and makes the Word and PDF files.
//
//   node writer.mjs prepare <folder> [--language korean|english]
//   node writer.mjs build <folder>
//
// <folder> is a judgement folder (with verdict.md) or a delivered research-NNN-... folder (with
// work/rounds/verdict.md). Nothing already in it is changed: everything goes to <folder>/writer/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const committee = path.join(here, "..", "committee", "lib");
const load = (name) => import(pathToFileURL(path.join(committee, name)).href);
const { parseVerdict, readIfExists } = await load("checks.mjs");
const { convert, factCheck, findBrowser, findPandoc, shippable } = await load("research.mjs");
const { loadConfig } = await load("config.mjs");

export const rulesPath = path.join(here, "writing.md");
const say = (line) => process.stdout.write(`${line}\n`);

function fail(lines) {
  for (const l of lines) say(l);
  process.exit(1);
}

function paths(folder, language) {
  const out = path.join(folder, "writer");
  const lang = language === "korean" ? "ko" : "en";
  return { out, source: path.join(out, "source.md"), draft: path.join(out, `report.${lang}.md`), state: path.join(out, "writer.json"), figures: path.join(folder, "figures") };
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

function prepare(folder, language) {
  const source = arbiterReport(folder);
  if (!source) fail([`No Arbiter report in ${folder}: expected writing/source.md, verdict.md or work/rounds/verdict.md.`]);
  const cfg = loadConfig();
  const lang = language || (cfg.ok ? cfg.config.reportLanguage : null) || "english";
  if (!["english", "korean"].includes(lang)) fail([`--language must be korean or english, not ${lang}.`]);
  const p = paths(folder, lang);
  mkdirSync(p.out, { recursive: true });
  writeFileSync(p.source, source);
  writeFileSync(p.state, JSON.stringify({ language: lang }, null, 2));
  const humanizer = cfg.ok ? cfg.config.humanizerSkill : "";
  say(`Arbiter's report: ${p.source}`);
  say(`Rules: ${rulesPath}`);
  say(`Figures (image links like figures/comparison.png point here): ${p.figures}`);
  say(`Language: ${lang}${lang === "korean" && humanizer ? ` (word it with the ${humanizer} skill)` : ""}`);
  say(`next: read the rules, then write the report to ${p.draft}, then run: node ${path.join(here, "writer.mjs")} build "${folder}"`);
}

function build(folder) {
  const state = JSON.parse(readIfExists(path.join(folder, "writer", "writer.json")) || "null");
  if (!state) fail([`Run prepare first: node ${path.join(here, "writer.mjs")} prepare "${folder}"`]);
  const p = paths(folder, state.language);
  const problems = factCheck(readFileSync(p.source, "utf8"), readIfExists(p.draft), path.basename(p.draft), { citations: false });
  if (problems.length) fail(["The draft cannot be built yet:", ...problems.map((x) => `- ${x}`), "next: fix the draft (every number and figure of the Arbiter's report stays, and no file on this computer is named), then build again."]);
  const made = convert(p.draft, { pandoc: findPandoc(), browser: findBrowser(), resourcePath: folder, outBase: path.join(p.out, "report") });
  for (const f of made.files) say(`made ${f}`);
  if (made.problems.length) fail(["Problems:", ...made.problems.map((x) => `- ${x}`)]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, folderArg] = process.argv.slice(2);
  const i = process.argv.indexOf("--language");
  const language = i > 0 ? process.argv[i + 1] : null;
  if (!folderArg || !["prepare", "build"].includes(cmd)) fail(["usage: node writer.mjs prepare <folder> [--language korean|english] | build <folder>"]);
  const folder = path.resolve(folderArg);
  if (cmd === "prepare") prepare(folder, language);
  else build(folder);
}
