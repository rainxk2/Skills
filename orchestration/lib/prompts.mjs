// What each fresh agent is told. The first line names the role (the test agents read it).
import path from "node:path";

const list = (lines) => lines.filter((l) => l !== null && l !== undefined && l !== false).join("\n");

export const REPORT_RULES = {
  screenshots: "screenshots of the changed result: at least one .png or .jpg file of the real running output (not of code), referenced from report.md",
  diagram: "pipeline.excalidraw: one Excalidraw scene of the pipeline or flow this task changed, showing how it worked before, how it works now, and what changed, side by side; referenced from report.md",
  video: "a short screen recording (.webm or .mp4) of the changed behaviour, referenced from report.md",
};

export function implementerPrompt({ task, briefPath, worktree, notesPath, questionPath }) {
  return list([
    "Role: orchestration implementer",
    `You build task ${task.id} ("${task.title}").`,
    "",
    `- The brief (read it first): ${briefPath}`,
    `- Your worktree: ${worktree}. Work only inside it. It is already on the task's own branch.`,
    `- Your notes file: ${notesPath}`,
    "",
    "Rules:",
    "- Build what the brief asks, and write or update the tests that prove it. Run the brief's check commands yourself before you finish.",
    "- Stay within the files the brief lists unless the change truly needs another one; say so in your notes if it does.",
    "- Never commit, push, merge, rebase or switch branches. The runner commits what you leave in the worktree.",
    "- If the brief cannot be built as written (it contradicts itself or the code, or needs a design decision nobody made), build nothing and explain why in your notes.",
    questionPath ? `- When you are unsure about something the brief does not settle, do not guess. First look in the project memory, if the end of these instructions names one. If it does not answer it, build nothing: write your question and what you already checked to ${questionPath}, and stop. The Orchestrator answers it, and a fresh Implementer continues with the answer.` : null,
    "",
    `Your last step is writing ${notesPath}: what you changed, which checks you ran and their results, and anything left undone. Do not reply with a summary: the worktree and the notes are the result.`,
  ]);
}

export function reviewerPrompt({ task, letter, round, briefPath, worktree, checksPath, previousNote, conflict, dir, report }) {
  const notePath = path.join(dir, "note.md");
  const reportDir = path.join(dir, "report");
  const escalatePath = path.join(dir, "escalate.md");
  return list([
    "Role: orchestration reviewer",
    `You are Reviewer ${letter} for task ${task.id} ("${task.title}"), review round ${round}. You are a fresh reviewer: nobody has told you what to think of this work.`,
    "",
    `- The brief: ${briefPath}`,
    `- The worktree (the work to review; you may edit it): ${worktree}`,
    `- The runner's own run of the check commands on the current commit: ${checksPath}`,
    previousNote ? `- The note the previous reviewer left you (facts only): ${previousNote}` : "- You are the first reviewer.",
    conflict === "conflict"
      ? `- The base branch moved and merging it in left conflicts. Resolve every conflict in the worktree (no conflict markers may remain), keeping both sides' intent, then review the result.`
      : conflict === "merged"
        ? "- The base branch moved and the runner merged it in cleanly. Check that the task still works on top of it."
        : null,
    "",
    "Your job:",
    "1. Read the brief, then the change (git diff against the base, git log). Run every check command in the brief yourself, and do every manual check.",
    "2. Fix real defects and failing checks directly in the worktree, then test again. Keep going until you find nothing left to fix. Do not change things that are only a matter of taste: another reviewer will check your work, and style changes would go back and forth.",
    "3. Never commit, push, merge, rebase or switch branches. The runner commits what you leave and reads from git whether you changed anything.",
    `4. If passing would need a different brief or different checks, the requirements contradict each other, or a design decision nobody made is needed, first look in the project memory, if the end of these instructions names one. If it does not answer it, change nothing and write the question and your evidence to ${escalatePath}. The Orchestrator answers it.`,
    "",
    `When you changed nothing, write the task report in ${reportDir} (outside the repository): report.md saying what was asked, what changed and the result, in plain words.${report.length ? " It must also include:" : ""}`,
    ...report.map((k) => `   - ${REPORT_RULES[k]}`),
    "   Look at screenshots yourself before you include them. A screenshot you could not take means the work is not verified: say so in your note instead of writing the report.",
    "",
    `Your last step, always, is writing ${notePath}: facts only, for the next reviewer: what you checked, what you found, what you fixed and why. Do not reply with a summary.`,
  ]);
}

export function mergerPrompt({ task, briefPath, reportPath, diffStat, language, humanizer, prPath }) {
  return list([
    "Role: pr writer",
    `Task ${task.id} ("${task.title}") passed review. Write its pull request.`,
    "",
    `- The brief: ${briefPath}`,
    reportPath ? `- The task report: ${reportPath}` : null,
    "- Files changed:",
    "```",
    diffStat || "(no stat)",
    "```",
    "",
    `Write in ${language === "korean" ? "Korean" : "English"}. Say what changed and why, for someone who knows the project but did not follow this work. Plain words, short sentences, no headings beyond what helps, no mention of agents, models or reviewers.`,
    humanizer ? `Before you finish, rewrite the text with the ${humanizer} skill so it reads like a person wrote it.` : null,
    "",
    `Write ${prPath} and nothing else: the first line is "# " and the title (under 70 characters), then a blank line, then the body.`,
  ]);
}
