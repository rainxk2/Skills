#!/usr/bin/env node
// Run the review rounds of one attempt and validate their sealed evidence in code.
//
// A round is one reviewer session. The reviewer runs every check; when one fails it fixes the
// defect in the task's worktree, commits, and tests again, up to MAX_FIX_CYCLES times, then hands
// the work to the other reviewer with a note of facts. The attempt is accepted once every
// configured reviewer has passed the current commit (a reviewer that fixed passes its own fix; the
// other one must still pass it). The operator caps how many handoffs one attempt may use.
// No model IDs, credentials, provider settings, or merge operations live here.
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_REPORT_BYTES = 256 * 1024;
// Generous on purpose: an oversized log once voided a whole review round and the fix in it.
// Artifacts are hashed in chunks, so their size never has to fit in memory.
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_FIX_CYCLES = 10;
export const DEFAULT_HANDOFFS = 5;
export const MAX_HANDOFFS = 10;
const VERDICTS = ['accept', 'fixed', 'unfixed', 'blocked', 'escalate'];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const suffix = (attempt) => attempt === 1 ? '' : `-a${attempt}`;
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const nonempty = (s) => typeof s === 'string' && s.trim().length > 0;
const assert = (ok, reason) => { if (!ok) throw new Error(reason); };
const other = (reviewer) => reviewer === 'review-1' ? 'review-2' : 'review-1';

// The operator's switches in roles.json: `reviewer.independentEnabled: false` drops the second
// reviewer, and `reviewer.handoffs` (1-10) caps the handoffs between reviewers in one attempt.
// A missing or unreadable file keeps both reviewers and the default cap.
export function reviewSettings(home = process.env.COMMITTEE_HOME || path.join(homedir(), '.committee')) {
  let reviewer = {};
  try {
    reviewer = json(path.join(home, 'roles.json'))?.reviewer ?? {};
  } catch {
    reviewer = {};
  }
  const handoffs = Number(reviewer.handoffs);
  return {
    crossReview: reviewer.independentEnabled !== false,
    handoffs: Number.isInteger(handoffs) && handoffs >= 1 && handoffs <= MAX_HANDOFFS ? handoffs : DEFAULT_HANDOFFS,
  };
}

export const crossReviewEnabled = (home) => reviewSettings(home).crossReview;

function atomicJson(file, value) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

function within(root, file) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// Resolve existing paths, including symlinks, before trusting an evidence reference.
function localFile(root, rel) {
  assert(nonempty(rel) && !path.isAbsolute(rel), 'artifact_path_invalid');
  const resolved = realpathSync(path.resolve(root, rel));
  assert(within(realpathSync(root), resolved), 'artifact_outside_run');
  assert(statSync(resolved).isFile(), 'artifact_not_file');
  return resolved;
}

export function visualRequirement(policy, files) {
  const reasons = [];
  if (policy.visualRequested === true) reasons.push('user-requested');
  if (policy.frontend === true) reasons.push('frontend-declared');
  if (files.some((file) =>
    /\.(?:jsx|tsx|vue|svelte|html?|css|scss|sass|less|svg|png|jpe?g|webp|gif|tmx|tsxmap)$/i.test(file) ||
    /(?:^|\/)(?:frontend|front-end|client|ui|components|pages|screens|views|templates|styles|assets)(?:\/|$)/i.test(file)
  )) reasons.push('visual-files-changed');
  return { required: reasons.length > 0, reasons };
}

export function validatePolicy(policy) {
  assert(policy && policy.schemaVersion === 1, 'verification_schema_invalid');
  assert(typeof policy.baseCommit === 'string' && SHA.test(policy.baseCommit), 'base_commit_must_be_full_sha');
  for (const key of ['frontend', 'visualRequested']) {
    assert(typeof policy[key] === 'boolean', `${key}_must_be_boolean`);
  }
  assert(Array.isArray(policy.checks) && policy.checks.length > 0, 'acceptance_checks_required');
  const ids = new Set();
  for (const check of policy.checks) {
    assert(check && typeof check.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(check.id) && nonempty(check.description), 'acceptance_check_invalid');
    // The command the Orchestrator itself runs after the reviews pass.
    assert(check.command === undefined || nonempty(check.command), 'acceptance_check_command_invalid');
    assert(!ids.has(check.id), 'acceptance_check_duplicate');
    ids.add(check.id);
  }
  return policy;
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function snapshot(repo, base) {
  const commit = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  git(repo, ['merge-base', '--is-ancestor', base, commit]);
  assert(git(repo, ['status', '--porcelain', '--untracked-files=normal']).trim() === '', 'worktree_not_clean');
  const files = git(repo, ['diff', '--no-renames', '--name-only', '-z', base, commit]).split('\0').filter(Boolean);
  return { commit, files };
}

function imageBytes(bytes) {
  return (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
    (bytes.length >= 12 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
    (bytes.length >= 12 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) ||
    (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP');
}

// Hashes a file in 1 MiB chunks and returns the hash with the file's first bytes.
function hashFile(file) {
  const digest = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  let head = null;
  const fd = openSync(file, 'r');
  try {
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      head ??= Buffer.from(chunk.subarray(0, Math.min(n, 64)));
      digest.update(chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: digest.digest('hex'), head: head ?? Buffer.alloc(0) };
}

function validateArtifact(root, artifact, image = false) {
  assert(artifact && HASH.test(artifact.sha256), 'artifact_hash_invalid');
  const file = localFile(root, artifact.path);
  const size = statSync(file).size;
  assert(size > 0 && size <= MAX_ARTIFACT_BYTES, 'artifact_size_invalid');
  const { sha256, head } = hashFile(file);
  assert(sha256 === artifact.sha256, 'artifact_hash_mismatch');
  if (image) assert(imageBytes(head), 'visual_artifact_not_image');
}

// Markdown remains the report and the existing .done file remains its completion boundary.
// Only one explicitly tagged JSON block is accepted; prose cannot imply approval.
export function parseReport(text) {
  assert(!text.includes('<!-- orchestration role stub'), 'review_is_stub');
  const blocks = [...text.matchAll(/^```orchestration-review\s*\r?\n([\s\S]*?)^```[ \t]*$/gm)];
  assert(blocks.length === 1, 'review_record_missing_or_ambiguous');
  return JSON.parse(blocks[0][1]);
}

const changesCode = (verdict) => verdict === 'fixed' || verdict === 'unfixed';
// The commit a round leaves behind: its fix, or the commit it reviewed unchanged.
const roundEnd = (record) => changesCode(record.verdict) ? record.resultCommit : record.commit;

export function validateReport(record, context, root, repo) {
  assert(record && record.schemaVersion === 2, 'review_schema_invalid');
  assert(record.task === context.task && record.attempt === context.attempt && record.round === context.round, 'review_task_or_attempt_mismatch');
  assert(record.commit === context.commit, 'review_commit_mismatch');
  assert(record.contextSha256 === context.contextSha256, 'review_context_mismatch');
  assert(record.reviewer === context.reviewer, 'reviewer_identity_mismatch');
  assert(VERDICTS.includes(record.verdict), 'review_verdict_invalid');
  assert(nonempty(record.summary) && record.summary.length <= 2000, 'review_summary_invalid');
  assert(Number.isInteger(record.fixCycles) && record.fixCycles >= 0 && record.fixCycles <= MAX_FIX_CYCLES, 'review_fix_cycles_invalid');
  if (changesCode(record.verdict)) {
    assert(typeof record.resultCommit === 'string' && SHA.test(record.resultCommit), 'review_result_commit_invalid');
    try {
      git(repo, ['merge-base', '--is-ancestor', context.commit, record.resultCommit]);
    } catch {
      throw new Error('review_result_commit_not_descendant');
    }
  }
  if (record.verdict === 'fixed') {
    assert(record.fixCycles >= 1 && record.resultCommit !== context.commit, 'fixed_without_commit');
  }
  // What the next reviewer (or, for an escalation, the Orchestrator) reads instead of this report.
  if (['fixed', 'unfixed', 'escalate'].includes(record.verdict)) {
    assert(record.handoff, 'handoff_note_missing');
    validateArtifact(root, record.handoff);
  }
  assert(Array.isArray(record.checks), 'review_checks_missing');
  const seen = new Set();
  const expected = new Set(context.checks.map((c) => c.id));
  for (const check of record.checks) {
    assert(check && expected.has(check.id) && !seen.has(check.id), 'review_check_unknown_or_duplicate');
    seen.add(check.id);
    assert(['pass', 'fail', 'blocked'].includes(check.status), 'review_check_status_invalid');
    assert(nonempty(check.observation), 'review_check_observation_missing');
    if (check.status !== 'blocked') validateArtifact(root, check.evidence);
  }
  assert(seen.size === expected.size, 'review_check_coverage_incomplete');
  const visual = record.visual;
  assert(visual && ['pass', 'fail', 'blocked', 'not-required'].includes(visual.status), 'visual_status_invalid');
  assert(Array.isArray(visual.images), 'visual_images_invalid');
  if (context.visual.required) assert(visual.status !== 'not-required', 'required_visual_check_skipped');
  if (['pass', 'fail'].includes(visual.status)) {
    assert(nonempty(visual.observation) && visual.images.length > 0, 'visual_evidence_missing');
    for (const image of visual.images) {
      assert(nonempty(image.observation), 'image_observation_missing');
      validateArtifact(root, image, true);
    }
  }
  if (record.verdict === 'accept' || record.verdict === 'fixed') {
    assert(record.checks.every((c) => c.status === 'pass'), 'accept_with_unpassed_checks');
    assert(context.visual.required ? visual.status === 'pass' : ['pass', 'not-required'].includes(visual.status), 'accept_without_visual_clearance');
  }
  return record;
}

function sealed(file) {
  return existsSync(file) && existsSync(`${file}.done`) && statSync(file).size > 0 && statSync(file).size <= MAX_REPORT_BYTES &&
    !readFileSync(file, 'utf8').includes('<!-- orchestration role stub');
}

function taskFiles(o) {
  assert(/^t\d{3,}$/.test(o.task), 'task_id_invalid');
  assert(Number.isSafeInteger(o.run) && o.run > 0, 'run_number_invalid');
  assert(Number.isSafeInteger(o.attempt) && o.attempt > 0, 'attempt_invalid');
  const root = realpathSync(o.dir);
  const taskDir = realpathSync(path.join(root, 'tasks', o.task));
  assert(within(root, taskDir), 'task_outside_run');
  const policyFile = localFile(root, path.join('tasks', o.task, 'verification.json'));
  const policy = validatePolicy(json(policyFile));
  const briefFile = localFile(root, o.brief);
  const repo = realpathSync(readFileSync(path.join(taskDir, '.worktree'), 'utf8').trim());
  assert(!within(repo, root), 'run_directory_inside_worktree');
  return {
    root, taskDir, policy, briefFile, repo,
    brief: path.relative(root, briefFile),
    briefSha256: hash(readFileSync(briefFile)), policySha256: hash(readFileSync(policyFile)),
  };
}

// Each reviewer's usual round (review-1 first, review-2 second) keeps the original file names;
// any other round carries its number. run-role.mjs names the report the same way.
function roundFiles(taskDir, attempt, round, reviewer) {
  const usual = round === (reviewer === 'review-2' ? 2 : 1);
  const tag = suffix(attempt) + (usual ? '' : `-r${round}`);
  const rtag = suffix(attempt) + (round === 1 ? '' : `-r${round}`);
  return {
    context: path.join(taskDir, `review-context${rtag}.json`),
    brief: path.join(taskDir, `review-brief${rtag}.md`),
    log: path.join(taskDir, `review-dispatch-${round}${suffix(attempt)}.log`),
    report: path.join(taskDir, `${reviewer}${tag}.md`),
  };
}

function roundContext(o, t, ledger, round, reviewer, previous) {
  const state = snapshot(t.repo, t.policy.baseCommit);
  const data = {
    schemaVersion: 2, task: o.task, run: o.run, attempt: o.attempt, round, reviewer,
    baseCommit: t.policy.baseCommit, commit: state.commit, worktree: t.repo,
    brief: t.brief, briefSha256: t.briefSha256, policySha256: t.policySha256, checks: t.policy.checks,
    changedFiles: state.files, visual: visualRequirement(t.policy, state.files),
    crossReview: ledger.crossReview, handoffLimit: ledger.handoffs, previous,
  };
  return { ...data, contextSha256: hash(JSON.stringify(data)) };
}

function roundBrief(t, context, contextFile) {
  const notes = context.previous.length
    ? 'Earlier rounds and the Orchestrator left these notes. They are facts to check, not conclusions to trust:\n' +
      context.previous.map((p) => `- ${p}`).join('\n') + '\n'
    : '';
  return readFileSync(t.briefFile, 'utf8') +
    `\n\n## Review round ${context.round} (${context.reviewer})\nRead ${contextFile} before reviewing.\n` +
    `Context SHA-256: ${context.contextSha256}\n` +
    `Review commit ${context.commit} against base ${context.baseCommit} in the worktree ${context.worktree}.\n` +
    `Visual inspection is ${context.visual.required ? 'REQUIRED' : 'not required by the task policy'}${context.visual.reasons.length ? ` (${context.visual.reasons.join(', ')})` : ''}.\n` +
    notes +
    'Follow the orchestration-role reviewer fix loop and evidence contract. Execute all named checks yourself. ' +
    `If everything passes, change nothing and accept. Otherwise fix, commit and test again, at most ${MAX_FIX_CYCLES} times, ` +
    'then report fixed or unfixed with a handoff note of facts. If passing would need a different acceptance check or ' +
    'requirement, or a design decision nobody has made, stop and escalate. ' +
    'When visual inspection is required, inspect actual rendered images/screenshots, not only DOM text. ' +
    'Unavailable image/browser access is blocked, never a pass. Keep full evidence in this run directory. ' +
    'Do not read the other reviewer\'s report or evidence, or any acceptance report; read only the notes listed above. ' +
    'Seal your report only after its evidence is complete.\n';
}

// A new attempt starts with the reviewer that did not leave the current commit, so nobody
// re-reviews their own fix only because an earlier attempt was blocked. The most recent sealed
// round decides; its report is read only for the commit it left, never for acceptance.
function firstReviewer(taskDir, attempt, head) {
  for (let a = attempt - 1; a >= 1; a--) {
    let ledger;
    try {
      ledger = json(path.join(taskDir, `review-seals${suffix(a)}.json`));
    } catch {
      continue;
    }
    const rounds = (Array.isArray(ledger?.events) ? ledger.events : []).filter((e) => e?.type === 'round').reverse();
    for (const e of rounds) {
      if (!['review-1', 'review-2'].includes(e.reviewer)) continue;
      const report = roundFiles(taskDir, a, e.round, e.reviewer).report;
      if (!sealed(report)) continue;
      try {
        return roundEnd(parseReport(readFileSync(report, 'utf8'))) === head ? other(e.reviewer) : 'review-1';
      } catch {
        return 'review-1';
      }
    }
  }
  return 'review-1';
}

function validateLedger(ledger, o) {
  assert(ledger && ledger.schemaVersion === 2 && ledger.task === o.task && ledger.attempt === o.attempt, 'review_seals_context_mismatch');
  assert(typeof ledger.crossReview === 'boolean' && Number.isInteger(ledger.handoffs) &&
    ledger.handoffs >= 1 && ledger.handoffs <= MAX_HANDOFFS && Array.isArray(ledger.events) &&
    [undefined, 'review-1', 'review-2'].includes(ledger.firstReviewer), 'review_seals_context_mismatch');
  let round = 0;
  for (const e of ledger.events) {
    if (e?.type === 'note') {
      assert(nonempty(e.path) && HASH.test(e.sha256), 'review_seals_hashes_invalid');
      continue;
    }
    assert(e?.type === 'round' && e.round === ++round && ['review-1', 'review-2'].includes(e.reviewer), 'review_seals_context_mismatch');
    assert(HASH.test(e.contextSha256) && (e.reportSha256 === null || HASH.test(e.reportSha256)), 'review_seals_hashes_invalid');
  }
}

// Replays the ledger: validates every sealed round in order and works out where the attempt stands.
function evaluate(o, t, ledger, { pin, save }) {
  const required = ledger.crossReview ? ['review-1', 'review-2'] : ['review-1'];
  let passes = new Set();
  let nextReviewer = ledger.firstReviewer ?? 'review-1';
  let endCommit = null;
  let status = 'continue';
  let escalation = null;
  let visualRequired = false;
  let rounds = 0;
  const records = [];
  const previous = [];
  const problems = [];
  const reports = [];
  for (let i = 0; i < ledger.events.length; i++) {
    const e = ledger.events[i];
    if (e.type === 'note') {
      try {
        assert(hash(readFileSync(localFile(t.root, e.path))) === e.sha256, 'orchestrator_note_changed');
      } catch (error) {
        problems.push(`note ${e.path}: ${error.message}`);
        break;
      }
      // The Orchestrator sent the work back: every reviewer must pass it again, starting with review-1.
      previous.push(e.path);
      passes = new Set();
      nextReviewer = 'review-1';
      status = 'continue';
      escalation = null;
      continue;
    }
    rounds++;
    const files = roundFiles(t.taskDir, o.attempt, e.round, e.reviewer);
    reports.push(path.relative(t.root, files.report));
    if (!sealed(files.report)) {
      if (i === ledger.events.length - 1 && !o.checkOnly) {
        return { status: 'pending', pending: e, records, previous, problems, reports, endCommit, rounds, visualRequired };
      }
      problems.push(`${e.reviewer} round ${e.round}: missing or unsealed output; inspect dispatch log, do not blindly relaunch`);
      break;
    }
    try {
      const context = json(files.context);
      const { contextSha256, ...data } = context;
      assert(contextSha256 === e.contextSha256 && contextSha256 === hash(JSON.stringify(data)), 'review_context_changed');
      assert(context.round === e.round && context.reviewer === e.reviewer, 'review_context_changed');
      assert(endCommit === null || context.commit === endCommit, 'round_does_not_continue_the_last_commit');
      assert(readFileSync(files.brief, 'utf8') === roundBrief(t, context, files.context), 'generated_brief_changed');
      const bytes = readFileSync(files.report);
      const digest = hash(bytes);
      if (e.reportSha256 === null) {
        assert(pin, 'review_original_hash_missing');
        // Pin even rejected/invalid sealed reports before validation or the next dispatch.
        // Later blocked results and process restarts must not reset the original bytes.
        e.reportSha256 = digest;
        save();
      }
      assert(e.reportSha256 === digest, 'sealed_review_changed');
      const record = validateReport(parseReport(bytes.toString('utf8')), context, t.root, t.repo);
      records.push(record);
      visualRequired = context.visual.required;
      endCommit = roundEnd(record);
      if (record.handoff) previous.push(record.handoff.path);
      // Unavailable verification is not an implementation defect: evidence takes precedence.
      const unavailable = record.checks.some((c) => c.status === 'blocked') || record.visual.status === 'blocked';
      if (record.verdict === 'blocked' || (record.verdict === 'unfixed' && unavailable)) {
        status = 'blocked';
      } else if (record.verdict === 'escalate') {
        status = 'escalate';
        escalation = record.handoff.path;
      } else {
        if (record.verdict === 'accept') passes.add(record.reviewer);
        else if (record.verdict === 'fixed') passes = new Set([record.reviewer]);
        else passes = new Set();
        nextReviewer = ledger.crossReview ? other(record.reviewer) : 'review-1';
        status = required.every((r) => passes.has(r)) ? 'accepted'
          // With one reviewer there is nobody to hand an unfixed problem to.
          : record.verdict === 'unfixed' && !ledger.crossReview ? 'rework' : 'continue';
      }
    } catch (error) {
      problems.push(`${e.reviewer} round ${e.round}: ${error.message}`);
      break;
    }
  }
  let reason;
  if (status === 'continue' && rounds >= ledger.handoffs + 1) {
    status = 'rework';
    reason = 'handoff_limit_reached';
  }
  if (problems.length) status = 'blocked';
  return { status, reason, records, previous, problems, reports, endCommit, nextReviewer, escalation, rounds, visualRequired };
}

export function reviewArguments(o, brief, independent = false, round = independent ? 2 : 1) {
  return [
    '--dir', path.resolve(o.dir), '--run', String(o.run), '--role', 'reviewer',
    '--task', o.task, '--brief', brief, '--attempt', String(o.attempt),
    ...(independent ? ['--independent'] : []),
    ...(round !== (independent ? 2 : 1) ? ['--round', String(round)] : []),
    ...(o.timeout ? ['--timeout', o.timeout] : []),
  ];
}

function dispatch(args, logfile) {
  return new Promise((resolve, reject) => {
    // Redirect potentially verbose output to a file, not the premium lead's context.
    const child = spawn(process.execPath, [path.join(HERE, 'run-role.mjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const capture = (data) => {
      tail = (tail + data.toString()).slice(-128 * 1024);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.once('error', reject);
    child.once('close', (code) => {
      writeFileSync(logfile, tail || `runner exit: ${code}\n`);
      resolve(code);
    });
  });
}

export async function reviewTask(options, { runRole = dispatch } = {}) {
  const o = { attempt: 1, checkOnly: false, ...options };
  const t = taskFiles(o);
  const tag = suffix(o.attempt);
  const ledgerFile = path.join(t.taskDir, `review-seals${tag}.json`);
  const acceptanceFile = path.join(t.taskDir, `acceptance${tag}.json`);
  const refuse = (reason) => {
    atomicJson(acceptanceFile, { status: 'blocked', task: o.task, attempt: o.attempt, reason });
    throw new Error(reason);
  };

  // The ledger is created with the attempt and freezes its settings. Never rebuild a missing one
  // from the reports on disk, including on a normal resume rather than --check-only.
  let ledger;
  if (!existsSync(ledgerFile)) {
    if (existsSync(path.join(t.taskDir, `review-context${tag}.json`))) refuse('review_seals_missing_use_new_attempt');
    assert(!o.checkOnly, 'review_context_missing');
    assert(!['review-1', 'review-2'].some((n) => existsSync(path.join(t.taskDir, `${n}${tag}.md`))), 'legacy_reviews_require_new_attempt');
    const head = snapshot(t.repo, t.policy.baseCommit).commit;
    const settings = reviewSettings();
    const crossReview = o.crossReview ?? settings.crossReview;
    const first = crossReview ? firstReviewer(t.taskDir, o.attempt, head) : 'review-1';
    ledger = {
      schemaVersion: 2, task: o.task, attempt: o.attempt, baseCommit: t.policy.baseCommit,
      briefSha256: t.briefSha256, policySha256: t.policySha256,
      crossReview, handoffs: o.handoffs ?? settings.handoffs,
      ...(first === 'review-2' ? { firstReviewer: first } : {}), events: [],
    };
    validateLedger(ledger, o);
    writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2) + '\n', { flag: 'wx' });
  } else {
    try {
      ledger = json(ledgerFile);
      validateLedger(ledger, o);
    } catch (error) {
      refuse(error.message);
    }
    if (ledger.briefSha256 !== t.briefSha256 || ledger.policySha256 !== t.policySha256 ||
      ledger.baseCommit !== t.policy.baseCommit) refuse('attempt_context_changed_use_new_attempt');
  }
  const save = () => atomicJson(ledgerFile, ledger);
  const replay = () => evaluate(o, t, ledger, { pin: !o.checkOnly, save });
  let ev = replay();
  const problems = [];

  // The Orchestrator's note sends finished reviews back for another round: its own test failed,
  // or an escalation was not a real design question. It counts as a handoff.
  if (o.note && !o.checkOnly) {
    const noteFile = localFile(t.root, o.note);
    const rel = path.relative(t.root, noteFile);
    if (!ledger.events.some((e) => e.type === 'note' && e.path === rel)) {
      assert(['accepted', 'rework', 'escalate', 'blocked'].includes(ev.status) && ev.problems.length === 0, 'note_requires_finished_reviews');
      ledger.events.push({ type: 'note', path: rel, sha256: hash(readFileSync(noteFile)) });
      save();
      ev = replay();
    }
  }

  while (!o.checkOnly && (ev.status === 'continue' || ev.status === 'pending')) {
    let event = ev.pending;
    if (!event) {
      const round = ev.rounds + 1;
      let context;
      try {
        context = roundContext(o, t, ledger, round, ev.nextReviewer, ev.previous);
        assert(ev.endCommit === null || context.commit === ev.endCommit, 'work_changed_between_rounds');
      } catch (error) {
        problems.push(`${ev.nextReviewer} round ${round}: ${error.message}`);
        break;
      }
      const files = roundFiles(t.taskDir, o.attempt, round, context.reviewer);
      writeFileSync(files.context, JSON.stringify(context, null, 2) + '\n', { flag: 'wx' });
      writeFileSync(files.brief, roundBrief(t, context, files.context), { flag: 'wx' });
      event = { type: 'round', round, reviewer: context.reviewer, contextSha256: context.contextSha256, reportSha256: null };
      ledger.events.push(event);
      save();
    }
    const files = roundFiles(t.taskDir, o.attempt, event.round, event.reviewer);
    // run-role owns reservation, already-running detection, and lifetime safeguards.
    await runRole(reviewArguments(o, path.relative(t.root, files.brief), event.reviewer === 'review-2', event.round), files.log);
    ev = replay();
    if (ev.pending === event) {
      // A still-running reviewer must not be duplicated or treated as a completed round.
      problems.push(`${event.reviewer} round ${event.round}: missing or unsealed output; inspect dispatch log, do not blindly relaunch`);
      break;
    }
  }

  if (ev.status === 'accepted') {
    // An accepted attempt names one commit; anything committed after it was never reviewed.
    if (git(t.repo, ['rev-parse', '--verify', 'HEAD^{commit}']).trim() !== ev.endCommit) refuse('attempt_context_changed_use_new_attempt');
    try {
      snapshot(t.repo, t.policy.baseCommit);
      assert(JSON.stringify(json(ledgerFile)) === JSON.stringify(ledger), 'review_seals_changed');
    } catch (error) {
      problems.push(error.message);
    }
  }
  if (o.checkOnly && ['continue', 'pending'].includes(ev.status)) problems.push('reviews_not_finished');
  const allProblems = [...ev.problems, ...problems];
  const status = allProblems.length ? 'blocked' : ev.status === 'pending' ? 'blocked' : ev.status;
  const result = {
    schemaVersion: 2, status, ...(ev.reason ? { reason: ev.reason } : {}),
    task: o.task, attempt: o.attempt, commit: ev.endCommit, visualRequired: ev.visualRequired,
    crossReview: ledger.crossReview, handoffLimit: ledger.handoffs, handoffsUsed: Math.max(0, ev.rounds - 1),
    rounds: ev.records.map((r) => ({
      round: r.round, reviewer: r.reviewer, verdict: r.verdict, summary: r.summary, commit: r.commit,
      ...(changesCode(r.verdict) ? { resultCommit: r.resultCommit } : {}),
    })),
    notes: ev.previous, ...(ev.escalation ? { escalation: ev.escalation } : {}),
    problems: allProblems, reports: ev.reports,
    reviewSeals: path.relative(t.root, ledgerFile),
    acceptance: path.relative(t.root, acceptanceFile),
  };
  atomicJson(acceptanceFile, result);
  return result;
}

function parseArgs(argv) {
  const o = {};
  const values = new Map([['--dir', 'dir'], ['--run', 'run'], ['--task', 'task'], ['--brief', 'brief'], ['--attempt', 'attempt'], ['--timeout', 'timeout'], ['--note', 'note']]);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--check-only') { o.checkOnly = true; continue; }
    if (key === '--notify') { o.notify = true; continue; }
    assert(values.has(key) && nonempty(argv[i + 1]) && !argv[i + 1].startsWith('--'), `argument_invalid:${key}`);
    o[values.get(key)] = argv[++i];
  }
  for (const key of ['dir', 'run', 'task', 'brief']) assert(nonempty(o[key]), `argument_required:${key}`);
  o.run = Number(o.run);
  o.attempt = o.attempt === undefined ? 1 : Number(o.attempt);
  return o;
}

// With --notify, tells the agent that launched this checker (PASEO_AGENT_ID) the reviews ended, so
// it can wait for this message instead of polling. Same message shape as run-role.mjs --notify.
export async function notifyReviewCaller(o, outcome, { run, env = process.env } = {}) {
  if (!env.PASEO_AGENT_ID) return 'no_caller';
  const send = run ?? (await import(pathToFileURL(path.join(env.COMMITTEE_HOME || path.join(homedir(), '.committee'), 'lib', 'paseo-transport.mjs')).href)).runPaseo;
  const text = `[runner] reviews for ${o.task} (attempt ${o.attempt}) finished: ${outcome}.`;
  const r = await send(['send', env.PASEO_AGENT_ID, '--behavior', 'steer', '--no-wait', '--prompt', text], { timeoutMs: 60000 });
  return r.code === 0 ? 'sent' : `failed: ${String(r.err || r.out).trim().slice(0, 200)}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let o = null;
  let outcome = 'blocked';
  try {
    o = parseArgs(process.argv.slice(2));
    const result = await reviewTask(o);
    outcome = result.status;
    process.stdout.write(JSON.stringify({ ...result, rounds: result.rounds.map((r) => ({ ...r, summary: r.summary.slice(0, 400) })), problems: result.problems.slice(0, 8) }, null, 2) + '\n');
    process.exitCode = result.status === 'accepted' ? 0 : 1;
  } catch (error) {
    outcome = `blocked (${error.message})`;
    process.stdout.write(JSON.stringify({ status: 'blocked', reason: error.message }) + '\n');
    process.exitCode = 1;
  }
  if (o?.notify) await notifyReviewCaller(o, outcome).catch(() => {});
}
