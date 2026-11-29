import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { enterTestSession, fixtureRequest } from "./session";

test("compact itinerary keeps editing and mobile ordering usable without hiding notes", async ({ page, request }, info) => {
  test.setTimeout(90_000);
  await enterTestSession(page);
  // Only the synthetic local fixture session, retained so timeout cleanup cannot leak a trip into later tests.
  const fixtureCookie = (await page.context().cookies()).filter(item => item.domain === "127.0.0.1").map(item => `${item.name}=${item.value}`).join("; ");
  const created = await fixtureRequest(page, "POST", "/api/trips", { title: `排版测试-${randomUUID()}`, status: "planning", cities: [], startDate: "2027-03-01", endDate: "2027-03-01", memberIds: ["member-nini"], people: 1 });
  expect(created.status()).toBe(201);
  const { trip } = await created.json();
  const root = `/api/trips/${trip.slug}`;
  const titles = ["行程甲", "行程乙", "行程丙", "行程丁"];
  try {
    for (const title of titles) {
      const response = await fixtureRequest(page, "POST", `${root}/plan/items`, { title, dayId: trip.days[0].id, itemType: "activity", note: "保留完整备注，不能因为排版改变而丢失。" });
      expect(response.status()).toBe(201);
    }
    await page.goto(`/trips/${trip.slug}/plan?view=planning&member=all`);
    const rows = page.locator(".compact-itinerary .timeline-node");
    await expect(rows).toHaveCount(4);
    await rows.first().scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    const heights = await rows.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height));
    expect(Math.max(...heights)).toBeLessThan(info.project.name === "mobile" ? 165 : 125);
    const first = rows.filter({ has: page.getByRole("heading", { name: titles[0], exact: true }) });
    await first.locator(".timeline-note > summary").click();
    await expect(first.getByText("保留完整备注，不能因为排版改变而丢失。", { exact: true })).toBeVisible();
    await first.locator(".timeline-note > summary").click();
    const edit = first.getByRole("button", { name: "编辑事项", exact: true });
    await edit.click();
    const editor = page.getByRole("dialog", { name: "编辑事项", exact: true });
    await expect(editor.getByLabel("标题", { exact: true })).toHaveValue(titles[0]);
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    await expect(edit).toBeFocused();
    const more = first.locator("summary[aria-label='更多行程操作']");
    if (info.project.name === "mobile") {
      expect(await page.getByRole("button", { name: "＋ 添加行程", exact: true }).evaluate(element => getComputedStyle(element).position)).toBe("static");
      await expect(more).toBeVisible();
      await more.click();
      await expect.poll(async () => (await first.locator(".item-order-popover").boundingBox())?.y ?? -1).toBeGreaterThanOrEqual(0);
      await expect(first.getByRole("button", { name: "上移", exact: true })).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(more).toBeFocused();
      await more.click();
    } else await expect(more).toBeHidden();
    let requests = 0;
    await page.route(`**${root}/plan/items`, route => {
      if (route.request().method() === "PATCH" && ++requests === 1) return route.fulfill({ status: 503, json: { error: "模拟排序失败" } });
      return route.continue();
    });
    await first.getByRole("button", { name: "下移", exact: true }).click();
    await expect(first.getByRole("alert")).toHaveText("排序失败，请重试。");
    await expect(rows.first().getByRole("heading")).toHaveText(titles[0]);
    await first.getByRole("button", { name: "下移", exact: true }).click();
    await expect(rows.first().getByRole("heading")).toHaveText(titles[1]);
    await page.reload();
    await expect(rows.first().getByRole("heading")).toHaveText(titles[1]);
    await page.screenshot({ path: `work/compact-itinerary-${info.project.name}.png`, fullPage: true });
  } finally { await request.delete(root, { headers: { cookie: fixtureCookie } }); }
});
