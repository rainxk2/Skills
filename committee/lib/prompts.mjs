// What each fresh agent is told. Members get their rules from member.md beside the runner;
// the other roles are small enough that the whole job fits here.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const list = (lines) => lines.filter(Boolean).join("\n");

export function memberPrompt({ seat, judgement, round, rulesPath, repo, docPath, cwd, handoffPath, bonus, testPath, outputPath, research }) {
  return list([
    "Role: committee member",
    `You are committee member ${seat.toUpperCase()} in judgement ${judgement}, round ${round}.`,
    `- Your rules (read them first and follow them exactly; ignore any installed skill called committee-member): ${rulesPath}`,
    ...(research ? researchLines(research) : []),
    "",
    `- Repository (read it, never edit it): ${repo}. Paths in the round document are relative to it.`,
    `- Round document (read it next): ${docPath}`,
    research ? `- Your round folder: ${cwd}. handoff.md and evidence.md go here.` : `- Your working folder: ${cwd}. Write only here.`,
    handoffPath
      ? `- Your seat's handoff from round ${round - 1}: ${handoffPath}. Items marked "Check: verified" were confirmed by a checker from another model family, so you can rely on them. Items marked "Check: failed" were not confirmed: do not rely on them unless you re-check them yourself.`
      : "- There is no handoff for you: start from the round document.",
    bonus ? `- This is the extra round after the evidence run. The test is in ${testPath} and its raw output in ${outputPath}.` : "",
    "",
    `Write ${path.join(cwd, "handoff.md")} first. Your very last step is writing ${path.join(cwd, "evidence.md")}, in one go, once it is complete. ${research ? "Never write in the repository." : "Write nothing anywhere else."} Do not reply with a summary: the files are the result.`,
  ]);
}

// The research-mode lines of a member's prompt. The fixed rules are in member.md; these are the
// paths and commands for this judgement.
function researchLines({ seat, work, judgementDir, expCommand, metricsPath, environmentPath, attempts, browserProfile }) {
  return [
    "Mode: research. Follow the \"Research mode\" section of your rules; it replaces \"What you do\".",
    `- Your seat's work folder, kept for the whole judgement: ${work}. Put code, saved pages (sources/) and anything you build here.`,
    `- Judgement folder (cite saved files relative to it, like work/${seat}/sources/page.md): ${judgementDir}`,
    `- Run every experiment whose result you cite through the runner, from any folder: ${expCommand} --name <short-name> -- <command>`,
    metricsPath ? `- The targets, the methodologies to test, the metrics and the format are fixed in ${metricsPath}. Measure exactly those.` : "- No metrics are fixed yet: this round researches the topic and proposes them.",
    `- Each methodology you try is one attempt folder under ${attempts}/ (see "Attempts" in your rules). Earlier attempts of your seat are there too: read their attempt.md before you start.`,
    `- Browse with the ego-browser skill, in the ego lite Profile named "${browserProfile}" only. If ego lite is not available, use your own web tools.`,
    `- Every tool, library or language you use, with its version: add one line to ${environmentPath} ("- name version"; add [system-wide] for anything you installed outside your work folder).`,
  ];
}

export function checkerPrompt({ repo, handoffPath, items, answerPath, research }) {
  return list([
    "Role: handoff checker",
    "You check research notes that a committee member wrote. You are not a member and you take no side.",
    "",
    `- Repository (read it, never edit it): ${repo}`,
    `- Notes: ${handoffPath}`,
    "",
    "Check only these items, by number:",
    ...items.map((it, i) => `${i + 1}. ${it.title}`),
    "",
    'For each item, decide whether what it says it found, or ruled out, is correct. Read whatever you need anywhere in the repository to confirm or refute it, including the code around the cited lines. For a "Ruled out" item, repeat the search its "How:" line describes. Judge only what the item claims: do not research new questions.',
    research
      ? `This is a research judgement. Web sources are saved copies of pages, and results are experiment outputs the runner recorded (files under ${research.judgementDir}/work/<seat>/runs/). Do not redo the research. For each item check: the cited saved copy or output really says what the item claims; a number matches the output exactly; the source is credible (research papers, official documentation, the project's own repository and maintainers, standards and official benchmarks are; forums, social media, personal or Medium-style blogs, SEO pages and a tool maker's own blog posts or marketing are not), and an old page may be out of date. Fail an item whose source does not support it, or is not credible, and say why. A "Derived" item is the members' own reasoning: check that each premise says what the item claims, then follow its numbered steps one by one, and fail it at the first step that does not follow from the premises and the steps before it (name that step). For math, a Derived item must cite a Lean proof whose run compiled with exit code 0. Also re-open a few of the cited URLs (the ones the most important items rest on) and compare the live page with the saved copy: fail an item when the live page clearly contradicts its saved copy, or when the saved copy is plainly not that page. A page you cannot reach, or one that changed since in ways that do not touch the claim, is no reason to fail. Only read pages: never sign in, submit a form, or post.`
      : "",
    "Quote, word for word, the lines you relied on.",
    "",
    `Write your answer to ${answerPath} and nothing else, as JSON:`,
    '{"items":[{"n":1,"result":"verified","reason":"one line","quotes":[{"file":"<absolute path>","text":"<exact text from that file>"}]}]}',
    'result is "verified" or "failed". For "failed", the reason says what you found instead, with its file and line.',
  ]);
}

export function testerPrompt({ worktree, testPath, commandPath }) {
  return list([
    "Role: evidence tester",
    "A committee could not settle a question by reading, so it decided a test in advance. Your job is to prepare that test and name the exact command that runs it.",
    "",
    `- The test and what each result means: ${testPath}`,
    `- Your working folder is a throwaway git worktree of the repository: ${worktree}. You may change files here; it is deleted afterwards.`,
    "",
    "Do not decide what the result means, and do not run the final test yourself: the runner runs your command and records its raw output.",
    `Write to ${commandPath} one line: the shell command to run from the worktree's root folder. The runner runs it with ${process.platform === "win32" ? "cmd.exe" : "sh"}, so keep quoting simple: put any code in a script file in the worktree and run that file, rather than passing code inline.`,
    `If the test cannot be done without building new code (more than a short script or a small test file), write instead one line: "needs-build: <one-line reason>".`,
  ]);
}

export function interpreterPrompt({ testPath, outputPath, answerPath }) {
  return list([
    "Role: evidence interpreter",
    "A committee decided a test in advance, including what each result would mean. The runner ran it and recorded the raw output.",
    "",
    `- The test and what each result means: ${testPath}`,
    `- The raw command and output: ${outputPath}`,
    "",
    'Decide which result the output shows: "true" (the If true case), "false" (the If false case), or "unclear" (it errored, or matches neither). Go by the meanings written in the test, not by your own view of the question.',
    "Quote, word for word, the output lines you relied on.",
    "",
    `Write your answer to ${answerPath} and nothing else, as JSON:`,
    '{"result":"true","reason":"one line","quotes":["<exact text from the output>"]}',
  ]);
}

export function auditorPrompt({ claim, excerptsPath, answerPath }) {
  return list([
    "Role: verdict auditor",
    "You audit one claim from a committee's verdict. Judge it only against the evidence excerpts you are given, which are what the claim cites.",
    "",
    `Claim: ${claim}`,
    `Cited evidence, with line numbers: ${excerptsPath}`,
    "",
    'Read all of the excerpts. Decide whether they support the claim: "yes", "partly" or "no". Quote, word for word and without the line numbers, the lines your answer rests on.',
    "",
    `Write your answer to ${answerPath} and nothing else, as JSON:`,
    '{"supported":"yes","reason":"one line","quotes":["<exact text from the excerpts>"]}',
  ]);
}

// The committee-writer's rules, installed beside the committee. The same rules hold when the user
// calls committee-writer on its own.
export const writingRulesPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "committee-writer", "writing.md");

// One report for a reader outside the work, in the language the user chose, from the Arbiter's
// audited report. A Korean report is worded with the humanizer skill when one is set.
export function writerPrompt({ sourcePath, draftPath, language, feedbackPath, problems, humanizerSkill, figuresDir }) {
  const korean = language === "korean";
  const rules = existsSync(writingRulesPath) ? readFileSync(writingRulesPath, "utf8").trim() : null;
  return list([
    "Role: report writer",
    `A research committee finished, and its Arbiter wrote an audited report. You write the report a reader outside the work will read, in ${korean ? "Korean" : "English"}, without changing a single fact.`,
    "",
    `- The Arbiter's report: ${sourcePath}`,
    `- Its figures (image links like figures/comparison.png point here): ${figuresDir}`,
    korean && humanizerSkill ? `- Use the ${humanizerSkill} skill for the Korean wording, so the report reads as natural Korean and not as a translation.` : "",
    feedbackPath ? `- This is a revision. The Arbiter found facts your last draft changed: ${feedbackPath}. Fix exactly those in ${draftPath}, and keep the rest.` : "",
    problems && problems.length ? `- The runner's check of your last draft found: ${problems.join("; ")}. Fix these.` : "",
    "",
    rules || `Rules: the committee-writer rules were not found at ${writingRulesPath}. Write for a reader outside the work, keep every number, citation and image link, cite claims as [n] in the body, and give every claim with its source and audit result in an appendix.`,
    "",
    `Write the ${korean ? "Korean" : "English"} report to ${draftPath}. Write nothing anywhere else. Do not reply with a summary: the file is the result.`,
  ]);
}
