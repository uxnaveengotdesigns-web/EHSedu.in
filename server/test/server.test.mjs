// Talks to the running server like a browser would. Needs BASE and DATABASE_URL (see run.sh).
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import pg from "pg";

const { BASE, DATABASE_URL } = process.env;
const db = new pg.Client({ connectionString: DATABASE_URL });
before(() => db.connect());
after(() => db.end());

const post = (path, body, cookie, headers = {}) =>
  fetch(BASE + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(cookie && { cookie }), ...headers } });
async function login(email) {
  const { code } = await (await post("/api/login/start", { email })).json();
  const done = await post("/api/login/finish", { email, code });
  assert.equal(done.status, 200);
  const cookie = done.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
  return cookie.split(";")[0];
}
const act = async (name, body, cookie) => { const r = await post(`/api/do/${name}`, body, cookie); return [r.status, await r.json()]; };

let owner, coordinator, learner, batch, course;
test("three people log in with an email code", async () => {
  await db.query("insert into profiles (email, role) values ('owner@s.test','owner'), ('coord@s.test','coordinator')");
  [owner, coordinator, learner] = [await login("owner@s.test"), await login("Coord@s.test"), await login("new@s.test")];
  const me = await (await fetch(BASE + "/api/me", { headers: { cookie: learner } })).json();
  assert.equal(me.profile.role, "learner");
  assert.equal(me.profile.email, "new@s.test");
});
test("a wrong code, no login and a made-up cookie are refused", async () => {
  await post("/api/login/start", { email: "x@s.test" });
  assert.equal((await post("/api/login/finish", { email: "x@s.test", code: "abc" })).status, 401);
  assert.equal((await fetch(BASE + "/api/me")).status, 401);
  assert.equal((await fetch(BASE + "/api/me", { headers: { cookie: "__Host-ehs=made-up" } })).status, 401);
});
test("only the owner sets prices, only staff open batches", async () => {
  course = (await db.query("insert into courses (kind, title, published) values ('course','EHS',true) returning id")).rows[0].id;
  batch = (await db.query("insert into batches (course_id, name, enrol_closes_at) values ($1,'S1', now() + interval '9 days') returning id", [course])).rows[0].id;
  await db.query("insert into sessions (batch_id, number, starts_at, ends_at) values ($1, 1, now() + interval '10 days', now() + interval '10 days 3 hours')", [batch]);
  assert.deepEqual(await act("set_course_price", { course, paise: 49900 }, coordinator), [403, { error: "not_allowed" }]);
  assert.equal((await act("set_course_price", { course, paise: 49900 }, owner))[0], 200);
  assert.equal((await act("open_batch", { batch }, learner))[0], 403);
  assert.deepEqual(await act("open_batch", { batch }, coordinator), [200, { result: 0 }]);
});
test("visitors see the batch with 50 seats and no private details", async () => {
  const b = (await (await fetch(BASE + "/api/batches")).json()).find((x) => x.batch_id === batch);
  assert.equal(b.seats_left, 50);
  assert.equal(b.price_paise, 49900);
  assert.ok(!("meeting_ref" in b));
});
test("the home page gets an open batch with its class times, and nothing private", async () => {
  // Other tests share this database, so this checks whichever batch is shown, and that an unpublished one never is.
  const secret = (await db.query("insert into courses (kind, title) values ('course','Not ready') returning id")).rows[0].id;
  const early = (await db.query("insert into batches (course_id, name, status, enrol_closes_at) values ($1,'Early','open', now() + interval '1 hour') returning id", [secret])).rows[0].id;
  await db.query("insert into sessions (batch_id, number, starts_at, ends_at, meeting_ref) values ($1, 1, now() + interval '30 hours', now() + interval '31 hours', 'https://zoom.us/j/1')", [early]);
  const reply = await (await fetch(BASE + "/api/home")).text(), home = JSON.parse(reply);
  assert.notEqual(home.batch.batch_id, early);
  assert.equal(home.batch.seat_limit, 50);
  assert.equal(home.classes.length, (await db.query("select 1 from sessions where batch_id = $1 and status = 'scheduled'", [home.batch.batch_id])).rowCount);
  assert.ok(home.course.id && home.course.id !== secret);
  assert.equal(home.booking, false);
  assert.ok(!/zoom|@/.test(reply));
});
test("the waiting list is closed while seats are free", async () => {
  const r = await post("/api/waitlist", { course, email: "w@s.test", name: "W", phone: "9876543210" });
  assert.deepEqual([r.status, await r.json()], [400, { error: "seats_available" }]);
});
test("server-only work cannot be asked for", async () => {
  for (const name of ["confirm_payment", "finish_login", "start_checkout", "constructor", "scheduled_jobs"])
    assert.equal((await act(name, {}, owner))[0], 404);
});
test("other websites and broken input are refused", async () => {
  assert.equal((await post("/api/logout", {}, owner, { origin: "https://evil.test" })).status, 403);
  assert.equal((await fetch(BASE + "/api/logout", { method: "POST", body: "{}", headers: { "content-type": "text/plain", cookie: owner } })).status, 415);
  assert.deepEqual(await act("open_batch", { batch: "'; drop table seats; --" }, owner), [400, { error: "check_your_input" }]);
});
test("logging out really ends the session", async () => {
  assert.equal((await post("/api/logout", {}, learner)).status, 200);
  assert.equal((await fetch(BASE + "/api/me", { headers: { cookie: learner } })).status, 401);
});
test("a sixth code in an hour is refused", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await post("/api/login/start", { email: "many@s.test" })).status, 200);
  assert.equal((await post("/api/login/start", { email: "many@s.test" })).status, 429);
});
test("staff see the admin data, learners do not", async () => {
  const get = (cookie) => fetch(BASE + "/api/admin", { headers: { cookie } });
  assert.equal((await fetch(BASE + "/api/admin")).status, 401);
  assert.equal((await get(await login("nosy@s.test"))).status, 403);
  const data = await (await get(coordinator)).json();
  assert.equal(data.me.role, "coordinator");
  const b = data.batches.find((x) => x.id === batch);
  assert.deepEqual([b.sold, b.seat_limit, data.sessions.filter((s) => s.batch_id === batch).length], [0, 50, 1]);
  assert.ok(Array.isArray(data.payments));
});
test("a batch is made with its classes, and a clash names the other class", async () => {
  const at = (d, h) => new Date(Date.now() + d * 864e5 + h * 36e5).toISOString();
  const sessions = [{ starts_at: at(30, 0), ends_at: at(30, 3) }, { starts_at: at(31, 0), ends_at: at(31, 3) }];
  const [status, made] = await act("create_batch", { course, name: "S2", language: "Tamil", sessions }, coordinator);
  assert.equal(status, 200);
  assert.deepEqual(await act("create_batch", { course, name: "S3", language: "", sessions: [{ starts_at: at(31, 1), ends_at: at(31, 2) }] }, coordinator), [409, { error: "time_clash", with: "S2, class 2" }]);
  const data = await (await fetch(BASE + "/api/admin", { headers: { cookie: owner } })).json();
  const mine = data.sessions.filter((s) => s.batch_id === made.result);
  assert.equal(mine.length, 2);
  assert.deepEqual(await act("move_session", { session: mine[0].id, starts_at: at(29, 0), ends_at: at(29, 3) }, coordinator), [200, { result: 0 }]);
  assert.deepEqual(await act("set_meeting", { session: mine[0].id, link: "https://zoom.us/j/5?pwd=a", later: false }, coordinator), [200, { result: 1 }]);
  assert.deepEqual(await act("set_meeting", { session: mine[0].id, link: "https://example.com/j/5", later: false }, coordinator), [400, { error: "bad_link" }]);
});
test("courses are added and edited by staff only", async () => {
  assert.equal((await post("/api/admin/course", { kind: "webinar", title: "W" }, coordinator)).status, 200);
  assert.equal((await post("/api/admin/course", { kind: "party", title: "W" }, coordinator)).status, 400);
  assert.equal((await post("/api/admin/course", { kind: "webinar", title: "W" }, await login("nosy2@s.test"))).status, 403);
});
test("screens are served with safety headers", async () => {
  const page = await fetch(BASE + "/admin/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
});
test("the health page names missing settings and never shows a value", async () => {
  const text = await (await fetch(BASE + "/api/health")).text();
  assert.deepEqual(JSON.parse(text), { ok: true, database: "ok", payments: "off", missing: ["MAIL_USER", "MAIL_PASSWORD", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"] });
});
