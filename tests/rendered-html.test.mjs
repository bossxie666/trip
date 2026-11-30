import assert from "node:assert/strict";
import { normalizeMapArea, mapAreaCity, mapAreaOptions, matchesMapArea } from "../services/map-areas.ts";
import { sameRoutePlace } from "../services/route-location.ts";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildIdentitySwitchReturnTo } from "../services/identity-navigation.ts";
import { summarizeAccommodation } from "../services/accommodation-summary.ts";
import { isTransportBooking, railwayDisplayLabel, transportDisplayLabel } from "../services/booking-semantics.ts";
import { isFerryLeg, transitLineSummary } from "../services/amap/route-presentation.ts";
import { selectUpcomingTrip } from "../services/upcoming-trip.ts";
import { knowledgeHref } from "../services/knowledge-navigation.ts";
import { uploadMediaFile, readImageDimensions, readPhotoCapturedAt } from "../components/media/client-upload.ts";
import { runAlbumUploadQueue } from "../components/media/album-upload-queue.ts";
import { drainMediaDeletionQueue } from "../services/media-deletion.server.ts";
import { editorRequest } from "../components/trip/editor-request.ts";
import { waitForMapDocument } from "../components/trip/map-frame-document.ts";
import { presenceLocalTime } from "../services/presence-time.ts";
import { planningDayHref } from "../services/workspace-navigation.ts";
import { runWithVerifiedSession, verifiedRequestMemberId } from "../services/session-request-context.server.ts";

test("opens a planning day without losing this trip's filters or carrying another trip's state", () => {
  const source = "https://trip.bossxie.win/trips/shared-trip/plan?view=map&day=old&member=all&mode=library&cost=actual&area=hangzhou&category=food&q=%E8%A5%BF%E6%B9%96#day-presence-old";
  const target = new URL(planningDayHref(source, "shared-trip", "new-day"), "https://trip.bossxie.win");
  assert.equal(target.pathname, "/trips/shared-trip/plan");
  assert.equal(target.hash, "");
  assert.deepEqual(Object.fromEntries(target.searchParams), { view: "planning", day: "new-day", member: "all", mode: "library", cost: "actual", area: "hangzhou", category: "food", q: "西湖" });
  const other = new URL(planningDayHref(source, "another-trip", "another-day"), "https://trip.bossxie.win");
  assert.deepEqual(Object.fromEntries(other.searchParams), { view: "planning", day: "another-day" });
  assert.equal(planningDayHref(null, "trip / one", "day & one"), "/trips/trip%20%2F%20one/plan?view=planning&day=day+%26+one");
  assert.equal(planningDayHref("http://[", "trip", "day"), "/trips/trip/plan?view=planning&day=day");
  const repeated = new URL(planningDayHref("/trips/trip/plan/?view=map&view=budget&day=one&day=two&member=member-nini", "trip", "chosen"), "https://trip.bossxie.win");
  assert.deepEqual(repeated.searchParams.getAll("view"), ["planning"]);
  assert.deepEqual(repeated.searchParams.getAll("day"), ["chosen"]);
  assert.equal(repeated.searchParams.get("member"), "member-nini");
});

test("renders presence instants in the trip timezone without shifting stored local times", () => {
  assert.equal(presenceLocalTime("2027-03-01T02:15:00.000Z", "Asia/Shanghai"), "10:15");
  assert.equal(presenceLocalTime("2027-03-01T02:15:00.000Z", "Asia/Tokyo"), "11:15");
  assert.equal(presenceLocalTime("2027-03-01T16:00:00.000Z", "Asia/Shanghai"), "00:00");
  assert.equal(presenceLocalTime("2027-03-01T02:15:00.000Z", "UTC"), "02:15");
  assert.equal(presenceLocalTime("10:15", "Asia/Shanghai"), "10:15");
  assert.equal(presenceLocalTime("invalid", "Asia/Shanghai"), "");
  assert.equal(presenceLocalTime(null, "Asia/Shanghai"), "");
});

test("keeps verified session context isolated by concurrent request, token and database", async () => {
  const database = {};
  assert.equal(verifiedRequestMemberId("one", database), undefined);
  const run = (token, memberId, delay) => runWithVerifiedSession({ token, database, memberId }, async () => {
    await new Promise(resolve => setTimeout(resolve, delay));
    assert.equal(verifiedRequestMemberId("wrong-token", database), undefined);
    assert.equal(verifiedRequestMemberId(token, {}), undefined);
    return verifiedRequestMemberId(token, database);
  });
  assert.deepEqual(await Promise.all([run("one", "member-one", 5), run("two", "member-two", 1)]), ["member-one", "member-two"]);
  assert.equal(verifiedRequestMemberId("one", database), undefined);
  assert.throws(() => runWithVerifiedSession({ token: "failed", database, memberId: "member-failed" }, () => { throw new Error("cancelled"); }), /cancelled/);
  assert.equal(verifiedRequestMemberId("failed", database), undefined);
});

test("map frame waits for its real document even when load is early or missing", async () => {
  const frame = new EventTarget();
  let ready = false;
  frame.contentDocument = { querySelector: () => ready ? {} : null };
  const loading = waitForMapDocument(frame, new AbortController().signal, 1000, 5);
  frame.dispatchEvent(new Event("load"));
  await new Promise(resolve => setTimeout(resolve, 2));
  ready = true; // No second load event: the readiness check must still complete.
  await loading;
});

test("map frame cancellation and timeouts cannot accept a blank or login document", async () => {
  const frame = new EventTarget();
  frame.contentDocument = { querySelector: () => null };
  const controller = new AbortController();
  const cancelled = waitForMapDocument(frame, controller.signal, 1000, 5);
  controller.abort();
  await assert.rejects(cancelled, /地图加载已取消/);
  await assert.rejects(waitForMapDocument(frame, new AbortController().signal, 10, 2), /地图容器加载超时/);
});

test("map frame transport failure is recoverable without waiting for its timeout", async () => {
  const frame = new EventTarget();
  const loading = waitForMapDocument(frame, new AbortController().signal, 1000, 5);
  frame.dispatchEvent(new Event("error"));
  await assert.rejects(loading, /地图容器加载失败/);
});

test("editor requests preserve form payloads and expose recoverable failures", async (context) => {
  const fetchMock = context.mock.method(globalThis, "fetch");
  try {
    fetchMock.mock.mockImplementation(async (_url, init) => {
      assert.equal(init.method, "PATCH");
      assert.equal(init.body, '{"title":"旅行"}');
      assert.ok(init.signal instanceof AbortSignal);
      return Response.json({ saved: true });
    });
    assert.deepEqual(await editorRequest("https://example.test/editor", { method: "PATCH", body: '{"title":"旅行"}' }), { saved: true });
    fetchMock.mock.mockImplementation(async () => Response.json({ code: "DATE_CONFLICT", message: "日期与住宿冲突。" }, { status: 409 }));
    await assert.rejects(editorRequest("https://example.test/editor"), /日期与住宿冲突/);
    fetchMock.mock.mockImplementation(async () => new Response("<html>unavailable</html>", { status: 503 }));
    await assert.rejects(editorRequest("https://example.test/editor"), /服务响应异常，请重试/);
    fetchMock.mock.mockImplementation(async () => { throw new TypeError("Failed to fetch"); });
    await assert.rejects(editorRequest("https://example.test/editor"), /网络异常，请重试/);
    fetchMock.mock.mockImplementation(async (_url, init) => { init.signal.throwIfAborted(); });
    await assert.rejects(editorRequest("https://example.test/editor", { signal: AbortSignal.abort(new DOMException("Timed out", "TimeoutError")) }), /请求超时，请重试/);
  } finally { fetchMock.mock.restore(); }
});

test("derives one accommodation summary without double-counting booking totals", () => {
  const summary = summarizeAccommodation([
    { id: "confirmed", status: "confirmed", totalAmountMinor: 99900, currency: "CNY" },
    { id: "tentative", status: "tentative", totalAmountMinor: 20000, currency: "CNY" },
    { id: "cancelled", status: "cancelled", totalAmountMinor: 50000, currency: "CNY" },
  ], [
    { bookingId: "confirmed", amountMinor: 60000, currency: "CNY" },
    { bookingId: "confirmed", amountMinor: 39900, currency: "CNY" },
  ]);
  assert.equal(summary.count, 2);
  assert.equal(summary.confirmedCount, 1);
  assert.equal(summary.tentativeCount, 1);
  assert.deepEqual(summary.amounts, [{ currency: "CNY", amountMinor: 119900 }]);
  assert.equal(summary.incomplete, false);
  const mixed = summarizeAccommodation([
    { id: "cny", status: "confirmed", totalAmountMinor: 10000, currency: "CNY" },
    { id: "usd", status: "confirmed", totalAmountMinor: 20000, currency: "USD" },
  ], []);
  assert.equal(mixed.amounts.length, 2);
});

test("classifies explicit service bookings without using city boundaries", () => {
  assert.equal(transportDisplayLabel({ type: "other", title: "包车 · 秋果酒店 → 古塞庭民宿" }), "包车 / 接送");
  assert.equal(transportDisplayLabel({ type: "other", title: "轮渡 · 码头甲 → 码头乙" }), "客轮 / 班次交通");
  assert.equal(isTransportBooking({ type: "train", originPlaceId: "hz-south", destinationPlaceId: "hz-east" }), true);
  assert.equal(isTransportBooking({ type: "other", originPlaceId: "pier-a", destinationPlaceId: "pier-b" }), true);
  assert.equal(isTransportBooking({ type: "other", originPlaceId: null, destinationPlaceId: null }), false);
  assert.equal(railwayDisplayLabel("G7553 · 杭州南 → 杭州东"), "高铁");
  assert.equal(railwayDisplayLabel("D2281 · 杭州东 → 上海虹桥"), "动车");
  assert.equal(railwayDisplayLabel("C1234 · 杭州南 → 杭州东"), "城际");
});

test("keeps public ferry as a transit leg presentation", () => {
  const ferry = { mode: "other", rawType: "ferry", lineName: null, instruction: "乘坐东金线轮渡" };
  assert.equal(isFerryLeg(ferry), true);
  assert.equal(transitLineSummary([ferry]), "轮渡");
});

test("keeps add-to-day models explicit and booking reference semantically separate", () => {
  const source = readFileSync(new URL("../components/trip/PlanAddEditor.tsx", import.meta.url), "utf8");
  assert.match(source, /地点 \/ 活动/);
  assert.match(source, /班次 \/ 票务交通/);
  assert.doesNotMatch(source, /添加长途交通|跨城交通/);
  assert.match(source, /bookingReference: bookingCode\.trim\(\) \|\| null/);
  assert.match(source, /notes: \[service \? `班次：\$\{service\}`/);
  assert.doesNotMatch(source, /kind === "note"/);
});

class TestD1Statement {
  constructor(database, sql, values = []) { this.database = database; this.sql = sql; this.values = values; }
  bind(...values) { return new TestD1Statement(this.database, this.sql, values); }
  async all() { return { success: true, results: this.database.prepare(this.sql).all(...this.values) }; }
  async raw() { const statement = this.database.prepare(this.sql); statement.setReturnArrays(true); return statement.all(...this.values); }
  async run() { const result = this.database.prepare(this.sql).run(...this.values); return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) }, results: [] }; }
  async first(column) { const row = (await this.all()).results[0] ?? null; return column && row ? row[column] : row; }
}

class TestD1Database {
  constructor() { this.database = new DatabaseSync(":memory:"); this.database.exec("PRAGMA foreign_keys = ON"); this.prepareCount = 0; this.sessionSelectCount = 0; this.failBatchAt = null; }
  prepare(sql) { this.prepareCount += 1; if (/FROM member_sessions s INNER JOIN members m/.test(sql)) this.sessionSelectCount += 1; return new TestD1Statement(this.database, sql); }
  async batch(statements) { this.database.exec("BEGIN IMMEDIATE"); try { const results = []; for (const [index, statement] of statements.entries()) { if (index === this.failBatchAt) { this.failBatchAt = null; throw new Error("INJECTED_BATCH_FAILURE"); } results.push(await statement.all()); } this.database.exec("COMMIT"); return results; } catch (error) { this.database.exec("ROLLBACK"); throw error; } finally { this.failBatchAt = null; } }
}

const DB = new TestD1Database();
globalThis.__TRIP_TEST_D1__ = DB;
globalThis.__TRIP_TEST_ENV__ = { TRIP_SPACE_INVITE_CODE: "test-invite", TRIP_SPACE_SESSION_SECRET: "test-session-secret-at-least-32-characters", AMAP_JS_API_KEY: "test-js-key", AMAP_JS_SECURITY_CODE: "test-js-code", AMAP_WEB_SERVICE_KEY: "test-web-key" };
for (const file of ["0000_strange_unus.sql", "0001_fancy_sharon_carter.sql", "0002_cynical_umar.sql", "0003_bright_prodigy.sql", "0004_clean_starfox.sql", "0005_omniscient_la_nuit.sql", "0006_right_queen_noir.sql", "0007_shanghai_hangzhou_real_trip.sql", "0008_fair_shinobi_shaw.sql", "0009_supreme_loa.sql", "0010_retire_shanghai_legacy.sql", "0011_v2_1_stability.sql", "0012_rename_zhu_jingqi_display_name.sql", "0013_absurd_bastion.sql", "0014_v2_2_1_confirmed_facts.sql", "0015_v2_4_r1_booking_endpoint_labels.sql", "0016_recommendation_v2.sql", "0017_home_media_guestbook.sql", "0018_recommendation_member_authoring.sql", "0019_albums.sql", "0020_city_centers.sql", "0021_security_rate_limits.sql", "0022_album_photo_management.sql", "0023_member_identity.sql", "0024_knowledge_library.sql", "0025_knowledge_reference_titles.sql", "0026_knowledge_legacy_favorites.sql", "0027_media_deletion_queue.sql", "0028_album_calendar_indexes.sql", "0029_album_members.sql", "0030_guestbook_social.sql"]) DB.database.exec(readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8").replaceAll("--> statement-breakpoint", ""));

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
  if (url.hostname !== "restapi.amap.com") return nativeFetch(input, init);
  if (url.pathname === "/v5/place/text") return Response.json({ status: "1", infocode: "10000", pois: [{ id: "B0TESTBUND", name: "测试外滩", address: "中山东一路", location: "121.490317,31.241701", adcode: "310101", citycode: "021", adname: "黄浦区", typecode: "110202" }] });
  if (url.pathname === "/v5/place/detail") {
    const id = url.searchParams.get("id");
    const fixtures = { B0TESTHANGZHOU: ["测试杭州酒店", "杭州市上城区", "120.182860,30.243482", "330102", "0571", "上城区"], B0TESTSHENZHEN: ["深圳宝安国际机场", "宝安区机场路", "113.810664,22.639258", "440306", "0755", "宝安区"], B0TESTPUDONG: ["上海浦东国际机场", "浦东新区机场大道", "121.805199,31.143463", "310115", "021", "浦东新区"] };
    const fixture = fixtures[id] || ["测试外滩", "中山东一路", "121.490317,31.241701", "310101", "021", "黄浦区"];
    return Response.json({ status: "1", infocode: "10000", pois: [{ id, name: fixture[0], address: fixture[1], location: fixture[2], adcode: fixture[3], citycode: fixture[4], cityname: id === "B0TESTHANGZHOU" ? "杭州市" : id === "B0TESTSHENZHEN" ? "深圳市" : "上海市", adname: fixture[5], typecode: "110202" }] });
  }
  if (url.pathname === "/v3/geocode/geo") return Response.json({ status: "1", infocode: "10000", geocodes: [{ formatted_address: "上海市黄浦区中山东一路", location: "121.490317,31.241701", adcode: "310101", citycode: "021", district: "黄浦区" }] });
  if (url.pathname === "/v3/direction/transit/integrated") return Response.json({ status: "1", infocode: "10000", route: { transits: [{ distance: "18400", cost: { duration: "3960", transit_fee: "7" }, segments: [{ walking: { distance: "300", duration: "240", polyline: "121.490317,31.241701;121.492000,31.243000" } }, { bus: { buslines: [{ type: "地铁", name: "地铁2号线", departure_stop: { name: "人民广场" }, arrival_stop: { name: "江苏路" }, distance: "8000", duration: "1800", polyline: "121.492000,31.243000;121.430000,31.220000" }] } }, { bus: { buslines: [{ type: "地铁", name: "地铁11号线", departure_stop: { name: "江苏路" }, arrival_stop: { name: "迪士尼" }, distance: "9800", duration: "1680", polyline: "121.430000,31.220000;121.660000,31.140000" }] } }, { walking: { distance: "300", duration: "240", polyline: "121.660000,31.140000;121.661000,31.141000" } }] }] } });
  if (url.pathname === "/v3/direction/driving") return Response.json({ status: "1", infocode: "10000", route: { taxi_cost: "116", paths: [{ distance: "18000", duration: "1680", steps: [{ polyline: "121.490317,31.241701;121.661000,31.141000" }] }] } });
  if (url.pathname.startsWith("/v5/direction/")) return Response.json({ status: "1", infocode: "10000", route: { paths: [{ distance: "1200", cost: { duration: "900" }, steps: [{ polyline: "121.490317,31.241701;121.500000,31.250000" }] }] } });
  return Response.json({ status: "0", infocode: "10002" });
};

let sessionCookie = "";

async function render(pathname = "/", init = {}) {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}-${Math.random()}`);
  const { default: worker } = await import(workerUrl.href);
  const body = init.body && typeof init.body !== "string" ? JSON.stringify(init.body) : init.body;
  const headers = { accept: "text/html", ...(body ? { "content-type": "application/json" } : {}), ...(sessionCookie ? { cookie: sessionCookie } : {}), ...init.headers };
  return worker.fetch(new Request(`http://localhost${pathname}`, { ...init, body, headers }), {
    DB, TRIP_SPACE_INVITE_CODE: "test-invite", TRIP_SPACE_SESSION_SECRET: "test-session-secret-at-least-32-characters", AMAP_JS_API_KEY: "test-js-key", AMAP_JS_SECURITY_CODE: "test-js-code", AMAP_WEB_SERVICE_KEY: "test-web-key", ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
  }, { waitUntil() {}, passThroughOnException() {} });
}

async function login() {
  const response = await render("/api/session", { method: "POST", body: { memberName: "nini", code: "test-invite" } });
  assert.equal(response.status, 200);
  sessionCookie = response.headers.get("set-cookie").split(";")[0];
}

async function loginAs(memberName) {
  const response = await render("/api/session", { method: "POST", body: { memberName, code: "test-invite" } });
  assert.equal(response.status, 200);
  sessionCookie = response.headers.get("set-cookie").split(";")[0];
}

await login();

test("opens the current trip map from the main navigation while keeping workspace tabs compact", async () => {
  for (const view of ["planning", "map", "budget"]) {
    const response = await render(`/trips/shanghai-hangzhou-2026/plan?view=${view}&member=all&mode=library`);
    assert.equal(response.status, 200);
    const html = await response.text();
    const primary = html.match(/<nav class="site-desktop-nav"[\s\S]*?<\/nav>/)?.[0];
    assert.ok(primary);
    assert.match(primary, /href="\/trips\/shanghai-hangzhou-2026\/plan\?[^"\s]*view=map/);
    assert.match(primary, /member=all/);
    assert.match(primary, /day=/);
    const tabs = html.match(/<nav class="plan-view-tabs"[\s\S]*?<\/nav>/)?.[0];
    if (view === "map") {
      assert.equal(tabs, undefined);
      assert.match(html, /standalone-map/);
      assert.match(html, /选择地图行程/);
      assert.doesNotMatch(html, /class="trip-console"/);
      continue;
    }
    assert.ok(tabs);
    assert.match(tabs, />规划<\/a>/);
    assert.match(tabs, />费用<\/a>/);
    assert.doesNotMatch(tabs, />地图<\/a>/);
    if (view === "map") assert.match(primary, /class="active" href="[^"]*view=map/);
  }
  const mapIndex = await render("/map");
  assert.ok([302, 307].includes(mapIndex.status));
  assert.match(mapIndex.headers.get("location"), /\/trips\/[^/]+\/plan\?view=map/);
});

// Each test represents an independent client window; requests within a test share counters.
test.beforeEach(() => DB.database.exec("DELETE FROM rate_limits"));

test("invited registration creates a normal member, signs in and rejects duplicate identities", async () => {
  const savedSession = sessionCookie;
  const body = { memberName: "新旅伴", inviteCode: "test-invite", password: "registration-pass-2026", confirmPassword: "registration-pass-2026", role: "admin" };
  let id;
  try {
    sessionCookie = "";
    const page = await render("/register?returnTo=%2Ftrips");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /注册并进入旅行空间/);
    const loginPage = await render("/unlock");
    assert.match(await loginPage.text(), /还没有账号？注册加入/);
    assert.equal((await render("/api/register", { method: "POST", body: null })).status, 400);
    assert.equal((await render("/api/register", { method: "POST", body: { ...body, memberName: 123 } })).status, 400);
    assert.equal((await render("/api/register", { method: "POST", body: { ...body, password: "short" } })).status, 400);
    assert.equal((await render("/api/register", { method: "POST", body: { ...body, confirmPassword: "different" } })).status, 400);
    assert.equal((await render("/api/register", { method: "POST", body: { ...body, inviteCode: "wrong" } })).status, 403);
    assert.equal((await render("/api/register", { method: "POST", body, headers: { origin: "https://evil.example" } })).status, 403);
    const created = await render("/api/register", { method: "POST", body });
    assert.equal(created.status, 201);
    id = (await created.json()).member.id;
    const cookie = created.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
    sessionCookie = cookie.split(";")[0];
    assert.equal((await render("/api/member")).status, 200);
    assert.equal(DB.database.prepare("SELECT role FROM members WHERE id=?").get(id).role, "member");
    assert.notEqual(DB.database.prepare("SELECT password_digest FROM member_credentials WHERE member_id=?").get(id).password_digest, body.password);
    assert.equal((await render("/api/register", { method: "POST", body })).status, 409);
    assert.equal((await render("/api/session", { method: "POST", body: { memberName: body.memberName, password: body.password } })).status, 200);
    assert.equal((await render("/api/session", { method: "POST", body: { memberName: body.memberName, password: "incorrect" } })).status, 401);
    assert.equal((await render("/api/register", { method: "POST", body: { ...body, memberName: "NINI" } })).status, 409);
    for (let attempt = 0; attempt < 2; attempt += 1) assert.equal((await render("/api/register", { method: "POST", body: { ...body, inviteCode: "wrong" } })).status, 403);
    assert.equal((await render("/api/register", { method: "POST", body: { ...body, memberName: "其他成员" } })).status, 429);
    // Already blocked counters must remain blocked on subsequent attempts.
    assert.equal((await render("/api/register", { method: "POST", body })).status, 429);
  } finally {
    sessionCookie = savedSession;
    DB.database.exec("DELETE FROM rate_limits");
    if (id) { DB.database.prepare("DELETE FROM member_sessions WHERE member_id=?").run(id); DB.database.prepare("DELETE FROM member_credentials WHERE member_id=?").run(id); DB.database.prepare("DELETE FROM members WHERE id=?").run(id); }
  }
});

test("registration storage failure rolls back the member and permits a clean retry", async () => {
  const body = { memberName: "rollback-traveler", inviteCode: "test-invite", password: "registration-pass-2026", confirmPassword: "registration-pass-2026" };
  let id;
  try {
    DB.failBatchAt = 2;
    assert.equal((await render("/api/register", { method: "POST", body })).status, 503);
    assert.equal(DB.database.prepare("SELECT id FROM members WHERE name=?").get(body.memberName), undefined);
    const retry = await render("/api/register", { method: "POST", body });
    assert.equal(retry.status, 201);
    id = (await retry.json()).member.id;
  } finally {
    DB.failBatchAt = null;
    DB.database.exec("DELETE FROM rate_limits");
    if (id) { DB.database.prepare("DELETE FROM member_sessions WHERE member_id=?").run(id); DB.database.prepare("DELETE FROM member_credentials WHERE member_id=?").run(id); DB.database.prepare("DELETE FROM members WHERE id=?").run(id); }
  }
});

test("serves the browser favicon fallback without authentication or a missing page", async () => {
  DB.sessionSelectCount = 0;
  const response = await render("/favicon.ico", { headers: { cookie: "" } });
  assert.equal(response.status, 308);
  assert.equal(new URL(response.headers.get("location")).pathname, "/favicon.svg");
  assert.equal(DB.sessionSelectCount, 0);
});

test("avoids repeated session verification within a protected request", async () => {
  for (const path of ["/api/trips", "/", "/trips", "/trips/shanghai-hangzhou-2026/plan?view=planning"]) {
    DB.sessionSelectCount = 0;
    const response = await render(path);
    assert.equal(response.status, 200);
    await response.text();
    console.log(JSON.stringify({ path, protectedRequestSessionLookups: DB.sessionSelectCount }));
    assert.equal(DB.sessionSelectCount, 1, path);
  }
});

test("exposes trip timing only on successful signed-in trip pages", async () => {
  for (const path of ["/trips", "/trips/shanghai-hangzhou-2026/plan?view=planning"]) {
    const signedIn = await render(path);
    assert.equal(signedIn.status, 200);
    assert.match(signedIn.headers.get("server-timing") || "", /trip-worker;dur=\d+, trip-session;dur=\d+/);
    await signedIn.text();
    const anonymous = await render(path, { headers: { cookie: "" } });
    assert.equal(anonymous.status, 302);
    assert.doesNotMatch(anonymous.headers.get("server-timing") || "", /trip-worker/);
  }
});

test("rejects forged identity headers and revoked sessions on the next request", async () => {
  const original = sessionCookie;
  try {
    const forged = await render("/api/trips", { headers: { cookie: "", "x-authenticated-member-id": "member-nini", "x-request-id": "forged" } });
    assert.equal(forged.status, 401);
    assert.notEqual(forged.headers.get("x-request-id"), "forged");
    await loginAs("kiki");
    const temporary = sessionCookie;
    const members = await Promise.all([original, temporary].map(async cookie => {
      const response = await render("/api/member", { headers: { cookie } });
      assert.equal(response.status, 200);
      return (await response.json()).member.id;
    }));
    assert.deepEqual(members, ["member-nini", "member-zhu-jingqi"]);
    assert.equal((await render("/api/trips")).status, 200);
    assert.equal((await render("/api/session", { method: "DELETE" })).status, 200);
    sessionCookie = temporary;
    assert.equal((await render("/api/trips")).status, 401);
    sessionCookie = original;
    assert.equal((await render("/api/trips")).status, 200);
  } finally { sessionCookie = original; }
});

function renderedStyles(html) {
  const linked = [...html.matchAll(/<link\b[^>]*\bhref="([^"]+\.css)"[^>]*>/g)].map(match => readFileSync(new URL(`../dist/client${match[1]}`, import.meta.url), "utf8"));
  const inline = [...html.matchAll(/<style\b[^>]*data-vinext-inline-css[^>]*>([\s\S]*?)<\/style>/g)].map(match => match[1]);
  return [...linked, ...inline].join("\n");
}

test("loads homepage, book and workspace presentation only on their own routes", async () => {
  const pages = {};
  for (const [key, path] of Object.entries({ home: "/", books: "/trips", workspace: "/trips/shanghai-hangzhou-2026/plan?view=planning" })) {
    const response = await render(path); assert.equal(response.status, 200);
    const html = await response.text();
    pages[key] = renderedStyles(html);
  }
  assert.doesNotMatch(pages.home, /\.home-hero/);
  assert.doesNotMatch(pages.home, /\.trip-journal-workspace\s*\{/);
  assert.match(pages.books, /\.trip-book-cover/);
  assert.doesNotMatch(pages.books, /\.home-hero/);
  assert.doesNotMatch(pages.books, /\.trip-journal-workspace\s*\{/);
  assert.match(pages.workspace, /\.trip-journal-workspace\s*\{/);
  assert.doesNotMatch(pages.workspace, /\.home-hero/);
});

test("loads album gallery CSS only through the album route", async () => {
  const savedSession = sessionCookie;
  try {
    await loginAs("nini");
    const pages = {};
    for (const pathname of ["/", "/trips", "/albums"]) {
      const response = await render(pathname);
      assert.equal(response.status, 200);
      const html = await response.text();
      pages[pathname] = renderedStyles(html);
      assert.ok(pages[pathname].length, `${pathname} must include linked or inline stylesheets`);
    }
    assert.match(pages["/albums"], /\.album-photo-grid\s*\{/);
    assert.match(pages["/albums"], /\.album-book-meta\s*\{/);
    assert.doesNotMatch(pages["/"], /\.album-photo-grid\s*\{/);
    assert.doesNotMatch(pages["/trips"], /\.album-photo-grid\s*\{/);
    assert.match(pages["/trips"], /\.trip-book-/);
  } finally {
    sessionCookie = savedSession;
  }
});

test("renames Zhu Jingqi's login and display labels without changing identity or relations", async () => {
  const member = DB.database.prepare("SELECT id, name, display_name FROM members WHERE id = 'member-zhu-jingqi'").get();
  assert.deepEqual({ ...member }, { id: "member-zhu-jingqi", name: "kiki", display_name: "kiki" });
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM trip_members WHERE member_id = 'member-zhu-jingqi'").get().count, 1);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM trip_stage_members WHERE member_id = 'member-zhu-jingqi'").get().count, 1);
  const response = await render("/api/session", { method: "POST", body: { memberName: "kiki", code: "test-invite" } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).member, { id: "member-zhu-jingqi", displayName: "kiki" });
  const plan = await render("/trips/shanghai-hangzhou-2026/plan?view=planning");
  const planHtml = await plan.text();
  assert.match(planHtml, /kiki/);
  assert.doesNotMatch(planHtml, /朱婧琪/);
});

test("keeps Session Member separate from Member View and safely resets view on identity switch", async () => {
  const savedSession = sessionCookie;
  try {
    await loginAs("nini");
    const viewedWang = await render("/trips/shanghai-hangzhou-2026/plan?view=planning&day=trip-shanghai-hangzhou-2026-day-1&member=member-wang-jingwen");
    assert.equal(viewedWang.status, 200);
    const viewedWangHtml = await viewedWang.text();
    assert.match(viewedWangHtml, /nini/);
    assert.match(viewedWangHtml, /成员视角/);
    assert.match(viewedWangHtml, /王静雯/);
    assert.equal(buildIdentitySwitchReturnTo("/trips/shanghai-hangzhou-2026/plan?view=planning&day=trip-shanghai-hangzhou-2026-day-1&member=member-wang-jingwen"), "/trips/shanghai-hangzhou-2026/plan?view=planning&day=trip-shanghai-hangzhou-2026-day-1");

    const cleared = await render("/api/session", { method: "DELETE", headers: { accept: "application/json" } });
    assert.equal(cleared.status, 200);
    sessionCookie = "";
    const denied = await render("/trips/shanghai-hangzhou-2026/plan?view=map&day=trip-shanghai-hangzhou-2026-day-2");
    assert.equal(denied.status, 302);
    assert.equal(new URL(denied.headers.get("location")).searchParams.get("returnTo"), "/trips/shanghai-hangzhou-2026/plan?view=map&day=trip-shanghai-hangzhou-2026-day-2");

    await loginAs("刘徐");
    const switched = await render("/trips/shanghai-hangzhou-2026/plan?view=planning&day=trip-shanghai-hangzhou-2026-day-1");
    const switchedHtml = await switched.text();
    assert.match(switchedHtml, /<a(?=[^>]*member=member-liu-xu)(?=[^>]*class="active")[^>]*>刘徐<\/a>/);

    const viewedAgain = await render("/trips/shanghai-hangzhou-2026/plan?view=planning&day=trip-shanghai-hangzhou-2026-day-1&member=member-wang-jingwen");
    const viewedAgainHtml = await viewedAgain.text();
    assert.match(viewedAgainHtml, /<a(?=[^>]*member=member-wang-jingwen)(?=[^>]*class="active")[^>]*>王静雯<\/a>/);

    const loggedOut = await render("/api/session", { method: "DELETE", headers: { accept: "application/json" } });
    assert.equal(loggedOut.status, 200);
    sessionCookie = "";
    const protectedAfterLogout = await render("/trips");
    assert.equal(protectedAfterLogout.status, 302);
    assert.equal(new URL(protectedAfterLogout.headers.get("location")).searchParams.get("returnTo"), "/trips");
  } finally {
    sessionCookie = savedSession;
  }
});

test("activates an individual password and revokes server-side sessions", async () => {
  const savedSession = sessionCookie;
  const memberId = "member-auth-migration-test";
  try {
    DB.database.prepare("INSERT INTO members (id,name,display_name,active,created_at,role,credential_status) VALUES (?,?,?,1,?,'member','legacy')").run(memberId, "auth-test", "身份测试", new Date().toISOString());
    const legacy = await render("/api/session", { method: "POST", body: { memberName: "auth-test", code: "test-invite" } });
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.clone().json()).activationRequired, true);
    const activated = await render("/api/session", { method: "POST", body: { memberName: "auth-test", code: "test-invite", newPassword: "personal-pass-2026" } });
    assert.equal(activated.status, 200);
    sessionCookie = activated.headers.get("set-cookie").split(";")[0];
    const firstDeviceCookie = sessionCookie;
    assert.match(sessionCookie, /trip_space_session=v2\./);
    assert.equal(DB.database.prepare("SELECT credential_status FROM members WHERE id=?").get(memberId).credential_status, "active");
    assert.equal((await render("/api/session", { method: "POST", body: { memberName: "auth-test", code: "test-invite" } })).status, 401);
    const passwordLogin = await render("/api/session", { method: "POST", body: { memberName: "auth-test", password: "personal-pass-2026" } });
    assert.equal(passwordLogin.status, 200);
    sessionCookie = passwordLogin.headers.get("set-cookie").split(";")[0];
    assert.equal((await render("/api/session", { method: "DELETE" })).status, 200);
    assert.equal(DB.database.prepare("SELECT count(*) count FROM member_sessions WHERE member_id=? AND revoked_at IS NULL").get(memberId).count, 1);
    sessionCookie = firstDeviceCookie;
    assert.equal((await render("/api/session?all=true", { method: "DELETE" })).status, 200);
    assert.equal(DB.database.prepare("SELECT count(*) count FROM member_sessions WHERE member_id=? AND revoked_at IS NULL").get(memberId).count, 0);
    DB.database.prepare("UPDATE members SET credential_status='disabled' WHERE id=?").run(memberId);
    assert.equal((await render("/api/session", { method: "POST", body: { memberName: "auth-test", password: "personal-pass-2026" } })).status, 403);
  } finally {
    sessionCookie = savedSession;
    DB.database.prepare("DELETE FROM member_sessions WHERE member_id=?").run(memberId);
    DB.database.prepare("DELETE FROM member_credentials WHERE member_id=?").run(memberId);
    DB.database.prepare("DELETE FROM members WHERE id=?").run(memberId);
  }
});

test("changes a personal password and revokes every previous session", async () => {
  const savedSession = sessionCookie;
  const memberId = "member-password-change-test";
  try {
    DB.database.prepare("INSERT INTO members (id,name,display_name,active,created_at,role,credential_status) VALUES (?,?,?,1,?,'member','legacy')").run(memberId, "password-change-test", "改密测试", new Date().toISOString());
    const activated = await render("/api/session", { method: "POST", body: { memberName: "password-change-test", code: "test-invite", newPassword: "initial-pass-2026" } });
    assert.equal(activated.status, 200);
    sessionCookie = activated.headers.get("set-cookie").split(";")[0];
    const secondDevice = await render("/api/session", { method: "POST", body: { memberName: "password-change-test", password: "initial-pass-2026" } });
    assert.equal(secondDevice.status, 200);
    assert.equal(DB.database.prepare("SELECT count(*) count FROM member_sessions WHERE member_id=? AND revoked_at IS NULL").get(memberId).count, 2);
    const wrong = await render("/api/member/password", { method: "PATCH", body: { currentPassword: "wrong-password", newPassword: "updated-pass-2026" } });
    assert.equal(wrong.status, 401);
    const changed = await render("/api/member/password", { method: "PATCH", body: { currentPassword: "initial-pass-2026", newPassword: "updated-pass-2026" } });
    assert.equal(changed.status, 200);
    sessionCookie = changed.headers.get("set-cookie").split(";")[0];
    assert.equal(DB.database.prepare("SELECT count(*) count FROM member_sessions WHERE member_id=? AND revoked_at IS NULL").get(memberId).count, 1);
    assert.equal((await render("/api/session", { method: "POST", body: { memberName: "password-change-test", password: "initial-pass-2026" } })).status, 401);
    assert.equal((await render("/api/session", { method: "POST", body: { memberName: "password-change-test", password: "updated-pass-2026" } })).status, 200);
  } finally {
    sessionCookie = savedSession;
    DB.database.prepare("DELETE FROM member_sessions WHERE member_id=?").run(memberId);
    DB.database.prepare("DELETE FROM member_credentials WHERE member_id=?").run(memberId);
    DB.database.prepare("DELETE FROM members WHERE id=?").run(memberId);
  }
});

test("keeps identity control in the global header and out of the workspace masthead", async () => {
  await loginAs("nini");
  const tripsHtml = await (await render("/trips")).text();
  assert.match(tripsHtml, /class="member-identity-trigger"/);
  assert.match(tripsHtml, /aria-haspopup="dialog"/);
  const planHtml = await (await render("/trips/shanghai-hangzhou-2026/plan?view=map")).text();
  assert.match(planHtml, /class="member-identity-trigger"/);
  assert.doesNotMatch(planHtml, /当前身份/);
});

test("lets an administrator disable a member and revoke every active session", async () => {
  await loginAs("nini");
  const memberId = "member-admin-disable-test";
  try {
    DB.database.prepare("INSERT INTO members (id,name,display_name,active,created_at,role,credential_status) VALUES (?,?,?,1,?,'member','active')").run(memberId, "disable-test", "停用测试", new Date().toISOString());
    DB.database.prepare("INSERT INTO member_sessions (id,token_digest,member_id,created_at,last_used_at,expires_at) VALUES (?,?,?,?,?,?)").run("session-admin-disable-test", "digest-admin-disable-test", memberId, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString());
    const listed = await render("/api/admin/members");
    assert.equal(listed.status, 200);
    assert.ok((await listed.json()).members.some((member) => member.id === memberId));
    const disabled = await render("/api/admin/members", { method: "PATCH", body: { memberId, active: false } });
    assert.equal(disabled.status, 200);
    assert.deepEqual({ ...DB.database.prepare("SELECT active,credential_status FROM members WHERE id=?").get(memberId) }, { active: 0, credential_status: "disabled" });
    assert.ok(DB.database.prepare("SELECT revoked_at FROM member_sessions WHERE member_id=?").get(memberId).revoked_at);
    assert.equal((await render("/api/admin/members", { method: "PATCH", body: { memberId, action: "enable" } })).status, 200);
    DB.database.prepare("UPDATE members SET credential_status='active' WHERE id=?").run(memberId);
    DB.database.prepare("INSERT INTO member_credentials(member_id,algorithm,algorithm_version,salt,password_digest,updated_at) VALUES (?,'pbkdf2-sha256-6x100k',2,'salt','digest',?)").run(memberId, new Date().toISOString());
    DB.database.prepare("INSERT INTO member_sessions (id,token_digest,member_id,created_at,last_used_at,expires_at) VALUES (?,?,?,?,?,?)").run("session-admin-reset-test", "digest-admin-reset-test", memberId, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString());
    const reset = await render("/api/admin/members", { method: "PATCH", body: { memberId, action: "reset-password" } });
    assert.equal(reset.status, 200);
    assert.equal(DB.database.prepare("SELECT credential_status FROM members WHERE id=?").get(memberId).credential_status, "legacy");
    assert.equal(DB.database.prepare("SELECT count(*) count FROM member_credentials WHERE member_id=?").get(memberId).count, 0);
    assert.equal(DB.database.prepare("SELECT count(*) count FROM member_sessions WHERE member_id=? AND revoked_at IS NULL").get(memberId).count, 0);
  } finally {
    DB.database.prepare("DELETE FROM member_sessions WHERE member_id=?").run(memberId);
    DB.database.prepare("DELETE FROM member_credentials WHERE member_id=?").run(memberId);
    DB.database.prepare("DELETE FROM members WHERE id=?").run(memberId);
  }
});

test("keeps V2.4-R1 primary actions, page scrolling, and main editor ownership consistent", () => {
  const css = ["globals.css", "workspace-base.css", "trip-books.css"].map(file => readFileSync(new URL(`../app/${file}`, import.meta.url), "utf8")).join("\n");
  const accommodation = readFileSync(new URL("../components/trip/BookingCreateEditor.tsx", import.meta.url), "utf8");
  const transport = ["PlanAddControl.tsx", "PlanAddEditor.tsx"].map(file => readFileSync(new URL(`../components/trip/${file}`, import.meta.url), "utf8")).join("\n");
  const presence = ["DayPresenceControl.tsx", "DayPresenceEditor.tsx"].map(file => readFileSync(new URL(`../components/trip/${file}`, import.meta.url), "utf8")).join("\n");
  const placeDiscovery = ["PlaceDiscoveryControl.tsx", "PlaceDiscoveryEditor.tsx"].map(file => readFileSync(new URL(`../components/trip/${file}`, import.meta.url), "utf8")).join("\n");
  const bookingEdit = ["BookingEditControl.tsx", "BookingEditor.tsx"].map(file => readFileSync(new URL(`../components/trip/${file}`, import.meta.url), "utf8")).join("\n");
  const budget = ["BudgetWorkspace.tsx", "BudgetEditors.tsx"].map(file => readFileSync(new URL(`../components/trip/${file}`, import.meta.url), "utf8")).join("\n");
  const overlay = readFileSync(new URL("../components/trip/WorkspaceOverlay.tsx", import.meta.url), "utf8");
  const header = readFileSync(new URL("../components/site/SiteHeader.tsx", import.meta.url), "utf8");
  const desktopMap = readFileSync(new URL("../components/trip/PlanningDesktopMap.tsx", import.meta.url), "utf8");
  const tripEditor = readFileSync(new URL("../components/trip/EditTripDialog.tsx", import.meta.url), "utf8");
  const mediaService = readFileSync(new URL("../services/media-service.server.ts", import.meta.url), "utf8");
  const recommendationCreator = readFileSync(new URL("../components/trip/RecommendationCreateControl.tsx", import.meta.url), "utf8");
  const recommendationRoute = readFileSync(new URL("../app/api/trips/[slug]/recommendations/route.ts", import.meta.url), "utf8");
  const mobileNavigation = header.match(/<nav className="site-mobile-nav"[\s\S]*?<\/nav>/)?.[0] || "";

  assert.match(css, /\.plan-columns\{height:auto;min-height:0\}/);
  assert.match(css, /\.itinerary-panel\{overflow:visible;max-height:none\}/);
  assert.match(css, /\.booking-add-button\{[^}]*background:var\(--ink\);[^}]*color:#fff/);
  assert.match(css, /\.add-itinerary-button\{[^}]*background:var\(--ink\);[^}]*color:#fff/);
  assert.match(css, /\.workspace-overlay\{position:fixed;inset:0/);
  const dialogCss = readFileSync(new URL("../app/dialogs.css", import.meta.url), "utf8");
  assert.match(dialogCss, /place-items: center/);
  assert.match(dialogCss, /background-image: none !important/);
  assert.match(css, /\.button-primary\{border:1px solid var\(--ink\);background:var\(--ink\);color:#fff/);
  assert.doesNotMatch(accommodation, /添加长途交通/);
  assert.match(transport, /modalOwner = `plan-add:\$\{slug\}`/);
  assert.match(transport, /submitLabel=\{`加入 \$\{targetDayLabel\}`\}/);
  assert.match(transport, /dynamic\(\(\) => import\("\.\/PlanAddEditor"\)/);
  assert.match(transport, /dirty=\{dirty\} busy=\{saving\}/);
  assert.match(transport, /finally\s*\{[^}]*setSaving\(false\);/);
  assert.doesNotMatch(transport, /公共交通/);
  assert.match(presence, /modalOwner = `presence:\$\{slug\}:\$\{dayId\}`/);
  assert.match(placeDiscovery, /modalOwner = `place-discovery:\$\{slug\}`/);
  assert.match(bookingEdit, /modalName = `booking-editor:\$\{props\.booking\.booking\.id\}`/);
  assert.match(accommodation, /EditorDialog/);
  assert.match(accommodation, /dirty=\{dirty\} busy=\{saving\}/);
  assert.match(transport, /EditorDialog/);
  assert.match(presence, /EditorDialog/);
  assert.match(presence, /dirty=\{dirty\} busy=\{saving\}/);
  assert.match(placeDiscovery, /EditorDialog/);
  assert.match(placeDiscovery, /dirty=\{dirty\} busy=\{saving\}/);
  assert.match(bookingEdit, /EditorDialog/);
  assert.match(bookingEdit, /busy=\{saving\}/);
  assert.match(bookingEdit, /确认删除/);
  assert.match(bookingEdit, /dirty=\{!deleting && snapshot !== initial\}/);
  assert.match(bookingEdit, /返回编辑/);
  assert.doesNotMatch(bookingEdit, /<details className="booking-edit-control"/);
  assert.match(budget, /allocationMode: "custom"/);
  assert.match(budget, /自定义金额/);
  assert.match(overlay, /createPortal/);
  assert.match(overlay, /useModalLifecycle\(open, surfaceRef, onClose\)/);
  const modalLifecycle = readFileSync(new URL("../components/site/useModalLifecycle.ts", import.meta.url), "utf8");
  assert.match(modalLifecycle, /document\.body\.style\.overflow = "hidden"/);
  assert.match(css, /\.trip-console\{gap:10px\}/);
  assert.match(css, /\.trip-console-side\{padding-top:12px\}/);
  assert.match(mobileNavigation, />首页</);
  assert.match(mobileNavigation, />我的旅行</);
  assert.match(mobileNavigation, />相册</);
  assert.match(mobileNavigation, />留言</);
  assert.match(mobileNavigation, />地图</);
  assert.match(desktopMap, /IntersectionObserver/);
  assert.match(desktopMap, /observer\.observe\(placeholder\.current\)/);
  assert.match(desktopMap, /dynamic<PlanMapProps>/);
  assert.match(tripEditor, /uploadMediaFile\(coverFile, "trip_cover"\)/);
  assert.match(mediaService, /"trip_cover"/);
  assert.match(recommendationCreator, /添加地点/);
  assert.match(recommendationCreator, /添加攻略/);
  assert.match(recommendationCreator, /添加小红书/);
  assert.match(recommendationCreator, /uploadMediaFile\(file, "recommendation_reference"\)/);
  assert.match(recommendationRoute, /isCore: false/);
  assert.match(css, /\.trip-plan-page,\.plan-columns,\.itinerary-panel\{overflow:visible\}/);
});

test("releases save state after success, API errors, refresh errors, and request failures", () => {
  const files = [
    "PlanAddEditor.tsx", "PlaceDiscoveryEditor.tsx", "RecommendationAddControl.tsx",
    "BookingCreateEditor.tsx", "BookingEditor.tsx", "BookingPlaceControl.tsx",
    "BudgetWorkspace.tsx", "BudgetEditors.tsx", "DayPresenceEditor.tsx", "EditTripDialog.tsx",
    "ItineraryItemEditor.tsx", "ItineraryItemPlaceControl.tsx", "ItineraryOrderControls.tsx",
    "NewTripForm.tsx", "PlanMap.tsx",
  ];
  for (const file of files) {
    const source = readFileSync(new URL(`../components/trip/${file}`, import.meta.url), "utf8");
    const startsPending = /set(?:Saving|Loading|Busy|Searching)\(true\)|setSavingPlan\(/.test(source);
    assert.equal(startsPending, true, `${file} should contain a pending mutation`);
    assert.match(source, /finally\s*\{[^}]*set(?:Saving|Loading|Busy|Searching|SavingPlan)\(/s, `${file} must release pending state in finally`);
  }
  const unlock = readFileSync(new URL("../components/auth/UnlockForm.tsx", import.meta.url), "utf8");
  assert.match(unlock, /catch[\s\S]*finally \{ setLoading\(false\); \}/);
});

test("keeps the performance boundaries for metadata, workspace views, and client navigation", async () => {
  const metadataPage = readFileSync(new URL("../app/trips/[slug]/plan/page.tsx", import.meta.url), "utf8");
  const workspaceService = readFileSync(new URL("../services/plan-workspace-service.server.ts", import.meta.url), "utf8");
  const workspace = readFileSync(new URL("../components/trip/TripPlanWorkspace.tsx", import.meta.url), "utf8");
  const dayNavigation = readFileSync(new URL("../components/trip/DayNavigation.tsx", import.meta.url), "utf8");
  assert.match(metadataPage, /findTripMetadataBySlug/);
  assert.doesNotMatch(metadataPage, /generateMetadata[\s\S]{0,300}getPlanWorkspace/);
  assert.match(workspaceService, /Promise\.all\(/);
  assert.match(workspaceService, /view === "budget"/);
  assert.match(workspaceService, /budgetPromise/);
  assert.doesNotMatch(workspaceService, /getDayTimeline/);
  assert.match(workspace, /from "\.\/WorkspaceNavLink"/);
  assert.match(workspace, /plan-member-filter[\s\S]{0,700}<WorkspaceNavLink/);
  assert.match(workspace, /<DayNavigation/);
  assert.match(dayNavigation, /className="day-navigation"[\s\S]{0,500}<WorkspaceNavLink/);
  assert.match(dayNavigation, /scrollIntoView\(\{ behavior: "smooth", block: "nearest", inline: "center" \}\)/);
  assert.match(workspace, /plan-view-tabs[\s\S]{0,500}<WorkspaceNavLink/);
  const workspaceNavLink = readFileSync(new URL("../components/trip/WorkspaceNavLink.tsx", import.meta.url), "utf8");
  assert.match(workspaceNavLink, /router\.push\(href\)/);
  assert.doesNotMatch(workspaceNavLink, /location\.(reload|assign)/);
  assert.doesNotMatch(workspace, /location\.(reload|assign)/);
  for (const file of ["app/trips/page.tsx", "app/trips/[slug]/not-found.tsx"]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(source, /WorkspaceNavLink as Link/);
    assert.doesNotMatch(source, /from "next\/link"/);
  }
  const budgetWorkspace = readFileSync(new URL("../components/trip/BudgetWorkspace.tsx", import.meta.url), "utf8");
  const planMap = readFileSync(new URL("../components/trip/PlanMap.tsx", import.meta.url), "utf8");
  assert.match(budgetWorkspace, /WorkspaceNavLink as Link/);
  assert.doesNotMatch(budgetWorkspace, /<a\b[^>]*href=/);
  assert.match(planMap, /WorkspaceNavLink as Link/);
  assert.doesNotMatch(planMap, /<a\b[^>]*href=/);
  for (const file of ["PlanAddControl.tsx", "PlanAddEditor.tsx", "ItineraryItemControl.tsx", "ItineraryOrderControls.tsx", "BookingCreateControl.tsx", "BookingCreateEditor.tsx", "BookingEditControl.tsx", "BookingEditor.tsx", "BookingPlaceControl.tsx", "DayPresenceControl.tsx", "DayPresenceEditor.tsx", "PlaceDiscoveryControl.tsx", "PlaceDiscoveryEditor.tsx", "ItineraryItemPlaceControl.tsx", "RecommendationAddControl.tsx", "BudgetWorkspace.tsx", "BudgetEditors.tsx", "PlanMap.tsx"]) {
    const source = readFileSync(new URL(`../components/trip/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /location\.(reload|assign)/, `${file} should use router invalidation`);
  }
  DB.prepareCount = 0;
  const response = await render("/trips/shanghai-hangzhou-2026/plan?view=planning");
  assert.equal(response.status, 200);
  assert.ok(DB.prepareCount < 30, `Planning should stay below 30 D1 statements (got ${DB.prepareCount})`);
});

test("filters the shared knowledge library in D1", async () => {
  const insert = DB.database.prepare(`INSERT INTO knowledge_entries
    (id, section, title, destination, created_at, updated_at)
    VALUES (?, 'travel_guide', ?, '桐庐', ?, ?)`);
  try {
    for (let index = 1; index <= 13; index += 1) {
      const suffix = String(index).padStart(2, "0");
      const timestamp = `2026-10-${suffix}T00:00:00.000Z`;
      insert.run(`perf-knowledge-${suffix}`, `知识素材 ${suffix}`, timestamp, timestamp);
    }

    const allHtml = await (await render("/knowledge?section=travel_guide&destination=桐庐")).text();
    assert.match(allHtml, /知识素材 13/);
    assert.match(allHtml, /知识素材 01/);
    const filteredHtml = await (await render("/knowledge?section=travel_guide&destination=桐庐&q=13")).text();
    assert.match(filteredHtml, /知识素材 13/);
    assert.doesNotMatch(filteredHtml, /知识素材 12/);
  } finally {
    DB.database.exec("DELETE FROM knowledge_entries WHERE id LIKE 'perf-knowledge-%'");
  }
});

async function createTrip(body) {
  const response = await render("/api/trips", { method: "POST", body });
  const payload = await response.json();
  assert.equal(response.status, 201, payload.error);
  return payload.trip;
}

function timelineNodeBlocks(html) {
  return [...html.matchAll(/<article class="timeline-node[^>]*>[\s\S]*?<\/article>/g)].map(([block]) => block);
}

test("keeps all Stage A routes available", async () => {
  const [home, cities, city, map] = await Promise.all([render(), render("/cities"), render("/cities/shanghai"), render("/map")]);
  assert.equal(home.status, 200);
  const homeHtml = await home.text();
  assert.match(homeHtml, /跳进地理书/);
  assert.match(homeHtml, /<a[^>]+href="\/trips"[^>]*>[\s\S]*?我的旅行[\s\S]*?<\/a>/);
  assert.match(homeHtml, /相册/);
  assert.match(homeHtml, /留言/);
  assert.equal(cities.status, 200); assert.equal(city.status, 200); assert.ok([302, 307].includes(map.status));
});

test("city pages use actual authorized destinations, trips and linked albums", async () => {
  const savedSession = sessionCookie;
  let trip, albumId;
  try {
    await loginAs("nini");
    trip = await createTrip({ title: "城市页面权限验证", status: "planning", cities: ["大阪"], startDate: "2033-04-01", endDate: "2033-04-02", memberIds: ["member-nini"] });
    const city = DB.database.prepare("SELECT c.slug FROM cities c JOIN trip_cities tc ON tc.city_id=c.id WHERE tc.trip_id=?").get(trip.id);
    const created = await render("/api/albums", { method: "POST", body: { title: "大阪关联相册验证", tripId: trip.id } });
    assert.equal(created.status, 201);
    albumId = (await created.json()).album.id;
    const index = await render("/cities");
    assert.equal(index.status, 200);
    const indexHtml = await index.text();
    assert.match(indexHtml, new RegExp(`/cities/${city.slug}`));
    assert.match(indexHtml, /网站主导航/);
    const detail = await render(`/cities/${city.slug}`);
    assert.equal(detail.status, 200);
    const html = await detail.text();
    assert.match(html, /城市页面权限验证/);
    assert.match(html, /大阪关联相册验证/);
    assert.match(html, new RegExp(`/albums/${albumId}`));
    assert.doesNotMatch(html, />[^<]*(?:架构已预留|后续阶段加入)[^<]*<|class="[^"]*\barchive-placeholder\b/);
    await loginAs("kiki");
    assert.equal((await render(`/cities/${city.slug}`)).status, 404);
    assert.doesNotMatch(await (await render("/cities")).text(), new RegExp(`/cities/${city.slug}`));
    assert.doesNotMatch(await (await render(`/cities/${city.slug}`)).text(), /大阪关联相册验证|城市页面权限验证/);
  } finally {
    await loginAs("nini");
    if (trip) await render(`/api/trips/${trip.slug}`, { method: "DELETE" });
    sessionCookie = savedSession;
  }
});

test("loads the imported travel desk with accessible navigation and no legacy photo wall", async () => {
  const html = await (await render("/")).text();
  const css = readFileSync(new URL("../app/home-journal.css", import.meta.url), "utf8");
  assert.doesNotMatch(html, /home-photo-wall mobile-home-secondary/);
  assert.doesNotMatch(html, /home-lower-grid mobile-home-secondary/);
  assert.match(html, /跳进地理书的旅行/);
  assert.match(html, /我的旅行/);
  assert.match(html, /留言/);
  assert.match(css, /@media \(max-width: 820px\)[\s\S]*?\.mobile-home-secondary \{ display: none!important; \}/);
  assert.match(html, /href="\/albums"[\s\S]*?>相册</);
});

test("creates and fully manages shared albums without leaking album media into other surfaces", async () => {
  const savedSession = sessionCookie;
  let albumId = "";
  const assetA = "album-test-a", assetB = "album-test-b", now = new Date().toISOString();
  try {
    await loginAs("nini");
    const emptyPage = await render("/albums"); assert.equal(emptyPage.status, 200); assert.match(await emptyPage.text(), /添加相册/);
    const created = await render("/api/albums", { method: "POST", body: { title: "共同旅行相册", description: "一起整理", tripId: null } });
    assert.equal(created.status, 201); albumId = (await created.json()).album.id;
    DB.database.prepare("INSERT INTO media_assets (id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at,ready_at) VALUES (?,?,?,?,?,'image/jpeg',100,'ready',?,?,?)").run(assetA,"member-nini","album","album/test-a.jpg","a.jpg",now,now,now);
    DB.database.prepare("INSERT INTO media_assets (id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at,ready_at) VALUES (?,?,?,?,?,'image/jpeg',100,'ready',?,?,?)").run(assetB,"member-nini","album","album/test-b.jpg","b.jpg",now,now,now);
    const attached = await render(`/api/albums/${albumId}/media`, { method: "POST", body: { assetIds: [assetA, assetB] } });
    assert.equal(attached.status, 200); assert.equal((await attached.json()).album.photos.length, 2);
    const attachRetry = await render(`/api/albums/${albumId}/media`, { method: "POST", body: { assetIds: [assetA, assetB] } });
    assert.equal(attachRetry.status, 200); assert.equal((await attachRetry.json()).album.photos.length, 2);
    const favorited = await render(`/api/albums/${albumId}/media/batch`, { method: "PATCH", body: { action: "favorite", assetIds: [assetA], isFavorite: true } });
    assert.equal(favorited.status, 200); assert.equal((await favorited.json()).album.photos.find((photo) => photo.assetId === assetA).isFavorite, true);
    const homeWithFavorites = await (await render("/")).text();
    assert.match(homeWithFavorites, /album-test-a/);
    assert.match(homeWithFavorites, /album-test-a\?variant=thumb/);
    assert.match(homeWithFavorites, /album-test-a\?variant=display/);
    assert.doesNotMatch(homeWithFavorites, /album-test-b\?variant=(?:card|thumb|display)/);
    const tagged = await render(`/api/albums/${albumId}/media/batch`, { method: "PATCH", body: { action: "addTag", assetIds: [assetA, assetB], tagName: "桂林山水" } });
    assert.equal(tagged.status, 200); assert.equal((await tagged.json()).album.tags[0].name, "桂林山水");
    const dated = await render(`/api/albums/${albumId}/media/batch`, { method: "PATCH", body: { action: "date", assetIds: [assetA], capturedAt: "2026-08-16T12:00:00" } });
    assert.equal(dated.status, 200); assert.match((await dated.json()).album.photos.find((photo) => photo.assetId === assetA).capturedAt, /^2026-08-16/);
    const detailHtml = await (await render(`/albums/${albumId}`)).text(); assert.match(detailHtml, /aria-label="添加照片"/); assert.match(detailHtml, /照片筛选/);
    assert.equal(DB.database.prepare("SELECT cover_media_asset_id cover FROM albums WHERE id=?").get(albumId).cover, assetA);
    const reordered = await render(`/api/albums/${albumId}/media`, { method: "PATCH", body: { assetIds: [assetB, assetA] } }); assert.equal(reordered.status, 200);
    const orderBeforeFailure = DB.database.prepare("SELECT media_asset_id,sort_order FROM album_media WHERE album_id=? ORDER BY sort_order").all(albumId);
    assert.deepEqual(orderBeforeFailure.map(row => row.media_asset_id), [assetB, assetA]);
    const updatedBeforeFailure = DB.database.prepare("SELECT updated_at FROM albums WHERE id=?").get(albumId);
    DB.failBatchAt = 1;
    const failedReorder = await render(`/api/albums/${albumId}/media`, { method: "PATCH", body: { assetIds: [assetA, assetB] } });
    assert.equal(failedReorder.status, 500);
    assert.deepEqual(DB.database.prepare("SELECT media_asset_id,sort_order FROM album_media WHERE album_id=? ORDER BY sort_order").all(albumId), orderBeforeFailure);
    assert.deepEqual(DB.database.prepare("SELECT updated_at FROM albums WHERE id=?").get(albumId), updatedBeforeFailure);
    const covered = await render(`/api/albums/${albumId}`, { method: "PATCH", body: { coverMediaAssetId: assetB } }); assert.equal(covered.status, 200);
    await loginAs("kiki");
    const collaborativeEdit = await render(`/api/albums/${albumId}`, { method: "PATCH", body: { title: "全员共同整理" } }); assert.equal(collaborativeEdit.status, 403);
    await loginAs("nini");
    const removed = await render(`/api/albums/${albumId}/media/${assetB}`, { method: "DELETE" }); assert.equal(removed.status, 200);
    assert.equal(DB.database.prepare("SELECT count(*) count FROM media_assets WHERE id=?").get(assetB).count, 0);
    assert.equal(DB.database.prepare("SELECT cover_media_asset_id cover FROM albums WHERE id=?").get(albumId).cover, assetA);
    assert.equal(DB.database.prepare("SELECT count(*) count FROM guestbook_message_media WHERE media_asset_id=?").get(assetA).count, 0);
    assert.equal(DB.database.prepare("SELECT count(*) count FROM recommendation_reference_media WHERE media_asset_id=?").get(assetA).count, 0);
    assert.equal(DB.database.prepare("SELECT count(*) count FROM home_featured_photos WHERE media_asset_id=?").get(assetA).count, 0);
    const deleted = await render(`/api/albums/${albumId}`, { method: "DELETE" }); assert.equal(deleted.status, 200);
    assert.ok(DB.database.prepare("SELECT deleted_at FROM albums WHERE id=?").get(albumId).deleted_at);
    assert.equal(DB.database.prepare("SELECT count(*) count FROM media_assets WHERE id=?").get(assetA).count, 1);
  } finally {
    if (albumId) { DB.database.prepare("DELETE FROM album_media WHERE album_id=?").run(albumId); DB.database.prepare("DELETE FROM albums WHERE id=?").run(albumId); }
    DB.database.prepare("DELETE FROM media_assets WHERE id IN (?,?)").run(assetA, assetB);
    sessionCookie = savedSession;
  }
});

test("enforces Trip membership and album-author metadata edits", async () => {
  const savedSession = sessionCookie;
  let trip, albumId = "";
  try {
    await loginAs("nini");
    trip = await createTrip({ title: "相册权限边界", status: "planning", startDate: "2030-01-01", endDate: "2030-01-01", memberIds: ["member-nini"] });
    const created = await render("/api/albums", { method: "POST", body: { title: "私有 Trip 相册", tripId: trip.id } }); assert.equal(created.status, 201); albumId = (await created.json()).album.id;
    await loginAs("kiki");
    assert.equal((await render(`/api/albums/${albumId}`)).status, 403);
    assert.doesNotMatch(await (await render("/")).text(), /私有 Trip 相册/);
    assert.equal((await render(`/api/albums/${albumId}`, { method: "PATCH", body: { title: "越权修改" } })).status, 403);
    await loginAs("nini");
    assert.equal((await render(`/api/albums/${albumId}`, { method: "PATCH", body: { title: "作者修改成功" } })).status, 200);
  } finally {
    await loginAs("nini");
    if (albumId) { DB.database.prepare("DELETE FROM album_media WHERE album_id=?").run(albumId); DB.database.prepare("DELETE FROM albums WHERE id=?").run(albumId); }
    if (trip) assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
    sessionCookie = savedSession;
  }
});

test("album membership is independent, revocable and protects favorites and media", async () => {
  const saved=sessionCookie,asset="album-member-private-photo",now=new Date().toISOString();let id,trip;
  try{
    await loginAs("nini");
    trip=await createTrip({title:"独立相册关联旅行",status:"planning",startDate:"2032-02-01",endDate:"2032-02-01",memberIds:["member-nini"]});
    const response=await render("/api/albums",{method:"POST",body:{title:"相册独立人员测试",tripId:trip.id,memberIds:["member-zhu-jingqi"]}});
    assert.equal(response.status,201);id=(await response.json()).album.id;
    DB.database.prepare("INSERT INTO media_assets(id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at,ready_at) VALUES(?,'member-nini','album',?,'private.jpg','image/jpeg',10,'ready',?,?,?)").run(asset,asset,now,now,now);
    assert.equal((await render(`/api/albums/${id}/media`,{method:"POST",body:{assetIds:[asset]}})).status,200);
    assert.equal((await render(`/api/albums/${id}/media/${asset}`,{method:"PATCH",body:{isFavorite:true}})).status,200);
    await loginAs("kiki");
    assert.equal(DB.database.prepare("SELECT count(*) AS n FROM trip_members WHERE trip_id=? AND member_id=?").get(trip.id,"member-zhu-jingqi").n,0);
    assert.equal((await render(`/api/albums/${id}`)).status,200);
    assert.match(await(await render("/")).text(),new RegExp(asset));
    assert.equal((await render(`/api/media/${asset}`)).status,503); // Authorized, synthetic harness has no R2.
    assert.equal((await render(`/api/albums/${id}`,{method:"PATCH",body:{memberIds:["member-zhu-jingqi"]}})).status,403);
    await loginAs("nini");
    assert.equal((await render(`/api/albums/${id}`,{method:"PATCH",body:{memberIds:["missing-member"]}})).status,400);
    assert.equal((await render(`/api/albums/${id}`,{method:"PATCH",body:{memberIds:[]}})).status,200);
    assert.equal(DB.database.prepare("SELECT count(*) AS n FROM album_members WHERE album_id=?").get(id).n,1);
    DB.database.prepare("INSERT INTO trip_members(trip_id,member_id) VALUES(?,?)").run(trip.id,"member-zhu-jingqi");
    await loginAs("kiki");
    assert.doesNotMatch(await(await render("/api/albums")).text(),new RegExp(id));
    assert.doesNotMatch(await(await render("/")).text(),new RegExp(asset));
    assert.equal((await render(`/api/albums/${id}`)).status,403);
    assert.equal((await render(`/api/albums/${id}/selection`)).status,403);
    assert.equal((await render(`/api/albums/${id}/media/${asset}`,{method:"PATCH",body:{isFavorite:false}})).status,403);
    assert.equal((await render(`/api/media/${asset}`)).status,404);
    for (const variant of ["thumb", "card", "display", "original"]) {
      const denied = await render(`/api/media/${asset}?variant=${variant}`);
      assert.equal(denied.status, 404);
      assert.match(denied.headers.get("cache-control"), /no-store/);
    }
    for (const [path, method, body] of [
      [`/api/albums/${id}?filter=favorite`, "GET"],
      [`/api/albums/${id}/selection?filter=favorite`, "GET"],
      [`/api/albums/${id}/media`, "POST", { assetIds: [asset] }],
      [`/api/albums/${id}/media`, "PATCH", { assetIds: [asset] }],
      [`/api/albums/${id}/media/batch`, "PATCH", { action: "addTag", tagName: "无权标签", assetIds: [asset] }],
      [`/api/albums/${id}/media/${asset}`, "DELETE"],
      [`/api/albums/${id}/media/batch`, "DELETE", { assetIds: [asset] }],
      [`/api/albums/${id}`, "DELETE"],
    ]) assert.equal((await render(path, { method, body })).status, 403, method + " " + path);
    const search = await render("/search?q=" + encodeURIComponent("相册独立人员测试"));
    assert.doesNotMatch(await search.text(), new RegExp(`href="/albums/${id}`));
    await loginAs("nini");assert.equal((await render(`/api/albums/${id}`)).status,200);
  }finally{if(id){DB.database.prepare("DELETE FROM album_media WHERE album_id=?").run(id);DB.database.prepare("DELETE FROM albums WHERE id=?").run(id);}DB.database.prepare("DELETE FROM media_assets WHERE id=?").run(asset);if(trip){await loginAs("nini");await render(`/api/trips/${trip.slug}`,{method:"DELETE"});}sessionCookie=saved;}
});

test("rejects foreign origins across all album write endpoints without changing data", async () => {
  const saved = sessionCookie, asset = "album-origin-regression-photo", now = new Date().toISOString();
  let id;
  try {
    await loginAs("nini");
    const created = await render("/api/albums", { method: "POST", body: { title: "相册来源校验" } });
    assert.equal(created.status, 201);
    id = (await created.json()).album.id;
    DB.database.prepare("INSERT INTO media_assets(id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at) VALUES(?,'member-nini','album',?,'private.jpg','image/jpeg',10,'ready',?,?)").run(asset, asset, now, now);
    assert.equal((await render(`/api/albums/${id}/media`, { method: "POST", body: { assetIds: [asset] } })).status, 200);
    const snapshot = () => ({
      album: DB.database.prepare("SELECT * FROM albums WHERE id=?").get(id),
      photos: DB.database.prepare("SELECT * FROM album_media WHERE album_id=?").all(id),
      asset: DB.database.prepare("SELECT * FROM media_assets WHERE id=?").get(asset),
    });
    const before = snapshot(), root = `/api/albums/${id}`;
    const writes = [
      [root, "PATCH", { title: "不应修改" }],
      [root + "/media", "POST", { assetIds: [asset] }],
      [root + "/media", "PATCH", { assetIds: [asset] }],
      [root + "/media/" + asset, "PATCH", { isFavorite: true }],
      [root + "/media/batch", "PATCH", { action: "favorite", isFavorite: true, assetIds: [asset] }],
      [root + "/media/" + asset, "DELETE"],
      [root + "/media/batch", "DELETE", { assetIds: [asset] }],
      [root, "DELETE"],
    ];
    for (const headers of [{ origin: "https://foreign.example" }, { "sec-fetch-site": "cross-site" }]) {
      for (const [path, method, body] of writes) {
        const result = await render(path, { method, body, headers });
        assert.equal(result.status, 403, method + " " + path);
        assert.equal((await result.json()).code, "INVALID_ORIGIN");
        assert.deepEqual(snapshot(), before);
      }
    }
  } finally {
    if (id) {
      DB.database.prepare("DELETE FROM album_media WHERE album_id=?").run(id);
      DB.database.prepare("DELETE FROM albums WHERE id=?").run(id);
    }
    DB.database.prepare("DELETE FROM media_assets WHERE id=?").run(asset);
    sessionCookie = saved;
  }
});

test("creates an already completed Trip from the new Trip flow", async () => {
  const form = await render("/trips/new");
  const html = await form.text();
  assert.match(html, /checked=""[^>]*\/?>待出行|待出行/);
  assert.match(html, /已出行/);

  const trip = await createTrip({
    title: "已完成行程回归测试",
    status: "completed",
    cities: ["苏州"],
    startDate: "2024-04-01",
    endDate: "2024-04-02",
    people: 1,
  });
  try {
    assert.equal(trip.status, "completed");
    const completed = await render("/trips?status=completed");
    assert.match(await completed.text(), /已完成行程回归测试/);
  } finally {
    assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
  }
});

test("lists the Shanghai Hangzhou trip through the shared workspace", async () => {
  const [all, planning, inspiration] = await Promise.all([render("/trips"), render("/trips?status=planning"), render("/trips?status=inspiration")]);
  const allHtml = await all.text();
  assert.match(allHtml, /上海 \+ 杭州/);
  assert.match(allHtml, /aria-label="Trip Bossxie 首页"/);
  assert.match(allHtml, /网站主导航/);
  assert.match(allHtml, /<a[^>]+aria-label="新建行程"[^>]+href="\/trips\/new"[^>]*>＋<\/a>/);
  assert.match(allHtml, /<a[^>]+href="\/trips\?status=inspiration"/);
  assert.match(allHtml, /<a[^>]+href="\/trips\/shanghai-hangzhou-2026\/plan"/);
  assert.match(await planning.text(), /上海 \+ 杭州/);
  assert.doesNotMatch(await inspiration.text(), /上海 \+ 杭州/);
});

test("keeps the private homepage, global search, and media upload boundaries scoped to the signed-in member", async () => {
  const savedSession = sessionCookie;
  let privateTrip;
  try {
    await loginAs("nini");
    privateTrip = await createTrip({ title: "nini 私有搜索边界", status: "planning", cities: ["上海"], memberIds: ["member-nini"] });

    const ownSearch = await render("/search?q=nini%20%E7%A7%81%E6%9C%89");
    assert.equal(ownSearch.status, 200);
    assert.match(await ownSearch.text(), /nini 私有搜索边界/);

    const invalidUpload = await render("/api/media/uploads", { method: "POST", body: { purpose: "guestbook", filename: "unsafe.svg", contentType: "image/svg+xml", byteSize: 1200 } });
    assert.equal(invalidUpload.status, 400);
    const unconfiguredUpload = await render("/api/media/uploads", { method: "POST", body: { purpose: "guestbook", filename: "photo.jpg", contentType: "image/jpeg", byteSize: 1200 } });
    assert.equal(unconfiguredUpload.status, 503);
    await loginAs("kiki");
    const otherSearch = await render("/search?q=nini%20%E7%A7%81%E6%9C%89");
    assert.equal(otherSearch.status, 200);
    assert.doesNotMatch(await otherSearch.text(), /nini 私有搜索边界/);
  } finally {
    await loginAs("nini");
    if (privateTrip) assert.equal((await render(`/api/trips/${privateTrip.slug}`, { method: "DELETE" })).status, 200);
    sessionCookie = savedSession;
  }
});

test("shares a Trip cover with its members without exposing orphaned cover media", async () => {
  const savedSession = sessionCookie;
  const assetId = "trip-cover-auth-test";
  let trip;
  const now = new Date().toISOString();
  try {
    await loginAs("nini");
    trip = await createTrip({ title: "Trip 封面授权边界", status: "planning", cities: ["上海"], memberIds: ["member-nini", "member-zhu-jingqi"] });
    DB.database.prepare("INSERT INTO media_assets (id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at,ready_at) VALUES (?,?,?,?,?,'image/jpeg',100,'ready',?,?,?)").run(assetId, "member-nini", "trip_cover", "trip-cover/test.jpg", "cover.jpg", now, now, now);
    DB.database.prepare("UPDATE trips SET cover=? WHERE id=?").run(`/api/media/${assetId}?variant=display`, trip.id);
    const owner = await render(`/api/media/${assetId}`);
    assert.notEqual(owner.status, 401);
    await loginAs("kiki");
    const member = await render(`/api/media/${assetId}`);
    assert.notEqual(member.status, 404);
    await loginAs("刘徐");
    const outsider = await render(`/api/media/${assetId}`);
    assert.equal(outsider.status, 404);
    DB.database.prepare("UPDATE trips SET cover=NULL WHERE id=?").run(trip.id);
  } finally {
    await loginAs("nini");
    if (trip) assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
    DB.database.prepare("DELETE FROM media_assets WHERE id=?").run(assetId);
    sessionCookie = savedSession;
  }
});

test("allows members to leave messages while keeping edit and delete ownership", async () => {
  const savedSession = sessionCookie;
  let messageId = "";
  try {
    await loginAs("nini");
    const created = await render("/api/guestbook", { method: "POST", body: { body: "首页留言回归测试", mediaAssetIds: [] } });
    assert.equal(created.status, 201);
    messageId = (await created.json()).message.id;
    assert.equal(DB.database.prepare("SELECT author_member_id FROM guestbook_messages WHERE id = ?").get(messageId).author_member_id, "member-nini");

    await loginAs("kiki");
    assert.equal((await render(`/api/guestbook/${messageId}`, { method: "PATCH", body: { body: "不应越权修改" } })).status, 403);
    assert.equal((await render(`/api/guestbook/${messageId}`, { method: "DELETE" })).status, 403);

    await loginAs("nini");
    const updated = await render(`/api/guestbook/${messageId}`, { method: "PATCH", body: { body: "首页留言已更新" } });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).message.body, "首页留言已更新");
    assert.equal((await render(`/api/guestbook/${messageId}`, { method: "DELETE" })).status, 200);
    assert.equal(DB.database.prepare("SELECT deleted_at IS NOT NULL AS deleted FROM guestbook_messages WHERE id = ?").get(messageId).deleted, 1);
  } finally {
    if (messageId) DB.database.prepare("DELETE FROM guestbook_messages WHERE id = ?").run(messageId);
    sessionCookie = savedSession;
  }
});

test("lets a Trip member create a non-core Guide with ordered real Places and an attributed reference", async () => {
  const savedSession = sessionCookie;
  let recommendationId = "";
  try {
    await loginAs("nini");
    const itemsBefore = DB.database.prepare("SELECT count(*) count FROM itinerary_items WHERE trip_id = 'trip-shanghai-hangzhou-2026'").get().count;
    const response = await render("/api/trips/shanghai-hangzhou-2026/recommendations", { method: "POST", body: {
      kind: "guide",
      guideType: "day_trip",
      category: "attraction",
      title: "成员添加攻略回归",
      summary: "只进入素材库",
      estimatedDurationMinutes: 360,
      areaKey: "shanghai",
      areaLabel: "上海",
      components: [{ placeId: "place-the-bund" }, { placeId: "place-shanghai-disney" }],
      reference: { platform: "xiaohongshu", title: "真实来源由成员确认", sourceUrl: "https://www.xiaohongshu.com/explore/test-reference", note: "测试引用" },
    } });
    assert.equal(response.status, 201);
    recommendationId = (await response.json()).recommendation.id;
    const recommendation = DB.database.prepare("SELECT kind, guide_type, category, is_core, created_by_member_id FROM recommendations WHERE id = ?").get(recommendationId);
    assert.deepEqual({ ...recommendation }, { kind: "guide", guide_type: "day_trip", category: "attraction", is_core: 0, created_by_member_id: "member-nini" });
    const options = DB.database.prepare("SELECT place_id, relation_type, sort_order FROM recommendation_place_options WHERE recommendation_id = ? ORDER BY sort_order").all(recommendationId);
    assert.deepEqual(options.map((row) => ({ ...row })), [{ place_id: "place-the-bund", relation_type: "component", sort_order: 0 }, { place_id: "place-shanghai-disney", relation_type: "component", sort_order: 1 }]);
    const reference = DB.database.prepare("SELECT platform, source_url, created_by_member_id, updated_by_member_id FROM recommendation_references WHERE recommendation_id = ?").get(recommendationId);
    assert.deepEqual({ ...reference }, { platform: "xiaohongshu", source_url: "https://www.xiaohongshu.com/explore/test-reference", created_by_member_id: "member-nini", updated_by_member_id: "member-nini" });
    assert.equal(DB.database.prepare("SELECT count(*) count FROM itinerary_items WHERE trip_id = 'trip-shanghai-hangzhou-2026'").get().count, itemsBefore);
    const invalidPreview = await render("/api/trips/shanghai-hangzhou-2026/recommendations/xiaohongshu/preview", { method: "POST", body: { url: "https://example.com/not-xhs" } });
    assert.equal(invalidPreview.status, 400);
  } finally {
    if (recommendationId) DB.database.prepare("DELETE FROM recommendations WHERE id = ?").run(recommendationId);
    sessionCookie = savedSession;
  }
});

test("hydrates Shanghai Hangzhou from D1 with stage participation after retiring legacy planning rows", async () => {
  const trip = DB.database.prepare("SELECT id, slug, title, status, start_date, end_date, people, protected FROM trips WHERE slug = ?").get("shanghai-hangzhou-2026");
  assert.deepEqual({ ...trip }, { id: "trip-shanghai-hangzhou-2026", slug: "shanghai-hangzhou-2026", title: "上海 + 杭州", status: "planning", start_date: "2026-09-23", end_date: "2026-09-27", people: 4, protected: 1 });
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM trip_members WHERE trip_id = ?").get(trip.id).count, 5);
  const stageCounts = DB.database.prepare("SELECT s.title, count(sm.member_id) AS members FROM trip_stages s LEFT JOIN trip_stage_members sm ON sm.stage_id = s.id WHERE s.trip_id = ? GROUP BY s.id ORDER BY s.sort_order").all(trip.id);
  assert.deepEqual(stageCounts.map((stage) => ({ ...stage })), [{ title: "上海阶段", members: 4 }, { title: "杭州阶段", members: 5 }]);
  const stageMembers = DB.database.prepare("SELECT s.title, sm.member_id FROM trip_stages s INNER JOIN trip_stage_members sm ON sm.stage_id = s.id WHERE s.trip_id = ? ORDER BY s.sort_order, sm.member_id").all(trip.id);
  assert.deepEqual(stageMembers.map((stage) => ({ ...stage })), [
    { title: "上海阶段", member_id: "member-liu-xu" },
    { title: "上海阶段", member_id: "member-nini" },
    { title: "上海阶段", member_id: "member-sun-yan" },
    { title: "上海阶段", member_id: "member-wang-jingwen" },
    { title: "杭州阶段", member_id: "member-liu-xu" },
    { title: "杭州阶段", member_id: "member-nini" },
    { title: "杭州阶段", member_id: "member-sun-yan" },
    { title: "杭州阶段", member_id: "member-wang-jingwen" },
    { title: "杭州阶段", member_id: "member-zhu-jingqi" },
  ]);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM trip_places WHERE trip_id = ?").get(trip.id).count, 0);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM day_places WHERE day_id IN (SELECT id FROM days WHERE trip_id = ?)").get(trip.id).count, 0);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM places WHERE id IN ('place-pvg-t2','place-shanghai-south','place-shanghai-disney','place-oriental-pearl','place-the-bund','place-hangzhou-east') AND coordinate_system = 'GCJ02' AND latitude IS NOT NULL AND longitude IS NOT NULL").get().count, 6);
  const page = await render("/trips");
  assert.match(await page.text(), />5 人</);
  const detail = await render("/trips/shanghai-hangzhou-2026");
  assert.equal(detail.status, 307);
  assert.equal(new URL(detail.headers.get("location"), "http://localhost").pathname, "/trips/shanghai-hangzhou-2026/plan");
  const plan = await render("/trips/shanghai-hangzhou-2026/plan?view=planning");
  assert.equal(plan.status, 200);
  const planHtml = await plan.text();
  assert.match(planHtml, /TRIP CONSOLE/);
  assert.match(planHtml, /从知识库添加/);
  assert.doesNotMatch(planHtml, /简单方位图/);
  assert.doesNotMatch(planHtml, /active-candidate/);
});

test("keeps the confirmed flight personal and leaves airports pending", async () => {
  const flight = DB.database.prepare("SELECT id, title, booking_reference, origin_place_id, destination_place_id, total_amount_minor FROM bookings WHERE id = 'booking-shanghai-hangzhou-flight-szx-sha-20260923'").get();
  assert.deepEqual({ ...flight }, { id: "booking-shanghai-hangzhou-flight-szx-sha-20260923", title: "深圳 → 上海航班", booking_reference: "航班号：Y87578", origin_place_id: null, destination_place_id: null, total_amount_minor: 48000 });
  assert.deepEqual(DB.database.prepare("SELECT member_id FROM booking_participants WHERE booking_id = ?").all(flight.id).map((row) => row.member_id), ["member-nini"]);
  assert.deepEqual(DB.database.prepare("SELECT member_id, amount_minor FROM booking_cost_allocations WHERE cost_line_id = 'booking-cost-flight-y87578'").all().map((row) => ({ ...row })), [{ member_id: "member-nini", amount_minor: 48000 }]);
  const niniHtml = await (await render("/trips/shanghai-hangzhou-2026/plan?view=planning&day=trip-shanghai-hangzhou-2026-day-1")).text();
  assert.match(niniHtml, /深圳 → 上海航班/); assert.match(niniHtml, /起点待确认/); assert.match(niniHtml, /终点待确认/); assert.match(niniHtml, /完善起点/); assert.match(niniHtml, /完善终点/); assert.match(niniHtml, /¥480/);
  await loginAs("王静雯");
  const wangHtml = await (await render("/trips/shanghai-hangzhou-2026/plan?view=planning&day=trip-shanghai-hangzhou-2026-day-1&member=member-wang-jingwen")).text();
  assert.doesNotMatch(wangHtml, /深圳 → 上海航班/);
  await loginAs("nini");
});

test("keeps the generic map fit guard and candidate marker semantics", () => {
  const planMap = readFileSync(new URL("../components/trip/PlanMap.tsx", import.meta.url), "utf8");
  assert.match(planMap, /markerObjects/);
  assert.match(planMap, /lastFitSignature/);
  assert.match(planMap, /setFitView\(markerObjects\.current\)/);
  assert.match(planMap, /当天成员尚未设置/);
  assert.match(planMap, /routeFare/);
  assert.match(planMap, /mainLine/);
  assert.doesNotMatch(planMap, /左转|右转/);
  assert.match(planMap, /mapMode === "library" && searchCity/);
  assert.match(planMap, /cityId = mapMode === "library" \? searchCity\?\.id : undefined/);
});

test("routes every Trip through the unified planning renderer without Shanghai-specific paths", () => {
  const route = readFileSync(new URL("../app/trips/[slug]/page.tsx", import.meta.url), "utf8");
  const workspace = readFileSync(new URL("../components/trip/TripPlanWorkspace.tsx", import.meta.url), "utf8");
  assert.ok(route.includes("redirect(`/trips/${slug}/plan`)"));
  assert.doesNotMatch(route, /TripDetailPage|GenericTripDetail|protectedTripSlug|shanghai-hangzhou-2026/);
  assert.match(workspace, /timelineNodesByDay/);
  assert.match(workspace, /timelineEdgesByDay/);
  assert.doesNotMatch(workspace, /!trip\.protected/);
  for (const file of ["TripDetailPage.tsx", "GenericTripDetail.tsx", "DayPlacesEditor.tsx", "GenericTripMap.tsx", "ItineraryDragHandle.tsx", "BookingDisplayNameControl.tsx", "TimelinePlacementControl.tsx"]) {
    assert.equal(existsSync(new URL(`../components/trip/${file}`, import.meta.url)), false, `${file} should be retired`);
  }
});

test("creates and persists inspiration and planning trips", async () => {
  const inspirationTrip = await createTrip({ title: "日本关西", status: "inspiration", cities: ["大阪", "京都", "奈良"], undated: true, people: 2 });
  const planningTrip = await createTrip({ title: "Tokyo Spring", status: "planning", cities: ["东京"], startDate: "2027-04-02", endDate: "2027-04-04", people: 1 });
  assert.match(inspirationTrip.slug, /^trip-undated-[a-z0-9]+$/);
  assert.match(planningTrip.slug, /^tokyo-spring-2027$/);
  const [inspirationPage, planningPage, allAfterRefresh] = await Promise.all([render("/trips?status=inspiration"), render("/trips?status=planning"), render("/trips")]);
  assert.match(await inspirationPage.text(), /日本关西/);
  assert.match(await planningPage.text(), /Tokyo Spring/);
  assert.match(await allAfterRefresh.text(), /日本关西/);
  const genericDetail = await render(`/trips/${planningTrip.slug}`);
  assert.equal(genericDetail.status, 307);
  assert.equal(new URL(genericDetail.headers.get("location"), "http://localhost").pathname, `/trips/${planningTrip.slug}/plan`);
  const plan = await render(`/trips/${planningTrip.slug}/plan`);
  const planHtml = await plan.text();
  assert.equal(plan.status, 200);
  assert.match(planHtml, /Tokyo Spring/); assert.match(planHtml, /TRIP CONSOLE/); assert.match(planHtml, /规划/);
});

test("avoids duplicate slugs", async () => {
  const duplicate = await createTrip({ title: "Tokyo Spring", status: "planning", cities: ["东京"], startDate: "2027-04-10", endDate: "2027-04-10", people: 1 });
  assert.equal(duplicate.slug, "tokyo-spring-2027-2");
});

test("rejects nonexistent trip members before creating or changing any trip data", async () => {
  const snapshot = () => JSON.stringify(["trips", "cities", "trip_cities", "days", "trip_members"].map(table => DB.database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  const missingMember = `missing-${crypto.randomUUID()}`;
  const beforeCreate = snapshot();
  const invalid = { title: "不得残留的新行程", status: "planning", cities: ["不得创建的城市"], startDate: "2035-01-01", endDate: "2035-01-03", memberIds: [missingMember], people: 1 };
  const createResponse = await render("/api/trips", { method: "POST", body: invalid });
  assert.equal(createResponse.status, 400);
  assert.equal((await createResponse.json()).code, "INVALID_TRIP_MEMBERS");
  assert.equal(snapshot(), beforeCreate);
  const trip = await createTrip({ title: "保留原行程", status: "planning", cities: [], startDate: "2035-01-01", endDate: "2035-01-02", memberIds: ["member-nini"] });
  const beforeUpdate = snapshot();
  const updateResponse = await render(`/api/trips/${trip.slug}`, { method: "PUT", body: invalid });
  assert.equal(updateResponse.status, 400);
  assert.match((await updateResponse.json()).error, /所选成员不存在/);
  assert.equal(snapshot(), beforeUpdate);
});

test("returns a normal Not Found page for an unknown trip", async () => {
  const response = await render("/trips/does-not-exist");
  assert.equal(response.status, 404); assert.match(await response.text(), /没有找到这条行程/);
});

test("retires the old Shanghai Hangzhou detail behind the planning workspace", async () => {
  const response = await render("/trips/shanghai-hangzhou-2026");
  assert.equal(response.status, 307);
  assert.equal(new URL(response.headers.get("location"), "http://localhost").pathname, "/trips/shanghai-hangzhou-2026/plan");
  const plan = await render("/trips/shanghai-hangzhou-2026/plan?view=planning");
  assert.equal(plan.status, 200);
  const html = await plan.text();
  assert.match(html, /TRIP CONSOLE/); assert.match(html, /上海迪士尼/);
  assert.match(html, /<button[^>]*aria-label="编辑事项"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"[^>]*>/);
  assert.match(html, /class="plan-timeline compact-itinerary"/);
  assert.match(html, /class="timeline-time"/);
  assert.doesNotMatch(html, />可调整</);
  assert.doesNotMatch(html, /<textarea[^>]*>[^<]*<\/textarea>/);
  assert.doesNotMatch(html, /Starter Project|react-loading-skeleton|简单方位图/);
});

test("renders the E1 planning workspace from Booking, Recommendation and ItineraryItem truth", async () => {
  const day1 = "trip-shanghai-hangzhou-2026-day-1", day2 = "trip-shanghai-hangzhou-2026-day-2", day3 = "trip-shanghai-hangzhou-2026-day-3", day4 = "trip-shanghai-hangzhou-2026-day-4", day5 = "trip-shanghai-hangzhou-2026-day-5";
  const planning = await render(`/trips/shanghai-hangzhou-2026/plan?view=planning&day=${day1}`), html = await planning.text();
  assert.equal(planning.status, 200);
  assert.match(html, /TRIP CONSOLE/); assert.match(html, /2026\.09\.23 — 09\.27/); assert.match(html, /上海4人 · 杭州5人/);
  assert.match(html, /06:35–08:55/); assert.match(html, /¥480/); assert.match(html, /上海南酒店/); assert.match(html, /杭州东酒店/); assert.match(html, /深圳.?→.?上海/); assert.match(html, /开园 → 闭园/); assert.match(html, /营业时间待确认/);
  for (const label of ["09/23", "09/24", "09/25", "09/26", "09/27"]) assert.match(html, new RegExp(label));
  assert.match(html, /从知识库添加/); assert.match(html, /上海迪士尼/); assert.match(html, /data-timeline-edge-kind="long-distance"/); assert.doesNotMatch(html, /已确认订单/); assert.doesNotMatch(html, /Booking Anchor/); assert.match(html, /当天成员/);
  assert.doesNotMatch(html, /SZX-SHA-HGH|开始做选择|跳进地理书的旅行/);

  const day2Html = await (await render(`/trips/shanghai-hangzhou-2026/plan?view=planning&day=${day2}`)).text();
  for (const label of ["武康大楼", "外滩", "东方明珠", "上海 → 杭州", "未关联地图位置"]) assert.match(day2Html, new RegExp(label));
  const day3Html = await (await render(`/trips/shanghai-hangzhou-2026/plan?view=planning&day=${day3}`)).text();
  for (const label of ["灵隐寺", "财神庙", "西湖"]) assert.match(day3Html, new RegExp(label));
  assert.match(await (await render(`/trips/shanghai-hangzhou-2026/plan?view=planning&day=${day4}`)).text(), /桐庐一日攻略 \/ 桐庐往返/);
  assert.match(await (await render(`/trips/shanghai-hangzhou-2026/plan?view=planning&day=${day5}`)).text(), /杭州东酒店/);
});

test("planning skips the retired material library reads while map candidates remain available", async (context) => {
  const queries = [], prepare = DB.prepare;
  const spy = context.mock.method(DB, "prepare", function (sql) { queries.push(sql); return prepare.call(this, sql); });
  try {
    const response = await render("/trips/shanghai-hangzhou-2026/plan?view=planning&day=trip-shanghai-hangzhou-2026-day-1&member=all");
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /上海迪士尼/);
    assert.match(html, /从知识库添加/);
    assert.ok(!queries.some(sql => /from "recommendations"/i.test(sql)), "planning must not read a retired recommendations list or count");
    assert.ok(!queries.some(sql => /from "recommendation_place_options"/i.test(sql)), "planning must not preload legacy library options");
    queries.length = 0;
    const map = await render("/trips/shanghai-hangzhou-2026/plan?view=map&mode=library");
    assert.equal(map.status, 200);
    assert.match(await map.text(), /攻略地图/);
    assert.ok(queries.some(sql => /from "recommendations"/i.test(sql)), "map still needs candidate metadata");
    const legacy = await render("/trips/shanghai-hangzhou-2026/plan?library=all&q=外滩");
    assert.equal(legacy.status, 307);
    const target = new URL(legacy.headers.get("location"), "http://localhost");
    assert.equal(target.pathname, "/knowledge");
    assert.equal(target.searchParams.get("q"), "外滩");
  } finally { spy.mock.restore(); }
});

test("all-day items display their saved time mode in the planning timeline", async () => {
  const trip = await createTrip({ title: "全天事项展示验证", status: "planning", cities: ["上海"], startDate: "2034-01-01", endDate: "2034-01-01", memberIds: ["member-nini"] });
  try {
    const day = DB.database.prepare("SELECT id FROM days WHERE trip_id=?").get(trip.id);
    const created = await render(`/api/trips/${trip.slug}/plan/items`, { method: "POST", body: { title: "全天拍照", dayId: day.id, itemType: "activity", timeMode: "all_day" } });
    assert.equal(created.status, 201);
    const html = await (await render(`/trips/${trip.slug}/plan?view=planning&member=all`)).text();
    const node = timelineNodeBlocks(html).find(block => block.includes("全天拍照"));
    assert.ok(node);
    assert.match(node, />全天</);
    assert.doesNotMatch(node, /时间待定/);
  } finally { await render(`/api/trips/${trip.slug}`, { method: "DELETE" }); }
});

test("renders a long-distance Booking as an edge between endpoint nodes", async () => {
  const trip = await createTrip({ title: "Timeline DOM Flight", status: "planning", cities: ["上海"], startDate: "2028-06-01", endDate: "2028-06-01", memberIds: ["member-nini"] });
  const dayId = DB.database.prepare("SELECT id FROM days WHERE trip_id = ? ORDER BY day_number LIMIT 1").get(trip.id).id;
  const bookingResponse = await render(`/api/trips/${trip.slug}/bookings`, { method: "POST", body: {
    type: "flight", status: "confirmed", title: "Y87578", startDateLocal: "2028-06-01", endDateLocal: "2028-06-01",
    startAt: "2028-05-31T22:35:00.000Z", endAt: "2028-06-01T00:55:00.000Z", originLabel: "深圳宝安国际机场", destinationLabel: "上海浦东国际机场",
    bookingReference: "Y87578", totalAmountMinor: 48000, participantMemberIds: ["member-nini"], origin: { providerPlaceId: "B0TESTSHENZHEN" }, destination: { providerPlaceId: "B0TESTPUDONG" },
  } });
  assert.equal(bookingResponse.status, 201);
  const itemResponse = await render(`/api/trips/${trip.slug}/plan/items`, { method: "POST", body: { dayId, title: "上海迪士尼", itemType: "place", providerPlaceId: "B0TESTBUND" } });
  assert.equal(itemResponse.status, 201);
  const html = await (await render(`/trips/${trip.slug}/plan?view=planning&day=${dayId}`)).text();
  const nodes = timelineNodeBlocks(html);
  const endpoints = nodes.filter((block) => block.includes('data-timeline-node-kind="endpoint"'));
  assert.equal(endpoints.length, 2);
  assert.match(endpoints[0], /深圳宝安国际机场/);
  assert.match(endpoints[0], /timeline-index">01<\/div>/);
  assert.match(endpoints[1], /上海浦东国际机场/);
  assert.match(endpoints[1], /timeline-index">02<\/div>/);
  assert.equal(nodes.filter((block) => block.includes("深圳宝安国际机场 → 上海浦东国际机场")).length, 0);
  const nodeTitles = nodes.map((block) => block.match(/<h3[^>]*>([\s\S]*?)<\/h3>/)?.[1] || "");
  assert.equal(nodeTitles.some((title) => title.includes("深圳宝安国际机场 → 上海浦东国际机场") || title.includes("深圳宝安国际机场→上海浦东国际机场")), false);
  assert.equal((html.match(/data-timeline-edge-kind="long-distance"/g) || []).length, 1);
  assert.match(html, /data-timeline-edge-kind="long-distance"[\s\S]*?飞机[\s\S]*?深圳宝安国际机场 → 上海浦东国际机场/);
  assert.equal((html.match(/data-timeline-edge-kind="local"/g) || []).length, 1);
  assert.match(html, /data-timeline-edge-kind="local"[\s\S]*?data-timeline-edge-state="pending"[\s\S]*?＋\s*选择交通方式/);
  assert.equal(nodes.filter((block) => block.includes("测试外滩") && block.includes('data-timeline-node-kind="item"')).length, 1);
  assert.equal(nodeTitles.some(title => title.includes("上海迪士尼")), false);
  assert.ok(html.indexOf('data-timeline-node-id="') < html.indexOf('data-timeline-edge-kind="long-distance"'));
  assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
});

test("keeps accommodation Bookings out of Day Plan until a Hotel Item is explicit", async () => {
  const trip = await createTrip({ title: "Timeline DOM Hotel", status: "planning", cities: ["上海"], startDate: "2028-07-01", endDate: "2028-07-01", memberIds: ["member-nini"] });
  const dayId = DB.database.prepare("SELECT id FROM days WHERE trip_id = ? ORDER BY day_number LIMIT 1").get(trip.id).id;
  const bookingResponse = await render(`/api/trips/${trip.slug}/bookings`, { method: "POST", body: {
    type: "hotel", status: "confirmed", title: "DOM 测试住宿", startDateLocal: "2028-07-01", endDateLocal: "2028-07-02",
    place: { providerPlaceId: "B0TESTBUND" }, totalAmountMinor: 60000, participantMemberIds: ["member-nini"],
  } });
  assert.equal(bookingResponse.status, 201);
  const hotelPlaceId = DB.database.prepare("SELECT place_id FROM bookings WHERE id = ?").get((await bookingResponse.clone().json()).booking.id).place_id;
  const before = await (await render(`/trips/${trip.slug}/plan?view=planning&day=${dayId}`)).text();
  const beforeNodes = timelineNodeBlocks(before);
  assert.equal(beforeNodes.filter((block) => block.includes('data-timeline-node-kind="anchor"')).length, 0);
  assert.equal(beforeNodes.filter((block) => block.includes("DOM 测试住宿") || block.includes("入住")).length, 0);
  assert.doesNotMatch(before, /DOM 测试住宿 · 入住/);

  const titles = ["办理入住", "回酒店休息", "拿行李"];
  for (const title of titles) {
    const itemResponse = await render(`/api/trips/${trip.slug}/plan/items`, { method: "POST", body: { dayId, placeId: hotelPlaceId, itemType: "lodging", title } });
    assert.equal(itemResponse.status, 201);
  }
  const after = await (await render(`/trips/${trip.slug}/plan?view=planning&day=${dayId}`)).text();
  const afterNodes = timelineNodeBlocks(after);
  assert.equal(afterNodes.filter((block) => block.includes('data-timeline-node-kind="anchor"')).length, 0);
  const hotelNodes = afterNodes.filter((block) => block.includes('data-timeline-node-kind="item"') && titles.some((title) => block.includes(title)));
  assert.equal(hotelNodes.length, 3);
  for (const title of titles) assert.equal(hotelNodes.filter((block) => block.includes(title)).length, 1);
  assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
});

test("renders accommodation editor as an independent modal without an inline details block", () => {
  const source = readFileSync(new URL("../components/trip/BookingEditor.tsx", import.meta.url), "utf8");
  assert.match(source, /<EditorDialog[\s\S]*busy=\{saving\}/);
  assert.match(source, /className=\{`booking-edit-dialog\$\{booking\.type === "hotel" \? " accommodation-edit-dialog" : ""\}`\}/);
  assert.match(source, /dirty=\{!deleting && snapshot !== initial\}/);
  assert.match(source, /返回编辑/);
  assert.match(source, /确认删除/);
  assert.doesNotMatch(source, /<details className="booking-edit-control"/);
  const dialogCss = readFileSync(new URL("../app/dialogs.css", import.meta.url), "utf8");
  assert.match(dialogCss, /\.workspace-surface\.workspace-modal\.accommodation-edit-dialog \{[\s\S]*?width: min\(480px/);
  assert.match(dialogCss, /@media \(max-width: 680px\)[\s\S]*?width: calc\(100vw - 28px\)[\s\S]*?max-height: calc\(100dvh - 28px\)/);
});

test("keeps Add Itinerary types focused on place activities and ticketed transport", () => {
  const source = readFileSync(new URL("../components/trip/PlanAddEditor.tsx", import.meta.url), "utf8");
  const picker = readFileSync(new URL("../components/trip/GenericPlacePicker.tsx", import.meta.url), "utf8");
  assert.match(source, /role="tablist" aria-label="添加类型"/);
  assert.match(source, /地点 \/ 活动/);
  assert.match(source, /班次 \/ 票务交通/);
  assert.match(source, /无地点普通活动/);
  assert.doesNotMatch(source, /添加长途交通|跨城交通/);
  assert.match(source, /existing=\{existingPlaces\}/);
  assert.doesNotMatch(source, /当前可直接使用|showExisting=\{false\}/);
  assert.match(picker, /showExisting = true/);
  assert.match(picker, /autoFocus = false/);
  assert.match(picker, /placeholder=\{placeholder \|\|/);
  assert.doesNotMatch(source, /公共交通|打车|步行|骑行/);
});

test("validates E1 URL state and renders map and budget views", async () => {
  const invalid = await (await render("/trips/shanghai-hangzhou-2026/plan?view=wrong&day=other-trip-day")).text();
  assert.match(invalid, /09\/23[\s\S]{0,80}(?:Day 1|深圳[\s\S]{0,20}→[\s\S]{0,20}上海)/); assert.match(invalid, /从知识库添加/);
  const mapResponse = await render("/trips/shanghai-hangzhou-2026/plan?view=map&mode=library&day=trip-shanghai-hangzhou-2026-day-2"), map = await mapResponse.text();
  assert.match(map, /攻略地图/); assert.match(map, /高德地图/); assert.match(map, /淡色 Marker/);
  const budget = await (await render("/trips/shanghai-hangzhou-2026/plan?view=budget&day=trip-shanghai-hangzhou-2026-day-3")).text();
  assert.match(budget, /我的费用/); assert.match(budget, /¥639\.11/); assert.match(budget, /订单未录入分摊/); assert.match(budget, /订单总价不会直接算入个人费用/);
});

test("keeps production workspace navigation targets and member perspective semantics", async () => {
  const savedSession = sessionCookie;
  try {
    await loginAs("nini");
    const base = "/trips/shanghai-hangzhou-2026/plan";
    const day1 = "trip-shanghai-hangzhou-2026-day-1";
    const day2 = "trip-shanghai-hangzhou-2026-day-2";
    const [planning, map, budget, nextDay, memberView] = await Promise.all([
      render(`${base}?view=planning&day=${day1}&member=member-nini`),
      render(`${base}?view=map&day=${day1}&member=member-nini&mode=day`),
      render(`${base}?view=budget&day=${day1}&member=member-nini&cost=expected`),
      render(`${base}?view=planning&day=${day2}&member=member-nini`),
      render(`${base}?view=planning&day=${day1}&member=member-liu-xu`),
    ]);
    for (const response of [planning, map, budget, nextDay, memberView]) assert.equal(response.status, 200);
    const [planningHtml, mapHtml, budgetHtml, nextDayHtml, memberHtml] = await Promise.all([planning.text(), map.text(), budget.text(), nextDay.text(), memberView.text()]);
    assert.match(planningHtml, /aria-label="工作台视图"[\s\S]*view=map/);
    assert.match(mapHtml, /standalone-map/);
    assert.match(mapHtml, /选择地图视图/);
    assert.match(budgetHtml, /<h2>我的费用<\/h2>/);
    assert.match(nextDayHtml, /<h2>09\/24/);
    assert.match(memberHtml, /<a(?=[^>]*member=member-liu-xu)(?=[^>]*class="active")[^>]*>刘徐<\/a>/);
  } finally {
    sessionCookie = savedSession;
  }
});

test("moves Recommendation material into the shared travel knowledge section", async () => {
  const response = await render("/knowledge?section=travel_guide&q=桐庐");
  assert.equal(response.status, 200); const html = await response.text();
  assert.match(html, /知识库/); assert.match(html, /桐庐一日攻略/); assert.match(html, /旅游攻略/); assert.doesNotMatch(html, /上海迪士尼/);
  assert.equal(DB.database.prepare("SELECT COUNT(*) count FROM knowledge_entries WHERE section='travel_guide' AND legacy_recommendation_id IS NOT NULL").get().count, DB.database.prepare("SELECT COUNT(*) count FROM recommendations").get().count);
});

test("redirects the retired Recommendation Library to the shared knowledge library", async () => {
  const response = await render("/trips/shanghai-hangzhou-2026/plan?view=planning&library=all&day=trip-shanghai-hangzhou-2026-day-1&area=hangzhou&category=food&q=杭帮菜");
  assert.equal(response.status, 307);
  const target = new URL(response.headers.get("location"), "http://localhost");
  assert.equal(target.pathname, "/knowledge"); assert.equal(target.searchParams.get("section"), "travel_guide"); assert.equal(target.searchParams.get("q"), "杭帮菜");
});

test("creates, searches, favorites, edits and soft-deletes shared knowledge", async () => {
  await loginAs("nini");
  const created = await render("/api/knowledge", { method: "POST", body: { section: "photography", title: "夜景拍摄", summary: "稳定曝光", body: "使用三脚架。", destination: "上海", externalUrl: "https://example.com/photo", tags: ["夜景", "构图"] } });
  assert.equal(created.status, 201); const entry = (await created.json()).entry; assert.equal(entry.title, "夜景拍摄");
  const page = await render("/knowledge?section=photography&q=夜景"); assert.equal(page.status, 200); assert.match(await page.text(), /夜景拍摄/);
  assert.equal((await render(`/api/knowledge/${entry.id}/favorite`, { method: "POST", body: { favorite: true } })).status, 200);
  const favorites = await render("/knowledge?favorite=1"); assert.match(await favorites.text(), /夜景拍摄/);
  const updated = await render(`/api/knowledge/${entry.id}`, { method: "PATCH", body: { section: "photography", title: "城市夜景拍摄", summary: "稳定曝光", body: "使用三脚架。", destination: "上海", tags: ["夜景"] } }); assert.equal(updated.status, 200);
  assert.equal((await render(`/api/knowledge/${entry.id}`, { method: "DELETE" })).status, 200); assert.equal(DB.database.prepare("SELECT deleted_at IS NOT NULL deleted FROM knowledge_entries WHERE id=?").get(entry.id).deleted, 1);
  const persona = await render("/persona"); assert.equal(persona.status, 200); assert.match(await persona.text(), /3D形象准备中/);
  const drawer = readFileSync(new URL("../components/site/KnowledgeDrawer.tsx", import.meta.url), "utf8"); assert.match(drawer, /拍照知识/); assert.match(drawer, /转场视频/); assert.match(drawer, /我的形象/);
});

test("E1 add-to-Day writes only ItineraryItem and keeps Legacy tables frozen", async () => {
  const day5 = "trip-shanghai-hangzhou-2026-day-5";
  const legacyDayBefore = DB.database.prepare("SELECT json_group_array(json_object('day',day_id,'place',place_id,'sort',sort_order)) value FROM (SELECT * FROM day_places ORDER BY day_id, sort_order)").get().value;
  const legacyTripBefore = DB.database.prepare("SELECT json_group_array(json_object('trip',trip_id,'place',place_id,'status',plan_status)) value FROM (SELECT * FROM trip_places ORDER BY trip_id, place_id)").get().value;
  const add = await render("/api/trips/shanghai-hangzhou-2026/plan/items", { method: "POST", body: { recommendationId: "recommendation-west-lake", dayId: day5 } });
  assert.equal(add.status, 201);
  const item = (await add.json()).item; assert.equal(item.dayId, day5); assert.equal(item.lockedAt, null); assert.equal(item.placeId, null);
  assert.equal(DB.database.prepare("SELECT json_group_array(json_object('day',day_id,'place',place_id,'sort',sort_order)) value FROM (SELECT * FROM day_places ORDER BY day_id, sort_order)").get().value, legacyDayBefore);
  assert.equal(DB.database.prepare("SELECT json_group_array(json_object('trip',trip_id,'place',place_id,'status',plan_status)) value FROM (SELECT * FROM trip_places ORDER BY trip_id, place_id)").get().value, legacyTripBefore);
});

test("manages duplicate Recommendation items independently without touching Booking or Legacy", async () => {
  const day4 = "trip-shanghai-hangzhou-2026-day-4", day5 = "trip-shanghai-hangzhou-2026-day-5", recommendationId = "recommendation-wukang-building";
  const legacyDayBefore = DB.database.prepare("SELECT json_group_array(json_object('day',day_id,'place',place_id,'sort',sort_order)) value FROM (SELECT * FROM day_places ORDER BY day_id, sort_order)").get().value;
  const legacyTripBefore = DB.database.prepare("SELECT json_group_array(json_object('trip',trip_id,'place',place_id,'status',plan_status)) value FROM (SELECT * FROM trip_places ORDER BY trip_id, place_id)").get().value;
  const bookingBefore = DB.database.prepare("SELECT json_group_array(json_object('id',id,'title',title,'status',status)) value FROM (SELECT * FROM bookings ORDER BY id)").get().value;
  const recommendationBefore = DB.database.prepare("SELECT * FROM recommendations WHERE id = ?").get(recommendationId);

  const first = (await (await render("/api/trips/shanghai-hangzhou-2026/plan/items", { method: "POST", body: { recommendationId, dayId: day5 } })).json()).item;
  const second = (await (await render("/api/trips/shanghai-hangzhou-2026/plan/items", { method: "POST", body: { recommendationId, dayId: day5 } })).json()).item;
  assert.notEqual(first.id, second.id); assert.equal(first.dayId, day5); assert.equal(second.dayId, day5);
  const duplicateHtml = await (await render(`/trips/shanghai-hangzhou-2026/plan?view=planning&day=${day5}`)).text();
  assert.match(duplicateHtml, /从知识库添加/); assert.equal(DB.database.prepare("SELECT COUNT(*) count FROM itinerary_items WHERE recommendation_id=? AND day_id=?").get(recommendationId, day5).count, 2);

  const firstEdit = await render(`/api/trips/shanghai-hangzhou-2026/plan/items/${first.id}`, { method: "PATCH", body: { title: "武康大楼上午", note: "第一条", dayId: day5 } });
  const secondEdit = await render(`/api/trips/shanghai-hangzhou-2026/plan/items/${second.id}`, { method: "PATCH", body: { title: "武康大楼傍晚", note: "第二条", dayId: day5 } });
  assert.equal(firstEdit.status, 200); assert.equal(secondEdit.status, 200);
  assert.equal(DB.database.prepare("SELECT title FROM itinerary_items WHERE id = ?").get(first.id).title, "武康大楼上午");
  assert.equal(DB.database.prepare("SELECT title FROM itinerary_items WHERE id = ?").get(second.id).title, "武康大楼傍晚");

  const moved = await render(`/api/trips/shanghai-hangzhou-2026/plan/items/${first.id}`, { method: "PATCH", body: { dayId: day4 } });
  assert.equal(moved.status, 200); const movedItem = (await moved.json()).item; assert.equal(movedItem.dayId, day4);
  const targetOrders = DB.database.prepare("SELECT sort_order FROM itinerary_items WHERE day_id = ? ORDER BY sort_order").all(day4).map((row) => row.sort_order);
  assert.deepEqual(targetOrders, targetOrders.map((_, index) => index + 1));
  const sourceOrders = DB.database.prepare("SELECT sort_order FROM itinerary_items WHERE day_id = ? ORDER BY sort_order").all(day5).map((row) => row.sort_order);
  assert.deepEqual(sourceOrders, sourceOrders.map((_, index) => index + 1));

  const removed = await render(`/api/trips/shanghai-hangzhou-2026/plan/items/${second.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200); assert.equal(DB.database.prepare("SELECT COUNT(*) count FROM itinerary_items WHERE id = ?").get(second.id).count, 0); assert.equal(DB.database.prepare("SELECT COUNT(*) count FROM itinerary_items WHERE id = ?").get(first.id).count, 1);
  assert.deepEqual(DB.database.prepare("SELECT * FROM recommendations WHERE id = ?").get(recommendationId), recommendationBefore);
  assert.equal(DB.database.prepare("SELECT json_group_array(json_object('id',id,'title',title,'status',status)) value FROM (SELECT * FROM bookings ORDER BY id)").get().value, bookingBefore);
  assert.equal(DB.database.prepare("SELECT json_group_array(json_object('day',day_id,'place',place_id,'sort',sort_order)) value FROM (SELECT * FROM day_places ORDER BY day_id, sort_order)").get().value, legacyDayBefore);
  assert.equal(DB.database.prepare("SELECT json_group_array(json_object('trip',trip_id,'place',place_id,'status',plan_status)) value FROM (SELECT * FROM trip_places ORDER BY trip_id, place_id)").get().value, legacyTripBefore);
});

test("protects E1 routes and gives Generic Trip an empty workspace", async () => {
  const generic = await createTrip({ title: "E1 Empty Trip", status: "planning", cities: ["苏州"], startDate: "2027-07-01", endDate: "2027-07-01", people: 1 });
  const genericHtml = await (await render(`/trips/${generic.slug}/plan`)).text();
  assert.match(genericHtml, /E1 Empty Trip/); assert.match(genericHtml, /尚未安排/); assert.match(genericHtml, /还没有添加住宿/); assert.match(genericHtml, /找想去的地方/); assert.match(genericHtml, /添加行程/); assert.doesNotMatch(genericHtml, /添加长途交通/);
  const saved = sessionCookie; sessionCookie = "";
  const anonymous = await render("/trips/shanghai-hangzhou-2026/plan?view=map&day=trip-shanghai-hangzhou-2026-day-2");
  assert.equal(anonymous.status, 302); assert.equal(new URL(anonymous.headers.get("location")).searchParams.get("returnTo"), "/trips/shanghai-hangzhou-2026/plan?view=map&day=trip-shanghai-hangzhou-2026-day-2");
  const denied = await render("/api/trips/shanghai-hangzhou-2026/plan/items", { method: "POST", body: { recommendationId: "recommendation-west-lake", dayId: "trip-shanghai-hangzhou-2026-day-5" } }); assert.equal(denied.status, 401); assert.equal((await denied.json()).code, "UNAUTHORIZED");
  sessionCookie = saved;
});

test("creates a dated Generic Trip without TripCity or seeded business data", async () => {
  const trip = await createTrip({ title: "V2.4 Empty Generic", status: "planning", startDate: "2028-03-01", endDate: "2028-03-02", memberIds: ["member-zhu-jingqi"] });
  assert.equal(DB.database.prepare("SELECT count(*) count FROM trip_cities WHERE trip_id = ?").get(trip.id).count, 0);
  assert.equal(DB.database.prepare("SELECT count(*) count FROM bookings WHERE trip_id = ?").get(trip.id).count, 0);
  assert.equal(DB.database.prepare("SELECT count(*) count FROM itinerary_items WHERE trip_id = ?").get(trip.id).count, 0);
  assert.equal(DB.database.prepare("SELECT count(*) count FROM expenses WHERE trip_id = ?").get(trip.id).count, 0);
  assert.equal(DB.database.prepare("SELECT count(*) count FROM days WHERE trip_id = ?").get(trip.id).count, 2);
  const html = await (await render(`/trips/${trip.slug}/plan`)).text();
  assert.match(html, /还没有添加住宿/); assert.match(html, /找想去的地方/); assert.match(html, /尚未安排/);
  assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
});

test("reuses a real AMap Place for repeated Day items and one accommodation Booking", async () => {
  const trip = await createTrip({ title: "V2.4 Place Reuse", status: "planning", startDate: "2028-04-01", endDate: "2028-04-01", memberIds: [] });
  const dayId = DB.database.prepare("SELECT id FROM days WHERE trip_id = ?").get(trip.id).id;
  const first = await render(`/api/trips/${trip.slug}/plan/items`, { method: "POST", body: { dayId, providerPlaceId: "B0TESTBUND", itemType: "place" } });
  const second = await render(`/api/trips/${trip.slug}/plan/items`, { method: "POST", body: { dayId, providerPlaceId: "B0TESTBUND", itemType: "place", title: "再次到访" } });
  assert.equal(first.status, 201); assert.equal(second.status, 201);
  const firstItem = (await first.json()).item, secondItem = (await second.json()).item;
  assert.notEqual(firstItem.id, secondItem.id); assert.equal(firstItem.placeId, secondItem.placeId);
  const hotel = await render(`/api/trips/${trip.slug}/bookings`, { method: "POST", body: { type: "hotel", status: "tentative", title: "住宿候选", startDateLocal: "2028-04-01", endDateLocal: "2028-04-02", place: { placeId: firstItem.placeId }, participantMemberIds: ["member-nini"], totalAmountMinor: 60000 } });
  assert.equal(hotel.status, 201);
  assert.equal(DB.database.prepare("SELECT count(*) count FROM places WHERE provider = 'amap' AND provider_place_id = 'B0TESTBUND'").get().count, 1);
  assert.equal(DB.database.prepare("SELECT count(*) count FROM itinerary_items WHERE trip_id = ? AND place_id = ?").get(trip.id, firstItem.placeId).count, 2);
  assert.equal(DB.database.prepare("SELECT count(*) count FROM bookings WHERE trip_id = ? AND place_id = ?").get(trip.id, firstItem.placeId).count, 1);
  assert.equal(DB.database.prepare("SELECT count(*) count FROM trip_cities WHERE trip_id = ?").get(trip.id).count, 1);
  assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
});

test("preserves calendar Day IDs and guards occupied date and referenced member removal", async () => {
  const trip = await createTrip({ title: "V2.4 Safe Edit", status: "planning", startDate: "2028-05-02", endDate: "2028-05-03", memberIds: ["member-zhu-jingqi"] });
  const original = DB.database.prepare("SELECT id, date FROM days WHERE trip_id = ? ORDER BY date").all(trip.id);
  const extend = await render(`/api/trips/${trip.slug}`, { method: "PUT", body: { title: trip.title, status: "planning", startDate: "2028-05-01", endDate: "2028-05-04", memberIds: ["member-zhu-jingqi"] } });
  assert.equal(extend.status, 200);
  for (const day of original) assert.equal(DB.database.prepare("SELECT id FROM days WHERE trip_id = ? AND date = ?").get(trip.id, day.date).id, day.id);
  const occupiedDay = DB.database.prepare("SELECT id FROM days WHERE trip_id = ? AND date = '2028-05-04'").get(trip.id).id;
  assert.equal((await render(`/api/trips/${trip.slug}/plan/items`, { method: "POST", body: { dayId: occupiedDay, title: "保留的规划", itemType: "note" } })).status, 201);
  const shrink = await render(`/api/trips/${trip.slug}`, { method: "PUT", body: { title: trip.title, status: "planning", startDate: "2028-05-01", endDate: "2028-05-03", memberIds: ["member-zhu-jingqi"] } });
  assert.equal(shrink.status, 409);
  assert.equal(DB.database.prepare("SELECT end_date FROM trips WHERE id = ?").get(trip.id).end_date, "2028-05-04");
  const memberBooking = await render(`/api/trips/${trip.slug}/bookings`, { method: "POST", body: { type: "other", status: "tentative", title: "kiki 个人交通", startDateLocal: "2028-05-02", participantMemberIds: ["member-zhu-jingqi"] } });
  assert.equal(memberBooking.status, 201);
  const removeMember = await render(`/api/trips/${trip.slug}`, { method: "PUT", body: { title: trip.title, status: "planning", startDate: "2028-05-01", endDate: "2028-05-04", memberIds: [] } });
  assert.equal(removeMember.status, 409);
  assert.equal(DB.database.prepare("SELECT count(*) count FROM trip_members WHERE trip_id = ? AND member_id = 'member-zhu-jingqi'").get(trip.id).count, 1);
  assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
});

test("requires a member session and supports collaborative edit and delete", async () => {
  const saved = sessionCookie; sessionCookie = "";
  const anonymous = await render("/trips?status=planning"); assert.equal(anonymous.status, 302); assert.equal(new URL(anonymous.headers.get("location")).searchParams.get("returnTo"), "/trips?status=planning");
  const anonymousRoot = await render("/"); assert.equal(new URL(anonymousRoot.headers.get("location")).searchParams.get("returnTo"), "/");
  const anonymousDeep = await render("/trips/shanghai-hangzhou-2026"); assert.equal(new URL(anonymousDeep.headers.get("location")).searchParams.get("returnTo"), "/trips/shanghai-hangzhou-2026");
  const unlock = await render("/unlock?returnTo=https://evil.example/phish"); assert.equal(unlock.status, 200); const unlockHtml = await unlock.text(); assert.equal(unlockHtml.match(/evil\.example/g)?.length, 1);
  sessionCookie = saved;
  const trip = await createTrip({ title: "朋友旅行", status: "planning", cities: ["苏州"], undated: true, people: 2, memberIds: ["member-zhu-jingqi"] });
  const listAfterCreate = await render("/trips");
  const listHtml = await listAfterCreate.text();
  assert.match(listHtml, /class="trip-book-cover"[^>]+href="\/trips\/[^"]+\/plan"/);
  assert.match(listHtml, /aria-label="编辑旅行：上海 \+ 杭州"/);
  const niniSession = sessionCookie;
  await loginAs("王静雯");
  const memberList = await render("/trips");
  assert.match(await memberList.text(), /aria-label="编辑旅行：[^"]+"/);
  const deniedDelete = await render(`/api/trips/${trip.slug}`, { method: "DELETE" });
  assert.equal(deniedDelete.status, 403);
  sessionCookie = niniSession;
  const update = await render(`/api/trips/${trip.slug}`, { method: "PUT", body: { title: "朋友旅行更新", status: "completed", cities: ["苏州", "无锡"], undated: true, people: 2, memberIds: ["member-zhu-jingqi"] } });
  assert.equal(update.status, 200); assert.equal((await update.json()).trip.status, "completed");
  const remove = await render(`/api/trips/${trip.slug}`, { method: "DELETE" }); assert.equal(remove.status, 200);
});

test("deletes ordinary Trips without removing shared Places, Recommendations, or Members", async () => {
  const tripA = await createTrip({ title: "删除隔离 A", status: "planning", cities: ["上海"], startDate: "2029-01-01", endDate: "2029-01-01", people: 1 });
  const tripB = await createTrip({ title: "删除隔离 B", status: "planning", cities: ["上海"], undated: true, people: 1 });
  const sharedPlaceId = "place-pvg-t2", unrelatedRecommendationId = "recommendation-west-lake";
  const placeBefore = DB.database.prepare("SELECT id FROM places WHERE id = ?").get(sharedPlaceId);
  const recommendationBefore = DB.database.prepare("SELECT id, title FROM recommendations WHERE id = ?").get(unrelatedRecommendationId);
  const membersBefore = DB.database.prepare("SELECT id FROM members ORDER BY id").all().map((row) => row.id);
  assert.ok(placeBefore); assert.ok(recommendationBefore);
  // Reproduce the production failure mode: a legacy item still points at a
  // Trip stage, whose FK is RESTRICT. The delete service must clear this
  // Trip-owned relationship before removing the parent row.
  const dayA = DB.database.prepare("SELECT id FROM days WHERE trip_id = ? LIMIT 1").get(tripA.id).id;
  const cityA = DB.database.prepare("SELECT city_id FROM trip_cities WHERE trip_id = ? LIMIT 1").get(tripA.id).city_id;
  const stageA = "delete-isolation-stage-a";
  DB.database.prepare("INSERT INTO trip_stages (id, trip_id, city_id, title, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)").run(stageA, tripA.id, cityA, "删除测试阶段", new Date().toISOString(), new Date().toISOString());
  DB.database.prepare("INSERT INTO itinerary_items (id, trip_id, day_id, stage_id, item_type, title, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, 'note', ?, 1, ?, ?)").run("delete-isolation-item-a", tripA.id, dayA, stageA, "阶段关联事项", new Date().toISOString(), new Date().toISOString());
  // Exercise the real FK relationship: deleting a Trip removes its link but
  // must never remove the globally reusable Place row.
  DB.database.prepare("INSERT INTO trip_places (trip_id, place_id, plan_status, created_at) VALUES (?, ?, 'selected', ?)").run(tripA.id, sharedPlaceId, new Date().toISOString());
  DB.database.prepare("UPDATE trips SET protected = 1 WHERE id = ?").run(tripA.id);
  assert.equal((await render(`/api/trips/${tripA.slug}`, { method: "DELETE" })).status, 200);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM trips WHERE id = ?").get(tripA.id).count, 0);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM trips WHERE id = ?").get(tripB.id).count, 1);
  assert.deepEqual(DB.database.prepare("SELECT id FROM places WHERE id = ?").get(sharedPlaceId), placeBefore);
  assert.deepEqual(DB.database.prepare("SELECT id, title FROM recommendations WHERE id = ?").get(unrelatedRecommendationId), recommendationBefore);
  assert.deepEqual(DB.database.prepare("SELECT id FROM members ORDER BY id").all().map((row) => row.id), membersBefore);
  assert.equal((await render(`/api/trips/${tripB.slug}`, { method: "DELETE" })).status, 200);
});

test("creates reusable places and keeps stable Day ordering", async () => {
  const tripA = await createTrip({ title: "关西地点测试", status: "planning", cities: ["大阪"], startDate: "2027-05-01", endDate: "2027-05-01", people: 2, memberIds: [] });
  const tripB = await createTrip({ title: "大阪重游", status: "planning", cities: ["大阪"], startDate: "2028-05-01", endDate: "2028-05-01", people: 1, memberIds: [] });
  const workspaceA = (await (await render(`/api/trips/${tripA.slug}/places`)).json()).workspace;
  const dayA = workspaceA.days[0].id, cityId = workspaceA.cities[0].id;
  const first = await render(`/api/trips/${tripA.slug}/places`, { method: "POST", body: { action: "create", dayId: dayA, name: "大阪城", cityId, address: "大阪市中央区" } });
  assert.equal(first.status, 201); const firstWorkspace = (await first.json()).workspace; const osakaCastle = firstWorkspace.days[0].places[0].place;
  const second = await render(`/api/trips/${tripA.slug}/places`, { method: "POST", body: { action: "create", dayId: dayA, name: "道顿堀", cityId } });
  assert.equal(second.status, 201); const secondWorkspace = (await second.json()).workspace; const dotonbori = secondWorkspace.days[0].places[1].place;
  const reordered = await render(`/api/trips/${tripA.slug}/places`, { method: "PATCH", body: { dayId: dayA, orderedPlaceIds: [dotonbori.id, osakaCastle.id] } });
  assert.equal(reordered.status, 200); assert.deepEqual((await reordered.json()).workspace.days[0].places.map((item) => item.place.name), ["道顿堀", "大阪城"]);
  const refreshed = (await (await render(`/api/trips/${tripA.slug}/places`)).json()).workspace;
  assert.deepEqual(refreshed.days[0].places.map((item) => [item.sortOrder, item.place.name]), [[1, "道顿堀"], [2, "大阪城"]]);
  const workspaceB = (await (await render(`/api/trips/${tripB.slug}/places`)).json()).workspace;
  assert.ok(workspaceB.availablePlaces.some((place) => place.id === osakaCastle.id));
  const reused = await render(`/api/trips/${tripB.slug}/places`, { method: "POST", body: { action: "existing", dayId: workspaceB.days[0].id, placeId: osakaCastle.id } }); assert.equal(reused.status, 201);
  const creator = DB.database.prepare("SELECT created_by_member_id, updated_by_member_id FROM places WHERE id = ?").get(osakaCastle.id); assert.equal(creator.created_by_member_id, "member-nini"); assert.equal(creator.updated_by_member_id, "member-nini");
  const removed = await render(`/api/trips/${tripA.slug}/places?dayId=${dayA}&placeId=${dotonbori.id}`, { method: "DELETE" }); assert.equal(removed.status, 200);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM places WHERE id = ?").get(dotonbori.id).count, 1);
  const deleteTripB = await render(`/api/trips/${tripB.slug}`, { method: "DELETE" }); assert.equal(deleteTripB.status, 200);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM places WHERE id = ?").get(osakaCastle.id).count, 1);
});

test("denies anonymous Place writes and preserves seeded members and shadow places", async () => {
  const saved = sessionCookie; sessionCookie = "";
  const denied = await render("/api/trips/anything/places", { method: "POST", body: { action: "create" } }); assert.equal(denied.status, 401); assert.equal((await denied.json()).code, "UNAUTHORIZED");
  sessionCookie = saved;
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM members").get().count, 5);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM places WHERE id LIKE 'place-%'").get().count >= 6, true);
});

test("searches AMap POIs, persists GCJ-02 data, and plans a Day route", async () => {
  const trip = await createTrip({ title: "高德地图测试", status: "planning", cities: ["上海"], startDate: "2027-06-01", endDate: "2027-06-01", people: 2, memberIds: [] });
  const workspace = (await (await render(`/api/trips/${trip.slug}/places`)).json()).workspace, dayId = workspace.days[0].id, cityId = workspace.cities[0].id;
  const search = await render(`/api/amap/places/search?keywords=${encodeURIComponent("外滩")}&cityId=${cityId}`, { headers: { accept: "application/json" } });
  assert.equal(search.status, 200); const poi = (await search.json()).pois[0]; assert.equal(poi.id, "B0TESTBUND");
  const saved = await render(`/api/trips/${trip.slug}/places`, { method: "POST", body: { action: "create-amap", dayId, cityId, providerPlaceId: poi.id } });
  assert.equal(saved.status, 201); const place = (await saved.json()).workspace.days[0].places[0].place;
  assert.equal(place.provider, "amap"); assert.equal(place.coordinateSystem, "GCJ02"); assert.equal(place.providerPlaceId, poi.id); assert.equal(place.adcode, "310101");
  const manual = await render(`/api/trips/${trip.slug}/places`, { method: "POST", body: { action: "create", dayId, cityId, name: "测试终点" } });
  const destination = (await manual.json()).workspace.days[0].places[1].place;
  DB.database.prepare("UPDATE places SET longitude = ?, latitude = ?, coordinate_system = 'GCJ02' WHERE id = ?").run(121.5, 31.25, destination.id);
  const route = await render("/api/amap/routes", { method: "POST", body: { slug: trip.slug, originPlaceId: place.id, destinationPlaceId: destination.id, mode: "walking" } });
  assert.equal(route.status, 200); const planned = (await route.json()).route; assert.equal(planned.distanceMeters, 1200); assert.equal(planned.durationSeconds, 900); assert.equal(planned.polylines.length, 1);
  const config = await render("/api/amap/config", { headers: { accept: "application/json" } }); assert.equal(config.status, 200); const configBody = await config.json(); assert.equal(configBody.key, "test-js-key"); assert.match(configBody.serviceHost, /\/_AMapService$/);
  const geocode = await render("/api/amap/geocode", { method: "POST", body: { address: "中山东一路", cityId } }); assert.equal(geocode.status, 200); assert.equal((await geocode.json()).result.coordinateSystem, "GCJ02");
});

test("persists every local RoutePreference mode and restores the Planning segment", async () => {
  const trip = await createTrip({ title: "Local route preference", status: "planning", cities: ["上海"], startDate: "2028-11-01", endDate: "2028-11-01", memberIds: ["member-nini"] });
  const dayId = DB.database.prepare("SELECT id FROM days WHERE trip_id = ?").get(trip.id).id;
  for (const [providerPlaceId, title] of [["B0TESTBUND", "外滩"], ["B0TESTPUDONG", "浦东机场"]]) assert.equal((await render(`/api/trips/${trip.slug}/plan/items`, { method: "POST", body: { dayId, title, itemType: "place", providerPlaceId } })).status, 201);
  const items = DB.database.prepare("SELECT id, place_id FROM itinerary_items WHERE trip_id = ? ORDER BY sort_order").all(trip.id);
  assert.equal(items.length, 2);
  const businessFactsBefore = {
    expenses: DB.database.prepare("SELECT count(*) count FROM expenses WHERE trip_id = ?").get(trip.id).count,
    bookings: DB.database.prepare("SELECT count(*) count FROM bookings WHERE trip_id = ?").get(trip.id).count,
    bookingCostLines: DB.database.prepare("SELECT count(*) count FROM booking_cost_lines WHERE booking_id IN (SELECT id FROM bookings WHERE trip_id = ?)").get(trip.id).count,
  };
  for (const mode of ["transit", "taxi", "walking", "bicycling", "ground", "day_tour"]) {
    const recorded = mode === "ground" || mode === "day_tour";
    if (!recorded) {
      const route = await render(`/api/trips/${trip.slug}/plan/routes`, { method: "POST", body: { originPlaceId: items[0].place_id, destinationPlaceId: items[1].place_id, mode } });
      assert.equal(route.status, 200);
      const routeBody = await route.json();
      assert.equal(routeBody.route.quote.currency, "CNY");
      assert.equal(routeBody.route.quote.source, "amap");
      assert.equal(routeBody.route.quote.basis, mode === "transit" ? "per_person" : mode === "taxi" ? "per_vehicle" : "free");
      assert.equal(routeBody.route.quote.amountMinor, mode === "transit" ? 700 : mode === "taxi" ? 11600 : 0);
    }
    const save = await render(`/api/trips/${trip.slug}/plan/preferences`, { method: "PUT", body: { dayId, fromSource: "itinerary", fromId: items[0].id, toSource: "itinerary", toId: items[1].id, preferredMode: mode } });
    assert.equal(save.status, 200);
    assert.equal(DB.database.prepare("SELECT preferred_mode FROM route_preferences WHERE trip_id = ? AND day_id = ?").get(trip.id, dayId).preferred_mode, mode);
    if (recorded) {
      const map = await render(`/api/trips/${trip.slug}/plan/map-overview?day=${dayId}`);
      assert.equal(map.status, 200);
      assert.ok((await map.json()).overview.lines.some(line => line.mode === mode));
    }
  }
  assert.deepEqual({
    expenses: DB.database.prepare("SELECT count(*) count FROM expenses WHERE trip_id = ?").get(trip.id).count,
    bookings: DB.database.prepare("SELECT count(*) count FROM bookings WHERE trip_id = ?").get(trip.id).count,
    bookingCostLines: DB.database.prepare("SELECT count(*) count FROM booking_cost_lines WHERE booking_id IN (SELECT id FROM bookings WHERE trip_id = ?)").get(trip.id).count,
  }, businessFactsBefore);
  const html = await (await render(`/trips/${trip.slug}/plan?view=planning&day=${dayId}`)).text();
  assert.match(html, /data-timeline-edge-kind="local"/);
  assert.match(html, /data-timeline-edge-state="selected"/);
  assert.match(html, /<b>一日游<\/b>/);
  assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
});

test("binds a nullable hotel Place without changing booking facts", async () => {
  await loginAs("nini");
  const bookingId = "booking-shanghai-hangzhou-hotel-hangzhou-20260924";
  const before = DB.database.prepare("SELECT start_date_local, end_date_local, total_amount_minor, place_id FROM bookings WHERE id = ?").get(bookingId);
  assert.equal(before.place_id, null);
  const hangzhouCity = DB.database.prepare("SELECT city_id FROM trip_cities WHERE trip_id = 'trip-shanghai-hangzhou-2026' AND city_id LIKE '%hangzhou%' LIMIT 1").get().city_id;
  const placeResponse = await render("/api/trips/shanghai-hangzhou-2026/plan/places", { method: "POST", body: { providerPlaceId: "B0TESTHANGZHOU", cityId: hangzhouCity } });
  assert.equal(placeResponse.status, 201);
  const place = (await placeResponse.json()).place;
  assert.equal(place.provider, "amap"); assert.equal(place.providerPlaceId, "B0TESTHANGZHOU"); assert.equal(place.coordinateSystem, "GCJ02");
  const bind = await render(`/api/trips/shanghai-hangzhou-2026/budget/bookings/${bookingId}`, { method: "PATCH", body: { placeId: place.id } });
  assert.equal(bind.status, 200);
  const after = DB.database.prepare("SELECT start_date_local, end_date_local, total_amount_minor, place_id FROM bookings WHERE id = ?").get(bookingId);
  assert.deepEqual({ ...after }, { start_date_local: before.start_date_local, end_date_local: before.end_date_local, total_amount_minor: before.total_amount_minor, place_id: place.id });
  const planHtml = await (await render("/trips/shanghai-hangzhou-2026/plan?view=planning&day=trip-shanghai-hangzhou-2026-day-2")).text();
  assert.match(planHtml, /测试杭州酒店/);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM bookings WHERE id = ?").get(bookingId).count, 1);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM itinerary_items WHERE title LIKE '%杭州酒店%'").get().count, 0);
});

test("keeps budget plans, expenses, and booking edits member-scoped", async () => {
  const legacyDayBefore = DB.database.prepare("SELECT json_group_array(json_object('day',day_id,'place',place_id,'sort',sort_order)) value FROM (SELECT * FROM day_places ORDER BY day_id, sort_order)").get().value;
  const legacyTripBefore = DB.database.prepare("SELECT json_group_array(json_object('trip',trip_id,'place',place_id,'status',plan_status)) value FROM (SELECT * FROM trip_places ORDER BY trip_id, place_id)").get().value;
  const day3 = "trip-shanghai-hangzhou-2026-day-3";

  await loginAs("nini");
  const initial = await (await render("/api/trips/shanghai-hangzhou-2026/budget/plans")).json();
  assert.equal(initial.budget.totals.fixedPersonalMinor, 63911);
  assert.equal(initial.budget.totals.plannedMinor, 0);
  assert.equal(initial.budget.bookings.find((booking) => booking.title === "深圳 → 上海航班").ownAmountMinor, 48000);
  const niniPlan = await render("/api/trips/shanghai-hangzhou-2026/budget/plans", { method: "PUT", body: { category: "food", plannedAmountMinor: 12000 } });
  assert.equal(niniPlan.status, 200);

  const personal = await render("/api/trips/shanghai-hangzhou-2026/budget/expenses", { method: "POST", body: { title: "nini 私人购物", amountMinor: 39900, category: "shopping", scope: "personal", dayId: day3 } });
  assert.equal(personal.status, 201);
  const personalId = (await personal.json()).expense.id;
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM expense_allocations WHERE expense_id = ? AND member_id = 'member-nini' AND amount_minor = 39900").get(personalId).count, 1);

  await loginAs("王静雯");
  const wangPlan = await render("/api/trips/shanghai-hangzhou-2026/budget/plans", { method: "PUT", body: { category: "food", plannedAmountMinor: 5000 } });
  assert.equal(wangPlan.status, 200);
  const wangBudget = (await (await render("/api/trips/shanghai-hangzhou-2026/budget/plans")).json()).budget;
  assert.equal(wangBudget.plans.find((plan) => plan.category === "food").plannedAmountMinor, 5000);
  assert.doesNotMatch(await (await render("/trips/shanghai-hangzhou-2026/plan?view=budget")).text(), /nini 私人购物/);
  const forbiddenPersonalEdit = await render(`/api/trips/shanghai-hangzhou-2026/budget/expenses/${personalId}`, { method: "PATCH", body: { title: "越权修改" } });
  assert.equal(forbiddenPersonalEdit.status, 403);

  await loginAs("kiki");
  const zhuBudget = (await (await render("/api/trips/shanghai-hangzhou-2026/budget/plans")).json()).budget;
  assert.equal(zhuBudget.totals.fixedPersonalMinor, 11636);

  await loginAs("nini");
  const sharedEqual = await render("/api/trips/shanghai-hangzhou-2026/budget/expenses", { method: "POST", body: { title: "共享晚餐均摊", amountMinor: 10001, category: "food", scope: "shared", paidByMemberId: "member-zhu-jingqi", participantMemberIds: ["member-nini", "member-wang-jingwen", "member-zhu-jingqi"], dayId: day3 } });
  assert.equal(sharedEqual.status, 201);
  const sharedEqualId = (await sharedEqual.json()).expense.id;
  const equalAllocations = DB.database.prepare("SELECT member_id, amount_minor FROM expense_allocations WHERE expense_id = ? ORDER BY member_id").all(sharedEqualId);
  assert.deepEqual(equalAllocations.map((row) => ({ ...row })), [{ member_id: "member-nini", amount_minor: 3334 }, { member_id: "member-wang-jingwen", amount_minor: 3334 }, { member_id: "member-zhu-jingqi", amount_minor: 3333 }]);
  assert.equal(equalAllocations.reduce((sum, row) => sum + row.amount_minor, 0), 10001);

  const sharedCustom = await render("/api/trips/shanghai-hangzhou-2026/budget/expenses", { method: "POST", body: { title: "共享打车自定义", amountMinor: 10000, category: "local_transport", scope: "shared", paidByMemberId: "member-wang-jingwen", allocations: [{ memberId: "member-nini", amountMinor: 7000 }, { memberId: "member-wang-jingwen", amountMinor: 3000 }], dayId: day3 } });
  assert.equal(sharedCustom.status, 201);
  const sharedCustomId = (await sharedCustom.json()).expense.id;
  const customUpdate = await render(`/api/trips/shanghai-hangzhou-2026/budget/expenses/${sharedCustomId}`, { method: "PATCH", body: { amountMinor: 11000, allocations: [{ memberId: "member-nini", amountMinor: 8000 }, { memberId: "member-wang-jingwen", amountMinor: 3000 }] } });
  assert.equal(customUpdate.status, 200);
  assert.equal(DB.database.prepare("SELECT sum(amount_minor) AS total FROM expense_allocations WHERE expense_id = ?").get(sharedCustomId).total, 11000);

  const shared500 = await render("/api/trips/shanghai-hangzhou-2026/budget/expenses", { method: "POST", body: { title: "四人晚饭", amountMinor: 50000, category: "food", scope: "shared", paidByMemberId: "member-nini", participantMemberIds: ["member-nini", "member-wang-jingwen", "member-liu-xu", "member-sun-yan"], dayId: day3, occurredDate: "2026-09-25" } });
  assert.equal(shared500.status, 201);
  const shared500Id = (await shared500.json()).expense.id;
  const fourWay = DB.database.prepare("SELECT member_id, amount_minor FROM expense_allocations WHERE expense_id = ? ORDER BY member_id").all(shared500Id);
  assert.deepEqual(fourWay.map((row) => ({ ...row })), [
    { member_id: "member-liu-xu", amount_minor: 12500 }, { member_id: "member-nini", amount_minor: 12500 }, { member_id: "member-sun-yan", amount_minor: 12500 }, { member_id: "member-wang-jingwen", amount_minor: 12500 },
  ]);
  assert.equal(fourWay.reduce((sum, row) => sum + row.amount_minor, 0), 50000);
  const sharedRemainder = await render("/api/trips/shanghai-hangzhou-2026/budget/expenses", { method: "POST", body: { title: "三人小食", amountMinor: 10000, category: "food", scope: "shared", paidByMemberId: "member-nini", participantMemberIds: ["member-nini", "member-wang-jingwen", "member-zhu-jingqi"], dayId: day3 } });
  assert.equal(sharedRemainder.status, 201);
  const sharedRemainderId = (await sharedRemainder.json()).expense.id;
  const remainder = DB.database.prepare("SELECT member_id, amount_minor FROM expense_allocations WHERE expense_id = ? ORDER BY member_id").all(sharedRemainderId);
  assert.equal(remainder.reduce((sum, row) => sum + row.amount_minor, 0), 10000);
  assert.deepEqual(remainder.map((row) => ({ ...row })), [{ member_id: "member-nini", amount_minor: 3334 }, { member_id: "member-wang-jingwen", amount_minor: 3333 }, { member_id: "member-zhu-jingqi", amount_minor: 3333 }]);

  await loginAs("王静雯");
  const wangShared = (await (await render("/api/trips/shanghai-hangzhou-2026/budget/expenses")).json()).budget.expenses.find((expense) => expense.id === shared500Id);
  assert.equal(wangShared.ownAmountMinor, 12500);
  const wangCustom = await render(`/api/trips/shanghai-hangzhou-2026/budget/expenses/${shared500Id}`, { method: "PATCH", body: { amountMinor: 50000, allocations: [{ memberId: "member-nini", amountMinor: 12000 }, { memberId: "member-wang-jingwen", amountMinor: 12000 }, { memberId: "member-liu-xu", amountMinor: 12000 }, { memberId: "member-sun-yan", amountMinor: 14000 }] } });
  assert.equal(wangCustom.status, 200);
  assert.equal(DB.database.prepare("SELECT sum(amount_minor) AS total FROM expense_allocations WHERE expense_id = ?").get(shared500Id).total, 50000);
  await loginAs("nini");
  const sharedRemainderDelete = await render(`/api/trips/shanghai-hangzhou-2026/budget/expenses/${sharedRemainderId}`, { method: "DELETE" });
  assert.equal(sharedRemainderDelete.status, 200);
  const shared500Delete = await render(`/api/trips/shanghai-hangzhou-2026/budget/expenses/${shared500Id}`, { method: "DELETE" });
  assert.equal(shared500Delete.status, 200);
  assert.equal(DB.database.prepare("SELECT count(*) AS count FROM expenses WHERE id IN (?, ?) AND deleted_at IS NOT NULL").get(shared500Id, sharedRemainderId).count, 2);

  const personalUpdate = await render(`/api/trips/shanghai-hangzhou-2026/budget/expenses/${personalId}`, { method: "PATCH", body: { amountMinor: 40000, title: "nini 私人购物更新" } });
  assert.equal(personalUpdate.status, 200);
  const personalDelete = await render(`/api/trips/shanghai-hangzhou-2026/budget/expenses/${personalId}`, { method: "DELETE" });
  assert.equal(personalDelete.status, 200);
  assert.equal(DB.database.prepare("SELECT deleted_at IS NOT NULL AS deleted FROM expenses WHERE id = ?").get(personalId).deleted, 1);

  const bookingId = "booking-shanghai-hangzhou-hotel-hangzhou-20260924";
  const bookingEdit = await render(`/api/trips/shanghai-hangzhou-2026/budget/bookings/${bookingId}`, { method: "PATCH", body: { title: "杭州东附近酒店", status: "confirmed" } });
  assert.equal(bookingEdit.status, 200);
  const unbalanced = await render(`/api/trips/shanghai-hangzhou-2026/budget/bookings/${bookingId}`, { method: "PATCH", body: { totalAmountMinor: 76000 } });
  assert.equal(unbalanced.status, 409);
  assert.equal(DB.database.prepare("SELECT total_amount_minor FROM bookings WHERE id = ?").get(bookingId).total_amount_minor, 75280);
  assert.equal(DB.database.prepare("SELECT sum(amount_minor) AS total FROM booking_cost_allocations WHERE cost_line_id IN (SELECT id FROM booking_cost_lines WHERE booking_id = ?)").get(bookingId).total, 75280);

  assert.equal(DB.database.prepare("SELECT json_group_array(json_object('day',day_id,'place',place_id,'sort',sort_order)) value FROM (SELECT * FROM day_places ORDER BY day_id, sort_order)").get().value, legacyDayBefore);
  assert.equal(DB.database.prepare("SELECT json_group_array(json_object('trip',trip_id,'place',place_id,'status',plan_status)) value FROM (SELECT * FROM trip_places ORDER BY trip_id, place_id)").get().value, legacyTripBefore);
  const finalHtml = await (await render("/trips/shanghai-hangzhou-2026/plan?view=budget")).text();
  assert.match(finalHtml, /value="120\.00"/); assert.match(finalHtml, /共享晚餐均摊/); assert.match(finalHtml, /订单未录入分摊/);
});

test("keeps knowledge unchanged on validation and transactional write failures", async () => {
  await loginAs("nini");
  const created = await render("/api/knowledge", { method: "POST", body: { section: "photography", title: "原始摄影知识", tags: ["原始标签"] } });
  assert.equal(created.status, 201);
  const { entry } = await created.json();
  const countBefore = DB.database.prepare("SELECT count(*) n FROM knowledge_entries").get().n;
  const rejected = await render(`/api/knowledge/${entry.id}`, { method: "PATCH", body: { section: "photography", title: "不应保存的标题", tags: ["错误标签"], mediaAssetIds: ["nonexistent-image"] } });
  assert.equal(rejected.status, 400);
  assert.equal(DB.database.prepare("SELECT title FROM knowledge_entries WHERE id=?").get(entry.id).title, entry.title);
  const failedCreate = await render("/api/knowledge", { method: "POST", body: { section: "photography", title: "不应创建", mediaAssetIds: ["nonexistent-image"] } });
  assert.equal(failedCreate.status, 400);
  assert.equal(DB.database.prepare("SELECT count(*) n FROM knowledge_entries").get().n, countBefore);
  DB.failBatchAt = 2;
  const rolledBack = await render(`/api/knowledge/${entry.id}`, { method: "PATCH", body: { section: "photography", title: "事务失败不能保存", tags: ["不会留下的标签"] } });
  assert.equal(rolledBack.status, 500);
  assert.equal((await rolledBack.json()).code, "KNOWLEDGE_SAVE_FAILED");
  const after = await (await render(`/api/knowledge/${entry.id}`)).json();
  assert.equal(after.entry.title, entry.title);
  assert.deepEqual(after.entry.tags, ["原始标签"]);
  assert.equal(DB.database.prepare("SELECT count(*) n FROM knowledge_tags WHERE name='不会留下的标签'").get().n, 0);
  const caseTags = await render(`/api/knowledge/${entry.id}`, { method: "PATCH", body: { section: "photography", title: entry.title, tags: ["City", "city"] } });
  assert.equal(caseTags.status, 200);
  assert.equal((await caseTags.json()).entry.tags.length, 1);
});

test("uses revocable sessions for unactivated members and rejects signed legacy cookies", async () => {
  await loginAs("nini");
  assert.match(sessionCookie, /^trip_space_session=v2\./);
  const { createSessionToken } = await import("../services/session.ts");
  const signed = await createSessionToken("member-nini", globalThis.__TRIP_TEST_ENV__.TRIP_SPACE_SESSION_SECRET);
  const denied = await render("/trips", { headers: { cookie: `trip_space_session=${signed}` } });
  assert.equal(denied.status, 302);
  const saved = sessionCookie;
  const logout = await render("/api/session?all=true", { method: "DELETE" });
  assert.equal(logout.status, 200);
  assert.equal((await render("/trips", { headers: { cookie: saved } })).status, 302);
  await loginAs("nini");
});

test("keeps shared knowledge current across trips, preserves custom names and safely detaches", async () => {
  await loginAs("nini");
  const created = await render("/api/knowledge", { method: "POST", body: { section: "travel_guide", title: "共享知识初始标题", body: "共同正文" } });
  const { entry } = await created.json();
  const trips = [];
  try {
    for (const suffix of ["A", "B"]) trips.push(await createTrip({ title: `知识引用测试${suffix}`, status: "planning", cities: [], startDate: "2031-05-01", endDate: "2031-05-02", memberIds: ["member-nini"] }));
    for (const trip of trips) {
      const day = DB.database.prepare("SELECT id FROM days WHERE trip_id=? ORDER BY day_number LIMIT 1").get(trip.id);
      const added = await render(`/api/trips/${trip.slug}/knowledge-items`, { method: "POST", body: { entryId: entry.id, dayId: day.id } });
      assert.equal(added.status, 200);
      assert.equal((await added.json()).count, 1);
      const repeated = await render(`/api/trips/${trip.slug}/knowledge-items`, { method: "POST", body: { entryId: entry.id, dayId: day.id } });
      assert.equal((await repeated.json()).count, 0);
    }
    assert.equal((await render(`/api/knowledge/${entry.id}`, { method: "PATCH", body: { section: "travel_guide", title: "共享知识更新标题", body: "更新正文" } })).status, 200);
    for (const trip of trips) {
      const html = await (await render(`/trips/${trip.slug}/plan`)).text();
      assert.match(html, /共享知识更新标题/);
      assert.doesNotMatch(html, /共享知识初始标题/);
      assert.ok(html.includes(`/knowledge/${entry.id}`));
    }
    const item = DB.database.prepare("SELECT id FROM itinerary_items WHERE trip_id=? AND knowledge_entry_id=?").get(trips[0].id, entry.id);
    const renamed = await render(`/api/trips/${trips[0].slug}/plan/items/${item.id}`, { method: "PATCH", body: { title: "我的独立行程名" } });
    assert.equal(renamed.status, 200);
    await render(`/api/knowledge/${entry.id}`, { method: "PATCH", body: { section: "travel_guide", title: "知识再次更新" } });
    const customHtml = await (await render(`/trips/${trips[0].slug}/plan`)).text();
    assert.match(customHtml, /我的独立行程名/); assert.match(customHtml, /知识再次更新/);
    const detached = await render(`/api/trips/${trips[0].slug}/knowledge-items`, { method: "DELETE", body: { itemId: item.id } });
    assert.equal(detached.status, 200);
    const kept = DB.database.prepare("SELECT title,knowledge_entry_id FROM itinerary_items WHERE id=?").get(item.id);
    assert.equal(kept.title, "我的独立行程名"); assert.equal(kept.knowledge_entry_id, null);
    assert.equal((await render(`/api/knowledge/${entry.id}`)).status, 200);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM itinerary_items WHERE trip_id=? AND knowledge_entry_id=?").get(trips[1].id, entry.id).n, 1);
  } finally {
    for (const trip of trips) assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200);
  }
});

test("validates knowledge writes and preserves trip items on invalid location input", async () => {
  await loginAs("nini");
  const { entry } = await (await render("/api/knowledge", { method: "POST", body: { section: "travel_guide", title: "来源校验测试" } })).json();
  const foreign = { origin: "https://other.example" };
  assert.equal((await render(`/api/knowledge/${entry.id}/favorite`, { method: "POST", headers: foreign, body: { favorite: true } })).status, 403);
  assert.equal((await render("/api/trips/shanghai-hangzhou-2026/knowledge-items", { method: "POST", headers: foreign, body: { entryId: entry.id, dayId: "trip-shanghai-hangzhou-2026-day-1" } })).status, 403);
  const invalid = await render("/api/trips/shanghai-hangzhou-2026/knowledge-items", { method: "POST", body: { entryId: entry.id, dayId: "trip-shanghai-hangzhou-2026-day-1", placeIds: ["not-linked"] } });
  assert.equal(invalid.status, 400);
  assert.equal(DB.database.prepare("SELECT count(*) n FROM itinerary_items WHERE knowledge_entry_id=?").get(entry.id).n, 0);
  assert.equal((await render("/api/knowledge/missing/favorite", { method: "POST", body: { favorite: true } })).status, 404);
});

test("keeps participant overrides consistent in planning, map and budget including untimed items", async () => {
  await loginAs("nini");
  const trip = await createTrip({ title: "跨章节参与状态测试", status: "planning", cities: [], startDate: "2031-06-01", endDate: "2031-06-02", memberIds: ["member-nini", "member-liu-xu"] });
  try {
    const day = DB.database.prepare("SELECT id FROM days WHERE trip_id=? ORDER BY day_number LIMIT 1").get(trip.id);
    const places = DB.database.prepare("SELECT id FROM places WHERE longitude IS NOT NULL AND latitude IS NOT NULL LIMIT 2").all();
    assert.equal(places.length, 2);
    for (const [index, place] of places.entries()) {
      const created = await render(`/api/trips/${trip.slug}/plan/items`, { method: "POST", body: { dayId: day.id, placeId: place.id, itemType: "place", title: `参与状态地点${index}`, timeMode: "untimed" } });
      assert.equal(created.status, 201);
      const { item } = await created.json();
      const updated = await render(`/api/trips/${trip.slug}/plan/items/${item.id}`, { method: "PATCH", body: { participantMemberIds: ["member-nini"] } });
      assert.equal(updated.status, 200);
    }
    for (const view of ["planning", "map", "budget"]) {
      const response = await render(`/trips/${trip.slug}/plan?view=${view}&day=${day.id}`);
      assert.equal(response.status, 200);
      const html = (await response.text()).replaceAll('\\"', '"');
      assert.match(html, /"memberStates":\{[^}]*"member-nini":"present"/, `${view} must receive confirmed participants`);
      assert.match(html, /"memberStates":\{[^}]*"member-liu-xu":"absent"/, `${view} must receive explicit exclusions`);
    }
  } finally { assert.equal((await render(`/api/trips/${trip.slug}`, { method: "DELETE" })).status, 200); }
});

test("selects only ongoing, future or undated planning trips for the homepage", () => {
  const past = { status: "planning", startDate: "2026-09-23", endDate: "2026-09-27" };
  const next = { status: "planning", startDate: "2026-11-02", endDate: "2026-11-05" };
  const undecided = { status: "planning", startDate: null, endDate: null };
  assert.equal(selectUpcomingTrip([past], "2026-10-26"), null);
  assert.equal(selectUpcomingTrip([past, undecided, next], "2026-10-26"), next);
  assert.equal(selectUpcomingTrip([past, undecided], "2026-10-26"), undecided);
  assert.equal(selectUpcomingTrip([{ ...next, status: "completed" }], "2026-10-26"), null);
});

test("filters knowledge before pagination and searches tags literally beyond the old cap", async () => {
  await loginAs("nini");
  const prefix = "knowledge-page-regression-";
  const insert = DB.database.prepare("INSERT INTO knowledge_entries (id,section,title,destination,created_at,updated_at) VALUES (?,'photography',?,'上海',?,?)");
  try {
    for (let index = 0; index < 245; index++) {
      const timestamp = new Date(Date.UTC(2033, 0, 1, 0, index)).toISOString();
      insert.run(`${prefix}${index}`, `分页测试 ${index}`, timestamp, timestamp);
    }
    DB.database.prepare("INSERT INTO knowledge_tags (id,name,normalized_name,created_at) VALUES ('page-tag-test','100%_人像','100%_人像','2033-01-01')").run();
    DB.database.prepare("INSERT INTO knowledge_entry_tags (entry_id,tag_id) VALUES (?,'page-tag-test')").run(`${prefix}0`);
    DB.database.prepare("INSERT INTO knowledge_favorites (entry_id,member_id,created_at) VALUES (?,'member-nini','2033-01-01')").run(`${prefix}0`);
    const favorites = await (await render("/api/knowledge?section=photography&favorite=1&tag=100%25_%E4%BA%BA%E5%83%8F&destination=%E4%B8%8A%E6%B5%B7")).json();
    assert.deepEqual(favorites.entries.map((entry) => entry.id), [`${prefix}0`]);
    const tagSearch = await (await render("/api/knowledge?q=100%25_%E4%BA%BA%E5%83%8F")).json();
    assert.deepEqual(tagSearch.entries.map((entry) => entry.id), [`${prefix}0`]);
    const seen = new Set();
    let more = true, page = 1;
    while (more) {
      const result = await (await render(`/api/knowledge?q=${encodeURIComponent('分页测试')}&page=${page}`)).json();
      assert.equal(result.page, page);
      assert.ok(result.entries.length <= 40);
      for (const entry of result.entries) { assert.equal(seen.has(entry.id), false); seen.add(entry.id); }
      more = result.hasMore; page++;
      assert.ok(page < 10);
    }
    assert.equal(seen.size, 245);
    const html = await (await render('/knowledge?section=photography&favorite=1&tag=100%25_%E4%BA%BA%E5%83%8F&q=100%25&destination=%E4%B8%8A%E6%B5%B7')).text();
    assert.match(html, /name="section"/); assert.match(html, /name="favorite"/); assert.match(html, /name="tag"/);
    assert.match(html, /分页测试 0/);
  } finally {
    DB.database.prepare("DELETE FROM knowledge_favorites WHERE entry_id LIKE ?").run(`${prefix}%`);
    DB.database.prepare("DELETE FROM knowledge_entry_tags WHERE tag_id='page-tag-test'").run();
    DB.database.prepare("DELETE FROM knowledge_tags WHERE id='page-tag-test'").run();
    DB.database.prepare("DELETE FROM knowledge_entries WHERE id LIKE ?").run(`${prefix}%`);
  }
});

test("searches shared knowledge for members without trips and does not resurrect deleted sources", async () => {
  await loginAs("nini");
  const { entry } = await (await render("/api/knowledge", { method: "POST", body: { section: "photography", title: "共同知识搜索测试", tags: ["无旅行成员可搜"] } })).json();
  const saved = sessionCookie, memberId = "member-no-trips-search";
  try {
    DB.database.prepare("INSERT INTO members (id,name,display_name,active,created_at,role,credential_status) VALUES (?,?,?,1,?,'member','legacy')").run(memberId, "no-trips-search", "搜索测试", new Date().toISOString());
    await loginAs("no-trips-search");
    const html = await (await render(`/search?q=${encodeURIComponent('无旅行成员可搜')}`)).text();
    assert.match(html, /共同知识搜索测试/);
    assert.ok(html.includes(`/knowledge/${entry.id}`));
    sessionCookie = saved;
    await render(`/api/knowledge/${entry.id}`, { method: "DELETE" });
    const after = await (await render(`/search?q=${encodeURIComponent('共同知识搜索测试')}`)).text();
    assert.equal(after.includes(`/knowledge/${entry.id}`), false);
    assert.equal((await render(`/api/knowledge/${entry.id}/trips`, { method: "POST", body: { tripId: "trip-shanghai-hangzhou-2026" } })).status, 404);
    assert.equal((await render(`/api/knowledge/${entry.id}/trips`, { method: "POST", headers: { origin: "https://other.example" }, body: { tripId: "trip-shanghai-hangzhou-2026" } })).status, 403);
  } finally {
    sessionCookie = saved;
    DB.database.prepare("DELETE FROM member_sessions WHERE member_id=?").run(memberId);
    DB.database.prepare("DELETE FROM members WHERE id=?").run(memberId);
  }
});

test("preserves combined knowledge filters and resets the page only when filters change", () => {
  const current = { section: "photography", q: "人像", tag: "光线", destination: "上海", favorite: "1", page: "4" };
  const changed = new URL(knowledgeHref(current, { section: "travel_guide" }), "http://localhost");
  assert.equal(changed.searchParams.get("favorite"), "1"); assert.equal(changed.searchParams.get("tag"), "光线");
  assert.equal(changed.searchParams.get("page"), null);
  const next = new URL(knowledgeHref(current, { page: "5" }), "http://localhost");
  assert.equal(next.searchParams.get("page"), "5"); assert.equal(next.searchParams.get("q"), "人像");
  assert.equal(next.searchParams.get("destination"), "上海");
});

test("keeps partial album uploads and retries only failed steps", async () => {
  const uploads = [], attached = [], changes = [];
  let failUpload = true, failAttach = true;
  const actions = {
    upload: async file => { uploads.push(file.name); if (file.name === "upload-fails.jpg" && failUpload) throw new Error("网络失败"); return `asset-${file.name}`; },
    capturedAt: async () => null,
    attach: async id => { if (id === "asset-attach-fails.jpg" && failAttach) throw new Error("加入相册失败"); attached.push(id); },
    changed: items => changes.push(items),
  };
  const first = await runAlbumUploadQueue(["good.jpg", "upload-fails.jpg", "attach-fails.jpg"].map(name => ({ file: new File(["photo"], name), status: "waiting" })), actions);
  assert.deepEqual(first.map(item => item.status), ["done", "error", "error"]);
  assert.equal(first[2].assetId, "asset-attach-fails.jpg");
  assert.deepEqual(attached, ["asset-good.jpg"]);
  assert.ok(changes.some(items => items[0].status === "done" && items[1].status === "uploading"));
  failUpload = false; failAttach = false;
  const retry = await runAlbumUploadQueue(first, actions);
  assert.ok(retry.every(item => item.status === "done"));
  assert.equal(uploads.filter(name => name === "good.jpg").length, 1);
  assert.equal(uploads.filter(name => name === "attach-fails.jpg").length, 1);
  assert.equal(uploads.filter(name => name === "upload-fails.jpg").length, 2);
  assert.deepEqual(attached, ["asset-good.jpg", "asset-upload-fails.jpg", "asset-attach-fails.jpg"]);
});

test("handles album selections above 500 atomically without truncating or partial validation writes", async () => {
  await loginAs("nini");
  const { album } = await (await render("/api/albums", { method: "POST", body: { title: "大批照片回归" } })).json();
  const now = new Date().toISOString(), ids = Array.from({ length: 505 }, (_, index) => `album-bulk-regression-${index}`);
  try {
    const asset = DB.database.prepare("INSERT INTO media_assets (id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at,ready_at) VALUES (?,'member-nini','album',?,?,'image/jpeg',100,'ready',?,?,?)");
    const photo = DB.database.prepare("INSERT INTO album_media (album_id,media_asset_id,uploaded_by_member_id,sort_order,captured_at,created_at) VALUES (?,?,'member-nini',?,?,?)");
    for (const [index, id] of ids.entries()) { asset.run(id, `album/${id}.jpg`, `${id}.jpg`, now, now, now); photo.run(album.id, id, index, now, now); }
    const indexResponse = await render("/api/albums");
    assert.equal(indexResponse.status, 200);
    assert.equal((await indexResponse.json()).albums.find((item) => item.id === album.id).photoCount, 505);
    const path = `/api/albums/${album.id}/media/batch`;
    DB.failBatchAt = 1;
    assert.equal((await render(path, { method: "PATCH", body: { action: "favorite", assetIds: ids, isFavorite: true } })).status, 500);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media WHERE album_id=? AND is_favorite=1").get(album.id).n, 0);
    assert.equal((await render(path, { method: "PATCH", body: { action: "favorite", assetIds: ids, isFavorite: true } })).status, 200);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media WHERE album_id=? AND is_favorite=1").get(album.id).n, 505);
    assert.equal((await render(path, { method: "PATCH", body: { action: "favorite", assetIds: [ids[0], "missing-photo"], isFavorite: false } })).status, 404);
    assert.equal(DB.database.prepare("SELECT is_favorite f FROM album_media WHERE album_id=? AND media_asset_id=?").get(album.id, ids[0]).f, 1);
    assert.equal((await render(path, { method: "PATCH", body: { action: "addTag", assetIds: ids, tagName: "一组" } })).status, 200);
    const tag = DB.database.prepare("SELECT id FROM album_tags WHERE album_id=?").get(album.id);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media_tags WHERE album_id=?").get(album.id).n, 505);
    assert.equal((await render(path, { method: "PATCH", body: { action: "removeTag", assetIds: ids, tagId: tag.id } })).status, 200);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media_tags WHERE album_id=?").get(album.id).n, 0);
    assert.equal((await render(path, { method: "PATCH", body: { action: "favorite", assetIds: ids, isFavorite: false } })).status, 200);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media WHERE album_id=? AND is_favorite=1").get(album.id).n, 0);
    assert.equal((await render(path, { method: "DELETE", body: { assetIds: [ids[0], "missing-photo"] } })).status, 404);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media WHERE album_id=?").get(album.id).n, 505);
    DB.database.prepare("UPDATE albums SET cover_media_asset_id=? WHERE id=?").run(ids[0], album.id);
    DB.failBatchAt = 16; // First cleanup intent inserted, then fail metadata removal.
    assert.equal((await render(path, { method: "DELETE", body: { assetIds: ids.slice(0, 504) } })).status, 500);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media WHERE album_id=?").get(album.id).n, 505);
    assert.equal(DB.database.prepare("SELECT cover_media_asset_id cover FROM albums WHERE id=?").get(album.id).cover, ids[0]);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM media_deletion_queue WHERE asset_id LIKE 'album-bulk-regression-%'").get().n, 0);
    const beforeDelete = DB.prepareCount;
    assert.equal((await render(path, { method: "DELETE", body: { assetIds: ids.slice(0, 504) } })).status, 200);
    assert.ok(DB.prepareCount - beforeDelete < 100, "bulk delete must not reload the entire album once per photo");
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media WHERE album_id=?").get(album.id).n, 1);
    assert.equal(DB.database.prepare("SELECT cover_media_asset_id cover FROM albums WHERE id=?").get(album.id).cover, ids[504]);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM media_deletion_queue WHERE asset_id LIKE 'album-bulk-regression-%'").get().n, 504);
    assert.equal((await render(`/api/albums/${album.id}/media/${ids[504]}`, { method: "DELETE" })).status, 200);
    assert.equal(DB.database.prepare("SELECT cover_media_asset_id cover FROM albums WHERE id=?").get(album.id).cover, null);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media WHERE album_id=?").get(album.id).n, 0);
  } finally {
    DB.database.prepare("DELETE FROM album_media_tags WHERE album_id=?").run(album.id);
    DB.database.prepare("DELETE FROM album_media WHERE album_id=?").run(album.id);
    DB.database.prepare("DELETE FROM albums WHERE id=?").run(album.id);
    DB.database.prepare("DELETE FROM media_assets WHERE id LIKE 'album-bulk-regression-%'").run();
    DB.database.prepare("DELETE FROM media_deletion_queue WHERE asset_id LIKE 'album-bulk-regression-%'").run();
  }
});

test("authorizes migrated knowledge media only while a shared entry references it", async () => {
  await loginAs("nini");
  const { entry } = await (await render("/api/knowledge", { method: "POST", body: { section: "travel_guide", title: "迁移图片权限测试" } })).json();
  const assetId = "legacy-knowledge-media-regression", memberId = "member-knowledge-media-reader", saved = sessionCookie, now = new Date().toISOString();
  try {
    DB.database.prepare("INSERT INTO media_assets (id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at,ready_at) VALUES (?,'member-nini','recommendation_reference',?,'legacy.jpg','image/jpeg',100,'ready',?,?,?)").run(assetId, `reference/${assetId}.jpg`, now, now, now);
    DB.database.prepare("INSERT INTO members (id,name,display_name,active,created_at,role,credential_status) VALUES (?,?,?,1,?,'member','legacy')").run(memberId, "knowledge-media-reader", "图片权限测试", now);
    await loginAs("knowledge-media-reader");
    assert.equal((await render(`/api/media/${assetId}`)).status, 404);
    DB.database.prepare("INSERT INTO knowledge_entry_media (entry_id,media_asset_id,sort_order) VALUES (?,?,0)").run(entry.id, assetId);
    // The local harness has no R2. 503 proves authorization reached storage;
    // inaccessible media returns 404 before that boundary.
    assert.equal((await render(`/api/media/${assetId}`)).status, 503);
    DB.database.prepare("UPDATE knowledge_entries SET deleted_at=? WHERE id=?").run(now, entry.id);
    assert.equal((await render(`/api/media/${assetId}`)).status, 404);
  } finally {
    sessionCookie = saved;
    DB.database.prepare("DELETE FROM knowledge_entry_media WHERE entry_id=?").run(entry.id);
    DB.database.prepare("DELETE FROM media_assets WHERE id=?").run(assetId);
    DB.database.prepare("DELETE FROM member_sessions WHERE member_id=?").run(memberId);
    DB.database.prepare("DELETE FROM members WHERE id=?").run(memberId);
  }
});

test("binds verified knowledge POIs without a trip and adds only selected locations", async () => {
  await loginAs("nini");
  const saved = sessionCookie, memberId = "member-knowledge-place-test", now = new Date().toISOString();
  let entryId, trip; const placeIds = [];
  try {
    DB.database.prepare("INSERT INTO members (id,name,display_name,active,created_at,role,credential_status) VALUES (?,?,?,1,?,'member','legacy')").run(memberId, "knowledge-place-test", "地点测试", now);
    await loginAs("knowledge-place-test");
    const search = await render('/api/knowledge/places?keywords=%E5%A4%96%E6%BB%A9');
    assert.equal(search.status, 200); assert.equal((await search.json()).pois.length, 1);
    for (const providerPlaceId of ["B0KNOWLEDGETEST1", "B0KNOWLEDGETEST2"]) {
      const response = await render("/api/knowledge/places", { method: "POST", body: { providerPlaceId } });
      assert.equal(response.status, 200); const { place } = await response.json(); placeIds.push(place.id);
      const again = await render("/api/knowledge/places", { method: "POST", body: { providerPlaceId } });
      assert.equal((await again.json()).place.id, place.id);
    }
    const created = await render("/api/knowledge", { method: "POST", body: { section: "travel_guide", title: "可选择地点的知识", placeIds } });
    assert.equal(created.status, 201); const { entry } = await created.json(); entryId = entry.id;
    assert.deepEqual(entry.places.map(place => place.id), placeIds);
    const invalid = await render(`/api/knowledge/${entryId}`, { method: "PATCH", body: { section: "travel_guide", title: "不能保存", placeIds: ["not-a-place"] } });
    assert.equal(invalid.status, 400);
    assert.equal((await (await render(`/api/knowledge/${entryId}`)).json()).entry.title, entry.title);
    assert.equal((await render("/api/knowledge/places", { method: "POST", headers: { origin: "https://other.example" }, body: { providerPlaceId: "B0KNOWLEDGETEST1" } })).status, 403);
    sessionCookie = saved;
    trip = await createTrip({ title: "选择知识地点测试", status: "planning", cities: [], startDate: "2031-07-01", endDate: "2031-07-02", memberIds: ["member-nini"] });
    const day = DB.database.prepare("SELECT id FROM days WHERE trip_id=? ORDER BY day_number LIMIT 1").get(trip.id);
    const added = await render(`/api/trips/${trip.slug}/knowledge-items`, { method: "POST", body: { entryId, dayId: day.id, placeIds: [placeIds[1]] } });
    assert.equal((await added.json()).count, 1);
    const items = DB.database.prepare("SELECT place_id FROM itinerary_items WHERE trip_id=?").all(trip.id);
    assert.deepEqual(items.map(item => item.place_id), [placeIds[1]]);
    assert.equal((await render('/api/knowledge/places?keywords=test', { headers: { cookie: "", accept: "application/json" } })).status, 401);
  } finally {
    sessionCookie = saved;
    if (trip) await render(`/api/trips/${trip.slug}`, { method: "DELETE" });
    if (entryId) DB.database.prepare("DELETE FROM knowledge_entries WHERE id=?").run(entryId);
    for (const id of placeIds) DB.database.prepare("DELETE FROM places WHERE id=?").run(id);
    DB.database.prepare("DELETE FROM member_sessions WHERE member_id=?").run(memberId);
    DB.database.prepare("DELETE FROM members WHERE id=?").run(memberId);
  }
});

test("shows legacy category, price, every reference and image without duplicated summaries", async () => {
  await loginAs("nini");
  const id = "legacy-metadata-regression", now = new Date().toISOString(); let entryId;
  try {
    DB.database.prepare("INSERT INTO recommendations (id,trip_id,kind,category,title,summary,price_min_minor,price_max_minor,price_currency,price_basis,estimated_duration_minutes,created_at,updated_at) VALUES (?,'trip-shanghai-hangzhou-2026','place','food','旧攻略','仅出现一次的旧简介',1200,2500,'CNY','per_person',90,?,?)").run(id, now, now);
    for (const index of [1, 2]) DB.database.prepare("INSERT INTO recommendation_references (id,recommendation_id,platform,title,source_url,image_urls_json,sort_order,created_at,updated_at) VALUES (?,?,'web',?,?,?,?,?,?)").run(`${id}-ref-${index}`, id, `来源${index}`, `https://example.com/ref/${index}`, JSON.stringify([`https://example.com/image/${index}.jpg`, 'javascript:bad']), index, now, now);
    const { entry } = await (await render("/api/knowledge", { method: "POST", body: { section: "travel_guide", title: "迁移后攻略", summary: "仅出现一次的旧简介", body: "仅出现一次的旧简介" } })).json(); entryId = entry.id;
    DB.database.prepare("UPDATE knowledge_entries SET legacy_recommendation_id=? WHERE id=?").run(id, entryId);
    const favoriteMigration = readFileSync(new URL("../drizzle/0026_knowledge_legacy_favorites.sql", import.meta.url), "utf8");
    DB.database.prepare("INSERT INTO recommendation_member_states (recommendation_id,member_id,is_favorite,updated_at) VALUES (?,'member-nini',1,?)").run(id, now);
    DB.database.exec(favoriteMigration); DB.database.exec(favoriteMigration);
    assert.equal((await (await render(`/api/knowledge/${entryId}`)).json()).entry.favorite, true);
    await render(`/api/knowledge/${entryId}/favorite`, { method: "POST", body: { favorite: false } });
    assert.equal(DB.database.prepare("SELECT is_favorite f FROM recommendation_member_states WHERE recommendation_id=? AND member_id='member-nini'").get(id).f, 0);
    DB.database.exec(favoriteMigration);
    assert.equal((await (await render(`/api/knowledge/${entryId}`)).json()).entry.favorite, false);
    const { setRecommendationFavorite } = await import("../services/recommendation-repository.server.ts");
    await setRecommendationFavorite(id, "member-nini", true);
    assert.equal((await (await render(`/api/knowledge/${entryId}`)).json()).entry.favorite, true);
    const html = await (await render(`/knowledge/${entryId}`)).text();
    assert.match(html, /美食/); assert.match(html, /12\.00/); assert.match(html, /25\.00/); assert.match(html, /每人/); assert.match(html.replaceAll(/<!--.*?-->/g, ""), /90 分钟/);
    for (const index of [1, 2]) { assert.ok(html.includes(`https://example.com/ref/${index}`)); assert.ok(html.includes(`https://example.com/image/${index}.jpg`)); }
    assert.doesNotMatch(html, /javascript:bad/);
    assert.equal((html.match(/class="knowledge-lead"/g) || []).length, 1);
    assert.doesNotMatch(html, /class="knowledge-body"><p>仅出现一次的旧简介/);
  } finally {
    if (entryId) DB.database.prepare("DELETE FROM knowledge_entries WHERE id=?").run(entryId);
    DB.database.prepare("DELETE FROM recommendations WHERE id=?").run(id);
  }
});


test("retains storage deletion intents through R2 failure and lost acknowledgment without deleting restored assets", async () => {
  const db = new TestD1Database();
  db.database.exec("CREATE TABLE media_assets(id text PRIMARY KEY,object_key text UNIQUE)");
  const migration = readFileSync(new URL("../drizzle/0027_media_deletion_queue.sql", import.meta.url), "utf8");
  assert.equal(migration, readFileSync(new URL("../migrations/0013_media_deletion_queue.sql", import.meta.url), "utf8"));
  db.database.exec(migration); db.database.exec(migration);
  const now = new Date("2026-10-27T00:00:00.000Z"), calls = [];
  const enqueue = db.database.prepare("INSERT INTO media_deletion_queue(object_key,asset_id,created_at,next_attempt_at) VALUES (?,?,?,?)");
  enqueue.run("album/retry.jpg", "retry", now.toISOString(), now.toISOString());
  enqueue.run("album/restored.jpg", "restored", now.toISOString(), now.toISOString());
  db.database.prepare("INSERT INTO media_assets(id,object_key) VALUES ('restored','album/restored.jpg')").run();
  let fail = true;
  const env = { DB: db, MEDIA: { async delete(keys) { calls.push(keys); if (fail) throw new Error("R2 unavailable, private request details must not be persisted"); } } };
  assert.deepEqual(await drainMediaDeletionQueue(env, { now }), { deleted: 0, failed: 1 });
  const pending = db.database.prepare("SELECT attempts,next_attempt_at,last_error_code FROM media_deletion_queue WHERE asset_id='retry'").get();
  assert.deepEqual({ ...pending }, { attempts: 1, next_attempt_at: "2026-10-27T00:01:00.000Z", last_error_code: "R2_DELETE_FAILED" });
  assert.deepEqual(await drainMediaDeletionQueue(env, { now }), { deleted: 0, failed: 0 });
  fail = false; db.failBatchAt = 0;
  await assert.rejects(drainMediaDeletionQueue(env, { now: new Date("2026-10-27T00:02:00.000Z") }), /INJECTED_BATCH_FAILURE/);
  assert.equal(db.database.prepare("SELECT count(*) n FROM media_deletion_queue WHERE asset_id='retry'").get().n, 1);
  assert.deepEqual(await drainMediaDeletionQueue(env, { now: new Date("2026-10-27T00:03:00.000Z") }), { deleted: 1, failed: 0 });
  const keys = ["album/retry.jpg", "album/retry.jpg.v1-thumb.webp", "album/retry.jpg.v1-card.webp", "album/retry.jpg.v1-display.webp"];
  assert.deepEqual(calls, [keys, keys, keys]);
  assert.equal(db.database.prepare("SELECT count(*) n FROM media_deletion_queue WHERE asset_id='restored'").get().n, 1);
  for (let index = 0; index < 205; index++) enqueue.run(`album/page-${index}.jpg`, `page-${index}`, now.toISOString(), now.toISOString());
  fail = true;
  const beforeRetry = db.prepareCount;
  assert.equal((await drainMediaDeletionQueue(env, { now, limit: 10000 })).failed, 100);
  assert.ok(db.prepareCount - beforeRetry <= 5, "retry scheduling must use bounded groups instead of one query per object");
  assert.equal(db.database.prepare("SELECT count(*) n FROM media_deletion_queue WHERE asset_id LIKE 'page-%' AND attempts=1").get().n, 100);
  fail = false;
  const afterBackoff = new Date("2026-10-27T00:04:00.000Z");
  assert.equal((await drainMediaDeletionQueue(env, { now: afterBackoff })).deleted, 100);
  assert.equal((await drainMediaDeletionQueue(env, { now: afterBackoff })).deleted, 100);
  assert.equal((await drainMediaDeletionQueue(env, { now: afterBackoff })).deleted, 5);
  assert.ok(calls.every(keys => keys.length <= 100));
});

test("removes an album photo without deleting a file referenced by another feature", async () => {
  await loginAs("nini");
  const { album } = await (await render("/api/albums", { method: "POST", body: { title: "共享文件保留测试" } })).json();
  const now = new Date().toISOString(), assetId = "album-shared-file-regression";
  DB.database.prepare("INSERT INTO media_assets(id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at) VALUES (?,'member-nini','album',?,'shared.jpg','image/jpeg',100,'ready',?,?)").run(assetId, `album/${assetId}.jpg`, now, now);
  DB.database.prepare("INSERT INTO album_media(album_id,media_asset_id,uploaded_by_member_id,sort_order,created_at) VALUES (?,?,'member-nini',0,?)").run(album.id, assetId, now);
  const { entry } = await (await render("/api/knowledge", { method: "POST", body: { section: "travel_guide", title: "共享文件关联" } })).json();
  DB.database.prepare("INSERT INTO knowledge_entry_media(entry_id,media_asset_id,sort_order) VALUES (?,?,0)").run(entry.id, assetId);
  try {
    assert.equal((await render(`/api/albums/${album.id}/media/${assetId}`, { method: "DELETE" })).status, 200);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM album_media WHERE album_id=?").get(album.id).n, 0);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM media_assets WHERE id=?").get(assetId).n, 1);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM knowledge_entry_media WHERE entry_id=?").get(entry.id).n, 1);
    assert.equal(DB.database.prepare("SELECT count(*) n FROM media_deletion_queue WHERE asset_id=?").get(assetId).n, 0);
  } finally {
    DB.database.prepare("DELETE FROM knowledge_entries WHERE id=?").run(entry.id);
    DB.database.prepare("DELETE FROM albums WHERE id=?").run(album.id);
    DB.database.prepare("DELETE FROM media_assets WHERE id=?").run(assetId);
  }
});

test("keeps SDK dynamic compilation confined to an authenticated map document", async () => {
  const saved = sessionCookie;
  try {
    sessionCookie = "";
    assert.equal((await render("/api/amap/canvas")).status, 401);
    await loginAs("nini");
    const home = await render("/");
    assert.doesNotMatch(home.headers.get("content-security-policy"), /unsafe-eval/);
    assert.equal(home.headers.get("x-frame-options"), "DENY");
    const frame = await render("/api/amap/canvas");
    assert.equal(frame.status, 200);
    assert.match(frame.headers.get("content-type"), /text\/html/);
    assert.equal(frame.headers.get("cache-control"), "no-store");
    assert.equal(frame.headers.get("x-frame-options"), "SAMEORIGIN");
    const csp = frame.headers.get("content-security-policy");
    assert.match(csp, /frame-ancestors 'self'/);
    assert.match(csp, /script-src 'unsafe-inline' 'unsafe-eval' https:\/\/\*\.amap\.com/);
    assert.doesNotMatch(csp, /script-src[^;]* 'self'/);
    assert.match(csp, /script-src[^;]* https?:\/\/[^/; ]+\/_AMapService\//);
    const html = await frame.text();
    assert.match(html, /id="map"/);
    assert.doesNotMatch(html, /<script|password|nini|<form/);
  } finally { sessionCookie = saved; }
});

test("passes map options and overlay arrays in the SDK document realm while preserving marker identities", async () => {
  const { runInNewContext } = await import("node:vm");
  const { bridgeAMapRealm } = await import("../components/trip/amap-realm.ts");
  const realm = runInNewContext("({Array,Object})");
  const markers = [], node = new Date();
  class MapStub {
    constructor(target, options) { assert.equal(target, node); assert.ok(options instanceof realm.Object); assert.ok(options.center instanceof realm.Array); }
    setFitView(overlays, immediately, padding) { assert.ok(overlays instanceof realm.Array); assert.ok(padding instanceof realm.Array); assert.equal(overlays[0], markers[0]); assert.equal(immediately, true); }
  }
  class MarkerStub { constructor(options) { assert.ok(options.position instanceof realm.Array); markers.push(this); } }
  const api = bridgeAMapRealm({ Map: MapStub, Marker: MarkerStub, Polyline: MarkerStub }, realm);
  const map = new api.Map(node, { center: [121, 31] }), marker = new api.Marker({ position: [121, 31] });
  map.setFitView([marker], true, [20, 20, 20, 20]);
});

test("routes AMap style and REST proxy requests to their fixed official hosts without accepting injected secrets or traversal", async () => {
  const { amapProxyUrl } = await import("../services/amap/proxy-url.ts");
  const incoming = new URL("https://preview.example/_AMapService/v4/map/styles?key=public-js-key&jscode=untrusted&styleid=test");
  const styles = amapProxyUrl("v4/map/styles", incoming, "server-only-code");
  assert.equal(styles.hostname, "webapi.amap.com");
  assert.equal(styles.pathname, "/v4/map/styles");
  assert.equal(styles.searchParams.get("jscode"), "server-only-code");
  assert.equal(styles.searchParams.getAll("jscode").length, 1);
  assert.equal(amapProxyUrl("v3/place/text", incoming, "server-only-code").hostname, "restapi.amap.com");
  for (const path of ["https://evil.example", "v3/../../evil", "v3/foo?redirect=evil", "v3/foo#x", "v3/%2e%2e/x", "v6/place/text"]) assert.equal(amapProxyUrl(path, incoming, "server-only-code"), null);
});

test("paginates album dates and filters without missing photos or limiting full selection to loaded pages", async () => {
  await loginAs("nini");
  const trip = await createTrip({ title: "分页相册权限测试", status: "planning", cities: [], startDate: "2032-05-01", endDate: "2032-05-01", memberIds: ["member-nini"] });
  const { album } = await (await render("/api/albums", { method: "POST", body: { title: "分页与全选", tripId: trip.id } })).json();
  const ids = Array.from({ length: 245 }, (_, index) => `album-page-regression-${String(index).padStart(3, "0")}`), now = "2026-08-19T12:00:00.000Z", tagId = "album-page-regression-tag";
  const asset = DB.database.prepare("INSERT INTO media_assets(id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at) VALUES (?,'member-nini','album',?,?,'image/jpeg',100,?,?,?)");
  const photo = DB.database.prepare("INSERT INTO album_media(album_id,media_asset_id,uploaded_by_member_id,sort_order,captured_at,is_favorite,created_at) VALUES (?,?,'member-nini',?,?,?,?)");
  DB.database.prepare("INSERT INTO album_tags(id,album_id,name,created_at) VALUES (?,?,?,?)").run(tagId, album.id, "跨页标签", now);
  try {
    for (const [index, id] of ids.entries()) {
      const day = index < 120 ? "21" : "20";
      asset.run(id, `album/${id}.jpg`, `${id}.jpg`, "ready", now, now);
      // Different times on the same day must still retain original upload order.
      photo.run(album.id, id, index, index === 244 ? null : `2026-08-${day}T${String(23-index%24).padStart(2,"0")}:00:00.000Z`, index % 3 === 0 ? 1 : 0, now);
      if (index % 5 === 0) DB.database.prepare("INSERT INTO album_media_tags(album_id,media_asset_id,tag_id) VALUES (?,?,?)").run(album.id, id, tagId);
    }
    asset.run("album-page-regression-pending", "album/page-pending.jpg", "pending.jpg", "pending", now, now);
    photo.run(album.id, "album-page-regression-pending", 245, now, 1, now);
    const migration = readFileSync(new URL("../drizzle/0028_album_calendar_indexes.sql", import.meta.url), "utf8");
    assert.equal(migration, readFileSync(new URL("../migrations/0014_album_calendar_indexes.sql", import.meta.url), "utf8"));
    const queryPlan = favorite => DB.database.prepare(`EXPLAIN QUERY PLAN SELECT am.media_asset_id FROM album_media am JOIN media_assets m ON m.id=am.media_asset_id WHERE am.album_id=? AND m.status='ready' ${favorite ? "AND am.is_favorite=1" : ""} ORDER BY substr(coalesce(am.captured_at,am.created_at),1,10) DESC,am.sort_order,am.media_asset_id LIMIT 61`).all(album.id).map(row => row.detail);
    DB.database.exec("DROP INDEX idx_album_media_calendar; DROP INDEX idx_album_media_favorite_calendar;");
    const before = queryPlan(false);
    DB.database.exec(migration); DB.database.exec(migration);
    const after = queryPlan(false), favoritesPlan = queryPlan(true);
    assert.match(after.join(" "), /idx_album_media_calendar/);
    assert.doesNotMatch(after.join(" "), /TEMP B-TREE/);
    assert.match(favoritesPlan.join(" "), /idx_album_media_favorite_calendar/);
    console.info(JSON.stringify({ type: "album_query_plan", before, after, favoritesPlan }));
    const path = `/api/albums/${album.id}`;
    const detailHtml = await (await render(`/albums/${album.id}`)).text();
    assert.match(detailHtml.replaceAll("<!-- -->", ""), /加载更多 · 24\s*\/\s*245/);
    assert.equal((detailHtml.match(/<img[^>]*src="[^"]*album-page-regression-[^"]*variant=thumb"/g) || []).length, 24);

    const first = (await (await render(`${path}?limit=40`)).json()).album;
    assert.equal(first.photos.length, 40);
    assert.equal(first.pagination.total, 245);
    assert.deepEqual(first.pagination.dateCounts, [{ date: "2026-08-21", count: 120 }, { date: "2026-08-20", count: 124 }, { date: "", count: 1 }]);
    const seen = first.photos.map(photo => photo.assetId);
    let cursor = first.pagination.nextCursor;
    while (cursor) {
      const response = await render(`${path}?${new URLSearchParams({ limit: "40", cursor })}`);
      assert.equal(response.status, 200);
      const page = (await response.json()).album;
      assert.ok(page.photos.length <= 40);
      seen.push(...page.photos.map(photo => photo.assetId)); cursor = page.pagination.nextCursor;
    }
    assert.deepEqual(seen, ids);
    const full = await (await render(`${path}/selection`)).json();
    assert.equal(full.total, 245); assert.deepEqual(new Set(full.assetIds), new Set(ids));
    const favorites = (await (await render(`${path}?filter=favorite`)).json()).album;
    assert.equal(favorites.photos.length, 60); assert.equal(favorites.pagination.total, 82);
    assert.ok(favorites.photos.every(photo => photo.isFavorite));
    assert.deepEqual(new Set((await (await render(`${path}/selection?filter=favorite`)).json()).assetIds), new Set(ids.filter((_, i) => i % 3 === 0)));
    const tagged = (await (await render(`${path}?filter=${tagId}&limit=20`)).json()).album;
    assert.equal(tagged.photos.length, 20); assert.equal(tagged.pagination.total, 49);
    assert.ok(tagged.photos.every(photo => photo.tagIds.includes(tagId)));
    assert.equal((await (await render(`${path}/selection?filter=${tagId}`)).json()).total, 49);
    assert.equal((await (await render(`${path}?filter=other-album-tag`)).json()).album.pagination.total, 0);
    assert.equal((await render(`${path}?cursor=not-json`)).status, 400);
    assert.equal((await render(`${path}?limit=81`)).status, 400);
    assert.equal((await render(`${path}?limit=NaN`)).status, 400);
    DB.database.prepare("DELETE FROM album_media WHERE album_id=? AND media_asset_id=?").run(album.id, ids[0]);
    const stable = (await (await render(`${path}?${new URLSearchParams({ limit: "40", cursor: first.pagination.nextCursor })}`)).json()).album;
    assert.equal(stable.photos[0].assetId, ids[40], "deletion before the cursor must not skip a photo");
    await loginAs("kiki");
    assert.equal((await render(`${path}/selection`)).status, 403);
    assert.equal((await render(`${path}?limit=40`)).status, 403);
    await loginAs("nini");
    const html = await (await render(`/albums/${album.id}`)).text();
    assert.equal((html.match(/class="album-photo-tile/g) || []).length, 24);
    assert.doesNotMatch(html, /album-page-regression-200\.jpg/);
  } finally {
    await loginAs("nini");
    DB.database.prepare("DELETE FROM album_media_tags WHERE album_id=?").run(album.id);
    DB.database.prepare("DELETE FROM albums WHERE id=?").run(album.id);
    DB.database.prepare("DELETE FROM media_assets WHERE id LIKE 'album-page-regression-%'").run();
    await render(`/api/trips/${trip.slug}`, { method: "DELETE" });
  }
});


test("manual points retain distinct coordinates for equal names and reject invalid retries", async () => {
  const trip = await createTrip({ title: "Manual coordinate identity", status: "planning", cities: ["上海"], startDate: "2028-11-01", endDate: "2028-11-01", memberIds: ["member-nini"] });
  const cityId = DB.database.prepare("SELECT city_id FROM trip_cities WHERE trip_id=?").get(trip.id).city_id;
  const input = { name: `同名集合点-${trip.id}`, address: "入口", cityId, longitude: 121.4737, latitude: 31.2304 };
  const endpoint = `/api/trips/${trip.slug}/plan/places`;
  const first = await render(endpoint, { method: "POST", body: input }); assert.equal(first.status, 201);
  const original = (await first.json()).place;
  const retry = await render(endpoint, { method: "POST", body: input }); assert.equal((await retry.json()).place.id, original.id);
  const moved = await render(endpoint, { method: "POST", body: { ...input, longitude: 121.49 } });
  const other = (await moved.json()).place; assert.notEqual(other.id, original.id); assert.equal(other.longitude, 121.49);
  const before = DB.database.prepare("SELECT * FROM places WHERE name=? ORDER BY id").all(input.name);
  const invalid = await render(endpoint, { method: "POST", body: { ...input, latitude: 120 } }); assert.equal(invalid.status, 400);
  assert.deepEqual(DB.database.prepare("SELECT * FROM places WHERE name=? ORDER BY id").all(input.name), before);
});


test("guestbook audience protects notes, reactions, replies and direct images after revocation", async () => {
  const saved = sessionCookie, asset = `guestbook-private-${crypto.randomUUID()}`;
  let id;
  const now = new Date().toISOString();
  DB.database.prepare("INSERT INTO media_assets(id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at) VALUES (?,'member-nini','guestbook',?,'private.jpg','image/jpeg',100,'ready',?,?)").run(asset, `guestbook/${asset}.jpg`, now, now);
  try {
    await loginAs("nini");
    assert.equal((await render("/api/guestbook", { method: "POST", body: { body: "invalid audience", visibility: "selected", memberIds: ["missing"] } })).status, 400);
    assert.equal((await render("/api/guestbook", { method: "POST", headers: { origin: "https://evil.example" }, body: { body: "cross origin" } })).status, 403);
    const created = await render("/api/guestbook", { method: "POST", body: { body: "指定成员私密留言", mediaAssetIds: [asset], visibility: "selected", memberIds: [] } });
    assert.equal(created.status, 201);
    const message = (await created.json()).message; id = message.id;
    assert.deepEqual(message.memberIds, ["member-nini"]);
    const root = `/api/guestbook/${id}`, image = `/api/media/${asset}`;
    const list = async () => (await (await render("/api/guestbook")).json()).messages;
    await loginAs("kiki");
    assert.ok(!(await list()).some(m => m.id === id));
    assert.doesNotMatch(await (await render("/messages")).text(), /指定成员私密留言/);
    for (const [path, method, body] of [[`${root}/like`, "PUT", { liked: true }], [`${root}/replies`, "POST", { body: "hidden reply" }]]) assert.equal((await render(path, { method, body })).status, 404);
    assert.equal((await render(image)).status, 404);
    assert.equal(DB.database.prepare("SELECT COUNT(*) n FROM guestbook_likes WHERE message_id=?").get(id).n, 0);
    await loginAs("nini");
    DB.failBatchAt = 1;
    assert.equal((await render(root, { method: "PATCH", body: { body: "must roll back", visibility: "selected", memberIds: ["member-zhu-jingqi"] } })).status, 500);
    assert.equal(DB.database.prepare("SELECT body FROM guestbook_messages WHERE id=?").get(id).body, "指定成员私密留言");
    const grant = await render(root, { method: "PATCH", body: { body: message.body, visibility: "selected", memberIds: ["member-zhu-jingqi"] } });
    assert.equal(grant.status, 200);
    assert.ok((await grant.json()).message.memberIds.includes("member-nini"));
    await loginAs("kiki");
    assert.ok((await list()).some(m => m.id === id));
    for (let i = 0; i < 2; i++) assert.equal((await render(`${root}/like`, { method: "PUT", body: { liked: true } })).status, 200);
    let visible = (await list()).find(m => m.id === id);
    assert.equal(visible.likes.length, 1); assert.equal(visible.likes[0].id, "member-zhu-jingqi");
    assert.equal((await render(`${root}/like`, { method: "PUT", body: { liked: "yes" } })).status, 400);
    assert.equal((await render(`${root}/replies`, { method: "POST", body: { body: "   " } })).status, 400);
    assert.equal((await render(`${root}/replies`, { method: "POST", body: { body: "x".repeat(1001) } })).status, 400);
    const reply = await render(`${root}/replies`, { method: "POST", body: { body: "一起出发！" } });
    assert.equal(reply.status, 201);
    visible = (await reply.json()).message;
    const replyId = visible.replies[0].id;
    const allowedImage = await render(image); assert.equal(allowedImage.status, 503); assert.match(allowedImage.headers.get("cache-control"), /no-store/);
    await loginAs("nini");
    assert.equal((await render(`${root}/replies/${replyId}`, { method: "DELETE" })).status, 403);
    assert.equal((await render(root, { method: "PATCH", body: { body: message.body, visibility: "selected", memberIds: [] } })).status, 200);
    await loginAs("kiki");
    assert.ok(!(await list()).some(m => m.id === id));
    assert.equal((await render(image)).status, 404);
    assert.equal((await render(`${root}/replies/${replyId}`, { method: "DELETE" })).status, 404);
    for (const variant of ["thumb", "card", "display", "original"]) {
      const denied = await render(image + "?variant=" + variant);
      assert.equal(denied.status, 404);
      assert.match(denied.headers.get("cache-control"), /no-store/);
    }
    assert.equal((await render(`${root}/replies`, { method: "POST", body: { body: "撤权后不可回复" } })).status, 404);
    assert.equal((await render(`${root}/like`, { method: "PUT", body: { liked: true } })).status, 404);
    await loginAs("nini");
    await render(root, { method: "PATCH", body: { body: message.body, visibility: "all", memberIds: [] } });
    await loginAs("kiki");
    const unliked = await render(`${root}/like`, { method: "PUT", body: { liked: false } });
    assert.equal((await unliked.json()).message.likes.length, 0);
    const removed = await render(`${root}/replies/${replyId}`, { method: "DELETE" });
    assert.equal((await removed.json()).message.replies.length, 0);
    await loginAs("nini"); await render(root, { method: "DELETE" });
    assert.equal((await render(image)).status, 404);
    assert.equal((await render(`${root}/like`, { method: "PUT", body: { liked: true } })).status, 404);
    sessionCookie = "";
    assert.equal((await render("/api/guestbook")).status, 401);
    assert.equal((await render(`${root}/replies`, { method: "POST", body: { body: "anonymous" } })).status, 401);
  } finally {
    if (id) DB.database.prepare("DELETE FROM guestbook_messages WHERE id=?").run(id);
    DB.database.prepare("DELETE FROM media_assets WHERE id=?").run(asset);
    sessionCookie = saved;
  }
});


test("vendored scene UUIDs require secure entropy and retain the UUID format", async () => {
  const { MathUtils } = await import("../public/assets/travel-desk/vendor/three.module.js");
  const uuid = MathUtils.generateUUID();
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(uuid, MathUtils.generateUUID());
  const native = crypto.getRandomValues;
  try {
    crypto.getRandomValues = () => { throw new Error("entropy unavailable"); };
    assert.throws(() => MathUtils.generateUUID(), /entropy unavailable/);
  } finally { crypto.getRandomValues = native; }
});


test("map regions use the trip cities without assigning other destinations to Hangzhou", () => {
  const cities = [{ id: "xining", name: "西宁市" }, { id: "chengdu", name: "成都" }];
  assert.equal(normalizeMapArea(undefined, cities), "all");
  assert.equal(normalizeMapArea("shanghai", cities), "all");
  assert.equal(normalizeMapArea("unknown", cities), "all");
  assert.equal(normalizeMapArea("chengdu", cities), "chengdu");
  assert.equal(mapAreaCity("all", cities), undefined);
  assert.deepEqual(mapAreaOptions(cities, [], "all").map(option => option.label), ["全部", "西宁市", "成都"]);
  assert.equal(matchesMapArea({ cityId: "xining", name: "西宁站" }, "chengdu", cities), false);
  assert.equal(matchesMapArea({ cityId: "xining" }, "xining", cities), true);
  const legacyCities = [{ id: "city-hz", name: "杭州市" }, { id: "city-sh", name: "上海" }];
  assert.equal(normalizeMapArea("shanghai", legacyCities), "city-sh");
  assert.equal(normalizeMapArea("hangzhou", legacyCities), "city-hz");
  assert.equal(normalizeMapArea("tonglu", legacyCities), "tonglu");
  assert.equal(mapAreaCity("tonglu", legacyCities).id, "city-hz");
  assert.equal(matchesMapArea({ cityId: "city-hz", district: "桐庐县" }, "tonglu", legacyCities), true);
  assert.equal(matchesMapArea({ cityId: "xining", name: "桐庐" }, "tonglu", legacyCities), false);
});

test("same-location routes require shared identity or identical coordinates, not matching names", () => {
  assert.equal(sameRoutePlace({ id: "a" }, { id: "a" }), true);
  assert.equal(sameRoutePlace({ id: "a", providerPlaceId: "poi" }, { id: "b", providerPlaceId: "poi" }), true);
  assert.equal(sameRoutePlace({ id: "a", latitude: 36.6, longitude: 101.8 }, { id: "b", latitude: 36.6, longitude: 101.8 }), true);
  assert.equal(sameRoutePlace({ id: "a", latitude: 36.6, longitude: 101.8 }, { id: "b", latitude: 36.6001, longitude: 101.8 }), false);
  assert.equal(sameRoutePlace({ id: "a" }, { id: "b" }), false);
  assert.equal(sameRoutePlace({ id: "a", latitude: NaN, longitude: 101.8 }, { id: "b", latitude: NaN, longitude: 101.8 }), false);
});


test("photo completion retry reuses uploaded bytes even after the signed URL expires", async () => {
  const originalFetch = globalThis.fetch;
  const attempt = {};
  let authorizations = 0, puts = 0, completions = 0;
  globalThis.fetch = async (url, init) => {
    if (url === "/api/media/uploads") {
      authorizations++;
      return Response.json({ assetId: "retry-photo", uploadUrl: "/signed-put", expiresInSeconds: 600 });
    }
    if (url === "/signed-put") { puts++; assert.equal(init.method, "PUT"); return new Response(null, { status: 200 }); }
    assert.equal(url, "/api/media/uploads/retry-photo/complete");
    completions++;
    if (completions === 1) throw new TypeError("Lost completion response");
    return Response.json({ asset: { id: "retry-photo" } });
  };
  try {
    const file = new File(["photo"], "photo.heic", { type: "image/heic" });
    await assert.rejects(uploadMediaFile(file, "album", attempt), /Lost completion response/);
    attempt.authorization.expiresAt = 0;
    assert.equal(await uploadMediaFile(file, "album", attempt), "retry-photo");
    assert.deepEqual({ authorizations, puts, completions }, { authorizations: 1, puts: 1, completions: 2 });
  } finally { globalThis.fetch = originalFetch; }
});

test("photo PUT retry keeps its object and refreshes an expired unused authorization", async () => {
  const originalFetch = globalThis.fetch;
  const attempt = {};
  let authorizations = 0, puts = 0;
  globalThis.fetch = async (url, init) => {
    if (url === "/api/media/uploads") return Response.json({ assetId: `retry-${++authorizations}`, uploadUrl: `/put-${authorizations}`, expiresInSeconds: 600 });
    if (init.method === "PUT") { puts++; return new Response(null, { status: puts < 3 ? 503 : 200 }); }
    return Response.json({ asset: { id: "retry-2" } });
  };
  try {
    const file = new File(["photo"], "photo.heic", { type: "image/heic" });
    await assert.rejects(uploadMediaFile(file, "album", attempt));
    await assert.rejects(uploadMediaFile(file, "album", attempt));
    assert.equal(authorizations, 1);
    attempt.authorization.expiresAt = 0;
    assert.equal(await uploadMediaFile(file, "album", attempt), "retry-2");
    assert.deepEqual({ authorizations, puts }, { authorizations: 2, puts: 3 });
  } finally { globalThis.fetch = originalFetch; }
});


test("persisted photo retries can renew a pending upload removed by server cleanup", async () => {
  const originalFetch = globalThis.fetch;
  const attempt = { authorization: { assetId: "expired", uploadUrl: "/old", expiresAt: 0 }, uploaded: true };
  let puts = 0;
  globalThis.fetch = async (url, init) => {
    if (url === "/api/media/uploads/expired/complete") return Response.json({ error: "expired" }, { status: 404 });
    if (url === "/api/media/uploads") return Response.json({ assetId: "renewed", uploadUrl: "/new", expiresInSeconds: 600 });
    if (init.method === "PUT") { puts++; return new Response(null, { status: 200 }); }
    return Response.json({ asset: { id: "renewed" } });
  };
  try {
    const file = new File(["photo"], "photo.heic", { type: "image/heic" });
    await assert.rejects(uploadMediaFile(file, "album", attempt));
    assert.equal(attempt.authorization, undefined);
    assert.equal(await uploadMediaFile(file, "album", attempt), "renewed");
    assert.equal(puts, 1);
  } finally { globalThis.fetch = originalFetch; }
});


test("direct photo transport failures fall back to the same authorized asset without a new upload", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const failure of ["http", "network"]) {
      let authorizations = 0, fallbacks = 0;
      globalThis.fetch = async (url, init) => {
        if (url === "/api/media/uploads") { authorizations++; return Response.json({ assetId: "fallback-photo", uploadUrl: "https://synthetic-r2.example/photo", expiresInSeconds: 600 }); }
        if (url === "https://synthetic-r2.example/photo") {
          if (failure === "network") throw new TypeError("Network failure");
          return new Response(null, { status: 403 });
        }
        if (url === "/api/media/uploads/fallback-photo/content") {
          fallbacks++;
          assert.equal(init.method, "PUT");
          assert.equal(init.headers["content-type"], "image/heic");
          assert.equal(await init.body.text(), "synthetic-photo");
          return new Response(null, { status: 200 });
        }
        assert.equal(url, "/api/media/uploads/fallback-photo/complete");
        return Response.json({ asset: { id: "fallback-photo" } });
      };
      assert.equal(await uploadMediaFile(new File(["synthetic-photo"], "photo.heic", { type: "image/heic" }), "album"), "fallback-photo");
      assert.deepEqual({ authorizations, fallbacks }, { authorizations: 1, fallbacks: 1 });
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("direct upload timeout does not start a second long transfer", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async url => {
    requests++;
    if (url === "/api/media/uploads") return Response.json({ assetId: "timeout-photo", uploadUrl: "https://synthetic-r2.example/photo" });
    throw new DOMException("Synthetic timeout", "TimeoutError");
  };
  try {
    await assert.rejects(uploadMediaFile(new File(["photo"], "photo.heic", { type: "image/heic" }), "album"), { name: "TimeoutError" });
    assert.equal(requests, 2);
  } finally { globalThis.fetch = originalFetch; }
});


test("photo dimension decoding times out without blocking upload completion", async t => {
  const originalImage = globalThis.Image;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.Image = class {};
  try {
    const result = readImageDimensions(new File(["synthetic"], "photo.jpg", { type: "image/jpeg" }));
    t.mock.timers.tick(5001);
    assert.deepEqual(await result, {});
  } finally { globalThis.Image = originalImage; t.mock.timers.reset(); }
});

test("unresponsive mobile photo metadata falls back to upload time", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const file = { type: "image/jpeg", name: "mobile.jpg", arrayBuffer: () => new Promise(() => {}) };
    const result = readPhotoCapturedAt(file);
    t.mock.timers.tick(3001);
    assert.equal(await result, null);
  } finally { t.mock.timers.reset(); }
});

test("mobile photo with missing MIME type uses its supported extension", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url === "/api/media/uploads") {
      assert.equal(JSON.parse(init.body).contentType, "image/jpeg");
      return Response.json({ assetId: "mobile-jpeg", uploadUrl: "/synthetic-put" });
    }
    return Response.json({ asset: { id: "mobile-jpeg" } });
  };
  try {
    for (const type of ["", "application/octet-stream", "image/jpg", "image/pjpeg"]) {
      assert.equal(await uploadMediaFile(new File(["photo"], "mobile.jpg", { type }), "album"), "mobile-jpeg");
    }
  }
  finally { globalThis.fetch = originalFetch; }
});

test("upload validation does not consume quota and permits 10MB photos after the old 30-request ceiling", async () => {
  const body = { purpose: "album", filename: "photo.jpg", contentType: "image/jpeg", byteSize: 10 * 1024 * 1024 };
  for (const invalid of [null, { ...body, byteSize: body.byteSize + 1 }, { ...body, contentType: "image/svg+xml" }]) {
    assert.equal((await render("/api/media/uploads", { method: "POST", body: invalid })).status, 400);
  }
  assert.equal(DB.database.prepare("SELECT count(*) n FROM rate_limits").get().n, 0);
  // No R2 in this harness: reaching 503 means validation/quota accepted the file.
  for (let i = 0; i < 120; i++) {
    assert.equal((await render("/api/media/uploads", { method: "POST", body })).status, 503);
  }
  const blocked = await render("/api/media/uploads", { method: "POST", body });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) <= 600);
  DB.database.exec("UPDATE rate_limits SET window_started_at=0");
  assert.equal((await render("/api/media/uploads", { method: "POST", body })).status, 503);
});

test("worker rejects cross-site writes before media dispatch or authentication", async () => {
  for (const headers of [{ origin: "https://untrusted.invalid" }, { "sec-fetch-site": "cross-site" }]) {
    const response = await render("/api/media/uploads/missing/content", { method: "PUT", body: {}, headers });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "INVALID_ORIGIN");
  }
});

test("private R2 variants serve cached bytes and missing variants never encode inside the Worker", async () => {
  const { serveMedia } = await import("../services/media-read.server.ts");
  const id = "variant-cache-regression", key = `member_avatar/${id}.png`, now = new Date().toISOString();
  DB.database.prepare("INSERT INTO media_assets(id,uploader_member_id,purpose,object_key,original_filename,content_type,byte_size,status,created_at,updated_at) VALUES (?,'member-nini','member_avatar',?,'avatar.png','image/png',8,'ready',?,?)").run(id, key, now, now);
  const stored = new Map([[key, "original"]]);
  let transforms = 0;
  const env = { DB, MEDIA: {
    async get(name) { const bytes = stored.get(name); return bytes ? { body: new Response(bytes).body, writeHttpMetadata(headers) { headers.set("content-type", "image/png"); } } : null; },
    async put(name, stream) { stored.set(name, await new Response(stream).text()); },
  }, IMAGES: { input(stream) { return { transform() { return { async output() { transforms++; await new Response(stream).text(); return { response: () => new Response("resized", { headers: { "content-type": "image/webp" } }) }; } }; } }; } } };
  try {
    const request = new Request(`https://test.invalid/api/media/${id}?variant=thumb`);
    assert.equal(await (await serveMedia(request, id, "member-nini", env)).text(), "original");
    stored.set(`${key}.v1-thumb.webp`, "resized");
    assert.equal(await (await serveMedia(request, id, "member-nini", env)).text(), "resized");
    assert.equal(transforms, 0);
    stored.delete(`${key}.v1-thumb.webp`);
    env.IMAGES.input = stream => ({ transform: () => ({ async output() { await new Response(stream).text(); throw new Error("transform unavailable"); } }) });
    const fallback = await serveMedia(request, id, "member-nini", env);
    assert.equal(fallback.status, 200);
    assert.equal(await fallback.text(), "original");
  } finally { DB.database.prepare("DELETE FROM media_assets WHERE id=?").run(id); }
});

test("rate limited upload pauses the batch and persists cooldown without losing files", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0, saved;
  globalThis.fetch = async () => { requests++; return Response.json({ error: "limited" }, { status: 429, headers: { "retry-after": "90" } }); };
  const actions = { upload: (file, attempt, checkpoint) => uploadMediaFile(file, "album", attempt, checkpoint), capturedAt: async () => null, attach: async () => assert.fail("must not attach"), changed: async items => { saved = items; } };
  try {
    const queue = await runAlbumUploadQueue([1, 2].map(n => ({ file: new File(["photo"], `${n}.jpg`), status: "waiting" })), actions);
    assert.equal(requests, 1);
    assert.equal(saved.length, 2);
    assert.ok(queue.every(item => item.status === "error" && item.attempt.retryAt > Date.now()));
    await runAlbumUploadQueue(queue, actions);
    assert.equal(requests, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("empty and oversized mobile files fail before consuming an upload authorization", async () => {
  const fetch = globalThis.fetch; let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("unexpected network"); };
  try {
    await assert.rejects(uploadMediaFile(new File([], "empty.jpg"), "album"), error => error.code === "FILE_EMPTY" && /重新/.test(error.message));
    await assert.rejects(uploadMediaFile(new File([new Uint8Array(10 * 1024 * 1024 + 1)], "large.jpg"), "album"), error => error.code === "FILE_TOO_LARGE" && /超出 1 字节/.test(error.message));
    assert.equal(requests, 0);
  } finally { globalThis.fetch = fetch; }
});

test("mobile provider slice failures do not prevent streaming the original photo", async () => {
  const originalFetch = globalThis.fetch;
  const photo = new File(["photo"], "provider.heic", { type: "image/heic" });
  photo.slice = () => { throw new DOMException("Provider cannot slice", "NotReadableError"); };
  let puts = 0;
  globalThis.fetch = async (url, init) => {
    if (url === "/api/media/uploads") return Response.json({ assetId: "provider", uploadUrl: "/provider-put" });
    if (init.method === "PUT") { assert.equal(init.body, photo); assert.equal(await init.body.text(), "photo"); puts++; return new Response(null); }
    return Response.json({ asset: { id: "provider" } });
  };
  try { assert.equal(await uploadMediaFile(photo, "album"), "provider"); assert.equal(puts, 1); }
  finally { globalThis.fetch = originalFetch; }
});

test("an actual photo transfer read failure offers reselection and retains authorization", async () => {
  const originalFetch = globalThis.fetch, attempt = {};
  globalThis.fetch = async (url) => {
    if (url === "/api/media/uploads") return Response.json({ assetId: "unreadable", uploadUrl: "/provider-put" });
    throw new DOMException("Provider file no longer available", "NotReadableError");
  };
  try {
    await assert.rejects(uploadMediaFile(new File(["photo"], "provider.heic", { type: "image/heic" }), "album", attempt), error => error.code === "FILE_UNREADABLE" && /传输时/.test(error.message));
    assert.equal(attempt.authorization.assetId, "unreadable"); assert.equal(attempt.uploaded, false);
  } finally { globalThis.fetch = originalFetch; }
});

test("pausing an upload retains unfinished files and never reruns completed attachments", async () => {
  const controller = new AbortController(); let started;
  const active = new Promise(resolve => { started = resolve; });
  let uploads = 0, attached = 0;
  const actions = { signal: controller.signal, capturedAt: async () => null, changed: async () => {}, attach: async () => { attached++; }, upload: async () => {
    uploads++;
    if (uploads === 1) return "first";
    started();
    return new Promise((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
  } };
  const work = runAlbumUploadQueue([1, 2, 3].map(n => ({ file: new File(["photo"], `${n}.jpg`), status: "waiting" })), actions);
  await active; controller.abort();
  const paused = await work;
  assert.deepEqual(paused.map(item => item.status), ["done", "error", "error"]);
  assert.equal(uploads, 2); assert.equal(attached, 1);
  const retried = await runAlbumUploadQueue(paused, { ...actions, signal: undefined, upload: async file => file.name });
  assert.ok(retried.every(item => item.status === "done")); assert.equal(attached, 3);
});

test("a transport timeout pauses the remaining batch instead of timing out every file", async () => {
  let uploads = 0;
  const items = [1, 2, 3].map(n => ({ file: new File(["photo"], `${n}.jpg`), status: "waiting" }));
  const result = await runAlbumUploadQueue(items, { capturedAt: async () => null, changed: () => {}, attach: async () => assert.fail("not uploaded"), upload: async () => { uploads++; throw new DOMException("expired", "TimeoutError"); } });
  assert.equal(uploads, 1); assert.ok(result.every(item => item.status === "error"));
  assert.match(result[0].error, /超时/); assert.match(result[1].error, /暂停/);
});

test("a stale persisted transfer checkpoint can confirm an already completed owned asset", async () => {
  const fetch = globalThis.fetch; let authorizations = 0;
  globalThis.fetch = async (url, init) => {
    if (url === "/api/media/uploads") { authorizations++; return Response.json({ assetId: "already-ready", uploadUrl: "/api/media/uploads/already-ready/content" }); }
    if (init.method === "PUT") return Response.json({ error: "这张图片已经上传完成。" }, { status: 409 });
    return Response.json({ asset: { id: "already-ready" } });
  };
  try { assert.equal(await uploadMediaFile(new File(["photo"], "photo.heic", { type: "image/heic" }), "album"), "already-ready"); assert.equal(authorizations, 1); }
  finally { globalThis.fetch = fetch; }
});
