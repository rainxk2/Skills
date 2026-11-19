---
name: korea-price-comp
description: Check current Korean prices (KRW) for PC parts — GPUs, RAM, CPUs, SSDs — new on Danawa and used on Bunjang and Joonggonara, with recent listings only. Use when the user asks what a PC part costs, whether to buy new or used, or to compare parts/builds, in Korea or in won (원, 가격비교, 가격 비교, 시세, 중고 시세, 얼마, 다나와, 번개장터, 중고나라, 당근).
---

# Korean PC parts price check

The user lives in Korea. Always report prices in **Korean won (원)**, never dollars. Korean store prices already
include VAT. Never quote prices from memory or from US sites converted to won: check the sites live.

## Browser

Use the built-in browser (`mcp__Claude_Browser__*`) by default; use Claude in Chrome only if the user asks for it
and it is connected. Danawa reads fine with `get_page_text`. Bunjang and Joonggonara render listings with
JavaScript, so `get_page_text` comes back empty: extract them with `javascript_tool` (snippets below).

## 1. New prices — Danawa

Search: `https://search.danawa.com/dsearch.php?query=<URL-encoded query>&tab=goods`
(append `&sort=lowPrice` for cheapest first). Read with `get_page_text` (max_chars ~15000).

- Each product shows its lowest price and **how many malls ("N몰")** sell it. Treat listings at only 1–2 malls as
  unreliable (often stale or nearly sold out); report the price range of products sold at many malls as the real
  price, and mention cheap 1–2-mall listings separately as "check stock".
- Skip ads (광고), whole PCs (본체/조립PC/데스크탑), laptops, and overseas direct-import listings (no mall count,
  "무료배송"/"배송비" lines, odd English titles). If a part only appears as overseas imports, say it is discontinued
  in Korean retail.
- For RAM, note the per-GB price (원/1GB) and whether the price is for one stick or a kit (e.g. 32GB(16Gx2)).

## 2. Used prices — Bunjang and Joonggonara (recent only)

Bunjang: `https://m.bunjang.co.kr/search/products?q=<query>&order=date`
```js
await new Promise(r=>setTimeout(r,2500));[...document.querySelectorAll('a[href*="/products/"]')].map(a=>a.innerText.replace(/\s+/g,' ').trim()).filter(t=>/원/.test(t)).slice(0,30)
```

Joonggonara: `https://web.joongna.com/search/<query>?sort=RECENT_SORT`
```js
await new Promise(r=>setTimeout(r,2500));[...document.querySelectorAll('a[href*="/product/"]')].map(a=>a.innerText.replace(/\s+/g,' ').trim()).filter(t=>/원/.test(t)).slice(0,30)
```

Use short queries such as `5060ti 16gb`, `4060ti 16gb`, `ddr4 16gb 3200`. Then filter:

- **Recency:** keep listings posted within about **7 days** ("N분/시간/일 전"). Ignore anything posted weeks or
  months ago ("N달 전"), or with no visible time.
- **Buy posts (삽니다/구매합니다):** not sale prices; mention them only as the price floor buyers expect.
- **Whole PCs (본체, CPU/board combos, 반본체):** exclude.
- **Variant check:** make sure the listing states the right memory size (e.g. 16GB vs 8GB GPU) — flag listings
  that don't.
- **RAM:** exclude server memory (서버용, ECC, REG/RDIMM) and laptop memory (노트북용, SO-DIMM) unless asked;
  they do not work in a normal desktop board.
- Unopened (미개봉) cards priced near the new Danawa price are not a saving — say so.
- Unusually cheap listings (well below the cluster) can be real but are also typical of scams: flag them.

## 3. Report

Lead with the answer (typical price range and the cheapest sensible option). Then, per part:

- A table of listings: item, price, how recent, site (and mall count for Danawa).
- The typical range, used vs new difference, and a total for the build if several parts were asked about.
- Say clearly that used prices are asking prices, not completed sales, and that prices change daily.
- Used-buying tips when recommending used: meet in person and test 5–10 minutes (temps, artifacts), use the
  platform's safe payment (번개장터 번개케어, 중고나라 안전결제) rather than bank transfer upfront, check warranty
  sticker/serial and remaining official-importer warranty.

If memory holds the user's current build (motherboard slots, PSU, CPU), check compatibility in the advice
(e.g. RAM slot count, PSU headroom, PCIe generation).
