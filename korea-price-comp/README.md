# korea-price-comp

[English](#english) · [한국어](#한국어)

## English

A Claude Code skill that compares **current Korean prices for anything** (food and groceries, household goods,
electronics, PC parts) and reports them in **Korean won (원)**, so you can find the cheapest sensible option and
save money.

| Source | Used for |
|---|---|
| [Danawa (다나와)](https://www.danawa.com) | New prices, with per-unit prices and pack sizes |
| [Coupang (쿠팡)](https://www.coupang.com) | New prices and delivery times |
| [Bunjang (번개장터)](https://m.bunjang.co.kr) | Used prices, recent listings only (about the last 7 days) |
| [Joonggonara (중고나라)](https://web.joongna.com) | Used prices, recent listings only (about the last 7 days) |

Food and household goods are checked on Danawa and Coupang only, since there's no sensible used market for them.
Prices are checked live in a browser every time, never from memory or converted from foreign prices.

### Install

Copy the folder into your personal skills directory:

```bash
cp -R korea-price-comp ~/.claude/skills/
```

Claude Code picks it up in new sessions.

### Usage

Run it as a command:

```text
/korea-price-comp 신라면 40봉
```

Or just ask in a normal message. Korean keywords work too:

- `햇반 210g 최저가 알려줘`
- `신라면 가격비교`
- `5060ti 16gb 중고 시세`
- `에어팟 프로 얼마야?`
- "Where's the cheapest place to buy coffee capsules?"

Trigger words include 가격비교, 가격 비교, 최저가, 시세, 중고 시세, 얼마, 싸게, 다나와, 쿠팡, 번개장터, 중고나라
and 당근.

### What it does

1. **Picks the sources** by item type: food and household goods on Danawa and Coupang; electronics and other
   durable goods also on Bunjang and Joonggonara.
2. **Danawa:** uses products sold at many stores as the real price, compares **per-unit prices** (per item, per
   100 g, per GB) across pack sizes, checks shipping, and skips ads and overseas direct imports.
3. **Coupang:** reads the actual sale price (not the inflated "original" price), delivery, unit price and stock.
4. **Used markets:** sorts by newest, keeps listings from about the last 7 days, and filters out buying posts
   (삽니다), bundles and whole PCs, listings missing the size or model, and suspiciously cheap (possible scam)
   listings.
5. **Reports** in won: the cheapest sensible option and how much it saves, a table per item, the typical range,
   new vs used, a total for several items, and tips for buying used safely.

### Requirements

- Claude Code with a browser: the desktop app's built-in browser (default) or Claude in Chrome.
- The sites must be reachable from your network. Coupang, Bunjang and Joonggonara load listings with JavaScript, so
  the skill reads them with a small in-page script.

### Notes

- **Coupang often blocks automated browsing** (an "access denied" page). When that happens the skill says so,
  gives you the search link to check yourself, and continues with the other sites. It does not try to get around
  the block.
- Used prices are **asking prices**, not completed sales.
- Prices change daily; check again before buying.
- Site layouts change. If a search comes back empty, the URL or the listing selector in `SKILL.md` may need updating.

---

## 한국어

**식품·생필품, 생활용품, 전자제품, PC 부품 등 무엇이든 현재 국내 가격**을 비교해 **원화(원)** 로 알려주는 Claude Code
스킬입니다. 가장 합리적인 최저가를 찾아 돈을 아끼는 데 쓰세요.

| 사이트 | 용도 |
|---|---|
| [다나와](https://www.danawa.com) | 새 제품 가격, 단위 가격과 묶음 단위 비교 |
| [쿠팡](https://www.coupang.com) | 새 제품 가격과 배송 일정 |
| [번개장터](https://m.bunjang.co.kr) | 중고 가격 — 최근 매물(약 7일 이내)만 |
| [중고나라](https://web.joongna.com) | 중고 가격 — 최근 매물(약 7일 이내)만 |

식품과 생필품은 중고 거래가 의미 없으니 다나와와 쿠팡에서만 확인합니다. 가격은 매번 브라우저에서 실시간으로
확인하며, 기억에 의존하거나 해외 가격을 환산하지 않습니다.

### 설치

폴더를 개인 스킬 폴더에 복사하세요.

```bash
cp -R korea-price-comp ~/.claude/skills/
```

새 세션부터 Claude Code가 자동으로 인식합니다.

### 사용법

명령어로 실행:

```text
/korea-price-comp 신라면 40봉
```

또는 평소처럼 메시지로 물어보면 됩니다. 한국어 키워드도 인식합니다.

- `햇반 210g 최저가 알려줘`
- `신라면 가격비교`
- `5060ti 16gb 중고 시세`
- `에어팟 프로 얼마야?`
- `커피 캡슐 어디서 사는 게 제일 싸?`

인식하는 키워드: 가격비교, 가격 비교, 최저가, 시세, 중고 시세, 얼마, 싸게, 다나와, 쿠팡, 번개장터, 중고나라, 당근

### 동작 방식

1. **상품 종류에 맞게 사이트 선택:** 식품·생필품은 다나와와 쿠팡, 전자제품 등 오래 쓰는 물건은 번개장터와
   중고나라도 함께 확인합니다.
2. **다나와:** 여러 쇼핑몰에서 판매 중인 가격을 실제 가격으로 보고, 묶음 크기별 **단위 가격**(개당, 100g당,
   1GB당)을 비교하며 배송비도 확인합니다. 광고와 해외 직구 상품은 제외합니다.
3. **쿠팡:** 부풀려진 "정가"가 아닌 실제 판매가, 배송 일정, 단위 가격, 재고를 읽습니다.
4. **중고 시장:** 최신순으로 정렬해 약 7일 이내 매물만 보고, 삽니다 글, 묶음·완본체, 모델이나 용량이 없는 매물,
   사기가 의심될 만큼 싼 매물을 걸러냅니다.
5. **결과 보고(원화):** 가장 합리적인 최저가와 절약 금액, 상품별 표, 일반적인 가격대, 새 제품과 중고 비교, 여러
   상품의 합계, 안전한 중고 거래 팁.

### 필요 사항

- 브라우저를 쓸 수 있는 Claude Code: 데스크탑 앱의 내장 브라우저(기본) 또는 Claude in Chrome.
- 사용하는 네트워크에서 각 사이트에 접속할 수 있어야 합니다. 쿠팡, 번개장터, 중고나라는 매물을 JavaScript로
  불러오기 때문에, 페이지 안에서 작은 스크립트로 매물을 읽습니다.

### 참고

- **쿠팡은 자동 접속을 자주 차단합니다** ("요청하신 페이지의 사용권한이 없습니다" 페이지). 차단되면 스킬이
  그 사실을 알려주고 직접 확인할 수 있는 검색 링크를 준 뒤, 다른 사이트로 계속 진행합니다. 차단을 우회하지
  않습니다.
- 중고 가격은 실제 거래가가 아니라 **판매 희망가**입니다.
- 가격은 매일 바뀌니 구매 직전에 다시 확인하세요.
- 사이트 구조가 바뀔 수 있습니다. 검색 결과가 비어 있으면 `SKILL.md`의 URL이나 매물 선택자를 고쳐야 할 수 있습니다.
