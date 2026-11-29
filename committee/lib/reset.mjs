// Banked Codex usage resets. When a Codex agent stops because it hit its usage limit, the runner
// redeems one of the account's banked resets and restarts the agent; nobody is asked.
//
// This uses the Codex app-server's account methods (v2 protocol, openai/codex
// codex-rs/app-server-protocol/src/protocol/v2/account.rs). They are not a public API, so a Codex
// update can rename them; then the reset fails quietly and the agent restarts as for any crash.
// A reset only applies while a usage window is below 80% remaining; otherwise the backend answers
// nothingToReset and no reset is spent.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { expandHome } from "./config.mjs";

// Codex prints this as its own error line ("ERROR: You’ve hit your usage limit..."); matching at the
// start of a line keeps an agent that only quotes the phrase in its work from spending a reset.
const LIMIT_HIT = /(^|\n)[^\S\n]*(ERROR:?[^\S\n]*)?(\[[^\]\n]*\][^\S\n]*)?You.ve hit your usage limit/i;

// The end of the agent's log says whether it stopped on the usage limit.
export function hitUsageLimit(logFile) {
  if (!logFile || !existsSync(logFile)) return false;
  const text = readFileSync(logFile, "utf8");
  return LIMIT_HIT.test(text.slice(-20000));
}

// The sign-in folder the agent used: the model's own home, else the runner's CODEX_HOME, else ~/.codex.
export function codexHome(spec, env = process.env) {
  if (spec.home) return path.resolve(expandHome(spec.home));
  return env.CODEX_HOME || path.join(homedir(), ".codex");
}

// Redeems one banked reset for the account signed in at `home`. Returns the outcome: "reset",
// "nothingToReset", "noCredit", "alreadyRedeemed", or "failed: <why>".
export function redeemReset({ home, bin = "codex", env = process.env, timeoutMs = 60000 }) {
  return new Promise((resolve) => {
    const child = spawn(bin, ["app-server"], {
      env: { ...env, CODEX_HOME: home },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      shell: process.platform === "win32",
    });
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
        child.kill();
      } catch {}
      resolve(outcome);
    };
    const timer = setTimeout(() => finish("failed: no answer from codex app-server"), timeoutMs);
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    child.on("error", (e) => finish(`failed: ${e.message}`));
    child.on("exit", () => finish("failed: codex app-server exited"));
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) return finish(`failed: initialize: ${msg.error.message}`);
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
        } else if (msg.id === 2) {
          if (msg.error) return finish(`failed: rate limits: ${msg.error.message}`);
          const count = msg.result?.rateLimitResetCredits?.availableCount ?? 0;
          if (count < 1) return finish("noCredit");
          send({ id: 3, method: "account/rateLimitResetCredit/consume", params: { idempotencyKey: randomUUID() } });
        } else if (msg.id === 3) {
          if (msg.error) return finish(`failed: consume: ${msg.error.message}`);
          finish(String(msg.result?.outcome ?? "failed: no outcome"));
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "committee", title: null, version: "1" } } });
  });
}
