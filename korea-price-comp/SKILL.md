---
name: korea-price-comp
description: Compare current Korean prices (KRW) for anything — food and groceries, household goods, electronics, PC parts — new on Danawa and Coupang, and used on Bunjang and Joonggonara (recent listings only), including per-unit prices, to find the cheapest sensible option and save money. Use when the user asks what something costs, where it is cheapest, whether to buy new or used, or to compare products, in Korea or in won (원, 가격비교, 가격 비교, 최저가, 시세, 중고 시세, 얼마, 싸게, 다나와, 쿠팡, 번개장터, 중고나라, 당근).
---

# Korean price comparison

The user lives in Korea and uses this to save money. Always report prices in **Korean won (원)**, never dollars.
Korean store prices include VAT. Never quote prices from memory or from foreign sites converted to won: check the
sites live, every time.

## Browser

Use the built-in browser (`mcp__Claude_Browser__*`) by default; use Claude in Chrome only if the user asks for it
and it is connected. Danawa reads fine with `get_page_text`. Coupang, Bunjang and Joonggonara render listings with
JavaScript: extract them with `javascript_tool` (snippets below).

## Pick the sources by item type

| Item | Sources |
|---|---|
| Food, groceries, drinks, household goods (생필품) | Danawa + Coupang. **No used market.** |
| Electronics, PC parts, appliances, furniture, games, other durable goods | Danawa + Coupang (new) and Bunjang + Joonggonara (used) |
| Something the user says they want used | Bunjang + Joonggonara first, Danawa/Coupang for the new price to compare |

Use short, specific queries (brand + product + size/capacity), e.g. `신라면 120g`, `햇반 210g`, `5060ti 16gb`.

## 1. Danawa (new; works for food and general goods too)

`https://search.danawa.com/dsearch.php?query=<URL-encoded query>&tab=goods` (add `&sort=lowPrice` for cheapest
first). Read with `get_page_text` (max_chars ~15000).

- Each product shows its lowest price and **how many malls ("N몰")** sell it. Prices sold at many malls are the
  real price; treat listings at only 1–2 malls as unreliable (often stale or nearly sold out) and mention them
  separately as "check stock".
- **Per-unit prices:** Danawa lists pack sizes with a unit price (e.g. `20개 715원/1개`, `원/1GB`, `원/100g`). Use
  them to find the cheapest per unit, and say which pack size gives it. Very small packs often look cheap per unit
  only because **shipping is not included** — check the shipping cost (배송비) before calling one cheapest.
- Skip ads (광고), whole PCs/laptops when looking for a part, and overseas direct-import listings (no mall count,
  odd English titles). If something only appears as overseas imports, say it is not sold in Korean retail.

## 2. Coupang (new)

`https://www.coupang.com/np/search?q=<URL-encoded query>`
```js
await new Promise(r=>setTimeout(r,3500));[...new Set([...document.querySelectorAll('a[href*="/vp/products/"]')].map(e=>e.innerText.replace(/\s+/g,' ').trim()).filter(t=>/원/.test(t)))].slice(0,20)
```

- Report the **sale price** (the lower number), not the crossed-out "original" price; Coupang's discount
  percentages are often against an inflated list price. Note delivery (로켓배송/내일 도착), unit price if shown
  (e.g. `100g당`, `1개당`), and "N개 남음" low stock. Skip items marked 광고 when they are not the item asked for.
- **Coupang often blocks automated browsing** (HTTP 403, "요청하신 페이지의 사용권한이 없습니다"). If that page
  appears, do not retry or try to get around it: say Coupang was blocked this time, give the search link so the
  user can check it themselves, and continue with the other sources.

## 3. Used — Bunjang and Joonggonara (durable goods only, recent only)

Bunjang: `https://m.bunjang.co.kr/search/products?q=<query>&order=date`
```js
await new Promise(r=>setTimeout(r,2500));[...document.querySelectorAll('a[href*="/products/"]')].map(a=>a.innerText.replace(/\s+/g,' ').trim()).filter(t=>/원/.test(t)).slice(0,30)
```

Joonggonara: `https://web.joongna.com/search/<query>?sort=RECENT_SORT`
```js
await new Promise(r=>setTimeout(r,2500));[...document.querySelectorAll('a[href*="/product/"]')].map(a=>a.innerText.replace(/\s+/g,' ').trim()).filter(t=>/원/.test(t)).slice(0,30)
```

Filter the listings:

- **Recency:** keep listings posted within about **7 days** ("N분/시간/일 전"). Ignore "N달 전" or undated ones.
- **Buy posts (삽니다/구매합니다):** not sale prices; mention them only as the price floor buyers expect.
- **Bundles and sets** (e.g. whole PCs: 본체, 반본체; "일괄"): exclude unless asked.
- **Variant check:** make sure the listing states the right model/size/capacity; flag listings that don't.
- Unopened (미개봉) items priced near the new price are not a saving — say so.
- Unusually cheap listings can be real but are typical of scams: flag them.

## Category notes

- **Food/groceries:** compare per unit (개당, 100g당, 1L당), not per listing. Watch expiry dates on clearance deals
  (유통기한 임박), and whether the price needs a membership (와우 회원가, 쿠폰).
- **PC parts:** for RAM exclude server memory (서버용, ECC, REG/RDIMM) and laptop memory (노트북용, SO-DIMM) unless
  asked. For GPUs check the VRAM size (8GB vs 16GB). If memory holds the user's build (board slots, PSU, CPU),
  check compatibility.

## 4. Report

Lead with the answer: the cheapest sensible option (where, how much, which pack size), and how much it saves versus
the typical price. Then:

- A table per item: product, price, unit price (when relevant), source, and mall count (Danawa) or how recent
  (used) or delivery (Coupang).
- The typical range, and new vs used when both were checked; a total if several items were asked about.
- Say which sources were blocked or had no results.
- Say that prices change daily and used prices are asking prices, not completed sales.
- When recommending used: meet in person and test it, use the platform's safe payment (번개장터 번개케어,
  중고나라 안전결제) instead of bank transfer upfront, check warranty and serial number.
