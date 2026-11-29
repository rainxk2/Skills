#!/usr/bin/env node
// A stand-in for the GitHub CLI. PRs live in FAKE_GH_STATE; merging one really merges the branch
// into the base of the bare repository at FAKE_ORIGIN, the way GitHub would.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const stateFile = process.env.FAKE_GH_STATE;
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { prs: [] };
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2));
const flag = (name) => args[args.indexOf(`--${name}`) + 1];
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ role: "gh", args, at: Date.now() }) + "\n");

if (args[0] === "auth" && args[1] === "status") process.exit(process.env.FAKE_GH_NOAUTH ? 1 : 0);

if (args[0] === "pr" && args[1] === "create") {
  const n = state.prs.length + 1;
  const url = `https://github.com/test/repo/pull/${n}`;
  state.prs.push({ n, url, base: flag("base"), head: flag("head"), title: flag("title"), body: readFileSync(flag("body-file"), "utf8"), state: "open" });
  save();
  process.stdout.write(`${url}\n`);
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "edit") process.exit(0);

if (args[0] === "pr" && args[1] === "merge") {
  const pr = state.prs.find((p) => p.url === args[2]);
  if (!pr) process.exit(1);
  const work = mkdtempSync(path.join(tmpdir(), "fake-gh-"));
  const git = (...a) => spawnSync("git", ["-C", work, ...a], { encoding: "utf8" });
  spawnSync("git", ["clone", "-q", process.env.FAKE_ORIGIN, work]);
  git("checkout", "-q", pr.base);
  const who = ["-c", "user.email=gh@gh", "-c", "user.name=gh"];
  const m = args.includes("--squash") ? git(...who, "merge", "--squash", `origin/${pr.head}`) : git(...who, "merge", "--no-ff", "--no-edit", `origin/${pr.head}`);
  if (m.status !== 0) {
    process.stderr.write("Pull request is not mergeable: the merge commit cannot be cleanly created.\n");
    process.exit(1);
  }
  if (args.includes("--squash")) git(...who, "commit", "-qm", pr.title);
  const pushed = git("push", "-q", "origin", pr.base);
  rmSync(work, { recursive: true, force: true });
  if (pushed.status !== 0) process.exit(1);
  pr.state = "merged";
  save();
  process.exit(0);
}

process.stderr.write(`fake gh: unsupported ${args.join(" ")}\n`);
process.exit(1);
