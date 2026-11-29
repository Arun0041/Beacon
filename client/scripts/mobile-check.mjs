/* global process, console, document, window */

/**
 * Mobile responsiveness check — real browser, real viewports.
 *
 * Boots a Playwright chromium context at iPhone (390x844) and small-Android
 * (360x740) sizes, walks the citizen field app and the (authed) command
 * console, and asserts every page has NO document-level horizontal overflow:
 *
 *   document.documentElement.scrollWidth <= window.innerWidth + 2
 *
 * Wide tables must scroll inside their own overflow-x container — this check
 * only fails when the PAGE itself overflows. Run with the built preview
 * (port 4173) and the API (port 8787) already up:
 *
 *   npm run build -w client && npm run preview -w client &
 *   BEACON_LOGIN_MAX=200 npm run dev -w server &
 *   node client/scripts/mobile-check.mjs
 *
 * Evidence screenshots land in e2e/mobile-*.png.
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.MOBILE_CHECK_BASE ?? "http://localhost:4173";
const ADMIN_USER = process.env.MOBILE_CHECK_USER ?? "admin";
const ADMIN_PASS = process.env.MOBILE_CHECK_PASS ?? "demo-only-password";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOT_DIR = resolve(ROOT, "e2e");

// [path, needsLogin, screenshot]
const FIELD_PAGES = [
  ["/", false, "mobile-home.png"],
  ["/profile", false, null],
  ["/chat", false, "mobile-chat.png"],
  ["/family", false, null],
  ["/missing", false, null],
  ["/map", false, null],
  ["/offline-map", false, null],
  ["/wiki", false, null],
  ["/preparedness", false, null],
];

const DASH_PAGES = [
  ["/dashboard", true, "mobile-dashboard.png"],
  ["/dashboard/sos", true, null],
  ["/dashboard/shelters", true, null],
  ["/dashboard/relief", true, null],
  ["/dashboard/missions", true, null],
  ["/dashboard/analytics", true, null],
  ["/dashboard/hazards", true, null],
  ["/dashboard/hazards-verify", true, null],
  ["/dashboard/incidents", true, null],
  ["/dashboard/teams", true, null],
  ["/dashboard/alerts", true, null],
  ["/dashboard/volunteers", true, null],
  ["/dashboard/recovery", true, null],
  ["/dashboard/audit", true, null],
];

const VIEWPORTS = [
  { name: "iphone-390x844", width: 390, height: 844 },
  { name: "android-360x740", width: 360, height: 740 },
];

/**
 * `vite preview` proxies /api with changeOrigin, so the Host header arriving
 * at the portal is localhost:8787 while the browser's Origin is
 * localhost:4173 — the portal's CSRF same-origin guard then refuses every
 * browser API POST. The guard only fires when an Origin header exists, so
 * Origin-bearing requests are re-issued through the context's API request
 * (same cookie jar, no Origin header) and fulfilled back into the page —
 * mirroring same-origin behaviour rather than bypassing auth (SameSite=Strict
 * cookies still apply).
 */
async function stripOriginForApi(context) {
  await context.route("**/api/**", async (route) => {
    const req = route.request();
    const headers = { ...req.headers() };
    if (headers.origin === undefined) return route.continue();
    delete headers.origin;
    const resp = await context.request.fetch(req.url(), {
      method: req.method(),
      headers,
      data: req.postDataBuffer() ?? undefined,
      maxRedirects: 0,
    });
    const hopByHop = new Set([
      "content-encoding",
      "content-length",
      "transfer-encoding",
      "connection",
    ]);
    const respHeaders = resp.headersArray().filter((h) => !hopByHop.has(h.name.toLowerCase()));
    await route.fulfill({ status: resp.status(), headers: respHeaders, body: await resp.body() });
  });
}

/** Login through the real responder sign-in form (also exercises Login on mobile). */
async function loginAsAdmin(page) {
  await page.goto(`${BASE}/dashboard`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#dash-username", { timeout: 15000 });
  await page.fill("#dash-username", ADMIN_USER);
  await page.fill("#dash-password", ADMIN_PASS);
  await page.click('button[type="submit"]');
  // authed shell: mobile top bar (hamburger) on small viewports, sidebar on desktop
  await page.waitForSelector('[aria-label="Open navigation"]', { timeout: 20000 });
}

async function checkPage(page, path) {
  await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded" });
  // let the page settle: charts, map tiles, polling fetches
  await page.waitForTimeout(1200);
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
}

async function run() {
  mkdirSync(SHOT_DIR, { recursive: true });
  const browser = await chromium.launch();
  const results = [];
  let failed = 0;

  for (const vp of VIEWPORTS) {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await stripOriginForApi(context);
    const page = await context.newPage();

    // field app first (anonymous), then login once and walk the console
    for (const [path, , shot] of FIELD_PAGES) {
      const m = await checkPage(page, path);
      const ok = m.scrollWidth <= m.innerWidth + 2;
      if (!ok) failed++;
      results.push({ viewport: vp.name, path, ok, ...m });
      if (shot) {
        await page.screenshot({
          path: resolve(SHOT_DIR, shot.replace(".png", `-${vp.name}.png`)),
          fullPage: false,
        });
      }
    }

    await loginAsAdmin(page);
    for (const [path, , shot] of DASH_PAGES) {
      const m = await checkPage(page, path);
      const ok = m.scrollWidth <= m.innerWidth + 2;
      if (!ok) failed++;
      results.push({ viewport: vp.name, path, ok, ...m });
      if (shot) {
        await page.screenshot({
          path: resolve(SHOT_DIR, shot.replace(".png", `-${vp.name}.png`)),
          fullPage: false,
        });
      }
    }

    await context.close();
  }

  await browser.close();

  console.log("\n=== Mobile overflow check (documentElement.scrollWidth <= innerWidth + 2) ===");
  for (const r of results) {
    const mark = r.ok ? "PASS" : "FAIL";
    console.log(
      `${mark}  ${r.viewport.padEnd(18)} ${r.path.padEnd(26)} scroll=${r.scrollWidth} inner=${r.innerWidth}`,
    );
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} checks passed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error("mobile-check crashed:", err);
  process.exit(1);
});
