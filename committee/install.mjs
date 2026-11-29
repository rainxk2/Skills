#!/usr/bin/env node
// Installs the committee and committee-member skills for Claude and Codex, and seeds the config.
//
//   node install.mjs                 copy both skills, create ~/.committee/config.json if missing
//   node install.mjs --check         change nothing; report what is installed and what is missing
//   node install.mjs --replace-old   also replace an older committee skill (one without committee.mjs)
//
// Skills go to ~/.claude/skills and ~/.codex/skills, plus CLAUDE_CONFIG_DIR, CODEX_HOME and every
// `home` folder named in the config, so a seat that runs from its own home finds them too.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configPath, expandHome, loadConfig } from "./lib/config.mjs";
import { binary, hasSkill } from "./lib/launch.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sources = { committee: here, "committee-member": path.join(here, "..", "committee-member") };
const check = process.argv.includes("--check");
const replaceOld = process.argv.includes("--replace-old");
const say = (line) => process.stdout.write(`${line}\n`);
let problems = 0;

function homes() {
  const out = new Set([path.join(homedir(), ".claude"), path.join(homedir(), ".codex")]);
  if (process.env.CLAUDE_CONFIG_DIR) out.add(path.resolve(expandHome(process.env.CLAUDE_CONFIG_DIR)));
  if (process.env.CODEX_HOME) out.add(path.resolve(expandHome(process.env.CODEX_HOME)));
  const loaded = loadConfig();
  if (loaded.ok) {
    const c = loaded.config;
    for (const spec of [c.seats.c1, c.seats.c2, c.checkers.claude, c.checkers.codex, c.auditors.claude, c.auditors.codex, c.tester]) {
      if (spec.home) out.add(path.resolve(expandHome(spec.home)));
    }
  }
  return [...out];
}

function install(root) {
  for (const [name, from] of Object.entries(sources)) {
    const to = path.join(root, "skills", name);
    if (check) {
      say(`${existsSync(path.join(to, "SKILL.md")) ? "ok     " : "missing"} ${to}`);
      continue;
    }
    if (name === "committee" && existsSync(path.join(to, "SKILL.md")) && !existsSync(path.join(to, "committee.mjs")) && !replaceOld) {
      say(`kept   ${to}: it holds an older committee skill. Run again with --replace-old to replace it.`);
      problems += 1;
      continue;
    }
    rmSync(to, { recursive: true, force: true });
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true, filter: (src) => !/[\\/](test|node_modules|\.git)([\\/]|$)/.test(path.relative(from, src) ? `/${path.relative(from, src)}` : "") });
    say(`copied ${to}`);
  }
}

for (const root of homes()) install(root);

const cfg = configPath();
if (!existsSync(cfg)) {
  if (check) {
    say(`missing ${cfg}`);
    problems += 1;
  } else {
    mkdirSync(path.dirname(cfg), { recursive: true });
    copyFileSync(path.join(here, "config.example.json"), cfg);
    say(`created ${cfg} from config.example.json: check the models in it before the first judgement.`);
  }
}

const loaded = loadConfig();
if (!loaded.ok) {
  say(`config ${loaded.file} has problems:`);
  for (const e of loaded.errors) say(`  - ${e}`);
  problems += 1;
} else {
  const c = loaded.config;
  const used = new Set([c.seats.c1, c.seats.c2, c.checkers.claude, c.checkers.codex, c.auditors.claude, c.auditors.codex, c.tester].map((s) => s.family));
  const bins = c.launcher === "paseo" ? ["paseo"] : [...used];
  for (const fam of bins) {
    const bin = binary(fam);
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", shell: process.platform === "win32", windowsHide: true });
    if (r.status === 0) say(`ok      ${bin} ${String(r.stdout).trim().split("\n")[0]}`);
    else {
      say(`missing ${bin}: install it or set COMMITTEE_${fam.toUpperCase()}_BIN`);
      problems += 1;
    }
  }
  for (const seat of ["c1", "c2"]) {
    if (!check && !hasSkill(c.seats[seat], "committee-member")) {
      say(`missing committee-member skill for seat ${seat.toUpperCase()}`);
      problems += 1;
    }
  }
}

say(problems ? `${problems} ${problems === 1 ? "problem" : "problems"} to fix.` : check ? "Everything is in place." : "Installed. Start a judgement with /committee in Claude or $committee in Codex.");
process.exitCode = problems ? 1 : 0;
