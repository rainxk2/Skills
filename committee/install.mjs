#!/usr/bin/env node
// Installs the committee, committee-writer, orchestration, arbiter-loop, project-memory and coordinator skills for
// Claude and Codex, and seeds the config.
//
//   node install.mjs                 copy the skills, create ~/.committee/config.json if missing
//   node install.mjs --check         change nothing; report what is installed and what is missing
//   node install.mjs --replace-old   also replace older versions (committee without committee.mjs,
//                                    orchestration without orchestrate.mjs, arbiter-loop without loop.mjs)
//
// Every run also removes retired skills (committee-member, orchestration-role) and any copy of these
// skills in ~/.agents/skills, which Codex reads too.
//
// The skill goes to ~/.claude/skills and ~/.codex/skills, plus CLAUDE_CONFIG_DIR and CODEX_HOME. Only
// the Arbiter needs it installed: members, checkers and auditors are told by the runner which files to
// read, so a seat that runs from its own `home` needs nothing there.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { configPath, expandHome, loadConfig } from "./lib/config.mjs";
import { binary } from "./lib/launch.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
// Orchestration imports the committee's launcher, so the two are always installed side by side.
const sources = { committee: here };
if (existsSync(path.join(here, "..", "orchestration", "orchestrate.mjs"))) sources.orchestration = path.join(here, "..", "orchestration");
// The Arbiter Loop drives both, so it comes along when Orchestration does.
if (sources.orchestration && existsSync(path.join(here, "..", "arbiter-loop", "loop.mjs"))) sources["arbiter-loop"] = path.join(here, "..", "arbiter-loop");
// Every runner reads the project memory through it, so it always comes along.
if (existsSync(path.join(here, "..", "project-memory", "memory.mjs"))) sources["project-memory"] = path.join(here, "..", "project-memory");
// The committee's Writer follows its rules, and the user can call it on its own.
if (existsSync(path.join(here, "..", "committee-writer", "writer.mjs"))) sources["committee-writer"] = path.join(here, "..", "committee-writer");
// The coordinator keeps the project memory and starts chats with the committee's launcher.
if (sources["project-memory"] && existsSync(path.join(here, "..", "coordinator", "coordinator.mjs"))) sources.coordinator = path.join(here, "..", "coordinator");
const marker = { committee: "committee.mjs", orchestration: "orchestrate.mjs", "arbiter-loop": "loop.mjs", "project-memory": "memory.mjs", coordinator: "coordinator.mjs", "committee-writer": "writer.mjs" };
const { loadOrchestration } = sources.orchestration ? await import(pathToFileURL(path.join(sources.orchestration, "lib", "config.mjs")).href) : {};
const { loadLoop } = sources["arbiter-loop"] ? await import(pathToFileURL(path.join(sources["arbiter-loop"], "loop.mjs")).href) : {};
const check = process.argv.includes("--check");
const replaceOld = process.argv.includes("--replace-old");
const say = (line) => process.stdout.write(`${line}\n`);
let problems = 0;

function homes() {
  const out = new Set([path.join(homedir(), ".claude"), path.join(homedir(), ".codex")]);
  if (process.env.CLAUDE_CONFIG_DIR) out.add(path.resolve(expandHome(process.env.CLAUDE_CONFIG_DIR)));
  if (process.env.CODEX_HOME) out.add(path.resolve(expandHome(process.env.CODEX_HOME)));
  return [...out];
}

function install(root) {
  for (const [name, from] of Object.entries(sources)) {
    const to = path.join(root, "skills", name);
    const present = existsSync(path.join(to, "SKILL.md"));
    const current = existsSync(path.join(to, marker[name]));
    if (check) {
      say(`${!present ? "missing" : current ? "ok     " : "old    "} ${to}`);
      if (!current) problems += 1;
      continue;
    }
    if (present && !current && !replaceOld) {
      say(`kept   ${to}: it holds an older ${name} skill. Run again with --replace-old to replace it.`);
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

// Skills these runners no longer use, and copies Codex would also load from its second skills folder
// (~/.agents/skills). An old orchestration there once ran in place of the current one and gave every
// task its own Paseo workspace, so these are removed, not kept.
const RETIRED = ["committee-member", "orchestration-role"];
function clearStale() {
  const targets = homes().map((root) => ({ dir: path.join(root, "skills"), names: RETIRED }));
  targets.push({ dir: path.join(homedir(), ".agents", "skills"), names: [...RETIRED, ...Object.keys(sources)] });
  for (const { dir, names } of targets) {
    for (const name of names) {
      const to = path.join(dir, name);
      if (!existsSync(to)) continue;
      if (check) {
        say(`stale   ${to}: run install.mjs to remove it`);
        problems += 1;
        continue;
      }
      rmSync(to, { recursive: true, force: true });
      say(`removed ${to}`);
    }
  }
}
clearStale();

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

// An older config has no orchestration or loop section: add the example's, leaving everything else
// as it is.
for (const key of ["orchestration", "loop"]) {
  if (!sources[key === "loop" ? "arbiter-loop" : key] || !existsSync(cfg)) continue;
  try {
    const raw = JSON.parse(readFileSync(cfg, "utf8").replace(/^\uFEFF/, ""));
    if (!raw[key]) {
      if (check) {
        say(`missing the ${key} section in ${cfg}: run install.mjs to add it`);
        problems += 1;
      } else {
        raw[key] = JSON.parse(readFileSync(path.join(here, "config.example.json"), "utf8"))[key];
        writeFileSync(cfg, JSON.stringify(raw, null, 2) + "\n");
        say(`added the ${key} section to ${cfg}: check its models and limits before the first run.`);
      }
    }
  } catch {
    /* not valid JSON: loadConfig below reports it */
  }
}

// Research-mode keys an older config lacks get their defaults written in, so the Arbiter panel
// shows them. Nothing already set is changed.
if (existsSync(cfg)) {
  try {
    const raw = JSON.parse(readFileSync(cfg, "utf8").replace(/^\uFEFF/, ""));
    const defaults = { browserProfiles: { c1: "Committee Seat 1", c2: "Committee Seat 2" }, humanizerSkill: "", writer: null };
    const missing = Object.keys(defaults).filter((k) => !(k in raw));
    if (missing.length && check) say(`note    ${cfg} has no ${missing.join(", ")}: run install.mjs to add the defaults`);
    else if (missing.length) {
      for (const k of missing) raw[k] = defaults[k];
      writeFileSync(cfg, JSON.stringify(raw, null, 2) + "\n");
      say(`added ${missing.join(", ")} to ${cfg} with their defaults.`);
    }
  } catch {
    /* not valid JSON: loadConfig below reports it */
  }
}

const loaded = loadConfig();
if (!loaded.ok) {
  say(`config ${loaded.file} has problems:`);
  for (const e of loaded.errors) say(`  - ${e}`);
  problems += 1;
} else {
  const c = loaded.config;
  const used = new Set([c.seats.c1, c.seats.c2, c.checker, c.auditor, c.tester, c.writer].filter(Boolean).map((s) => s.family));
  if (!c.writer) say("note    no writer set: research mode needs one (choose it in the Arbiter panel's Committee tab)");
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
  if (sources.orchestration) {
    const orch = loadOrchestration();
    if (!orch.ok) {
      say("orchestration settings have problems:");
      for (const e of orch.errors) say(`  - ${e}`);
      problems += 1;
    }
    if (orch.ok && loadLoop) {
      const lp = loadLoop();
      if (!lp.ok) {
        say("loop settings have problems:");
        for (const e of lp.errors) say(`  - ${e}`);
        problems += 1;
      }
    }
    const ghBin = process.env.ORCHESTRATION_GH_BIN || "gh";
    const r = spawnSync(ghBin, ["--version"], { encoding: "utf8", shell: process.platform === "win32", windowsHide: true });
    say(r.status === 0 ? `ok      ${ghBin} ${String(r.stdout).trim().split("\n")[0]}` : `note    ${ghBin} not found: Orchestration needs the GitHub CLI to open and merge PRs`);
  }
}

say(problems ? `${problems} ${problems === 1 ? "problem" : "problems"} to fix.` : check ? "Everything is in place." : "Installed. Start a judgement with /committee in Claude or $committee in Codex.");
process.exitCode = problems ? 1 : 0;
