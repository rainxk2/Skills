# How the report is written

These rules are the same whether the committee calls the Writer at the end of a research judgement
or the user calls committee-writer on its own.

## The reader

The reader is always someone outside the work: a professor, a reviewer, a colleague in another lab.
They never saw the committee, its members, its rounds or this computer. They will read the PDF or the
Word file, not the folders. Write for them.

- Say what was done and found, not how the committee worked. Never write "members", "seats",
  "C1/C2", "the Arbiter", "the runner", "handoff" or "attempt folder". Say "the study", "we tested",
  "the first stage (literature review)", "the second stage (experiments)".
- Explain every term the reader may not know the first time it appears, in one short clause.
  Keep names of methods, models, libraries and metrics as they are (SIFT, YOLO26n-OBB, polygon IoU).
- Short sentences, plain words, no filler, no repetition. One idea per paragraph.
- Never write a path on this computer (`C:\...`, `/Users/...`) and never link to a local file.
  Links are only for web sources (`https://...`). Images stay as image links.

## The facts

The Arbiter's report is the only source. Its claims were audited; yours are not.

- Every fact, number, result, limitation and recommendation in it stays, with the same meaning.
  Never add a claim, a number or a source, and never drop one.
- Never make a result sound stronger or weaker. A target reached only after looking at the test
  photos says so. A claim the audit marked "Partly supported" stays partly supported.
- Keep every image link exactly as it is (`![...](figures/comparison.png)`).
- Say in the summary, in plain words, how much was checked: the audit counts and the handoff-check
  counts from the status line under the title. If any notes were not checked, say that this part
  of the team's work, its own reasoning included, was not confirmed by a second model.

## The shape

1. **Title**, then a **summary** of one paragraph: the question, the answer, the result that matters
   most, and the main limitation.
2. **The body** in the order a reader needs it: the question and the targets, the data, the methods
   compared (one results table with every method and its numbers, plus the comparison figure), the
   recommended method and why, the limitations, and what is left to do. The story of the work may be
   told stage by stage, but briefly: the reader wants the findings.
3. **Short citations in the body.** Every sentence with a number or a finding ends with the number of
   the claim it rests on, in brackets: `[10]`, or `[8, 9]`. These are the Arbiter's claim numbers.
4. **Appendix A: Evidence**, in full. One row or item per claim of the Arbiter's report, in its
   numbering, none left out:
   - the claim, in plain words;
   - where it comes from: what the file is in plain words ("evaluation run of the final method"),
     then the file reference exactly as the Arbiter wrote it, in backticks (`work/c2/runs/046-dual-end-real.txt:17-20`);
   - what the independent audit found: "Supported", or "Partly supported" with its reason in one
     plain sentence, and so on for every other result.

   Open the appendix with one line: the file references are relative to the folder delivered with
   the report, and files under `work/c1/` and `work/c2/` are in `work/rounds/c1/` and
   `work/rounds/c2/` there.
5. **Appendix B: Test environment**, every line of it, as a plain list.

## Language

Write in the language you are told. In Korean, write as a Korean researcher would, not as a
translation: natural sentence endings, Korean words for ordinary ideas (철근, 회색조, 오검출, 누락), and
for an important term the Korean first with the English in parentheses the first time. Section
headings, table headers and figure captions are in Korean too.
