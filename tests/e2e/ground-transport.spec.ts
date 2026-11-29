import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { enterTestSession, fixtureRequest } from "./session";

test("ground transport saves two real endpoints without creating another charge", async ({ page, request }) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(8_000);
  await enterTestSession(page);
  const cookie = (await page.context().cookies()).filter(item => item.domain === "127.0.0.1").map(item => `${item.name}=${item.value}`).join("; ");
  const created = await fixtureRequest(page, "POST", "/api/trips", { title: `包车流程-${randomUUID()}`, status: "planning", cities: [], startDate: "2027-03-01", endDate: "2027-03-01", memberIds: ["member-nini"], people: 1 });
  expect(created.status()).toBe(201);
  const { trip } = await created.json(), root = `/api/trips/${trip.slug}`;
  try {
    for (const placeId of ["place-the-bund", "place-shanghai-disney"]) expect((await fixtureRequest(page, "POST", `${root}/saved-places`, { placeId })).status()).toBe(201);
    await page.goto(`/trips/${trip.slug}/plan?view=planning&member=all`);
    await page.getByRole("button", { name: "＋ 添加行程", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "添加行程", exact: true });
    const transportTab = editor.getByRole("tab", { name: "班次 / 票务交通", exact: true });
    await transportTab.click();
    await expect(transportTab).toHaveAttribute("aria-selected", "true");
    await editor.getByRole("combobox", { name: "交通方式", exact: true }).selectOption("ground");
    const from = editor.getByRole("group", { name: "出发地", exact: true });
    await from.getByRole("searchbox").click();
    await from.getByRole("radio", { name: "选择 外滩", exact: true }).click();
    await expect(from.getByRole("status")).toHaveText("已选择：外滩");
    const to = editor.getByRole("group", { name: "到达地", exact: true });
    await to.getByRole("searchbox").click();
    await to.getByRole("radio", { name: "选择 上海迪士尼度假区", exact: true }).click();
    await expect(to.getByRole("status")).toHaveText("已选择：上海迪士尼度假区");
    await editor.getByLabel("交通日期", { exact: true }).fill("2027-03-01");
    await editor.getByLabel("到达日期", { exact: true }).fill("2027-03-01");
    await editor.getByRole("textbox", { name: "备注（可选）", exact: true }).fill("费用已另记，不能重复生成费用。");
    let writes = 0;
    await page.route(`**${root}/bookings`, route => { if (route.request().method() === "POST") writes++; return route.continue(); });
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === `${root}/bookings` && response.request().method() === "POST");
    await editor.locator("form").evaluate(form => { (form as HTMLFormElement).requestSubmit(); (form as HTMLFormElement).requestSubmit(); });
    const response = await saved;
    expect(response.status()).toBe(201);
    expect(writes).toBe(1);
    const { booking } = await response.json();
    expect(booking.originPlaceId).toBe("place-the-bund");
    expect(booking.destinationPlaceId).toBe("place-shanghai-disney");
    expect(booking.totalAmountMinor).toBeNull();
    await expect(page.locator(".timeline-edge-booking").getByText("包车 / 接送", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.locator(".timeline-node-endpoint")).toHaveCount(2);
    const budget = await (await fixtureRequest(page, "GET", `${root}/budget/expenses`)).json();
    expect(budget.budget.bookings.find((item: { id: string }) => item.id === booking.id).costLines).toHaveLength(0);
    expect(budget.budget.expenses).toHaveLength(0);
  } finally {
    await expect(await request.delete(root, { headers: { cookie }, timeout: 8_000 })).toBeOK();
  }
});
