// Reads and checks ~/.committee/config.json. Only the runner reads it: the Arbiter never opens it,
// so it never learns which model sits in which seat.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// gemini runs on the Antigravity CLI (`agy`), Google's successor to the Gemini CLI.
export const FAMILIES = ["claude", "codex", "gemini"];
export const LAUNCHERS = ["cli", "paseo"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export function expandHome(p) {
  if (typeof p !== "string") return p;
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(homedir(), p.slice(1)) : p;
}

export function committeeHome(env = process.env) {
  return path.resolve(expandHome(env.COMMITTEE_HOME || path.join(homedir(), ".committee")));
}

export function configPath(env = process.env) {
  return env.COMMITTEE_CONFIG ? path.resolve(expandHome(env.COMMITTEE_CONFIG)) : path.join(committeeHome(env), "config.json");
}

export function parseDuration(text, fallbackMs) {
  if (text === undefined || text === null || text === "") return fallbackMs;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(text).trim());
  if (!m) throw new Error(`bad duration "${text}": use a number with ms, s, m or h, like 45m`);
  return Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2]]);
}

function checkAgent(spec, where, errors) {
  if (!spec || typeof spec !== "object") return errors.push(`${where} is missing`);
  if (!FAMILIES.includes(spec.family)) errors.push(`${where}.family must be "claude", "codex" or "gemini"`);
  if (typeof spec.model !== "string" || !/^[A-Za-z0-9._:/[\]-]+$/.test(spec.model)) errors.push(`${where}.model must be a model name such as "opus" or "gpt-6.2-astra"`);
  if (spec.effort !== undefined && !EFFORTS.includes(spec.effort)) errors.push(`${where}.effort must be one of ${EFFORTS.join(", ")}`);
  if (spec.fast !== undefined && typeof spec.fast !== "boolean") errors.push(`${where}.fast must be true or false`);
  // Claude fast mode turns on without usage credits but does nothing, so it is not offered.
  if (spec.family === "claude" && spec.fast) errors.push(`${where}.fast must be false: fast mode is not available for Claude models`);
  if (spec.family === "gemini" && spec.fast) errors.push(`${where}.fast must be false: fast mode is not available for Gemini models`);
  // agy keeps its sign-in in the system keyring, not in a folder, so there is no second home to pick.
  if (spec.family === "gemini" && spec.home) errors.push(`${where}.home is not available for Gemini models: agy has one sign-in per Windows user`);
  // The reasoning levels this model takes, when it takes fewer than all five (agy refuses the rest).
  if (spec.efforts !== undefined && !(Array.isArray(spec.efforts) && spec.efforts.length && spec.efforts.every((e) => EFFORTS.includes(e)))) errors.push(`${where}.efforts must be a list of ${EFFORTS.join(", ")}`);
  else if (spec.efforts && spec.effort && !spec.efforts.includes(spec.effort)) errors.push(`${where}.effort must be one of ${spec.efforts.join(", ")}: the model takes no other`);
  if (spec.auth !== undefined && !["subscription", "api"].includes(spec.auth)) errors.push(`${where}.auth must be "subscription" or "api"`);
  if (spec.home !== undefined && typeof spec.home !== "string") errors.push(`${where}.home must be a folder path`);
  if (spec.env !== undefined && (typeof spec.env !== "object" || Array.isArray(spec.env))) errors.push(`${where}.env must be an object of NAME: value`);
  // Only the settings screen reads cost: it lists models from most to least expensive.
  if (spec.cost !== undefined && !(typeof spec.cost === "number" && spec.cost >= 0)) errors.push(`${where}.cost must be a number of 0 or more`);
  if (spec.args !== undefined && !(Array.isArray(spec.args) && spec.args.every((a) => typeof a === "string"))) errors.push(`${where}.args must be a list of strings`);
}

// A role names a model three ways: its short name ("sol"); the short name with this role's own
// reasoning and Fast ({ "use": "sol", "effort": "medium", "fast": false }), so two roles on one model
// can differ; or a whole model written inline. Returns the model for the role, or null.
export const PERMISSIONS = ["read-only", "edit", "full", "auto"];
export const COORDINATOR_ROLES = ["coordinator", "thread", "arbiter"];

export function resolveRole(ref, models, where, errors) {
  if (typeof ref === "string" || (ref && typeof ref === "object" && typeof ref.use === "string")) {
    const name = typeof ref === "string" ? ref : ref.use;
    if (!models[name]) {
      errors.push(`${where} names "${name}", which is not in models (${Object.keys(models).join(", ") || "none listed"})`);
      return null;
    }
    const spec = { ...models[name], name };
    if (typeof ref === "object") {
      if (ref.effort !== undefined) spec.effort = ref.effort || undefined;
      if (spec.effort && Array.isArray(spec.efforts) && !spec.efforts.includes(spec.effort)) errors.push(`${where}.effort must be one of ${spec.efforts.join(", ")}: ${name} takes no other`);
      if (ref.fast !== undefined) spec.fast = ref.fast;
      if (spec.effort === undefined) delete spec.effort;
      // The role's own permission: "read-only", "edit", "full", or "auto" (seats only: by mode).
      if (ref.permission !== undefined && ref.permission !== "") {
        if (!PERMISSIONS.includes(ref.permission)) errors.push(`${where}.permission must be one of ${PERMISSIONS.join(", ")}`);
        else spec.permission = ref.permission;
      }
    }
    return spec;
  }
  return ref && typeof ref === "object" ? { ...ref } : ref;
}

// Returns { ok: true, config } or { ok: false, errors: [...] }. Defaults are filled in.
export function loadConfig(env = process.env) {
  const file = configPath(env);
  if (!existsSync(file)) return { ok: false, file, errors: [`no config at ${file}: run install.mjs, or copy config.example.json there`] };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { ok: false, file, errors: [`${file} is not valid JSON: ${e.message}`] };
  }
  const config = {
    launcher: "cli",
    maxRounds: 5,
    assumeGrowth: true,
    judgementsDir: null,
    // One ego lite Profile per seat, so the two members never share cookies or tabs.
    browserProfiles: { c1: "Committee Seat 1", c2: "Committee Seat 2" },
    // Research mode: the Writer polishes the final report and writes the Korean version, using
    // this skill when it is set (a humanizer, so the report does not read as machine-written).
    writer: null,
    humanizerSkill: "",
    // Research mode: the language of the final report, "english" or "korean".
    reportLanguage: "english",
    // The Research mode switch in the Arbiter panel. Off: every judgement is a decision.
    researchMode: false,
    ...raw,
  };
  const errors = [];
  // Roles name a model from `models` ("seats": { "c1": "opus" }) or give one inline.
  const models = config.models && typeof config.models === "object" && !Array.isArray(config.models) ? config.models : {};
  for (const [name, spec] of Object.entries(models)) checkAgent(spec, `models.${name}`, errors);
  const pick = (ref, where) => resolveRole(ref, models, where, errors);
  const roles = [];
  config.seats = { ...(config.seats || {}) };
  for (const key of ["c1", "c2"]) {
    const named = typeof config.seats[key] === "string";
    config.seats[key] = pick(config.seats[key], `seats.${key}`);
    roles.push([config.seats[key], `seats.${key}`, named]);
  }
  // One checker and one auditor, any family. Picking a model never blocks: a checker from another
  // company tends to catch more, so the example config sets one, but the user decides.
  // COMPAT(per-family-roles): old configs had checkers/auditors keyed by family; remove after 2027-03-01.
  const legacy = (group) => config[group] && typeof config[group] === "object" ? config[group].claude ?? config[group].codex : undefined;
  for (const key of ["checker", "auditor"]) {
    if (config[key] === undefined) config[key] = legacy(`${key}s`);
    delete config[`${key}s`];
    const named = typeof config[key] === "string";
    config[key] = pick(config[key], key);
    roles.push([config[key], key, named]);
  }
  // The Watcher is optional: without one nothing is checked for hangs, but the Arbiter is still watched.
  if (config.watcher !== null && config.watcher !== undefined && config.watcher !== "") {
    const watcherNamed = typeof config.watcher === "string";
    config.watcher = pick(config.watcher, "watcher");
    roles.push([config.watcher, "watcher", watcherNamed]);
  } else config.watcher = null;
  const testerNamed = typeof config.tester === "string";
  config.tester = pick(config.tester, "tester");
  roles.push([config.tester, "tester", testerNamed]);
  // The Writer is optional here: only research mode needs one, and `new --mode research` asks for it.
  if (config.writer !== null && config.writer !== undefined) {
    const writerNamed = typeof config.writer === "string";
    config.writer = pick(config.writer, "writer");
    roles.push([config.writer, "writer", writerNamed]);
  } else config.writer = null;
  // The coordinator's own model, the model of the normal chats it starts (its threads) and of the
  // Arbiter chats it starts for a Committee or an Arbiter Loop. All optional here: nothing is filled
  // in, and the coordinator commands say which card to set when one is missing.
  const coord = config.coordinator && typeof config.coordinator === "object" && !Array.isArray(config.coordinator) ? config.coordinator : {};
  config.coordinator = {};
  for (const key of COORDINATOR_ROLES) {
    const ref = coord[key];
    if (ref === undefined || ref === null || ref === "") {
      config.coordinator[key] = null;
      continue;
    }
    const named = typeof ref === "string";
    config.coordinator[key] = pick(ref, `coordinator.${key}`);
    // Always a Paseo chat, where Fast works whatever launcher the runners use.
    roles.push([config.coordinator[key], `coordinator.${key}`, named, true]);
  }
  // The coordinator's Watcher is optional, like the other two: without one no thread is checked
  // for hangs, but the coordinator itself and threads that died are still watched.
  if (coord.watcher !== undefined && coord.watcher !== null && coord.watcher !== "") {
    const named = typeof coord.watcher === "string";
    config.coordinator.watcher = pick(coord.watcher, "coordinator.watcher");
    roles.push([config.coordinator.watcher, "coordinator.watcher", named]);
  } else config.coordinator.watcher = null;
  // The coordinator's subagent: one card, called up to 10 at once for quick asks. Optional: with no
  // model of its own it uses the Thread card's. Off on its card: the coordinator calls none.
  const sub = coord.subagent;
  const subHasModel = (typeof sub === "string" && sub !== "") || (sub && typeof sub === "object" && ((typeof sub.use === "string" && sub.use !== "") || sub.family !== undefined));
  if (subHasModel) {
    const named = typeof coord.subagent === "string";
    config.coordinator.subagent = pick(coord.subagent, "coordinator.subagent");
    roles.push([config.coordinator.subagent, "coordinator.subagent", named]);
  } else config.coordinator.subagent = null;
  config.coordinator.subagentOn = !(coord.subagent && typeof coord.subagent === "object" && coord.subagent.on === false);
  if (!["english", "korean"].includes(config.reportLanguage)) errors.push('reportLanguage must be "english" or "korean"');
  if (typeof config.humanizerSkill !== "string" || (config.humanizerSkill && !/^[\w:.-]+$/.test(config.humanizerSkill))) errors.push("humanizerSkill must be empty or a skill name (letters, digits, _ : . -)");
  if (config.launcher === "paseo") {
    for (const [spec, where, , paseoChat] of roles) if (spec && spec.fast && !paseoChat) errors.push(`${where}: fast mode works only with the cli launcher`);
  }
  if (!LAUNCHERS.includes(config.launcher)) errors.push(`launcher must be one of ${LAUNCHERS.join(", ")}`);
  if (!Number.isInteger(config.maxRounds) || config.maxRounds < 3 || config.maxRounds > 10) errors.push("maxRounds must be a whole number from 3 to 10");
  if (typeof config.assumeGrowth !== "boolean") errors.push("assumeGrowth must be true or false");
  if (typeof config.researchMode !== "boolean") errors.push("researchMode must be true or false");
  const bp = config.browserProfiles;
  if (!bp || typeof bp !== "object" || ["c1", "c2"].some((k) => typeof bp[k] !== "string" || !bp[k].trim())) errors.push('browserProfiles must name an ego lite Profile for each seat: { "c1": "...", "c2": "..." }');
  else if (bp.c1 === bp.c2) errors.push("browserProfiles.c1 and browserProfiles.c2 must be different Profiles, so the members share nothing");
  // There are no time limits: an older config's memberTimeout and testTimeout are ignored.
  delete config.memberTimeout;
  delete config.testTimeout;
  // A role that names a model was checked under models.<name>; only inline ones are checked here.
  for (const [spec, where, named] of roles) if (!named) checkAgent(spec, where, errors);
  return errors.length ? { ok: false, file, errors } : { ok: true, file, config };
}

// Changes to who sits where, mid-judgement, would make two rounds incomparable. The runner stores
// this fingerprint (not the models) in run.json and refuses a round when it moves.
export function seatFingerprint(config) {
  const pick = (s) => s && { family: s.family, model: s.model, effort: s.effort || null, fast: Boolean(s.fast), home: s.home || null, auth: s.auth || "subscription" };
  const text = JSON.stringify({ c1: pick(config.seats.c1), c2: pick(config.seats.c2), launcher: config.launcher });
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function judgementsRoot(config, env = process.env) {
  if (config.judgementsDir) return path.resolve(expandHome(config.judgementsDir));
  if (env.COMMITTEE_JUDGEMENTS) return path.resolve(expandHome(env.COMMITTEE_JUDGEMENTS));
  const docs = path.join(homedir(), "Documents");
  return existsSync(docs) ? path.join(docs, "Committee") : path.join(homedir(), ".local", "share", "committee");
}

