// Reads and checks plan.md, the lead's list of tasks. Plain code only: the plan check by a model from
// the other family is done by the runner.
//
//   ## T001: Short title
//   - goal: what this task must achieve
//   - files: src/a.ts, src/b/            (files or folders it will touch; a folder ends with /)
//   - depends: none                      (or T001, T002)
//   - report: screenshots, diagram       (any of screenshots, diagram, video; or text)
//   - check: npm test -- src/a           (a command the runner runs; one line each, at least one)
//   - check: manual: the page shows ...  (a check only the reviewers can do)
//   Anything after the fields is context for the agents.
import { createHash } from "node:crypto";

export const REPORT_KINDS = ["screenshots", "diagram", "video"];

const clean = (p) => p.trim().replace(/^`|`$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");

export function planHash(text) {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 16);
}

// Returns { intro, tasks: [{ id, title, goal, files, depends, report, checks: [{ command } | { manual }], context, text }] }.
export function parsePlan(text) {
  const src = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const parts = src.split(/^(?=## )/m);
  const intro = parts[0].startsWith("## ") ? "" : parts.shift().trim();
  const tasks = [];
  for (const part of parts) {
    const head = /^## (T\d{3})\s*[:.-]\s*(.+)$/m.exec(part.split("\n")[0]);
    const lines = part.split("\n").slice(1);
    const task = { id: head ? head[1] : null, title: head ? head[2].trim() : part.split("\n")[0].replace(/^## /, "").trim(), goal: "", files: [], depends: [], report: [], checks: [], context: "", text: part.trim(), bad: !head };
    const rest = [];
    for (const line of lines) {
      const f = /^\s*[-*]\s*(goal|files|depends|report|check)\s*:\s*(.*)$/i.exec(line);
      if (!f) {
        rest.push(line);
        continue;
      }
      const key = f[1].toLowerCase();
      const value = f[2].trim();
      if (key === "goal") task.goal = value;
      if (key === "files") task.files.push(...value.split(",").map(clean).filter(Boolean));
      if (key === "depends") task.depends.push(...value.split(",").map((d) => d.trim().toUpperCase()).filter((d) => d && d !== "NONE"));
      if (key === "report") task.report.push(...value.split(",").map((r) => r.trim().toLowerCase()).filter((r) => r && r !== "text" && r !== "none"));
      if (key === "check") {
        const manual = /^manual\s*:\s*(.*)$/i.exec(value);
        task.checks.push(manual ? { manual: manual[1].trim() } : { command: value });
      }
    }
    task.context = rest.join("\n").trim();
    tasks.push(task);
  }
  return { intro, tasks };
}

// Returns a list of problems; empty means the plan may go to the plan check.
export function checkPlan(plan, { taken = [] } = {}) {
  const problems = [];
  if (!plan.tasks.length) problems.push('no tasks: add at least one "## T001: Title" section');
  const ids = new Set();
  plan.tasks.forEach((t, i) => {
    const where = t.id || `section "${t.title}"`;
    if (t.bad) return problems.push(`${where}: the heading must look like "## T${String(i + 1).padStart(3, "0")}: Short title"`);
    if (ids.has(t.id)) problems.push(`${t.id} is used twice`);
    ids.add(t.id);
    if (!t.goal) problems.push(`${t.id}: missing "- goal:"`);
    if (!t.files.length) problems.push(`${t.id}: missing "- files:" (the files or folders it will touch)`);
    for (const f of t.files) if (f.startsWith("/") || /^[A-Za-z]:/.test(f) || f.split("/").includes("..")) problems.push(`${t.id}: "${f}" must be a path inside the repository`);
    if (!t.checks.length) problems.push(`${t.id}: needs at least one "- check:" line`);
    for (const c of t.checks) if (c.command !== undefined && !c.command) problems.push(`${t.id}: an empty "- check:" line`);
    for (const r of t.report) if (!REPORT_KINDS.includes(r)) problems.push(`${t.id}: report "${r}" is not one of ${REPORT_KINDS.join(", ")} (or text)`);
  });
  for (const t of plan.tasks) {
    for (const d of t.depends) {
      if (d === t.id) problems.push(`${t.id} depends on itself`);
      else if (!ids.has(d) && !taken.includes(d)) problems.push(`${t.id} depends on ${d}, which is not in the plan`);
    }
  }
  if (!problems.length) {
    const byId = Object.fromEntries(plan.tasks.map((t) => [t.id, t]));
    const state = {};
    const visit = (id, trail) => {
      if (state[id] === "done" || !byId[id]) return;
      if (state[id] === "open") return problems.push(`dependency loop: ${[...trail, id].join(" -> ")}`);
      state[id] = "open";
      for (const d of byId[id].depends) visit(d, [...trail, id]);
      state[id] = "done";
    };
    for (const t of plan.tasks) visit(t.id, []);
  }
  return problems;
}

// Two paths touch the same thing when they are equal or one is a folder holding the other.
export function pathsOverlap(a, b) {
  const x = a.replace(/\/+$/, "");
  const y = b.replace(/\/+$/, "");
  return x === y || y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
}

export function filesOverlap(as, bs) {
  return as.some((a) => bs.some((b) => pathsOverlap(a, b)));
}

// Changed files that the task did not declare.
export function undeclared(changed, declared) {
  return changed.filter((f) => !declared.some((d) => d.replace(/\/+$/, "") === f || f.startsWith(`${d.replace(/\/+$/, "")}/`)));
}
