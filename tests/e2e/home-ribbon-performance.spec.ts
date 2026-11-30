import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { enterTestSession } from "./session";

test("large photo ribbons request nearby thumbnails and load later photos on scroll", async ({ page }) => {
  await enterTestSession(page);
  const image = await readFile("tests/fixtures/photo.png");
  const requested = new Set<string>();
  await page.route("**/perf-ribbon-*.png", route => {
    requested.add(route.request().url());
    return route.fulfill({ contentType: "image/png", body: image });
  });
  await page.route("**/perf-display-*.png", route => route.fulfill({ contentType: "image/png", body: image }));
  await page.route("**/assets/travel-desk/desk.js*", async route => {
    const response = await route.fetch();
    const source = await response.text();
    const photos = Array.from({ length: 60 }, (_, index) => ({
      id: `perf-${index}`, albumId: "fixture", title: "性能测试照片",
      src: `/perf-ribbon-${index}.png`, full: `/perf-display-${index}.png`,
    }));
    await route.fulfill({ response, body: source.replace("const escape=value=>", `data={...data,photos:${JSON.stringify(photos)}};const escape=value=>`) });
  });
  await page.goto("/");
  const rail = page.locator("#carousel");
  await expect(rail.locator(".photo:not([aria-hidden=true])")).toHaveCount(60);
  await rail.scrollIntoViewIfNeeded();
  await expect.poll(() => requested.size).toBeGreaterThan(0);
  expect(await rail.locator("img[src]").count()).toBeLessThan(15);
  const before = requested.size;
  await rail.evaluate(element => { element.scrollLeft += element.clientWidth * 3; });
  await expect.poll(() => requested.size).toBeGreaterThan(before);
  await expect.poll(() => rail.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return [...element.querySelectorAll("img")].filter(image => {
      const box = image.getBoundingClientRect();
      return box.left < bounds.right && box.right > bounds.left;
    }).every(image => image.complete && image.naturalWidth > 0);
  })).toBe(true);
  // A normal photo click still opens the display-size image.
  const index = await rail.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return [...element.querySelectorAll("img")].findIndex(image => {
      const box = image.getBoundingClientRect();
      return box.left >= bounds.left && box.right <= bounds.right;
    });
  });
  expect(index).toBeGreaterThanOrEqual(0);
  await rail.locator("img").nth(index).click();
  await expect(page.locator("#lightbox")).toBeVisible();
  await expect(page.locator("#light-img")).toHaveAttribute("src", /perf-display-\d+\.png$/);
});

test("a delayed desk stylesheet leaves the poster visible without inserting unstyled photos", async ({ page }) => {
  await enterTestSession(page);
  let release = () => {};
  let requested = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { requested = resolve; });
  await page.route("**/assets/travel-desk/desk.css*", async route => {
    requested();
    await held;
    await route.continue().catch(() => {});
  });
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await started;
    await expect(page.locator(".travel-desk-poster")).toBeVisible();
    await expect(page.locator("#carousel")).toHaveCount(0);
    release();
    await expect(page.locator("#scene-open")).toBeVisible();
    await expect(page.locator(".travel-desk-poster")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  } finally { release(); }
});


test("keeps the 3D engine off the idle homepage until opening the book", async ({ page }) => {
  await enterTestSession(page);
  const engine = /\/assets\/travel-desk\/vendor\/book-engine\.min\.js/;
  let requested = false;
  page.on("request", request => { if (engine.test(request.url())) requested = true; });
  await page.goto("/");
  const open = page.locator("#scene-open");
  await expect(open).toBeVisible();
  // Observe beyond the former two-second idle prewarm deadline.
  await page.waitForTimeout(2200);
  expect(requested).toBe(false);
  await open.click();
  await expect.poll(() => requested).toBe(true);
});
