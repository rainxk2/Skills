# committee-writer

Writes the report of a Committee research judgement for a reader outside the work, such as a
professor or a reviewer, from the Arbiter's audited report. The facts come only from that report;
the writer changes how they are told.

- **The reader** never saw the committee, its rounds or the computer it ran on. No internal words, no
  local paths, every unfamiliar term explained once.
- **The shape:** title, a one-paragraph summary, the findings in the order a reader needs them,
  `[n]` citations in the body, then Appendix A (every claim, where it comes from in words, what the
  audit found) and Appendix B (the test environment). No file names or paths anywhere.
- **The files:** Word and PDF. Links to local files become plain text in both.

The rules are in [writing.md](writing.md). Two ways use them:

1. **At the end of every research judgement.** The committee's Writer seat follows them (`finish`),
   and the Arbiter checks that no fact changed.
2. **On its own**, on a finished folder, when the user asks for the report again. The runner starts
   the same Writer model the Arbiter panel sets (Committee tab, Writer card):

   ```text
   node writer.mjs run <folder> [--language korean|english] [--feedback <file>]
   ```

   `<folder>` is a delivered `research-NNN-<title>/` folder or a judgement folder. Nothing in it is
   changed: the Arbiter's report, the draft and `report.docx` / `report.pdf` go to `<folder>/writer/`.
   A draft that lost a number or a figure, or that names a file on this computer, gets one retry
   and is otherwise not built. `--feedback` lists facts the last draft changed, for the Writer to fix.

It is installed with the committee (`node committee/install.mjs`) and imports the committee's
fact check and converter, so the two are always side by side.
