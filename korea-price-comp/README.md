# korea-price-comp

[English](#english) · [한국어](#한국어)

## English

A Claude Code skill that checks **current Korean prices for PC parts** (GPUs, RAM, CPUs, SSDs) and reports them in
**Korean won (원)**:

- **New:** [Danawa (다나와)](https://www.danawa.com)
- **Used:** [Bunjang (번개장터)](https://m.bunjang.co.kr) and [Joonggonara (중고나라)](https://web.joongna.com),
  recent listings only (about the last 7 days)

Prices are checked live in a browser every time, never from memory or converted from US prices.

### Install

Copy the folder into your personal skills directory:

```bash
cp -R korea-price-comp ~/.claude/skills/
```

Claude Code picks it up in new sessions.

### Usage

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

### What it does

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

### Requirements

- Claude Code with a browser: the desktop app's built-in browser (default) or Claude in Chrome.
- The sites must be reachable from your network. Bunjang and Joonggonara load listings with JavaScript, so the skill
  reads them with a small in-page script.

### Notes

- Used prices are **asking prices**, not completed sales.
- Prices change daily; check again before buying.
- Site layouts change. If a search comes back empty, the URL or the listing selector in `SKILL.md` may need updating.

---

## 한국어

**PC 부품(그래픽카드, 램, CPU, SSD)의 현재 국내 가격**을 확인해 **원화(원)** 로 알려주는 Claude Code 스킬입니다.

- **새 제품:** [다나와](https://www.danawa.com)
- **중고:** [번개장터](https://m.bunjang.co.kr), [중고나라](https://web.joongna.com) — 최근 매물(약 7일 이내)만

가격은 매번 브라우저에서 실시간으로 확인합니다. 기억에 의존하거나 미국 가격을 환산하지 않습니다.

### 설치

폴더를 개인 스킬 폴더에 복사하세요.

```bash
cp -R korea-price-comp ~/.claude/skills/
```

새 세션부터 Claude Code가 자동으로 인식합니다.

### 사용법

명령어로 실행:

```text
/korea-price-comp 5060ti 16gb
```

또는 평소처럼 메시지로 물어보면 됩니다. 한국어 키워드도 인식합니다.

- `5060ti 16gb 가격비교`
- `ddr4 32gb 중고 시세 알려줘`
- `5070 얼마야?`
- `4060 Ti 16GB 중고랑 5060 Ti 새 제품 중에 뭐가 나아?`

인식하는 키워드: 가격비교, 가격 비교, 시세, 중고 시세, 얼마, 다나와, 번개장터, 중고나라, 당근

### 동작 방식

1. **새 제품 가격(다나와):** 부품을 검색해 여러 쇼핑몰에서 판매 중인 제품을 실제 가격 기준으로 삼습니다. 1–2개
   몰에만 있는 싼 매물은 따로 표시하고, 광고·완본체·해외 직구 상품은 제외합니다.
2. **중고 가격(번개장터, 중고나라):** 최신순으로 정렬해 약 7일 이내 매물만 봅니다.
3. **제외하는 매물:**
   - 삽니다 / 구매합니다 글 (구매 희망가 참고용으로만 표시)
   - 완본체 (본체, 반본체)
   - 서버용 램(서버용, ECC, REG)과 노트북용 램 — 일반 데스크탑에 맞지 않음
   - 용량이 적혀 있지 않은 매물 (예: 그래픽카드 8GB/16GB 구분 불가)
   - 지나치게 싼 매물은 사기 가능성으로 표시
4. **결과 보고(원화):** 부품별 표(가격, 등록 시점, 사이트, 판매 몰 수), 일반적인 가격대, 중고와 새 제품 비교, 전체
   견적 합계, 중고 구매 시 주의사항.

### 필요 사항

- 브라우저를 쓸 수 있는 Claude Code: 데스크탑 앱의 내장 브라우저(기본) 또는 Claude in Chrome.
- 사용하는 네트워크에서 각 사이트에 접속할 수 있어야 합니다. 번개장터와 중고나라는 매물을 JavaScript로
  불러오기 때문에, 페이지 안에서 작은 스크립트로 매물을 읽습니다.

### 참고

- 중고 가격은 실제 거래가가 아니라 **판매 희망가**입니다.
- 가격은 매일 바뀌니 구매 직전에 다시 확인하세요.
- 사이트 구조가 바뀔 수 있습니다. 검색 결과가 비어 있으면 `SKILL.md`의 URL이나 매물 선택자를 고쳐야 할 수 있습니다.
