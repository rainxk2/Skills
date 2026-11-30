---
name: committee-writer
description: Rewrite a finished Committee research report for a reader outside the work (a professor, a reviewer), from the Arbiter's audited report, and make its Word and PDF files. Use when the user asks to rewrite, redo or improve the report of a research judgement or a research-NNN folder, or calls committee-writer by name. The committee also uses the same rules at the end of every research judgement.
---

# Committee writer

The committee's research reports are checked by an audit, but the Arbiter writes them for the
committee. This skill makes the version a person outside the work reads: a summary first, findings
in the order the reader needs them, `[n]` citations in the body, and every claim with where it comes
from (in words) and what the audit found in an evidence appendix. The facts never change: they come
only from the Arbiter's report.

You do not write the report yourself. The runner starts the **Writer model chosen in the Arbiter
panel** (Committee tab, Writer card), with the rules in [writing.md](writing.md), the same seat the
committee uses at the end of research.

## Steps

1. **Find the folder.** The user names a research folder: a delivered `research-NNN-<title>/`
   folder, or a judgement folder (with `verdict.md`). If they do not, ask which one. Nothing already
   in it is changed: everything goes to its `writer/` folder.
2. **Run the Writer**, in the background (it can take a while), with `--language korean` or
   `--language english` when the user said which (otherwise the panel's report language is used):

   ```text
   node <skill>/writer.mjs run "<folder>"
   ```

   It writes the Arbiter's report to `writer/source.md`, starts the panel's Writer model, checks
   the draft (every number and figure kept, no file on this computer named; one automatic retry),
   and makes `writer/report.docx` and `writer/report.pdf`. If no Writer is set, ask the user to
   choose one in the panel. Do not open the config yourself.
3. **Check the facts.** Compare the draft (`writer/report.ko.md` or `writer/report.en.md`) with
   `writer/source.md`: no fact, number, result, limitation or recommendation may change meaning,
   and every claim must be in the appendix with its source and audit result. If something changed,
   list each change in a file and run again with `--feedback <file>`; the Writer fixes exactly those.
4. **Tell the user** where the Word and PDF files are, and any problem the runner listed.
