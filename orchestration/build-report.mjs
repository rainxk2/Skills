// Builds the operator's final report from the working files the Orchestrator wrote:
//   node build-report.mjs RUNDIR [--pr NUMBER ...] [--video N=PATH ...]
// Reads RUNDIR/report.html (and RUNDIR/report.excalidraw when there is one) and writes, in RUNDIR/report/:
//   report_1.png …  one picture per part: each task <section> in order, then the diagram
//   report.pdf      the same parts, one per page, each page exactly the size of its part;
//                   named report-pr_143_144.pdf when the run's pull requests are given
//   report.docx     a Word file with the same parts, one picture per page, named like the PDF
//                   (needs pandoc; without it the PDF and pictures are still built)
//   vreport_N.ext   a copy of the video given for part N (`--video 2=tasks/t002/demo.webm`)
// then removes the two working files, so the run keeps only finished things. Anything on the page
// outside a task <section> and the diagram (a title, a footer) is left out.
//
// Diagrams are drawn by Excalidraw's own code. A task's diagram goes where the page has
// `<div data-excalidraw="tasks/T001/report/pipeline.excalidraw"></div>`; the optional whole-run
// diagram (report.excalidraw) goes where the page has `<div id="diagram"></div>`, else at the end.
// ORCHESTRATION_BROWSER names the browser to use ("none" means none is available). Everything runs in a headless Edge or Chrome, and the
// diagram's code comes from esm.sh, so building needs a connection. Exit code 2 means it could not
// be built here (no browser, no connection); nothing is written or removed.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert";
import { findPandoc } from "../committee/lib/research.mjs";

const LIB = "https://esm.sh/@excalidraw/excalidraw@0.18.0/dist/prod/";
const BROWSERS = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];
const WIDTH = 1100; // layout width of every part, in CSS pixels
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Thrown for "cannot be built on this machine right now"; everything else is a real defect.
const unavailable = (why) => Object.assign(new Error(why), { unavailable: true });

const [runDir, ...rest] = process.argv.slice(2);
assert(runDir, "usage: node build-report.mjs RUNDIR [--pr NUMBER ...] [--video N=PATH ...]");
const videos = [];
const prs = new Set();
for (let i = 0; i < rest.length; i += 2) {
  const [flag, value = ""] = rest.slice(i, i + 2);
  const video = flag === "--video" && /^(\d+)=(.+)$/.exec(value);
  if (flag === "--pr" && /^\d+$/.test(value)) {
    prs.add(Number(value));
  } else if (video) {
    const file = path.resolve(runDir, video[2]);
    assert(existsSync(file), `video not found: ${file}`);
    videos.push({ part: Number(video[1]), file });
  } else {
    assert.fail(`unknown argument: ${flag} ${value} (expected --pr NUMBER or --video N=PATH)`);
  }
}
// The PDF carries the run's pull requests in its name, smallest first.
const baseName = prs.size ? `report-pr_${[...prs].sort((a, b) => a - b).join("_")}` : "report";
const pdfName = `${baseName}.pdf`;
const docxName = `${baseName}.docx`;
const htmlPath = path.join(runDir, "report.html");
const scenePath = path.join(runDir, "report.excalidraw");
const outDir = path.join(runDir, "report");
// The operator wants the diagrams hand-drawn, whatever the scene says: sketchy lines and the
// handwriting font (5 is Excalifont; Excalidraw adds its handwriting fallback for Korean).
function loadScene(file) {
  const scene = JSON.parse(readFileSync(file, "utf8"));
  assert(Array.isArray(scene.elements) && scene.elements.length > 0, `${file}: no elements`);
  for (const e of scene.elements) {
    if (!e.roughness) e.roughness = 1;
    if (e.type === "text") e.fontFamily = 5;
  }
  return scene;
}
let html = readFileSync(htmlPath, "utf8");
const slot = '<div id="diagram"></div>';
const scenes = [];
// Task diagrams, in page order. Each placeholder becomes <div data-diagram="N"></div>.
html = html.replace(/<div\s+data-excalidraw="([^"]+)"\s*>\s*<\/div>/g, (_, rel) => {
  const file = path.resolve(runDir, rel);
  assert(existsSync(file), `${htmlPath}: diagram not found: ${rel}`);
  scenes.push(loadScene(file));
  return `<div data-diagram="${scenes.length - 1}"></div>`;
});
if (existsSync(scenePath)) {
  scenes.push(loadScene(scenePath));
  const at = html.includes(slot) ? html.indexOf(slot) : html.lastIndexOf("</body>") >= 0 ? html.lastIndexOf("</body>") : html.length;
  html = html.slice(0, at) + `<div id="diagram"><div data-diagram="${scenes.length - 1}"></div></div>` + html.slice(at + (html.includes(slot) ? slot.length : 0));
}

// The page that draws the diagrams: it leaves the pictures, or why it failed, in window.__diagram.
const drawPage = `<!doctype html><meta charset="utf-8">
<script type="application/json" id="scenes">${JSON.stringify(scenes).replace(/</g, "\\u003c")}</script>
<script type="importmap">{"imports":{"react":"https://esm.sh/react@19.0.0","react/jsx-runtime":"https://esm.sh/react@19.0.0/jsx-runtime","react-dom":"https://esm.sh/react-dom@19.0.0"}}</script>
<script type="module">
try {
  window.EXCALIDRAW_ASSET_PATH = "${LIB}";
  const { exportToSvg } = await import("${LIB}index.js?external=react,react-dom");
  const scenes = JSON.parse(document.getElementById("scenes").textContent);
  const svgs = [];
  for (const scene of scenes) {
    const svg = await exportToSvg({
      elements: scene.elements,
      appState: { ...scene.appState, exportBackground: true },
      files: scene.files || {},
    });
    svg.style.cssText = "max-width:100%;height:auto";
    svgs.push(svg.outerHTML);
  }
  window.__diagram = { svgs };
} catch (e) {
  window.__diagram = { error: String(e) };
}
</script>`;

// Lays the report out as a stack of parts, each in its own box of fixed width, and gives every box
// a print page of exactly its own size. The pictures and the PDF pages are then the same boxes, so
// no part is ever split across pages or left with a half-empty page.
const LAYOUT = `(async () => {
  await document.fonts.ready;
  await Promise.all([...document.images].map((i) => i.complete ? 0 : new Promise((r) => { i.onload = i.onerror = r; })));
  const missing = [...document.images].filter((i) => !i.naturalWidth).map((i) => i.getAttribute("src"));
  const found = [...document.querySelectorAll("section, #diagram")].filter((e) => !e.parentElement.closest("section, #diagram"));
  const background = getComputedStyle(document.body).backgroundColor;
  const boxes = found.map((part) => {
    const box = document.createElement("div");
    box.className = "report-page";
    part.replaceWith(box);
    box.append(part);
    return box;
  });
  // Everything that is not a part or an ancestor of one is left out, and the ancestors lose their
  // own spacing so the boxes stack edge to edge.
  const keep = new Set();
  for (const box of boxes) for (let e = box.parentElement; e; e = e.parentElement) keep.add(e);
  for (const a of keep) {
    a.style.cssText += ";display:block!important;margin:0!important;padding:0!important;border:0!important;width:auto!important;max-width:none!important;min-height:0!important";
    for (const c of a.children) if (!keep.has(c) && !boxes.includes(c)) c.style.setProperty("display", "none", "important");
  }
  const style = document.createElement("style");
  style.textContent = ".report-page{box-sizing:border-box;width:${WIDTH}px;padding:24px;overflow:hidden;break-before:page;break-inside:avoid;background:" +
    (background === "rgba(0, 0, 0, 0)" ? "#ffffff" : background) + "}.report-page>*{margin:0!important;max-width:none!important}";
  document.head.append(style);
  const pages = boxes.map((box, i) => {
    const height = Math.ceil(box.getBoundingClientRect().height);
    box.style.height = height + "px";
    box.style.page = "part" + i;
    style.textContent += "@page part" + i + "{size:${WIDTH}px " + height + "px;margin:0}";
    const r = box.getBoundingClientRect();
    return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height };
  });
  return JSON.stringify({ pages, missing, total: document.documentElement.scrollHeight });
})()`;

async function build() {
  const wanted = process.env.ORCHESTRATION_BROWSER;
  const browser = wanted ? (wanted !== "none" && existsSync(wanted) ? wanted : null) : BROWSERS.find((p) => existsSync(p));
  if (!browser) throw unavailable("no Edge or Chrome found");
  const work = mkdtempSync(path.join(os.tmpdir(), "build-report-"));
  // Beside report.html, so its relative picture paths still resolve.
  const page = path.join(runDir, ".report-build.html");
  writeFileSync(path.join(work, "draw.html"), drawPage);
  // Chrome refuses to start as root without --no-sandbox (containers and CI run as root).
  const rootOnly = typeof process.getuid === "function" && process.getuid() === 0 ? ["--no-sandbox"] : [];
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const viaProxy = proxy ? [`--proxy-server=${proxy.replace(/\/\/[^@/]*@/, "//")}`] : [];
  const proc = spawn(browser, ["--headless=new", "--disable-gpu", "--no-first-run", ...rootOnly, ...viaProxy, "--remote-debugging-port=0", `--user-data-dir=${path.join(work, "profile")}`, pathToFileURL(path.join(work, "draw.html")).href], { stdio: "ignore", windowsHide: true });
  try {
    // The browser writes the debugging port it picked into its profile.
    const portFile = path.join(work, "profile", "DevToolsActivePort");
    for (let i = 0; i < 40 && !existsSync(portFile); i++) await sleep(250);
    if (!existsSync(portFile)) throw unavailable("the browser did not start");
    const port = readFileSync(portFile, "utf8").split("\n")[0].trim();
    let target;
    for (let i = 0; i < 20 && !target; i++) {
      target = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === "page")).catch(() => null);
      if (!target) await sleep(250);
    }
    if (!target) throw unavailable("the browser opened no page");
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(unavailable("no connection to the browser")); });
    let seq = 0;
    const waiting = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d); waiting.delete(d.id); };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      waiting.set(++seq, (d) => (d.error ? reject(new Error(`${method}: ${d.error.message}`)) : resolve(d.result)));
      ws.send(JSON.stringify({ id: seq, method, params }));
    });
    // A page that is still loading has no context to evaluate in; that reads as "not yet".
    const evaluate = (expression) => send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }).then((r) => r.result?.value, () => undefined);

    let svgs = [];
    if (scenes.length) {
      let drawn = null;
      for (let i = 0; i < 120 && !drawn?.svgs; i++) {
        drawn = JSON.parse((await evaluate("JSON.stringify(window.__diagram || null)")) || "null");
        if (drawn?.error) throw unavailable(`the diagrams could not be drawn: ${drawn.error} (is there a connection?)`);
        if (!drawn?.svgs) await sleep(500);
      }
      if (!drawn?.svgs) throw unavailable("the diagrams were not drawn within 60 seconds (is there a connection?)");
      svgs = drawn.svgs;
    }

    writeFileSync(page, html.replace(/<div data-diagram="(\d+)"><\/div>/g, (_, n) => `<div class="diagram">${svgs[Number(n)]}</div>`));
    await send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: 900, deviceScaleFactor: 2, mobile: false });
    // The PDF uses the page's screen look, so its pages match the pictures.
    await send("Emulation.setEmulatedMedia", { media: "screen" });
    await send("Page.navigate", { url: pathToFileURL(page).href });
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      ready = (await evaluate(`location.href.endsWith(".report-build.html") && document.readyState === "complete"`)) === true;
      if (!ready) await sleep(250);
    }
    assert(ready, "the report page did not load");
    const { pages, missing, total } = JSON.parse(await evaluate(LAYOUT));
    assert.equal(missing.length, 0, `${htmlPath}: pictures not found: ${missing.join(", ")}`);
    assert(pages.length > 0, `${htmlPath}: no task <section> and no diagram to report`);
    for (const v of videos) assert(v.part >= 1 && v.part <= pages.length, `--video ${v.part}=…: the report has parts 1 to ${pages.length}`);

    // One window as tall as the whole stack, so every part can be captured where it lies.
    // shortcut: capped at 15000px; capture taller reports part by part with a scroll.
    await send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: Math.min(15000, Math.ceil(total)), deviceScaleFactor: 2, mobile: false });
    const shots = [];
    for (const clip of pages) shots.push((await send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 1 } })).data);
    const pdf = (await send("Page.printToPDF", { printBackground: true, preferCSSPageSize: true })).data;

    mkdirSync(outDir, { recursive: true });
    for (const name of readdirSync(outDir)) if (/^(report_\d+\.png|report(-pr[_\d]+)?\.(pdf|docx)|vreport_\d+\.\w+)$/.test(name)) rmSync(path.join(outDir, name));
    shots.forEach((data, i) => writeFileSync(path.join(outDir, `report_${i + 1}.png`), Buffer.from(data, "base64")));
    writeFileSync(path.join(outDir, pdfName), Buffer.from(pdf, "base64"));
    for (const v of videos) copyFileSync(v.file, path.join(outDir, `vreport_${v.part}${path.extname(v.file)}`));
    return pages;
  } finally {
    proc.kill();
    await sleep(300);
    rmSync(page, { force: true });
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// The Word file: each part's picture on its own page, scaled to fit the page (6.5 x 9 inches).
function buildDocx(pages) {
  const pandoc = findPandoc();
  if (!pandoc) return "no Word file (pandoc was not found)";
  const md = path.join(outDir, ".report-docx.md");
  const parts = pages.map((p, i) => {
    const width = Math.min(6.5, (9 * p.width) / p.height).toFixed(2);
    return `![](report_${i + 1}.png){width=${width}in}`;
  });
  writeFileSync(md, parts.join('\n\n```{=openxml}\n<w:p><w:r><w:br w:type="page"/></w:r></w:p>\n```\n\n') + "\n");
  const r = spawnSync(pandoc, [md, "-f", "markdown", "-o", docxName, "--resource-path", outDir], { cwd: outDir, encoding: "utf8", windowsHide: true, timeout: 300000 });
  rmSync(md, { force: true });
  return r.status === 0 && existsSync(path.join(outDir, docxName)) ? docxName : `no Word file (pandoc failed: ${(r.stderr || r.error?.message || "").trim().slice(0, 200)})`;
}

try {
  const pages = await build();
  const count = pages.length;
  const docx = buildDocx(pages);
  rmSync(htmlPath);
  rmSync(scenePath, { force: true });
  console.log(`report built in ${outDir}: ${pdfName}, ${docx}, report_1.png to report_${count}.png${videos.length ? `, ${videos.length} video(s)` : ""}`);
} catch (e) {
  if (!e.unavailable) throw e;
  console.error(`report not built: ${e.message}`);
  process.exit(2);
}
