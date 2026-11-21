#!/usr/bin/env node
// Committee spawn script — Paseo transport.
//
// The Arbiter calls this and never calls `paseo` itself. This file is the only place that knows
// which provider and model sits in C1 and C2; every answer it prints back is blinded.
//
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --round N [--seat c1]
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --round N --submissions
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --round N --liveness
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --archive [--round N] [--seat c1]
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --round N --stop-round [--seat c1]
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --disclose-seats
//
// Output is always one JSON object on stdout.

import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  appendFileSync,
  renameSync,
  unlinkSync,
  openSync,
  closeSync,
  statSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// One shared transport for committee, orchestration, and the loop. Imported by absolute path so a
// skill installed into several provider homes still uses exactly one copy. Everything in it was
// paid for in a live failure; see the file's own comments.
const LIB = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "lib", "paseo-transport.mjs");
const T = await import(pathToFileURL(LIB).href);
const {
  runPaseo, isPathShellSafe,
  readAgentState, inspectAgent, awaitCompletion, parseDuration, staggerSameProvider,
  SPAWN_STAGGER_MS, findAgentByLabels, assertFastMode, assertMaxRounds, sameProviderFamily,
  awaitMemoryHeadroom, reapAgent, assertReapPolicy,
} = T;

async function launchFastAgent(options, dependencies) {
  try {
    const fast = await import(pathToFileURL(path.join(path.dirname(LIB), "paseo-fast-launch.mjs")).href);
    return await fast.launchFastAgent(options, dependencies);
  } catch (error) {
    if (error && typeof error === "object" && !error.reason) error.reason = "fast_bridge_unavailable";
    throw error;
  }
}

const SEATS = ["c1", "c2"];
const STUB_MARKER = "<!-- committee-member evidence stub";
const DEFAULT_TIMEOUT = "45m";
// The same-seat handoff: a member's investigation record, carried forward whole to the same seat's
// next-round member. The runner never reads it for content. It hashes it into the seal, checks the
// item set against what the seat was handed, checks recurring items for this round's mark, scans
// it for a provider or model name, and answers with status words. The marker is a heading rather
// than a hidden comment because a human reads this file in the plugin.
const HANDOFF_MARKER = "# Handoff";
// Cumulative and never pruned, so it grows for up to ten rounds; sixty-four KiB is roughly sixteen
// thousand tokens, an order of magnitude under re-reading the sources it stands in for. Over the
// cap it is withheld from the successor and reported, which is the only enforcement available once
// the member that wrote it has ended its turn.
const HANDOFF_MAX_BYTES = 65536;
// ---------------------------------------------------------------- configuration

function committeeHome() {
  return process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");
}

function seatsConfigPath() {
  return process.env.COMMITTEE_SEATS || path.join(committeeHome(), "seats.json");
}

function readSeatsConfig() {
  const p = seatsConfigPath();
  if (!existsSync(p)) {
    fail("seats_config_missing", `No seat configuration at ${p}. Copy seats.example.json to it.`);
  }
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    fail("seats_config_unreadable", `${p}: ${e.message}`);
  }
  for (const seat of SEATS) {
    if (!cfg[seat] || typeof cfg[seat].provider !== "string" || !cfg[seat].provider.trim()) {
      fail("seats_config_invalid", `Seat ${seat} needs a provider in ${p}.`);
    }
  }
  for (const seat of SEATS) {
    const fast = assertFastMode(cfg[seat].fast, `${seat}.fast`);
    if (!fast.ok) fail("seats_config_invalid", `${p}: ${fast.reason}: ${fast.detail}`);
  }
  // The round cap is a top-level key beside the seats. The per-seat loops above never see it, and
  // an absent key is the default, so a seat file from before the cap existed still reads as today.
  const cap = assertMaxRounds(cfg.maxRounds, "maxRounds");
  if (!cap.ok) fail("seats_config_invalid", `${p}: ${cap.reason}: ${cap.detail}`);
  // The reaper policy is a top-level key beside the cap, and reads as the default when absent —
  // and that default is ON, because the state this machinery was in before the setting existed is
  // the state that filled 13.5 GB.
  //
  // Deliberately NOT validated with `fail` here, unlike `fast` and `maxRounds`.  `fail` is a
  // process.exit, this function runs on every `modeSpawn`, and the reap key is optional: a typo in
  // it would otherwise kill round 6 of a pinned, in-progress judgement — an outage caused by an
  // operations knob that was not even asked for.  `readReapPolicy` reads it live, refuses a
  // malformed value by falling back to the default, and NAMES itself in the spawn result, which is
  // the same trade the orchestration runner makes for the same reason: for a memory guard,
  // silently off is the failure mode that froze the machine, so a typo must be loud, not fatal.
  return cfg;
}

// Seat composition is pinned at first spawn and reused for later rounds. It lives beside the seat
// config, never inside the judgement directory: an Arbiter diagnosing a failed round reads the
// judgement directory, and a pin stored there leaks composition.
function pinPath(dir, judgement) {
  const repo = path.basename(path.dirname(path.resolve(dir))) || "unknown";
  return path.join(committeeHome(), "pins", repo, `judgement-${String(judgement).padStart(3, "0")}.json`);
}

function loadOrCreatePin(dir, judgement) {
  const p = pinPath(dir, judgement);
  if (existsSync(p)) {
    try {
      const pin = JSON.parse(readFileSync(p, "utf8"));
      pin.agents ||= {};
      pin.reservations ||= {};
      pin.seals ||= {};
      pin.handoffs ||= {};
      pin.reaped ||= {};
      pin.orphans ||= [];
      for (const seat of SEATS) {
        const fast = assertFastMode(pin.seats?.[seat]?.fast, `pin.seats.${seat}.fast`);
        if (!fast.ok) fail("pin_fast_invalid", `${p}: ${fast.reason}: ${fast.detail}`);
      }
      // Pins from before the cap existed carry no maxRounds and read as the default, exactly as
      // they read fast; a hand-corrupted value is refused by name, never coerced.
      const cap = assertMaxRounds(pin.maxRounds, "pin.maxRounds");
      if (!cap.ok) fail("pin_max_rounds_invalid", `${p}: ${cap.reason}: ${cap.detail}`);
      pin.maxRounds = cap.value;
      return pin;
    } catch (e) {
      if (e && (e.reason === "pin_fast_invalid" || e.reason === "pin_max_rounds_invalid")) throw e;
      fail("pin_unreadable", `${p}: ${e.message}`);
    }
  }
  const cfg = readSeatsConfig();
  // The cap is frozen here with the seats: raising maxRounds in the file applies to the next
  // judgement, and a verdict can state the cap in force as a fact rather than as a moving target.
  const pin = {
    version: 1,
    judgement: Number(judgement),
    maxRounds: assertMaxRounds(cfg.maxRounds, "maxRounds").value,
    seats: {},
    agents: {},
    reservations: {},
    seals: {},
    handoffs: {},
    reaped: {},
    orphans: [],
    disclosed: false,
  };
  for (const seat of SEATS) {
    const s = cfg[seat];
    pin.seats[seat] = {
      provider: String(s.provider).trim(),
      model: s.model ? String(s.model).trim() : null,
      thinking: s.thinking ? String(s.thinking).trim() : null,
      mode: s.mode ? String(s.mode).trim() : null,
      fast: s.fast === true,
    };
  }
  savePin(dir, judgement, pin);
  return pin;
}

function savePin(dir, judgement, pin) {
  const p = pinPath(dir, judgement);
  mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(pin, null, 2) + "\n");
    renameSync(tmp, p);
  } catch (e) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* preserve the original write or rename failure */
    }
    throw e;
  }
}

const PIN_LOCK_WAIT_MS = 120000;
const PIN_LOCK_STALE_MS = 300000;

async function withPinLock(dir, judgement, work) {
  const lock = `${pinPath(dir, judgement)}.lock`;
  const deadline = Date.now() + PIN_LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      mkdirSync(path.dirname(lock), { recursive: true });
      fd = openSync(lock, "wx");
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > PIN_LOCK_STALE_MS) unlinkSync(lock);
      } catch {
        /* the owner may have released it between stat and unlink */
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  try {
    return await work();
  } finally {
    try {
      closeSync(fd);
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        /* the stale-lock recovery may have removed it after a hard process failure */
      }
    }
  }
}

// ---------------------------------------------------------------- evidence state

function jidOf(judgement) {
  return `j${String(judgement).padStart(3, "0")}`;
}

function evidencePath(dir, round, seat) {
  return path.join(dir, `round-${round}`, seat, `evidence${round}-${seat}.md`);
}

// Beside the evidence, under the operator's name: `R1-C1-handoff.md`. The seat id is upper-cased
// in the filename and nowhere else.
function handoffPath(dir, round, seat) {
  return path.join(dir, `round-${round}`, seat, `R${round}-${seat.toUpperCase()}-handoff.md`);
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

// A seat counts as submitted only when the file is non-empty, is not the stub, and its `.done`
// sentinel exists. Anything weaker has, in a live run, been read as finished work that was not.
function submissionState(dir, round, seat) {
  const f = evidencePath(dir, round, seat);
  if (!existsSync(f)) return "missing";
  let body = "";
  try {
    body = readFileSync(f, "utf8");
  } catch {
    return "missing";
  }
  if (!body.trim()) return "missing";
  if (body.trimStart().startsWith(STUB_MARKER)) return "stub";
  if (!existsSync(`${f}.done`)) return "stub";
  return "submitted";
}

// ---------------------------------------------------------------- the same-seat handoff

// Items are `### [<id>] title` headings. Each carries a `- Status:` line (open, done, recurring)
// and recurring ones a `- Checks:` line listing the rounds that re-examined them. Only what the
// two mechanical rules need is read: the id set, which items are recurring, and whether each of
// those carries this round's mark. Everything else in the file is the successor's business.
function parseHandoff(text, round) {
  const lines = String(text).split(/\r?\n/);
  const firstLine = lines.find((line) => line.trim()) || "";
  const marker = firstLine.trimStart().startsWith(HANDOFF_MARKER);
  const items = [];
  let current = null;
  for (const line of lines) {
    const heading = /^###\s+\[([^\]\s]+)\]/.exec(line);
    if (heading) {
      current = { id: heading[1], status: "open", marks: "" };
      items.push(current);
      continue;
    }
    if (!current) continue;
    const status = /^\s*[-*]\s*Status:\s*([A-Za-z]+)(.*)$/i.exec(line);
    if (status) {
      current.status = status[1].toLowerCase();
      current.marks += ` ${status[2]}`;
      continue;
    }
    const checks = /^\s*[-*]\s*Checks:\s*(.*)$/i.exec(line);
    if (checks) current.marks += ` ${checks[1]}`;
  }
  const checkedThisRound = new RegExp(`\\bR${Number(round)}\\s*:?\\s*checked\\b`, "i");
  const unique = (list) => [...new Set(list)];
  return {
    marker,
    ids: unique(items.map((item) => item.id)),
    recurring: unique(items.filter((item) => item.status === "recurring").map((item) => item.id)),
    unchecked: unique(items.filter((item) => item.status === "recurring" && !checkedThisRound.test(item.marks)).map((item) => item.id)),
  };
}

// True when the handoff describes its author by a provider, model, or vendor. Fenced blocks,
// inline code spans, and any token carrying a path separator are stripped first: a judgement on
// an LLM-tooling repository cites `.claude\skills\...`, fixture names, and config lines honestly,
// and those are citations, not self-description. The pinned seat's own ids are then looked for as
// bare tokens. The answer is a boolean; the matched text is never returned, so nothing this
// function feeds into a result can carry what blinding withholds.
// `seats` is the pin's whole seats map (or, for callers that only hold one, a single seat record).
// Every configured provider and model id from EVERY seat is flagged — never only the caller's —
// and so is a fixed vocabulary of vendor and model-family words, whoever wrote them. The scan is
// deliberately the SAME for every seat: an earlier version flagged only the writing seat's own
// configured ids, and that made the per-seat flag itself a tell — one sentence naming a provider
// appeared in both handoffs, only the seat running that provider was flagged, and the Arbiter
// reads the flags. A flag must mean "mentioned a vendor word", never "named its own vendor", or it
// un-blinds the seat it reports on. The vocabulary lives inside the function because the test
// suite lifts this function by source into its own scope.
function inspectHandoffBlinding(text, seats) {
  const VENDOR_WORDS = [
    "anthropic", "openai", "google", "deepmind", "microsoft", "meta",
    "claude", "gpt", "codex", "gemini", "copilot", "llama", "mistral",
    "opus", "sonnet", "fable", "haiku", "mythos", "luna",
  ];
  const stripped = String(text).replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  const prose = stripped
    .split(/\r?\n/)
    .map((line) => line.split(/[ \t]+/).filter((token) => !/[\\/]/.test(token)).join(" "))
    .join("\n");
  const selfIdentification =
    /\b(as|i am|i'm|this is|being|from|by|built by|made by|trained by)\s+(claude|gpt(?:-?\d+(?:\.\d+)?)?|codex|gemini|copilot|luna|opus|sonnet|fable|haiku|anthropic|openai|google|an?\s+(?:anthropic|openai|google)\s+(?:model|assistant))\b/i;
  const metadataLine = /^\s*(?:[-*]\s*)?(provider|model|vendor)\s*[:=-]/im;
  const possessive = /\b(my|our)\s+(provider|vendor|model)\b|\bmy model (is|name)\b/i;
  if (selfIdentification.test(prose) || metadataLine.test(prose) || possessive.test(prose)) return true;
  // Vocabulary words are matched at plain word boundaries, so "Sonnet-class" and "Opus)" count;
  // configured ids keep the id-character boundary, so `claude-opus-5` is matched whole and a
  // hyphenated compound is not split into a false hit on a shorter id.
  for (const word of VENDOR_WORDS) {
    if (new RegExp(`(^|[^A-Za-z0-9])${word}(?=$|[^A-Za-z0-9])`, "i").test(prose)) return true;
  }
  const ids = new Set();
  const records = seats && typeof seats === "object"
    ? ("provider" in seats || "model" in seats) ? [seats] : Object.values(seats)
    : [];
  for (const record of records) {
    for (const id of [record && record.provider, record && record.model]) {
      if (typeof id === "string" && id.trim()) ids.add(id.trim().toLowerCase());
    }
  }
  for (const id of ids) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^A-Za-z0-9._-])${escaped}(?=$|[^A-Za-z0-9._-])`, "i").test(prose)) return true;
  }
  return false;
}

function inspectHandoffFile(dir, round, seat, seats) {
  const file = handoffPath(dir, round, seat);
  const absent = { status: "missing", sha: null, bytes: 0, ids: [], recurring: [], unchecked: [], namesProvider: false };
  if (!existsSync(file)) return absent;
  let body;
  try {
    body = readFileSync(file);
  } catch {
    return absent;
  }
  const text = body.toString("utf8");
  const parsed = parseHandoff(text, round);
  return {
    status: body.length > HANDOFF_MAX_BYTES ? "oversize" : parsed.marker ? "ok" : "malformed",
    sha: createHash("sha256").update(body).digest("hex"),
    bytes: body.length,
    ids: parsed.ids,
    recurring: parsed.recurring,
    unchecked: parsed.unchecked,
    namesProvider: inspectHandoffBlinding(text, seats),
  };
}

// The seal record for one submitted seat. It lives in the pin — beside the seat config, never in
// the judgement directory, where a runner-written file would be read as member progress by the
// idle watcher and would put machinery where the Arbiter reads. `baseline` is the id set the seat
// was handed at launch; the never-delete rule is checked against that, so a successor that was
// handed nothing (round 1, or a withheld predecessor) is not blamed for items it never saw.
function buildSeal(dir, round, seat, pin, sealedBy) {
  const evidence = sha256File(evidencePath(dir, round, seat));
  const handoff = inspectHandoffFile(dir, round, seat, pin.seats);
  const handed = pin.handoffs && pin.handoffs[seatKey(round, seat)];
  const baseline = handed && Array.isArray(handed.items) ? handed.items : null;
  const dropped = baseline ? baseline.filter((id) => !handoff.ids.includes(id)) : [];
  const violations = [];
  if (handoff.status !== "missing" && handoff.namesProvider) violations.push("names_provider");
  if (dropped.length) violations.push("items_dropped");
  if (handoff.unchecked.length) violations.push("recurring_unchecked");
  return {
    evidence,
    handoff: handoff.sha,
    handoffBytes: handoff.bytes,
    handoffStatus: handoff.status,
    items: handoff.ids,
    recurring: handoff.recurring,
    unchecked: handoff.unchecked,
    baseline,
    dropped,
    violations,
    sealedAt: Date.now(),
    sealedBy,
  };
}

// What the Arbiter is told about a sealed handoff: a status word, counts, and violation names.
// Item ids are member-written text and stay in the pin.
function handoffReport(seal) {
  if (!seal) return undefined;
  const report = { status: seal.handoffStatus, items: seal.items.length };
  if (seal.violations.length) report.violations = seal.violations;
  if (seal.dropped.length) report.dropped = seal.dropped.length;
  if (seal.unchecked.length) report.unchecked = seal.unchecked.length;
  return report;
}

// Seals a seat at the runner's first sight of its sentinel. A seal is never rewritten while the
// seat stays submitted; a second caller reads the one that exists.
async function sealSeat({ dir, judgement, round, seat, sealedBy }) {
  const key = seatKey(round, seat);
  return withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    if (latest.seals[key]) return { pin: latest, seal: latest.seals[key], fresh: false };
    if (submissionState(dir, round, seat) !== "submitted") return { pin: latest, seal: null, fresh: false };
    latest.seals[key] = buildSeal(dir, round, seat, latest, sealedBy);
    savePin(dir, judgement, latest);
    return { pin: latest, seal: latest.seals[key], fresh: true };
  });
}

// ---------------------------------------------------------------- the member reaper

// A Paseo agent that finishes its turn goes idle and keeps its runtime process. Two seats times ten
// rounds is twenty resident member runtimes for one judgement at a couple of hundred megabytes
// each, and a loop chain opens judgement after judgement. On the night this was written for the
// machine froze with 561 processes holding 13.5 GB while the daemon reported nothing working at all.
//
// A member is finished when its EVIDENCE is sealed — non-empty, past the stub, its `.done` sentinel
// present — which is `submissionState`, the same predicate that lets round N+1 open, and when its
// runtime no longer reports a running state. The handoff is deliberately NOT part of that test: a
// member may legitimately hand nothing forward, so waiting on a file that need never exist would
// mean never reaping. NOTHING downstream reads the agent: predecessorHandoff
// hashes FILES, the Arbiter reads FILES ("the evidence file is the report", and it never inspects a
// member agent), and a reopen opens a NEW judgement directory seeded with a file path. Once a seat
// is submitted its runtime is pure residency.
//
// It is also a correctness fix rather than only a memory one. modeSpawn refuses round N+1 with
// `previous_evidence_changed` if a sealed evidence file's hash moved, and a member left alive after
// its seal still has the permission mode and the path to move it. Killing the writer is what makes
// the seal mean something.

// Beside the pin, never inside the judgement directory, for the reason the pin itself gives: an
// Arbiter diagnosing a failed round reads the judgement directory, and a runtime transcript names
// its provider in tool namespaces, banners and voice. A transcript written there would defeat the
// blinding that the labels, the titles, inspectHandoffBlinding and modeDisclose all maintain.
function transcriptPath(dir, judgement, round, seat) {
  const repo = path.basename(path.dirname(path.resolve(dir))) || "unknown";
  return path.join(
    committeeHome(),
    "transcripts",
    repo,
    `judgement-${String(judgement).padStart(3, "0")}`,
    `R${round}-${String(seat).toUpperCase()}.txt`,
  );
}

// Read without readSeatsConfig, which exits the process when the seat file is missing: a later
// round must not start failing because the seat file moved after the pin was frozen. An unreadable
// file reads as the default, which reaps — the safe direction for memory. A PRESENT but malformed
// policy is still refused by name, at the same boundary as fast and maxRounds, because that is an
// explicit operator statement and must not be silently ignored.
//
// The policy is deliberately NOT frozen into the pin the way maxRounds and fast are. A round cap is
// a fact a verdict states; a reaper policy is an operations knob, and an operator who discovers
// memory pressure at round 6 must be able to turn it on for the judgement that is already running.
// A MALFORMED POLICY MUST NOT BE ABLE TO KILL A JUDGEMENT.  This function runs on every modeSpawn
// and on every blocked poll of the memory brake; `fail` is a process.exit, not a throw.  An earlier
// shape of this code called it, which meant a stray character in an OPTIONAL key could terminate a
// pinned round-6 spawn mid-judgement — the guard taking down the thing it was added to protect.
// So a bad value falls back to the default and names itself in `invalid`, and the caller reports
// that name; the operator hears about it without losing the run.
function readReapPolicy() {
  let cfg = null;
  try {
    cfg = JSON.parse(readFileSync(seatsConfigPath(), "utf8"));
  } catch {
    return { ...T.DEFAULT_REAP_POLICY };
  }
  const policy = assertReapPolicy(cfg && cfg.reap, "reap");
  if (!policy.ok) return { ...T.DEFAULT_REAP_POLICY, invalid: policy.reason };
  return policy.value;
}

// Export the timeline, end the runtime, and record what happened in the pin.
//
// THE TWO GATES ARE HERE, not at one caller, because every path that can delete a member goes
// through this function: the between-rounds sweep, the terminal sweep after disclosure, and the
// `--reap` mode a person can type by hand with no round and no disclosure behind it.  A gate that
// lives in one caller is a gate the other two do not have.
//
//   SUBMITTED.  The seat's evidence is non-empty, is not the stub, and its sentinel exists — the
//   identical predicate that lets the next round open.  This matters most exactly where it is
//   easiest to forget: disclosure accepts `jNNN-error.md` as terminal, and that file is what gets
//   written when a member timed out, produced nothing, or blocked on a permission prompt, which are
//   the three states in which a member is most likely to still be resident and executing.
//
//   NOT LIVE.  `isLiveAgentStatus` on a fresh inspection, with an unreadable status counting as
//   live, which is the rule every other decision in this runner already makes about a member.
//
// A member that fails either gate is SKIPPED with its pin entry untouched, so a later pass sees it
// again.  Leaving a runtime resident costs memory; deleting a working member costs a person's
// in-flight judgement with no way back.
//
// THE DELETE COMES FIRST; THE BOOKKEEPING FOLLOWS IT.  An earlier shape claimed the entry — removed
// it from `pin.agents`, wrote `pin.reaped[key] = {status:"claimed"}` and SAVED — before calling the
// delete, so a delete that failed left its error in `pin.reaped`, which nothing ever reads again:
// both sweeps and `modeArchive` iterate `pin.agents`, from which the id was already gone.  Every
// failed delete orphaned a runtime permanently.  The orchestration reaper had this right — it
// returns before marking, leaving the marker for the next pass — and this now matches it.
//
// The `attempting` note is the residue of the concern that ordering answers.  A deleted id left in
// `pin.agents` is read by guardSeat as an unreadable prior generation and would refuse that seat;
// the window for that is now the milliseconds between a successful delete and the pin write, and
// the note records that a delete was in flight for that key so the state is diagnosable rather than
// mysterious.  A failed delete keeps its id in `pin.agents`, which is the whole point.
async function reapSeat({ dir, judgement, round, seat, transcripts, liveness = inspectedAgentStatus }) {
  const key = seatKey(round, seat);
  // Read, do not claim.
  const found = await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    return { agentId: pinAgentId(latest.agents[key]) };
  });
  if (!found) return { status: "skipped", reason: "pin_lock_unavailable" };
  if (!found.agentId) return { status: "none" };

  if (submissionState(dir, round, seat) !== "submitted") {
    return { status: "skipped", reason: "not_submitted" };
  }
  let state;
  try {
    state = await liveness(found.agentId);
  } catch {
    state = { status: null, error: "unreadable" };
  }
  state = state || { status: null, error: "unreadable" };
  if (!state.status) return { status: "skipped", reason: "liveness_unreadable" };
  if (isLiveAgentStatus(state.status)) return { status: "skipped", reason: "alive" };

  await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    latest.reaped ||= {};
    latest.reaped[key] = { agentId: found.agentId, at: Date.now(), status: "attempting" };
    savePin(dir, judgement, latest);
  });

  const outcome = await reapAgent(found.agentId, {
    ...(transcripts ? { transcriptFile: transcriptPath(dir, judgement, round, seat) } : {}),
    timeoutMs: LAUNCH_TIMEOUT_MS,
  });
  const ended = outcome.status === "deleted" || outcome.status === "gone";
  const record = {
    agentId: found.agentId,
    at: Date.now(),
    status: outcome.status,
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    transcript: outcome.transcript ? outcome.transcript.status : "skipped",
  };
  await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    latest.reaped ||= {};
    latest.reaped[key] = record;
    // Only a CONFIRMED end retires the id. A failure leaves it exactly where the next pass looks.
    if (ended && pinAgentId(latest.agents[key]) === found.agentId) delete latest.agents[key];
    savePin(dir, judgement, latest);
  });
  // Blinded, like every other answer this runner gives: a round:seat key, a status word, and the
  // transcript's status word. No id, no path, no provider.
  return { status: outcome.status, transcript: record.transcript };
}

// A displaced dispatch is a leak with no owner. `--stop-round` archives a member without ending its
// runtime, the seat is relaunched, and recordAgent overwrites the pin entry — after which nothing
// in the system knows that id. Whoever displaces an id parks it here; the reaper drains the list.
//
// READ THE LIST, DO NOT EMPTY IT.  The first shape of this function set `pin.orphans = []` under
// the lock before any delete, so a delete that failed took its orphan off the only list anybody
// would ever consult — the same defect as claiming a seat before deleting it, and with the same
// consequence: a runtime resident until the machine reboots, referenced by nothing.  Entries are
// removed one at a time, and only after the delete they name has been confirmed.
//
// An orphan gets the liveness gate too.  `--stop-round` archives a member without ending its
// runtime, and archived is not the same as finished; if the id inspects as live, or cannot be
// inspected at all, it stays on the list.  It gets no submission gate, because its seat has been
// relaunched and the files under that key belong to its successor.
async function reapOrphans({ dir, judgement, transcripts, liveness = inspectedAgentStatus }) {
  const claimed = await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    return Array.isArray(latest.orphans) ? latest.orphans.slice() : [];
  });
  if (!claimed || claimed.length === 0) return 0;
  let ended = 0;
  const retire = new Set();
  for (let i = 0; i < claimed.length; i++) {
    const orphan = claimed[i];
    const agentId = pinAgentId(orphan && orphan.agentId);
    if (!agentId) {
      // Nothing to delete and nothing to wait for: an entry with no readable id would otherwise sit
      // on the list forever.
      retire.add(orphan);
      continue;
    }
    let state;
    try {
      state = await liveness(agentId);
    } catch {
      state = { status: null, error: "unreadable" };
    }
    state = state || { status: null, error: "unreadable" };
    if (!state.status || isLiveAgentStatus(state.status)) continue;
    const parts = String((orphan && orphan.key) || "").split(":");
    const file =
      transcripts && parts.length === 2
        ? `${transcriptPath(dir, judgement, parts[0], parts[1])}.orphan-${i}.txt`
        : null;
    const outcome = await reapAgent(agentId, {
      ...(file ? { transcriptFile: file } : {}),
      timeoutMs: LAUNCH_TIMEOUT_MS,
    }).catch(() => ({ status: "error" }));
    if (outcome.status === "deleted" || outcome.status === "gone") {
      ended++;
      retire.add(orphan);
    }
  }
  if (retire.size > 0) {
    await withPinLock(dir, judgement, async () => {
      const latest = loadOrCreatePin(dir, judgement);
      const gone = new Set([...retire].map((o) => pinAgentId(o && o.agentId)).filter(Boolean));
      const dropNoId = [...retire].some((o) => !pinAgentId(o && o.agentId));
      latest.orphans = (Array.isArray(latest.orphans) ? latest.orphans : []).filter((o) => {
        const id = pinAgentId(o && o.agentId);
        if (!id) return !dropNoId;
        return !gone.has(id);
      });
      savePin(dir, judgement, latest);
    });
  }
  return ended;
}

// Which completed rounds are old enough to reap, given the round now opening. `keepRounds` is the
// number of finished rounds whose members stay: 1 keeps the pair whose evidence the Arbiter is
// interpreting right now, which is the pair a person opens in the subagent panel; 0 keeps none.
function reapableRounds(round, keepRounds) {
  const highest = Number(round) - 1 - Math.max(0, Number(keepRounds) || 0);
  const rounds = [];
  for (let r = 1; r <= highest; r++) rounds.push(r);
  return rounds;
}

async function reapCompletedRounds({ dir, judgement, round, policy }) {
  const active = policy || readReapPolicy();
  if (!active || active.members !== "sealed") return undefined;
  const reaped = {};
  for (const r of reapableRounds(round, active.keepRounds)) {
    for (const seat of SEATS) {
      // Never reap a member whose files are not sealed on disk. This is the same predicate that
      // lets a round open, and it is checked from the filesystem rather than from pin.seals so that
      // a pin written before seals existed still reaps.
      if (submissionState(dir, r, seat) !== "submitted") continue;
      const outcome = await reapSeat({ dir, judgement, round: r, seat, transcripts: active.transcripts })
        .catch(() => ({ status: "error", reason: "reap_failed" }));
      if (outcome.status !== "none") reaped[seatKey(r, seat)] = outcome;
    }
  }
  const orphans = await reapOrphans({ dir, judgement, transcripts: active.transcripts }).catch(() => 0);
  if (orphans > 0) reaped.orphans = orphans;
  return Object.keys(reaped).length ? reaped : undefined;
}

// Everything still recorded, whatever round it belongs to. Used after disclosure — when the
// judgement is over, the last members are pure residency, and nothing will read one again — and by
// the `--reap` mode.
//
// It applies NO gate of its own, and it must not: every id it names goes through `reapSeat`, which
// refuses an unsubmitted seat and refuses a member whose runtime is live or unreadable.  That is
// what makes this safe to reach from a bare `--reap` with no round and no disclosure behind it, and
// safe to run after a disclosure that accepted `jNNN-error.md` — the case where a member is most
// likely to be mid-turn.  An earlier shape deleted every id in `pin.agents` unconditionally here,
// which is the one thing this whole mechanism must never do.
async function reapJudgement({ dir, judgement, round, seat, policy }) {
  const active = policy || readReapPolicy();
  if (active.members !== "sealed") return undefined;
  const pin = existsSync(pinPath(dir, judgement)) ? loadOrCreatePin(dir, judgement) : null;
  if (!pin) return undefined;
  const reaped = {};
  for (const key of Object.keys(pin.agents || {})) {
    const [r, s] = key.split(":");
    if (round && String(round) !== r) continue;
    if (seat && seat !== s) continue;
    const outcome = await reapSeat({ dir, judgement, round: r, seat: s, transcripts: active.transcripts })
      .catch(() => ({ status: "error", reason: "reap_failed" }));
    if (outcome.status !== "none") reaped[key] = outcome;
  }
  const orphans = await reapOrphans({ dir, judgement, transcripts: active.transcripts }).catch(() => 0);
  if (orphans > 0) reaped.orphans = orphans;
  return Object.keys(reaped).length ? reaped : undefined;
}

// Ends recorded member runtimes for this judgement. `paseo archive` — what `--archive` and
// `--stop-round` use — is a soft delete that leaves the process resident; this is the operation
// that returns the memory, and it is a hard delete, so the timeline is exported first.
async function modeReap({ dir, judgement, round, seat }) {
  const reaped = await reapJudgement({ dir, judgement, round, seat });
  return {
    result: "success",
    judgement: Number(judgement),
    ...(round ? { round: Number(round) } : {}),
    seats: reaped || {},
  };
}

// Decides whether the same seat's previous-round handoff is handed to the member about to launch.
// It goes only to the same seat: cross-seat transfer is the round document's job, verbatim and
// Arbiter-controlled, and a cross-seat handoff would collapse the independence the rounds exist to
// protect. The caller holds the pin lock and saves the pin; a late seal taken here is reported so
// the Arbiter learns the tamper window stood open until now.
function predecessorHandoff({ dir, round, seat, pin }) {
  const n = Number(round);
  if (!(n > 1)) return { handed: false };
  const prevRound = n - 1;
  const key = seatKey(prevRound, seat);
  if (submissionState(dir, prevRound, seat) !== "submitted") return { handed: false, report: { handoff: "no_predecessor" } };
  const report = {};
  pin.seals ||= {};
  pin.handoffs ||= {};
  let seal = pin.seals[key];
  if (!seal) {
    seal = buildSeal(dir, prevRound, seat, pin, "handoff");
    pin.seals[key] = seal;
    report.seal = "late";
  }
  try {
    report.evidence = sha256File(evidencePath(dir, prevRound, seat)) === seal.evidence ? "verified" : "tampered";
  } catch {
    report.evidence = "unreadable";
  }
  if (seal.violations && seal.violations.length) report.violations = seal.violations;
  const current = inspectHandoffFile(dir, prevRound, seat, pin.seats);
  let status;
  if (seal.handoffStatus === "missing" || current.status === "missing") status = "missing";
  else if (current.sha !== seal.handoff) status = "tampered";
  else status = seal.handoffStatus;
  report.handoff = status === "ok" ? "handed" : status;
  if (status !== "ok") return { handed: false, report };
  pin.handoffs[seatKey(round, seat)] = {
    from: `round-${prevRound}/${seat}/R${prevRound}-${seat.toUpperCase()}-handoff.md`,
    sha: current.sha,
    items: current.ids,
  };
  return { handed: true, report };
}

function memberSkillInstalled(provider) {
  const homes = {
    claude: [path.join(homedir(), ".claude", "skills", "committee-member", "SKILL.md")],
    codex: [path.join(homedir(), ".codex", "skills", "committee-member", "SKILL.md")],
    antigravity: [
      path.join(homedir(), ".gemini", "skills", "committee-member", "SKILL.md"),
      path.join(homedir(), ".agents", "skills", "committee-member", "SKILL.md"),
    ],
  };
  const list = homes[provider] || [path.join(homedir(), ".agents", "skills", "committee-member", "SKILL.md")];
  return list.some((p) => existsSync(p));
}

// ---------------------------------------------------------------- member dispatch

// Byte-identical for both seats apart from the seat id. The task names the installed skill and
// carries only the judgement directory, the round, and the seat: it never pastes the protocol, so
// the member can verify where its instructions came from.
// Kept to a single line as a style invariant: the prompt now travels in the bridge payload file,
// where a newline is harmless, but a one-line prompt stays greppable in logs and byte-comparable
// across seats. Nothing at launch time enforces this any more; the tests assert it as style.
//
// `handoff` is truthy only when the runner has verified the same seat's previous-round handoff and
// decided to hand it over. Round 1 has no predecessor, so its prompt is byte-identical to the
// pre-handoff runner whatever is passed; the obligation to WRITE a handoff comes from the installed
// member skill, never from here. The sentence never names the other seat: what the other seat wrote
// reaches a member only through the round document, verbatim, under the Arbiter's control.
function memberPrompt(dir, round, seat, handoff = null) {
  const base =
    `Use the committee-member skill and follow it exactly. ` +
    `Judgement directory: ${dir}. Round: ${round}. Your seat id: ${seat}. ` +
    `Read round-${round}/document-${round}.md in that directory and write your evidence to ` +
    `round-${round}/${seat}/evidence${round}-${seat}.md, then its .done sentinel. ` +
    `This is analysis only: do not edit the repository, its worktree, or any working file. ` +
    // Members run inside the daemon; a restart killed two runs before they could finish judging.
    `Never run "paseo daemon stop" or "paseo daemon restart", and never send a shutdown RPC: you are an agent inside that daemon, so stopping it kills you before it can start again and takes down every seat in this judgement. Every other paseo command is allowed. ` +
    `Do not read the committee skill; it is the Arbiter's guide, not yours. ` +
    // Members have a browser too, through the same Playwright MCP server every role has; the
    // sentence exists because a Codex member otherwise follows its bundled in-app Browser skill.
    `Your only browser is the Playwright MCP toolset (mcp__playwright__browser_*, headless Edge); the bundled in-app Browser skill and node_repl are unavailable here.`;
  if (!handoff || !(Number(round) > 1)) return base;
  const prev = Number(round) - 1;
  return (
    base +
    ` Your seat's previous-round handoff is at round-${prev}/${seat}/R${prev}-${seat.toUpperCase()}-handoff.md: read it before you start, re-verify anything from it before you rely on it or cite it, and do not redo the basics it already established. ` +
    `It was written by your own seat's previous member; the other seat never sees it and you never see theirs. ` +
    `Carry every item of it forward into this round's handoff — nothing is deleted — update statuses, add this round's check mark to every recurring item, and append your own items.`
  );
}

const LAUNCH_TIMEOUT_MS = 60000;
const RESERVATION_SLACK_MS = 15000;
const RESERVATION_TTL_MS =
  LAUNCH_TIMEOUT_MS + (Number.isFinite(SPAWN_STAGGER_MS) ? Math.max(0, SPAWN_STAGGER_MS) : 0) + RESERVATION_SLACK_MS;

function seatKey(round, seat) {
  return `${round}:${seat}`;
}

function seatLabels(dir, jid, round, seat) {
  const repo = path.basename(path.dirname(path.resolve(dir))) || "unknown";
  return [`repo=${repo}`, `judgement=${jid}`, `round=${round}`, `seat=${seat}`];
}

function agentIdOf(agent) {
  if (!agent || typeof agent !== "object") return null;
  for (const key of ["id", "Id", "agentId", "agentID"]) {
    if (typeof agent[key] === "string" && agent[key]) return agent[key];
  }
  return null;
}

function pinAgentId(entry) {
  if (typeof entry === "string" && entry) return entry;
  return agentIdOf(entry);
}

function agentStatusOf(agent) {
  if (!agent || typeof agent !== "object") return null;
  const status = agent.status ?? agent.Status;
  return typeof status === "string" && status.trim() ? status.trim().toLowerCase() : null;
}

// Only explicitly terminal states are replaceable. A new or malformed status must occupy the seat
// until someone can inspect it, because treating an unknown live state as dead launches a duplicate.
const REPLACEABLE_AGENT_STATUSES = new Set(["idle", "closed", "complete", "completed", "archived"]);

function isLiveAgentStatus(status) {
  return typeof status !== "string" || !REPLACEABLE_AGENT_STATUSES.has(status.trim().toLowerCase());
}

function livenessStatus(status) {
  const normalized = typeof status === "string" ? status.trim().toLowerCase() : status;
  if (normalized === "running") return "alive";
  if (normalized === "permission") return "stalled";
  return isLiveAgentStatus(normalized) ? "unknown" : "dead";
}

async function inspectedAgentStatus(agentId) {
  try {
    const state = readAgentState(await inspectAgent(agentId));
    return {
      status: typeof state.status === "string" && state.status.trim() ? state.status.trim().toLowerCase() : null,
      error: state.error,
    };
  } catch {
    return { status: null, error: "unreadable" };
  }
}

function reserveLaunch({ dir, judgement, round, seat, pin }) {
  const nonce = `${Date.now().toString(36)}-${process.pid}-${randomUUID()}`;
  const labels = [...seatLabels(dir, jidOf(judgement), round, seat), `nonce=${nonce}`];
  pin.reservations ||= {};
  pin.reservations[seatKey(round, seat)] = {
    nonce,
    labels,
    createdAt: Date.now(),
  };
  savePin(dir, judgement, pin);
  return { nonce, labels };
}

async function recordAgent({ dir, judgement, round, seat, pin, agentId }) {
  const key = seatKey(round, seat);
  const current = await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    // A relaunch after --stop-round archives the old member without ending its runtime, and this
    // assignment is the last moment anything in the system knows that id. Park it rather than drop
    // it: an unreferenced runtime is the committee's shape of the death spiral.
    const displaced = pinAgentId(latest.agents[key]);
    if (displaced && displaced !== agentId) {
      latest.orphans ||= [];
      latest.orphans.push({ agentId: displaced, key, at: Date.now() });
    }
    latest.agents[key] = agentId;
    const reservation = latest.reservations && latest.reservations[key];
    if (reservation && typeof reservation === "object") reservation.agentId = agentId;
    savePin(dir, judgement, latest);
    return latest;
  });
  if (!current) throw new Error("pin lock unavailable");
  pin.agents = current.agents;
  pin.reservations = current.reservations;
}

async function releaseReservation({ dir, judgement, round, seat, pin, nonce }) {
  const key = seatKey(round, seat);
  const current = await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    const reservation = latest.reservations && latest.reservations[key];
    if (reservation && typeof reservation === "object" && (!nonce || reservation.nonce === nonce)) {
      delete latest.reservations[key];
      savePin(dir, judgement, latest);
    }
    return latest;
  });
  if (!current) throw new Error("pin lock unavailable");
  pin.agents = current.agents;
  pin.reservations = current.reservations;
}

async function restampReservation({ dir, judgement, round, seat, pin, nonce }) {
  const key = seatKey(round, seat);
  const current = await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    const reservation = latest.reservations && latest.reservations[key];
    if (!reservation || typeof reservation !== "object" || reservation.nonce !== nonce) return null;
    reservation.createdAt = Date.now();
    savePin(dir, judgement, latest);
    return latest;
  });
  if (!current) throw new Error("launch reservation missing or pin lock unavailable");
  pin.agents = current.agents;
  pin.reservations = current.reservations;
}

async function guardSeat({ dir, judgement, round, seat, pin }) {
  const key = seatKey(round, seat);
  const priorId = pinAgentId(pin.agents[key]);
  let priorDecision = null;

  if (priorId) {
    const prior = await inspectedAgentStatus(priorId);
    if (!prior.status) {
      priorDecision = { status: "alreadyRunning", agentId: priorId, detail: "unreadable" };
    } else if (isLiveAgentStatus(prior.status)) {
      priorDecision = { status: "alreadyRunning", agentId: priorId, detail: prior.status };
    }
  }

  let sweep;
  try {
    sweep = await findAgentByLabels(seatLabels(dir, jidOf(judgement), round, seat));
  } catch {
    sweep = { status: "error" };
  }

  if (!sweep || sweep.status === "error") {
    return priorDecision || { status: "alreadyRunning", detail: "unreadable" };
  }
  if (sweep.status === "ambiguous") {
    if (!Array.isArray(sweep.agents) || sweep.agents.length === 0) {
      return { status: "alreadyRunning", detail: "ambiguous" };
    }
    const live = [];
    for (const candidate of sweep.agents) {
      const candidateId = agentIdOf(candidate);
      let candidateStatus = agentStatusOf(candidate);
      if (candidateId && !candidateStatus) candidateStatus = (await inspectedAgentStatus(candidateId)).status;
      if (!candidateStatus || isLiveAgentStatus(candidateStatus)) {
        live.push({ agentId: candidateId, detail: candidateStatus || "unreadable" });
      }
    }
    if (live.length > 1) return { status: "alreadyRunning", detail: "ambiguous" };
    if (live.length === 1) {
      return {
        status: "alreadyRunning",
        ...(live[0].agentId ? { agentId: live[0].agentId } : {}),
        detail: live[0].detail,
      };
    }
  }
  if (sweep.status !== "none" && sweep.status !== "found" && sweep.status !== "ambiguous") {
    return priorDecision || { status: "alreadyRunning", detail: "unreadable" };
  }
  if (sweep.status === "found") {
    const foundId = agentIdOf(sweep.agent);
    if (!foundId) return priorDecision || { status: "alreadyRunning", detail: "unreadable" };
    let foundStatus = agentStatusOf(sweep.agent);
    if (!foundStatus) foundStatus = (await inspectedAgentStatus(foundId)).status;
    if (!foundStatus) {
      return priorDecision || { status: "alreadyRunning", agentId: foundId, detail: "unreadable" };
    }
    if (isLiveAgentStatus(foundStatus)) {
      return { status: "alreadyRunning", agentId: foundId, detail: foundStatus };
    }
  }

  if (priorDecision) return priorDecision;

  // A reservation closes the small interval between the label sweep and the background launch. A
  // fresh reservation is presumed live; an old one gets a nonce-specific sweep before it is cleared.
  const reservation = pin.reservations && pin.reservations[key];
  if (reservation && typeof reservation === "object" && !priorDecision) {
    const createdAt = Number(reservation.createdAt);
    const fresh = !Number.isFinite(createdAt) || Date.now() - createdAt < RESERVATION_TTL_MS;
    if (fresh) return { status: "alreadyRunning", detail: "reserved" };

    let recovery;
    try {
      recovery = await findAgentByLabels([
        ...seatLabels(dir, jidOf(judgement), round, seat),
        `nonce=${reservation.nonce}`,
      ]);
    } catch {
      recovery = { status: "error" };
    }
    if (!recovery || recovery.status === "error") {
      return { status: "alreadyRunning", detail: "unreadable" };
    }
    if (recovery.status === "ambiguous") {
      if (!Array.isArray(recovery.agents) || recovery.agents.length === 0) {
        return { status: "alreadyRunning", detail: "ambiguous" };
      }
      const live = [];
      for (const candidate of recovery.agents) {
        const candidateId = agentIdOf(candidate);
        let candidateStatus = agentStatusOf(candidate);
        if (candidateId && !candidateStatus) candidateStatus = (await inspectedAgentStatus(candidateId)).status;
        if (!candidateStatus || isLiveAgentStatus(candidateStatus)) {
          live.push({ agentId: candidateId, detail: candidateStatus || "unreadable" });
        }
      }
      if (live.length > 1) return { status: "alreadyRunning", detail: "ambiguous" };
      if (live.length === 1) {
        return {
          status: "alreadyRunning",
          ...(live[0].agentId ? { agentId: live[0].agentId } : {}),
          detail: live[0].detail,
        };
      }
    }
    if (recovery.status === "found") {
      const recoveryId = agentIdOf(recovery.agent);
      if (!recoveryId) return { status: "alreadyRunning", detail: "unreadable" };
      let recoveryStatus = agentStatusOf(recovery.agent);
      if (!recoveryStatus) recoveryStatus = (await inspectedAgentStatus(recoveryId)).status;
      if (!recoveryStatus) return { status: "alreadyRunning", agentId: recoveryId, detail: "unreadable" };
      if (isLiveAgentStatus(recoveryStatus)) {
        return { status: "alreadyRunning", agentId: recoveryId, detail: recoveryStatus };
      }
    }
    delete pin.reservations[key];
    savePin(dir, judgement, pin);
  }

  return null;
}

function launchTimedOut(res) {
  return !!res && (res.timedOut === true || res.reason === "launch_timeout");
}

function archiveSucceeded(res) {
  if (!res || launchTimedOut(res)) return false;
  if ([res.reason, res.out, res.err].some((value) =>
    typeof value === "string" && /\bAGENT_ALREADY_ARCHIVED\b/i.test(value),
  )) return "alreadyArchived";
  if (res.code === 0) return "archived";
  return false;
}

async function spawnSeat({ dir, judgement, round, seat, pin, workspace, timeout, nonce, labels, handoff }) {
  const cfg = pin.seats[seat];
  if (!memberSkillInstalled(cfg.provider)) {
    try {
      await releaseReservation({ dir, judgement, round, seat, pin, nonce });
    } catch {
      // The reservation expires on its own; preserve the named pre-CLI failure.
    }
    return { seat, status: "member_skill_missing" };
  }
  if (cfg.fast === true && (!cfg.provider || !cfg.model)) {
    try {
      await releaseReservation({ dir, judgement, round, seat, pin, nonce });
    } catch {
      // The reservation expires on its own; preserve the named pre-CLI failure.
    }
    return {
      seat,
      status: "fast_mode_capability_unanswerable",
    };
  }
  const jid = `j${String(judgement).padStart(3, "0")}`;
  const launchLabels = labels || [...seatLabels(dir, jid, round, seat), `nonce=${nonce}`];

  // Both seats may share a provider, and two of its processes booting together corrupt the state
  // database they share. The committee staggered this by hand before the runner did it.
  await staggerSameProvider(cfg.provider);
  // The memory brake stands here for the same reason the stagger does, and before the deadline for
  // the same reason: waiting for room must not bill against the member's working time.
  //
  // WHAT THE WAIT CAN RECLAIM, EXACTLY. The reaper ran once at the top of modeSpawn before any seat
  // reached this point, and `onBlocked` runs it again before every sleep. That re-run earns its
  // place only because `reapCompletedRounds` re-reads `submissionState` from disk and re-inspects
  // each member's status on every pass: a member of an earlier round that was still finishing on
  // the first poll, and sealed its evidence by the fourth, is deleted on the fourth and its memory
  // is genuinely returned inside this wait. It reclaims NOTHING ELSE — not another judgement's
  // members, not the orchestration runner's roles, not an agent this judgement never launched. On
  // the state the incident produced, every poll frees zero, the wait is a bounded sleep, and this
  // returns a named refusal that nothing retries. That is deliberate: on a responsive machine a
  // named `memory_low` beats a stalled judgement, and beats launching a member into 0.8 GB free.
  const headroom = await awaitMemoryHeadroom({
    provider: cfg.provider,
    onBlocked: () => reapCompletedRounds({ dir, judgement, round }),
  });
  if (!headroom.ok) {
    try {
      await releaseReservation({ dir, judgement, round, seat, pin, nonce });
    } catch {
      // The reservation expires on its own; preserve the named pre-launch refusal.
    }
    return { seat, status: headroom.reason, detail: String(headroom.detail || "").slice(0, 400) };
  }
  // The role deadline starts after the courtesy stagger, so waiting for another seat does not bill
  // against the member's working time.
  const deadlineMs = Date.now() + parseDuration(timeout);
  await restampReservation({ dir, judgement, round, seat, pin, nonce });
  // Every seat launches through the payload-file bridge: the prompt never crosses a shell or a
  // command line, and `fast` rides the payload as a feature flag rather than choosing a path. A
  // bridge failure is a named failure — there is deliberately NO fallback to the CLI, because a
  // silent fallback would reintroduce every command-line constraint unpredictably.
  let launched = null;
  let bridgeError = null;
  try {
    launched = await launchFastAgent(
      {
        fast: cfg.fast === true,
        provider: cfg.provider,
        ...(cfg.model ? { model: cfg.model } : {}),
        cwd: dir,
        initialPrompt: memberPrompt(dir, round, seat, handoff),
        title: `Committee ${jid.toUpperCase()} R${round} ${seat.toUpperCase()}`,
        labels: launchLabels,
        ...(cfg.thinking ? { thinking: cfg.thinking } : {}),
        ...(cfg.mode ? { mode: cfg.mode } : {}),
        ...(workspace ? { workspace } : {}),
      },
      { timeoutMs: LAUNCH_TIMEOUT_MS },
    );
  } catch (error) {
    bridgeError = error;
  }
  let agentId = launched && typeof launched.agentId === "string" ? launched.agentId : null;
  if (bridgeError?.reason === "fast_bridge_timeout") {
    let recovery;
    try {
      recovery = await findAgentByLabels(launchLabels);
    } catch {
      recovery = { status: "error" };
    }
    const recoveredId = recovery && recovery.status === "found" ? agentIdOf(recovery.agent) : null;
    if (!agentId) agentId = recoveredId;
    if (agentId) await recordAgent({ dir, judgement, round, seat, pin, agentId });
    return {
      seat,
      status: bridgeError.reason,
      ...(agentId ? { agentId } : {}),
    };
  }
  if (agentId) {
    // Record the id before any evidence wait. A second invocation must see the member as soon as the
    // background launcher has made it exist, even if this invocation later dies waiting for output.
    await recordAgent({ dir, judgement, round, seat, pin, agentId });
  }
  if (bridgeError && !agentId) {
    try {
      await releaseReservation({ dir, judgement, round, seat, pin, nonce });
    } catch {
      // The reservation expires on its own; preserve the named bridge failure.
    }
    return {
      seat,
      status: bridgeError.reason || "fast_bridge_failed",
      detail: String(bridgeError.message || bridgeError).slice(0, 400),
    };
  }
  if (submissionState(dir, round, seat) === "submitted") return { seat, status: "submitted", agentId };

  // The bridge returns the moment the daemon has created the agent. Members use non-interactive
  // modes; the shared completion wait gives a persistent permission request a short grace period
  // and then reports the named `blocked_on_permission` failure.
  if (!agentId) return { seat, status: "no_evidence", agentId };
  const status = await awaitSeatCompletion({ dir, round, seat, agentId, deadlineMs });
  return { seat, status, agentId };
}

// Thin wrapper over the shared `awaitCompletion`, which speaks in files: it returns "complete" /
// "stub_only" / "no_output" / "timeout" / "blocked_on_permission" and this maps those onto the
// seat vocabulary the Arbiter guide uses.
async function awaitSeatCompletion({ dir, round, seat, agentId, deadlineMs }) {
  const state = await awaitCompletion({
    file: evidencePath(dir, round, seat),
    stubMarker: STUB_MARKER,
    agentId,
    deadlineMs,
    // A member can be idle while a command it launched is still running; progress is measured
    // across the whole judgement directory rather than only its own seat folder.
    progressDir: dir,
  });
  if (state === "complete") return "submitted";
  if (state === "no_output") return "no_evidence";
  if (state === "blocked_on_permission") return "blocked_on_permission";
  return state; // stub_only | timeout
}

// ---------------------------------------------------------------- modes

// Everything that happens under the pin lock before a seat launches: the duplicate guard, the seat
// directory, the clearing of a dead generation's residue, the handoff decision, and the
// reservation. A seat reaching this point is by definition not submitted, so a seal or handoff
// record for it, and an unsealed handoff file in its folder, all belong to a generation that died
// before its sentinel — a member stopped by --stop-round after writing its handoff would otherwise
// have that file sealed as the next generation's.
async function prepareLaunch({ dir, judgement, round, seat, pin }) {
  const guard = await guardSeat({ dir, judgement, round, seat, pin });
  if (guard) return { guard };
  mkdirSync(path.join(dir, `round-${round}`, seat), { recursive: true });
  const key = seatKey(round, seat);
  pin.seals ||= {};
  pin.handoffs ||= {};
  delete pin.seals[key];
  delete pin.handoffs[key];
  const stale = handoffPath(dir, round, seat);
  try {
    if (existsSync(stale)) unlinkSync(stale);
  } catch {
    // An unreadable leftover is sealed with whatever the new member writes over it; the seal
    // records the bytes that were there, which is the truth either way.
  }
  const predecessor = predecessorHandoff({ dir, round, seat, pin });
  const launch = reserveLaunch({ dir, judgement, round, seat, pin });
  return {
    launch: { ...launch, handoff: predecessor.handed },
    ...(predecessor.report ? { predecessor: predecessor.report } : {}),
  };
}

async function modeSpawn(opts) {
  const { dir, judgement, round } = opts;
  const n = Number(round);

  // The gates, in order, all before any directory, reservation, launch — or pin. The cap is the
  // rule this runner exists to enforce: until it did, `--round 99` created round-99/c1 and reached
  // the bridge, and the guide's claim that code enforced the cap was prose. The cap is resolved
  // without creating the pin, because a refused call must leave no trace: the first version pinned
  // on entry, so an Arbiter's mistaken `--round 9` on a fresh judgement froze the cap in force at
  // the moment of refusal, and an operator raising maxRounds afterwards found the old cap kept.
  const pinned = existsSync(pinPath(dir, judgement)) ? loadOrCreatePin(dir, judgement) : null;
  const capInForce = pinned ? pinned.maxRounds : assertMaxRounds(readSeatsConfig().maxRounds, "maxRounds").value;
  if (n > capInForce) {
    fail(
      "round_above_cap",
      `Round ${round} exceeds this judgement's cap of ${capInForce} rounds (maxRounds in the seat config, frozen when round 1 launches). No further round can be opened: write the terminal file.`,
    );
  }
  if (n > 1) {
    // A partial is never a round. Round N is built on both seats' sealed evidence from round N-1,
    // whichever seat this call is restarting.
    const incomplete = SEATS.filter((seat) => submissionState(dir, n - 1, seat) !== "submitted");
    if (incomplete.length) {
      fail(
        "previous_round_incomplete",
        `Round ${round} cannot open: round ${n - 1} has no sealed evidence for ${incomplete.join(", ")}. A partial is not a round; restart that seat or close the judgement.`,
      );
    }
    // Sealed evidence that changed is "evidence changed", a procedural failure by the guide's own
    // rule. Refusing here is cheaper than launching a member onto it and stopping the round after.
    for (const seat of SEATS) {
      const seal = pinned ? pinned.seals[seatKey(n - 1, seat)] : undefined;
      if (seal && sha256File(evidencePath(dir, n - 1, seat)) !== seal.evidence) {
        fail(
          "previous_evidence_changed",
          `round-${n - 1}/${seat} evidence no longer matches the hash sealed when it was submitted. Evidence changed is a procedural failure: write the error file.`,
        );
      }
    }
  }
  const document = path.join(dir, `round-${round}`, `document-${round}.md`);
  if (!existsSync(document) || !readFileSync(document, "utf8").trim()) {
    fail("round_document_missing", `${document} is absent or empty. Write the round document before dispatching members.`);
  }
  // Every gate passed: only now does a fresh judgement get its pin, freezing seats and cap.
  let pin = pinned ?? loadOrCreatePin(dir, judgement);
  // Free the previous generations' runtimes BEFORE this round allocates its own. The ordering is
  // the whole point: a reap after the launch returns memory nothing was waiting for, and the launch
  // is the moment of peak pressure.
  // Read once here so a malformed optional `reap` key is reported in this result rather than
  // silently swallowed — the loud-but-not-fatal half of the trade readReapPolicy makes.
  const reapPolicy = readReapPolicy();
  const reaped = await reapCompletedRounds({ dir, judgement, round: n, policy: reapPolicy });

  const wanted = opts.seat ? [opts.seat] : SEATS;
  const seats = {};
  const predecessors = {};
  const toLaunch = [];
  for (const seat of wanted) {
    if (submissionState(dir, round, seat) === "submitted") {
      // A sealed seat is finished, whatever any launcher said. Relaunching it once destroyed
      // evidence that had already landed.
      const sealed = await sealSeat({ dir, judgement, round, seat, sealedBy: "spawn" }).catch(() => null);
      seats[seat] = { status: "alreadySubmitted", ...(sealed && sealed.seal ? { handoff: handoffReport(sealed.seal) } : {}) };
      continue;
    }
    // A seat that is still working is not a free seat. The sealed check above only catches a member
    // that already finished; one mid-round has written nothing but the stub, so it passed that test
    // and a second member launched onto the same evidence path. Observed live: new material arrived,
    // the Arbiter rewrote D1 and dispatched again, and four members ran in one round — two of them
    // reading a D1 that no longer existed, all four writing two files.
    let prepared;
    try {
      prepared = await withPinLock(dir, judgement, async () => {
        const currentPin = loadOrCreatePin(dir, judgement);
        return { pin: currentPin, ...(await prepareLaunch({ dir, judgement, round, seat, pin: currentPin })) };
      });
    } catch {
      prepared = { pin, guard: { status: "alreadyRunning", detail: "unreadable" } };
    }
    if (!prepared) {
      seats[seat] = { status: "alreadyRunning", detail: "unreadable" };
      continue;
    }
    pin = prepared.pin;
    if (prepared.guard) {
      seats[seat] = prepared.guard;
      continue;
    }
    if (prepared.predecessor) predecessors[seat] = prepared.predecessor;
    toLaunch.push({ seat, ...prepared.launch });
  }

  const results = await Promise.all(
    toLaunch.map(({ seat, ...launch }) =>
      spawnSeat({ ...opts, seat, pin, ...launch }).catch((e) => ({
        seat,
        status: "spawn_failed",
        detail: String(e.message),
      })),
    ),
  );
  for (const r of results) {
    const { seat, ...rest } = r;
    seats[seat] = rest;
    if (predecessors[seat]) seats[seat].predecessor = predecessors[seat];
    if (rest.status === "submitted") {
      // The runner's first sight of the sentinel: hash the evidence and the handoff into the pin
      // now, so the next round can tell whether either changed in between.
      const sealed = await sealSeat({ dir, judgement, round, seat, sealedBy: "await" }).catch(() => null);
      if (sealed && sealed.seal) seats[seat].handoff = handoffReport(sealed.seal);
    }
  }
  await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    savePin(dir, judgement, latest);
  });

  const submitted = Object.values(seats).filter((s) => s.status === "submitted" || s.status === "alreadySubmitted");
  const result = submitted.length === wanted.length ? "success" : submitted.length > 0 ? "partial" : "failure";
  return {
    result,
    judgement: Number(judgement),
    round: Number(round),
    maxRounds: pin.maxRounds,
    seats,
    ...(reaped ? { reaped } : {}),
    ...(reapPolicy.invalid ? { reapConfig: reapPolicy.invalid } : {}),
  };
}

// A pure read of the round's seat states, plus the seal of any submitted seat the runner has not
// sealed yet. The seal needs the pin, and the pin must not be created here: creating one reads the
// seat config, and a diagnostic answer must never do that on a judgement that has not spawned.
async function modeSubmissions({ dir, round, judgement }) {
  const pin = existsSync(pinPath(dir, judgement)) ? loadOrCreatePin(dir, judgement) : null;
  const seats = {};
  for (const seat of SEATS) {
    const status = submissionState(dir, round, seat);
    seats[seat] = { status };
    if (status === "submitted" && pin) {
      const sealed = await sealSeat({ dir, judgement, round, seat, sealedBy: "submissions" }).catch(() => null);
      if (sealed && sealed.seal) seats[seat].handoff = handoffReport(sealed.seal);
    }
  }
  return {
    result: "success",
    judgement: Number(judgement),
    round: Number(round),
    ...(pin ? { maxRounds: pin.maxRounds } : {}),
    seats,
  };
}

// Liveness is only needed when a spawn call itself died; a normal round blocks until its members
// finish. Answers collapse to alive / dead / stalled / unknown so no provider reaches the Arbiter.
async function modeLiveness({ dir, judgement, round }) {
  const pin = loadOrCreatePin(dir, judgement);
  const seats = {};
  for (const seat of SEATS) {
    if (submissionState(dir, round, seat) === "submitted") {
      const sealed = await sealSeat({ dir, judgement, round, seat, sealedBy: "liveness" }).catch(() => null);
      seats[seat] = { status: "submitted", ...(sealed && sealed.seal ? { handoff: handoffReport(sealed.seal) } : {}) };
      continue;
    }
    const agentId = pinAgentId(pin.agents[seatKey(round, seat)]);
    if (!agentId) {
      seats[seat] = { status: "dead" };
      continue;
    }
    // `readAgentState` separates "the agent says nothing useful" from "the agent could not be read
    // at all" — a missing agent answers with a valid `{"error":...}` object, which a bare Status
    // lookup cannot tell apart from a busy one. `inspectAgent` is what makes that object reachable:
    // a failing inspect prints it to stderr, not stdout.
    const state = readAgentState(await inspectAgent(agentId));
    const status = state.status;
    if (!status) seats[seat] = { status: "unknown", reason: state.error };
    else seats[seat] = { status: livenessStatus(status) };
  }
  return { result: "success", judgement: Number(judgement), round: Number(round), maxRounds: pin.maxRounds, seats };
}

async function modeArchive({ dir, judgement, round, seat }) {
  const pin = loadOrCreatePin(dir, judgement);
  const seats = {};
  let failed = false;
  for (const key of Object.keys(pin.agents)) {
    const [r, s] = key.split(":");
    if (round && String(round) !== r) continue;
    if (seat && seat !== s) continue;
    const agentId = pinAgentId(pin.agents[key]);
    if (!agentId) {
      seats[key] = { status: "failure" };
      failed = true;
      continue;
    }
    try {
      const res = await runPaseo(["archive", agentId, "--force", "--json"], { timeoutMs: LAUNCH_TIMEOUT_MS });
      const archiveStatus = archiveSucceeded(res);
      seats[key] = { status: archiveStatus || "failure" };
      if (!archiveStatus) failed = true;
    } catch {
      seats[key] = { status: "failure" };
      failed = true;
    }
  }
  return { result: failed ? "failure" : "success", judgement: Number(judgement), seats };
}

// `archive --force` is Paseo's force-stop operation: it interrupts a running agent and then removes
// it from the active list. This mode finds the round by labels first, so it also catches an agent a
// timed-out launcher never managed to put into the pin.
async function modeStopRound({ dir, judgement, round, seat }) {
  const wanted = seat ? [seat] : SEATS;
  const seats = {};
  let failed = false;
  const pin = existsSync(pinPath(dir, judgement)) ? loadOrCreatePin(dir, judgement) : { agents: {} };

  for (const currentSeat of wanted) {
    let sweep;
    try {
      sweep = await findAgentByLabels(seatLabels(dir, jidOf(judgement), round, currentSeat));
    } catch {
      sweep = { status: "error" };
    }

    let sweepUnreadable = !sweep || sweep.status === "error";
    const labelCandidates = [];
    if (sweep && sweep.status === "found") {
      if (sweep.agent) labelCandidates.push(sweep.agent);
      else sweepUnreadable = true;
    } else if (sweep && sweep.status === "ambiguous") {
      if (Array.isArray(sweep.agents) && sweep.agents.length > 0) labelCandidates.push(...sweep.agents);
      else sweepUnreadable = true;
    } else if (sweep && sweep.status !== "none") {
      sweepUnreadable = true;
    }

    const candidateIds = new Set();
    for (const candidate of labelCandidates) {
      const agentId = agentIdOf(candidate);
      if (agentId) candidateIds.add(agentId);
      else sweepUnreadable = true;
    }
    const pinnedEntry = pin.agents && pin.agents[seatKey(round, currentSeat)];
    const pinnedAgentId = pinAgentId(pinnedEntry);
    if (pinnedEntry && !pinnedAgentId) sweepUnreadable = true;
    if (pinnedAgentId) candidateIds.add(pinnedAgentId);

    if (candidateIds.size === 0) {
      if (sweep && sweep.status === "none" && !sweepUnreadable) {
        seats[currentSeat] = { status: "none" };
      } else {
        seats[currentSeat] = { status: "failure", detail: "unreadable" };
        failed = true;
      }
      continue;
    }

    const stopped = [];
    const alreadyArchived = [];
    const notStopped = [];
    for (const agentId of candidateIds) {
      try {
        const res = await runPaseo(["archive", agentId, "--force", "--json"], { timeoutMs: LAUNCH_TIMEOUT_MS });
        const archiveStatus = archiveSucceeded(res);
        if (archiveStatus === "archived") stopped.push(agentId);
        else if (archiveStatus === "alreadyArchived") alreadyArchived.push(agentId);
        else notStopped.push(agentId);
      } catch {
        notStopped.push(agentId);
      }
    }

    if (notStopped.length > 0 || sweepUnreadable) {
      failed = true;
      seats[currentSeat] = {
        status: "failure",
        ...(sweepUnreadable ? { detail: "unreadable" } : {}),
        ...(stopped.length === 1 ? { stoppedAgentId: stopped[0] } : stopped.length > 1 ? { stoppedAgentIds: stopped } : {}),
        ...(alreadyArchived.length === 1
          ? { alreadyArchivedAgentId: alreadyArchived[0] }
          : alreadyArchived.length > 1
            ? { alreadyArchivedAgentIds: alreadyArchived }
            : {}),
        failedAgentIds: notStopped.filter(Boolean),
      };
    } else if (stopped.length === 0 && alreadyArchived.length === 1) {
      seats[currentSeat] = { status: "alreadyArchived", agentId: alreadyArchived[0] };
    } else if (stopped.length === 0 && alreadyArchived.length > 1) {
      seats[currentSeat] = { status: "alreadyArchived", agentIds: alreadyArchived };
    } else if (stopped.length === 1 && alreadyArchived.length === 0) {
      seats[currentSeat] = { status: "stopped", agentId: stopped[0] };
    } else if (alreadyArchived.length === 0) {
      seats[currentSeat] = { status: "stopped", agentIds: stopped };
    } else {
      seats[currentSeat] = {
        status: "stopped",
        ...(stopped.length === 1 ? { agentId: stopped[0] } : { agentIds: stopped }),
        ...(alreadyArchived.length === 1
          ? { alreadyArchivedAgentId: alreadyArchived[0] }
          : { alreadyArchivedAgentIds: alreadyArchived }),
      };
    }
  }

  return {
    result: failed ? "failure" : "success",
    judgement: Number(judgement),
    round: Number(round),
    ...(pin.maxRounds !== undefined ? { maxRounds: pin.maxRounds } : {}),
    seats,
  };
}

// Disclosure runs last, after the terminal outcome file exists. Until then the Arbiter must stay
// blind, so nothing else in this script ever prints a provider or model.
function modeDisclose({ dir, judgement }) {
  const pin = loadOrCreatePin(dir, judgement);
  if (pin.disclosed) return { result: "failure", reason: "already_disclosed" };

  const jid = `j${String(judgement).padStart(3, "0")}`;
  const terminals = [`${jid}-verdict.md`, `${jid}-verdict-handoff.md`, `${jid}-error.md`];
  const present = terminals.filter((f) => existsSync(path.join(dir, f)));
  if (present.length === 0) return { result: "failure", reason: "no_terminal_file" };
  if (present.length > 1) return { result: "failure", reason: "multiple_terminal_files", files: present };

  const lines = ["", "## Seat disclosure", ""];
  for (const seat of SEATS) {
    const s = pin.seats[seat];
    const bits = [s.provider];
    if (s.model) bits.push(s.model);
    if (s.thinking) bits.push(`effort ${s.thinking}`);
    bits.push(`fast ${s.fast === true ? "on" : "off"}`);
    lines.push(`- ${seat.toUpperCase()}: ${bits.join(" / ")}`);
  }
  // Family, not id: two seats on `codex` and `codex-sub` are the same model twice.
  const shared = sameProviderFamily(pin.seats.c1.provider, pin.seats.c2.provider);
  lines.push("", `Shared provider: ${shared ? "yes — decorrelation reduced" : "no"}`, "");
  appendFileSync(path.join(dir, present[0]), lines.join("\n"));

  pin.disclosed = true;
  savePin(dir, judgement, pin);
  return { result: "success", file: present[0] };
}

// ---------------------------------------------------------------- entry

function fail(reason, message) {
  process.stdout.write(JSON.stringify({ result: "failure", reason, message }, null, 2) + "\n");
  process.exit(1);
}

function parseArgs(argv) {
  const o = { timeout: DEFAULT_TIMEOUT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => argv[++i];
    if (a === "--dir") o.dir = take();
    else if (a === "--judgement") o.judgement = take();
    else if (a === "--round") o.round = take();
    else if (a === "--seat") o.seat = take();
    else if (a === "--workspace") o.workspace = take();
    else if (a === "--timeout") o.timeout = take();
    else if (a === "--submissions") o.mode = "submissions";
    else if (a === "--liveness") o.mode = "liveness";
    else if (a === "--archive") o.mode = "archive";
    else if (a === "--stop-round") o.mode = "stop-round";
    else if (a === "--reap") o.mode = "reap";
    else if (a === "--disclose-seats") o.mode = "disclose";
    else fail("bad_argument", `Unknown argument: ${a}`);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.dir) fail("bad_argument", "--dir <judgement-directory> is required.");
  if (!o.judgement) fail("bad_argument", "--judgement N is required.");
  o.dir = path.resolve(o.dir);
  if (!existsSync(o.dir)) fail("judgement_dir_missing", o.dir);
  // The judgement directory travels both inside the member prompt and as --cwd, so an unsafe one
  // fails here with a named reason rather than as a per-seat spawn refusal later.
  if (!isPathShellSafe(o.dir)) {
    fail("judgement_dir_unsafe", `${o.dir} contains a character the command line cannot carry safely.`);
  }
  if (o.seat && !SEATS.includes(o.seat)) fail("bad_argument", `--seat must be one of ${SEATS.join(", ")}`);

  const mode = o.mode || "spawn";
  if ((mode === "spawn" || mode === "submissions" || mode === "liveness" || mode === "stop-round") && !o.round) {
    fail("bad_argument", "--round N is required for this mode.");
  }
  // The round stays a string for paths and labels; its shape is checked once here so that no mode
  // ever compares "abc" or "-1" against the cap or builds a directory from it.
  if (o.round !== undefined && !/^[1-9]\d*$/.test(String(o.round))) {
    fail("bad_argument", `--round must be a positive integer; got ${o.round}`);
  }

  let out;
  if (mode === "spawn") out = await modeSpawn(o);
  else if (mode === "submissions") out = await modeSubmissions(o);
  else if (mode === "liveness") out = await modeLiveness(o);
  else if (mode === "archive") out = await modeArchive(o);
  else if (mode === "stop-round") out = await modeStopRound(o);
  else if (mode === "reap") out = await modeReap(o);
  else {
    out = modeDisclose(o);
    // PRINT BEFORE REAPING.  Disclosure is once-only: it flips `pin.disclosed`, and a re-run answers
    // `already_disclosed` and exits 1 even though the verdict file on disk is perfectly correct. So
    // the seat mapping this mode exists to produce — the only moment the blinding is lifted — has
    // exactly one chance to reach the operator, and it must not be held behind a reap loop that
    // spends a `paseo logs` and a `paseo delete` per member. An earlier shape printed afterwards,
    // and a Ctrl-C or a timeout anywhere in that loop destroyed the output permanently.
    //
    // The reap's own summary goes to stderr rather than joining the object: stdout carries exactly
    // one JSON document, which is what every reader of this runner parses.
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    // The last members die with the blinding. Disclosure runs exactly once, after the terminal file
    // exists, and after it nothing in the judgement reads a member again — so this is the one place
    // that can end a final round's runtimes without guessing whether another round is coming.
    // Every id still goes through reapSeat's submitted-and-not-live gates: a disclosure that
    // accepted `jNNN-error.md` is exactly where a member may still be executing.
    // modeDisclose itself stays synchronous and untouched: the tests lift and call it directly.
    if (out.result === "success") {
      const reaped = await reapJudgement(o).catch(() => undefined);
      if (reaped) process.stderr.write(`reaped ${JSON.stringify(reaped)}\n`);
    }
    process.exit(out.result === "failure" ? 1 : 0);
  }

  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  process.exit(out.result === "failure" ? 1 : 0);
}

main().catch((e) => fail("internal_error", String(e && e.stack ? e.stack : e)));
