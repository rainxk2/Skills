# korea-price-comp

A Claude Code skill that checks **current Korean prices for PC parts** (GPUs, RAM, CPUs, SSDs) and reports them in
**Korean won (원)**:

- **New:** [Danawa (다나와)](https://www.danawa.com)
- **Used:** [Bunjang (번개장터)](https://m.bunjang.co.kr) and [Joonggonara (중고나라)](https://web.joongna.com),
  recent listings only (about the last 7 days)

Prices are checked live in a browser every time, never from memory or converted from US prices.

## Install

Copy the folder into your personal skills directory:

```bash
cp -R korea-price-comp ~/.claude/skills/
```

Claude Code picks it up in new sessions.

## Usage

Run it as a command:

```text
/korea-price-comp 5060ti 16gb
```

Or just ask in a normal message. Korean keywords work too:

- `5060ti 16gb 가격비교`
- `ddr4 32gb 중고 시세 알려줘`
- `5070 얼마야?`
- "Should I buy a 4060 Ti 16GB used or a 5060 Ti new?"

Trigger words include 가격비교, 가격 비교, 시세, 중고 시세, 얼마, 다나와, 번개장터, 중고나라 and 당근.

## What it does

1. **New prices (Danawa):** searches the part, uses products sold at many stores as the real price, flags cheap
   listings carried by only 1–2 stores, and skips ads, whole PCs and overseas direct imports.
2. **Used prices (Bunjang, Joonggonara):** sorts by newest and keeps listings from about the last 7 days.
3. **Filters out:**
   - buying posts (삽니다 / 구매합니다), noted only as the price floor buyers expect
   - whole PCs (본체, 반본체)
   - server RAM (서버용, ECC, REG) and laptop RAM (노트북용), which don't fit a normal desktop
   - listings that don't state the memory size (e.g. 8 GB vs 16 GB GPU)
   - unusually cheap listings, flagged as possible scams
4. **Reports** in won: a table per part (price, how recent, site, store count), the typical range, used vs new,
   a build total, and safety tips for buying used.

## Requirements

- Claude Code with a browser: the desktop app's built-in browser (default) or Claude in Chrome.
- The sites must be reachable from your network. Bunjang and Joonggonara load listings with JavaScript, so the skill
  reads them with a small in-page script.

## Notes

- Used prices are **asking prices**, not completed sales.
- Prices change daily; check again before buying.
- Site layouts change. If a search comes back empty, the URL or the listing selector in `SKILL.md` may need updating.
