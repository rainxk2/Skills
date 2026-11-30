---
name: committee-writer
description: Rewrite a finished Committee research report for a reader outside the work (a professor, a reviewer), from the Arbiter's audited report, and make its Word and PDF files. Use when the user asks to rewrite, redo or improve the report of a research judgement or a research-NNN folder, or calls committee-writer by name. The committee also uses the same rules at the end of every research judgement.
---

# Committee writer

The committee's research reports are checked by an audit, but the Arbiter writes them for the
committee. This skill writes the version a person outside the work reads: a summary first, findings
in the order the reader needs them, `[n]` citations in the body, and every claim with where it comes
from and what the audit found in an evidence appendix. The facts never change: they come only from
the Arbiter's report.

## Steps

1. **Find the folder.** The user names a research folder: a delivered `research-NNN-<title>/`
   folder, or a judgement folder (with `verdict.md`). If they do not, ask which one. Nothing already
   in it is changed: everything goes to its `writer/` folder.
2. **Prepare.** Run, with `--language korean` or `--language english` when the user said which
   (otherwise the panel's report language is used):

   ```text
   node <skill>/writer.mjs prepare "<folder>"
   ```

   It writes the Arbiter's report to `writer/source.md` and says the language, the rules and where
   to write the draft.
3. **Write.** Read [writing.md](writing.md) and follow it exactly. Read the Arbiter's report, then
   write the report to the draft path it gave (`writer/report.ko.md` or `writer/report.en.md`). For
   Korean, use the humanizer skill it names, if any.
4. **Check the facts yourself.** Compare the draft with `writer/source.md`: no fact, number, result,
   limitation or recommendation may change meaning, and every claim must be in the appendix with
   its source and audit result.
5. **Build.**

   ```text
   node <skill>/writer.mjs build "<folder>"
   ```

   It checks that every number and figure of the Arbiter's report survived and that no file on
   this computer is named, then makes
   `writer/report.docx` and `writer/report.pdf`. Links to local files become plain text in both. If
   it lists problems, fix the draft and build again.
6. **Tell the user** where the Word and PDF files are, and any problem the build listed.
