// The "orchestration" part of ~/.committee/config.json. Models come from the same `models` catalog as
// the Committee's, and the same file holds both, so one settings screen edits everything.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { FAMILIES, expandHome, loadConfig, otherFamily, parseDuration } from "../../committee/lib/config.mjs";

export { FAMILIES, otherFamily, parseDuration };

export const ROLES = ["implementer", "reviewerA", "reviewerB", "merger"];
export const MERGE_METHODS = ["squash", "merge", "rebase"];
export const DEFAULTS = {
  crossReview: true,
  handoffCap: 5,
  parallel: 3,
  baseBranch: "main",
  mergeMethod: "squash",
  prLanguage: "english",
  humanizer: null,
  agentTimeout: "60m",
  checkTimeout: "15m",
  runsDir: null,
};

// Returns { ok, file, config, orch } or { ok: false, file, errors }. `orch` holds the orchestration
// settings with every role resolved to a model spec.
export function loadOrchestration(env = process.env) {
  const loaded = loadConfig(env);
  if (!loaded.ok) return loaded;
  const config = loaded.config;
  const raw = config.orchestration && typeof config.orchestration === "object" ? config.orchestration : null;
  if (!raw) return { ok: false, file: loaded.file, errors: ['there is no "orchestration" section: copy it from config.example.json'] };
  const orch = { ...DEFAULTS, ...raw };
  const errors = [];
  const models = config.models || {};
  const pick = (ref, where) => {
    if (ref && typeof ref === "object") return { ...ref };
    if (typeof ref !== "string" || !models[ref]) {
      errors.push(`orchestration.${where} must name a model from models (${Object.keys(models).join(", ") || "none listed"})`);
      return null;
    }
    return { ...models[ref], name: ref };
  };
  for (const role of ROLES) orch[role] = pick(raw[role], role);
  const checkers = raw.planCheckers && typeof raw.planCheckers === "object" ? raw.planCheckers : {};
  orch.planCheckers = {};
  for (const family of FAMILIES) {
    orch.planCheckers[family] = pick(checkers[family], `planCheckers.${family}`);
    if (orch.planCheckers[family] && orch.planCheckers[family].family === family) errors.push(`orchestration.planCheckers.${family} must be a ${otherFamily(family)} model: it checks the plan of a ${family} lead`);
  }
  const { implementer, reviewerA, reviewerB } = orch;
  if (implementer && reviewerA && implementer.family === reviewerA.family) errors.push(`orchestration.reviewerA must be from the other family than the implementer (${implementer.family})`);
  if (orch.crossReview && reviewerA && reviewerB && reviewerA.family === reviewerB.family) errors.push(`orchestration.reviewerB must be from the other family than reviewerA (${reviewerA.family})`);
  if (typeof orch.crossReview !== "boolean") errors.push("orchestration.crossReview must be true or false");
  if (!Number.isInteger(orch.handoffCap) || orch.handoffCap < 1 || orch.handoffCap > 20) errors.push("orchestration.handoffCap must be a whole number from 1 to 20");
  if (!Number.isInteger(orch.parallel) || orch.parallel < 1 || orch.parallel > 10) errors.push("orchestration.parallel must be a whole number from 1 to 10");
  if (typeof orch.baseBranch !== "string" || !/^[A-Za-z0-9._/-]+$/.test(orch.baseBranch)) errors.push("orchestration.baseBranch must be a branch name");
  if (!MERGE_METHODS.includes(orch.mergeMethod)) errors.push(`orchestration.mergeMethod must be one of ${MERGE_METHODS.join(", ")}`);
  if (!["english", "korean"].includes(orch.prLanguage)) errors.push('orchestration.prLanguage must be "english" or "korean"');
  if (orch.humanizer !== null && (typeof orch.humanizer !== "string" || !/^[\w:.-]+$/.test(orch.humanizer))) errors.push("orchestration.humanizer must be a skill name or null");
  for (const key of ["agentTimeout", "checkTimeout"]) {
    try {
      parseDuration(orch[key]);
    } catch (e) {
      errors.push(`orchestration.${key}: ${e.message}`);
    }
  }
  if (errors.length) return { ok: false, file: loaded.file, errors };
  return { ok: true, file: loaded.file, config, orch };
}

export function runsRoot(orch, env = process.env) {
  if (orch.runsDir) return path.resolve(expandHome(orch.runsDir));
  if (env.ORCHESTRATION_RUNS) return path.resolve(expandHome(env.ORCHESTRATION_RUNS));
  const docs = path.join(homedir(), "Documents");
  return existsSync(docs) ? path.join(docs, "Orchestration") : path.join(homedir(), ".local", "share", "orchestration");
}
