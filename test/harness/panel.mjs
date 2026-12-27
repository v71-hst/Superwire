// Opens the panel in headless Edge with a fake extension behind it. shot.mjs is the command line for this;
// a test can import openPanel and drive the page itself.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
const ORIGIN = "http://superwire.test";
const THEMES = { dark: "vscode-dark", light: "vscode-light", hc: "vscode-high-contrast", "hc-light": "vscode-high-contrast vscode-high-contrast-light" };

/** Lets the panel be opened while src/webview/map does not exist yet: it shows only the dots. */
const mapMayBeMissing = {
  name: "map-may-be-missing",
  setup(b) {
    b.onResolve({ filter: /\/map\/renderer$/ }, () =>
      existsSync(`${root}src/webview/map/renderer.ts`) ? undefined : { path: "missing", namespace: "missing-map" });
    b.onLoad({ filter: /.*/, namespace: "missing-map" }, () => ({
      contents: "const nothing = () => {}; export const createMapRenderer = async () => new Proxy({}, { get: (_, name) => name === 'then' ? undefined : nothing });",
    }));
  },
};

async function bundle(entry) {
  const result = await build({
    absWorkingDir: root, entryPoints: [entry], bundle: true, write: false, platform: "browser", format: "iife", target: "es2022",
    external: ["fs", "path"], loader: { ".css": "text" }, plugins: [mapMayBeMissing], logLevel: "error",
  });
  return result.outputFiles[0].text;
}

// VS Code puts these on every webview, and they are easy to be caught out by.
const VSCODE_STYLES = `
  html { scrollbar-color: #79797966 transparent; }
  body { overscroll-behavior-x: none; background-color: transparent; color: #ccc; font-family: "Segoe WPC", "Segoe UI", sans-serif; font-weight: normal; font-size: 13px; margin: 0; padding: 0 20px; }
  img, video { max-width: 100%; max-height: 100%; }
  a, a code { color: #4daafc; }
  a:focus, input:focus, select:focus, textarea:focus { outline: 1px solid -webkit-focus-ring-color; outline-offset: -1px; }
`;

const page = (theme, options) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-vscode'; script-src 'nonce-harness' 'wasm-unsafe-eval'; connect-src ${ORIGIN}/canvaskit.wasm;">
<style nonce="vscode">${VSCODE_STYLES}</style></head><body class="${THEMES[theme]}">
<script nonce="harness">window.harness = ${JSON.stringify(options).replaceAll("<", "\\u003c")};</script>
<script nonce="harness" src="${ORIGIN}/fake.js"></script><script nonce="harness" src="${ORIGIN}/webview.js"></script></body></html>`;

/**
 * @param {{ fixture?: string, route?: object, theme?: string, width?: number, height?: number, scale?: number, fail?: string[], reducedMotion?: boolean }} options
 * @returns the Playwright page, a list that collects console errors, and settle, check and close.
 */
export async function openPanel(options = {}) {
  const { fixture = "tidebreak", route, theme = "dark", width = 1280, height = 800, scale = 1, fail = [], reducedMotion = false } = options;
  if (!THEMES[theme]) throw new Error(`There is no theme called "${theme}". Choose from: ${Object.keys(THEMES).join(", ")}`);
  const [fake, webview, wasm] = await Promise.all([
    bundle("test/harness/fakeExtension.ts"), bundle("src/webview/main.ts"), readFile(`${root}node_modules/canvaskit-wasm/bin/canvaskit.wasm`),
  ]);
  const files = {
    "/": ["text/html", page(theme, { fixture, route, fail })],
    "/fake.js": ["text/javascript", fake], "/webview.js": ["text/javascript", webview], "/canvaskit.wasm": ["application/wasm", wasm],
  };
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const tab = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale, reducedMotion: reducedMotion ? "reduce" : "no-preference" });
    const errors = [];
    tab.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    tab.on("pageerror", (e) => errors.push(e.stack ?? e.message));
    await tab.route("**/*", (r) => {
      const file = files[new URL(r.request().url()).pathname];
      return file ? r.fulfill({ contentType: file[0], body: file[1] }) : r.fulfill({ status: 404 });
    });
    await tab.goto(`${ORIGIN}/`);
    const settle = () => settled(tab);
    await tab.waitForSelector(".screen .panel", { timeout: 10_000 }).catch(() => errors.push("The panel never appeared."));
    if (fixture !== "first-run" && fixture !== "loading") await tab.waitForSelector(".map.ready, .toast.error", { state: "attached", timeout: 15_000 }).catch(() => errors.push("The map never became ready."));
    await settle();
    return { page: tab, errors, settle, check: () => check(tab), close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** Waits for the fake extension to answer, then for motion that ends, then for the map to rest. */
async function settled(tab) {
  await tab.waitForTimeout(120);
  await tab.evaluate(() => Promise.allSettled(document.getAnimations().filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished)));
  await tab.waitForTimeout(450);
}

/** Things that are wrong on any screen: sideways overflow and text under 12 px. */
function check(tab) {
  return tab.evaluate(() => {
    const overflow = [], smallText = [];
    const name = (n) => {
      const text = (n.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
      return `${n.tagName.toLowerCase()}${n.className && typeof n.className === "string" ? `.${n.className.trim().replace(/\s+/g, ".")}` : ""}${text ? ` "${text}"` : ""}`;
    };
    const root = document.scrollingElement;
    if (root.scrollWidth > innerWidth) overflow.push(`the page is ${root.scrollWidth} px wide in a ${innerWidth} px tab`);
    for (const n of document.body.querySelectorAll("*")) {
      if (n.closest("svg, .visually-hidden, script, style") || !n.checkVisibility()) continue;
      const box = n.getBoundingClientRect(), style = getComputedStyle(n);
      if (box.width === 0) continue;
      if (box.right > innerWidth + 1 || box.left < -1) overflow.push(`${name(n)} runs from ${Math.round(box.left)} to ${Math.round(box.right)} px`);
      else if (n.textContent.trim() && n.clientWidth > 0 && n.scrollWidth > n.clientWidth + 1 && style.display !== "inline") overflow.push(`${name(n)} needs ${n.scrollWidth} px but has ${n.clientWidth}`);
      const hasText = [...n.childNodes].some((c) => c.nodeType === Node.TEXT_NODE && c.data.trim());
      if (hasText && parseFloat(style.fontSize) < 12) smallText.push(`${name(n)} is ${style.fontSize}`);
    }
    return { overflow, smallText };
  });
}
