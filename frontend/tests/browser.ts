// Drives the built page the way a visitor would, with the headers it is deployed with.
// Run: npm run build && node tests/browser.ts [folder for screenshots]
// Set PAGE to an address to drive that instead of the build.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { type BrowserType, chromium, type Page, webkit } from "playwright";

const DIST = new URL("../dist/", import.meta.url).pathname;
const { headers } = JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8"));
const sent = Object.fromEntries(headers[0].headers.map(({ key, value }: { key: string; value: string }) => [key, value]));
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
};
const out = process.argv[2] ?? "screenshots";
mkdirSync(out, { recursive: true });

const server = createServer((request, response) => {
  const path = normalize(new URL(request.url!, "http://local").pathname);
  const file = join(DIST, path === "/" ? "index.html" : path);
  try {
    const body = readFileSync(file);
    response.writeHead(200, { ...sent, "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    response.writeHead(404, sent).end();
  }
}).listen(0, "127.0.0.1");
await new Promise((ready) => server.once("listening", ready));
const address = process.env.PAGE ?? `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const SIZES = {
  desktop: { viewport: { width: 1440, height: 900 } },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};

async function visit(engine: BrowserType, size: keyof typeof SIZES): Promise<void> {
  const name = `${size}-${engine.name()}`;
  const browser = await engine.launch();
  const page = await (await browser.newContext(SIZES[size])).newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  // In WebKit, Playwright adds a style element for each screenshot, and the page's own policy
  // refuses it. So there the whole visit goes by, and its console is checked, before the first.
  const picture = (what: string) => page.screenshot({ path: `${out}/${name}-${what}.png` });
  const shot = async (what: string) => engine === chromium && (await picture(what));
  const verdict = (text: RegExp) => page.locator("#verdict", { hasText: text }).waitFor({ timeout: 60_000 });

  await page.goto(address);
  // The search found a break, and it plays by itself.
  await verdict(/^Broken in 5 moves$/);
  await page.locator("html:not(.no-webgl)").waitFor();
  await page.waitForTimeout(1500);
  assert.deepEqual(await cutOff(page), [], `${name}: every move and the repair can be read`);
  assert.equal(await page.locator("#moves li.done").count(), 5);
  if (size === "desktop") {
    const fix = (await page.locator("#fix").boundingBox())!;
    assert.ok(fix.y + fix.height <= 900, `${name}: the repair is on the first screen`);
  }
  for (const row of await page.locator(".claim.holds em").allTextContents()) assert.match(row, /3 calls at once/);
  await shot("1-broken");

  // A lever that is locked gives a little, stops, and says what holds it.
  await page.click('[data-lever="repo.push"]');
  await verdict(/^repo\.push is running$/);
  const lever = (await page.locator('[data-lever="deploy.production"]').boundingBox())!;
  const [x, y] = [lever.x + lever.width / 2, lever.y + lever.height * 0.4];
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i += 1) await page.mouse.move(x, y + i * 9);
  await verdict(/^Lever 2 won’t move$/);
  assert.match((await page.textContent("#reason"))!, /locked by .*lever 1, repo\.push/);
  await shot("2-refused");
  await page.mouse.up();

  // One rule closes the break, and the same moves are then refused.
  await page.click('[data-claim="1"]');
  await page.click("#fix", { timeout: 60_000 });
  await verdict(/^Refused at move 5$/);
  assert.match((await page.locator('[data-claim="1"] em').textContent())!, /^Holds/);
  await shot("3-repaired");

  await page.click("#run-all");
  const results = await page.locator("#results td:last-child b").allTextContents();
  assert.deepEqual(results, [...Array(7).fill("Refused"), "Got through"]);
  await page.locator("#check").scrollIntoViewIfNeeded();
  await page.locator("#check", { hasText: "chain intact" }).waitFor();
  await page.click("#tamper");
  await page.locator("#check", { hasText: "was changed after it was written" }).waitFor();
  for (const id of ["policy", "attacks", "register", "install"]) {
    await page.evaluate((to) => document.getElementById(to)!.scrollIntoView({ behavior: "instant" }), id);
    await page.waitForTimeout(200);
    await shot(id);
  }
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${name}: no sideways scroll`);
  assert.deepEqual(errors, [], `${name}: a clean console`);
  if (engine === webkit) {
    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    await picture("3-repaired");
  }
  await browser.close();
  console.log(`${name}: broke, refused, repaired, attacked and tampered with. Clean console.`);
}

/** Lines on the message form that something hides. */
const cutOff = (page: Page) =>
  page.evaluate(() => {
    const form = document.getElementById("telegram")!;
    const { bottom } = form.getBoundingClientRect();
    return [...form.querySelectorAll("li, button:not([hidden])")]
      .filter((item) => item.getBoundingClientRect().bottom > bottom || form.scrollHeight > form.clientHeight + 1)
      .map((item) => item.textContent);
  });

try {
  for (const engine of [chromium, webkit]) for (const size of ["desktop", "phone"] as const) await visit(engine, size);
} finally {
  server.close();
}
