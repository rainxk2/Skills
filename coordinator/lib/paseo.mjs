// How a model on a card becomes a Paseo chat: which Paseo provider runs it, and which Paseo mode
// its permission is. Used by the coordinator command and by the Watcher when it replaces a
// coordinator.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { expandHome } from "../../committee/lib/config.mjs";

// The permission a card starts on until Andy changes it there.
export const DEFAULT_PERMISSION = { coordinator: "full", thread: "full", arbiter: "full", orchestrator: "full" };

// A model on a card names a sign-in by its folder (`home`). Paseo names the same sign-in by a
// provider id, whose settings hold that folder: the provider that runs on the model's folder is the
// one to start the chat with.
export function paseoProvider(spec, env = process.env) {
  if (spec.paseoProvider) return spec.paseoProvider;
  // Gemini models run in Paseo's Antigravity provider, which has one sign-in and no folder to match.
  if (spec.family === "gemini") return "antigravity";
  const key = spec.family === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const norm = (p) => {
    const abs = path.resolve(expandHome(p));
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  };
  const usual = norm(path.join(homedir(), spec.family === "claude" ? ".claude" : ".codex"));
  const want = spec.home ? norm(spec.home) : usual;
  let providers = {};
  try {
    const file = path.join(path.resolve(expandHome(env.PASEO_HOME || path.join(homedir(), ".paseo"))), "config.json");
    providers = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")).agents?.providers || {};
  } catch {
    /* no Paseo config: the family's own provider */
  }
  const chain = (id) => {
    const out = [];
    for (let at = id; at && !out.includes(at); at = providers[at]?.extends) out.push(at);
    return out;
  };
  for (const id of Object.keys(providers)) {
    if (providers[id]?.enabled === false) continue;
    const ids = chain(id);
    if (!ids.includes(spec.family)) continue;
    const home = ids.map((x) => providers[x]?.env?.[key]).find(Boolean);
    if ((home ? norm(home) : usual) === want) return id;
  }
  return spec.family;
}

// The card's permission as a Paseo mode. Read-only is the mode that asks before every edit and
// command; Codex has none stricter than its default.
export function paseoMode(spec, role) {
  if (spec.paseoMode) return spec.paseoMode;
  const level = spec.permission && spec.permission !== "auto" ? spec.permission : DEFAULT_PERMISSION[role];
  if (spec.family === "claude") return { "read-only": "default", edit: "acceptEdits", full: "bypassPermissions" }[level];
  if (spec.family === "gemini") return { "read-only": "default", edit: "accept-edits", full: "full-access" }[level];
  return level === "full" ? "full-access" : "auto";
}

// Fast (Codex only). The `paseo` CLI has no switch for it, so the chat is started with this marker
// and Paseo's Memory plugin turns Fast on when it sees it (memory-plugin, agent.create.before).
export const FAST_MARKER = "ARBITER_FAST";
export function fastArgs(spec) {
  return spec.family === "codex" && spec.fast ? ["--env", `${FAST_MARKER}=1`] : [];
}
