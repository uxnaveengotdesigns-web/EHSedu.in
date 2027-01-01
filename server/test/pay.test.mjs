// A pretend Razorpay checks the whole purchase. Needs PAY_BASE, PAY_PORT and DATABASE_URL (see run.sh).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { test, before, after } from "node:test";
import pg from "pg";
import { pretendMail } from "./pretend-mail.mjs";

const { PAY_BASE, PAY_PORT, PAY_MAIL_PORT, BASE, DATABASE_URL } = process.env;
const db = new pg.Client({ connectionString: DATABASE_URL });
const bank = {}, orders = [], refunds = [], keys = [];
const mail = pretendMail();
let down = false, refundRule = "processed";
const razorpay = createServer(async (req, res) => {
  let raw = ""; for await (const part of req) raw += part;
  const answer = (status, data) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data)); };
  if (down) return answer(500, {});
  if (req.headers.authorization !== "Basic " + Buffer.from("rzp_test_abc:key-secret").toString("base64")) return answer(401, {});
  if (req.url === "/v1/orders") { const o = { id: `order_${orders.length + 1}`, ...JSON.parse(raw) }; orders.push(o); return answer(200, o); }
  const [, forOrder] = req.url.match(/^\/v1\/orders\/(\w+)\/payments$/) ?? [];
  if (forOrder) return answer(200, { items: Object.values(bank).filter((p) => p.order_id === forOrder) });
  const [, oneRefund] = req.url.match(/^\/v1\/refunds\/(\w+)$/) ?? [];
  if (oneRefund) return answer(200, refunds.find((x) => x.id === oneRefund));
  const [, paidFor, all] = req.url.match(/^\/v1\/payments\/(\w+)\/refund(s)?$/) ?? [];
  if (all) return answer(200, { items: refunds.filter((x) => x.payment_id === paidFor) });
  if (paidFor) {
    const key = req.headers["x-refund-idempotency"]; keys.push(key);
    if (refundRule === "poor") return answer(400, { error: { description: "Your account does not have enough balance" } });
    const made = { id: `rfnd_${refunds.length + 1}`, payment_id: paidFor, status: refundRule === "lost" ? "processed" : refundRule, ...JSON.parse(raw) };
    refunds.push(made);
    return refundRule === "lost" ? answer(504, {}) : answer(200, made);
  }
  const [, id, capture] = req.url.match(/^\/v1\/payments\/(\w+)(\/capture)?$/) ?? [];
  if (!bank[id]) return answer(404, {});
  if (capture) bank[id].status = "captured";
  answer(200, bank[id]);
});
const sign = (secret, text) => createHmac("sha256", secret).update(text).digest("hex");
const post = async (path, body, headers = {}) => {
  const r = await fetch(PAY_BASE + path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  return [r.status, await r.json()];
};
const buy = (email, more = {}) => post("/api/checkout", { batch, email, name: "Asha", phone: "98765 43210", age_confirmed: true, ...more });
const pay = (id, order_id, status = "captured", amount = 49900) => { bank[id] = { id, order_id, amount, currency: "INR", status, method: "upi" }; };
const finish = (order, payment, signature = sign("key-secret", `${order}|${payment}`)) => post("/api/checkout/finish", { order, payment, signature });
const hook = (event, entity, secret = "hook-secret") => { const raw = JSON.stringify({ event, payload: { payment: { entity } } }); return post("/api/razorpay", raw, { "x-razorpay-signature": sign(secret, raw), "x-razorpay-event-id": `evt_${Math.random()}` }); };
const seats = async (email) => (await db.query("select count(*)::int n from seats s join profiles p on p.id = s.profile_id where p.email = $1 and s.status = 'active'", [email])).rows[0].n;

let batch, course;
before(async () => {
  await db.connect(); await new Promise((ok) => razorpay.listen(PAY_PORT, ok)); await new Promise((ok) => mail.server.listen(PAY_MAIL_PORT, ok));
  course = (await db.query("insert into courses (kind, title, price_paise, published) values ('course','Pay',49900,true) returning id")).rows[0].id;
  batch = (await db.query("insert into batches (course_id, name, enrol_closes_at, status) values ($1,'P1', now() + interval '9 days', 'open') returning id", [course])).rows[0].id;
});
after(async () => { await db.end(); razorpay.close(); mail.server.close(); });

test("a buyer pays and gets one seat, even when told twice", async () => {
  const [status, o] = await buy("a@p.test");
  assert.equal(status, 200);
  assert.deepEqual([o.amount, o.key, o.phone, orders.at(-1).amount, orders.at(-1).currency], [49900, "rzp_test_abc", "+919876543210", 49900, "INR"]);
  assert.ok(!JSON.stringify(o).includes("key-secret"));
  pay("pay_a", o.order);
  const both = await Promise.all([finish(o.order, "pay_a"), hook("payment.captured", bank.pay_a)]);
  assert.deepEqual(both, [[200, { result: "paid" }], [200, { result: "paid" }]]);
  assert.equal(await seats("a@p.test"), 1);
  assert.deepEqual(await buy("a@p.test"), [400, { error: "already_has_seat" }]);
});
test("a price typed by the buyer is ignored, and trying again keeps the same order", async () => {
  const [, one] = await buy("b@p.test", { amount: 100, price_paise: 100 });
  const [, two] = await buy("b@p.test");
  assert.deepEqual([one.amount, two.order], [49900, one.order]);
});
test("faked results give no seat", async () => {
  const [, o] = await buy("b@p.test");
  pay("pay_b", o.order);
  assert.deepEqual(await finish(o.order, "pay_b", "0".repeat(64)), [400, { error: "payment_not_genuine" }]);
  assert.deepEqual(await hook("payment.captured", bank.pay_b, "guess"), [400, { error: "payment_not_genuine" }]);
  assert.equal(await seats("b@p.test"), 0);
});
test("the buyer closes the page: Razorpay's own message still gives the seat", async () => {
  const [, o] = await buy("b@p.test");
  assert.deepEqual(await hook("payment.captured", bank.pay_b), [200, { result: "paid" }]);
  assert.equal(await seats("b@p.test"), 1);
});
test("money the bank only approved is collected first", async () => {
  const [, o] = await buy("c@p.test");
  pay("pay_c", o.order, "authorized");
  assert.deepEqual(await finish(o.order, "pay_c"), [200, { result: "paid" }]);
  assert.equal(bank.pay_c.status, "captured");
});
test("a failed try gives no seat, and the next try can succeed", async () => {
  const [, o] = await buy("d@p.test");
  pay("pay_d1", o.order, "failed");
  assert.deepEqual(await hook("payment.failed", bank.pay_d1), [200, { result: "failed" }]);
  assert.deepEqual(await finish(o.order, "pay_d1"), [200, { result: "waiting" }]);
  assert.equal(await seats("d@p.test"), 0);
  pay("pay_d2", o.order);
  assert.deepEqual(await finish(o.order, "pay_d2"), [200, { result: "paid" }]);
});
test("a wrong amount goes to staff instead of giving a seat", async () => {
  const [, o] = await buy("e@p.test");
  pay("pay_e", o.order, "captured", 100);
  assert.deepEqual(await finish(o.order, "pay_e"), [200, { result: "needs_review" }]);
  assert.equal(await seats("e@p.test"), 0);
});
test("a payment for one order cannot be used for another", async () => {
  const [, o] = await buy("f@p.test");
  assert.deepEqual(await hook("payment.captured", { id: "pay_a", order_id: o.order }), [200, { result: "waiting" }]);
  assert.equal(await seats("f@p.test"), 0);
});
test("payments that are not ours are left alone", async () => {
  pay("pay_z", "order_other", "authorized");
  assert.deepEqual(await hook("payment.authorized", bank.pay_z), [200, { result: "not_ours" }]);
  assert.equal(bank.pay_z.status, "authorized");
});
test("Razorpay being down is said plainly, and trying again works", async () => {
  down = true;
  assert.deepEqual(await buy("g@p.test"), [502, { error: "payment_not_started" }]);
  down = false;
  assert.equal((await buy("g@p.test"))[0], 200);
});
test("bad details and hidden courses are refused", async () => {
  assert.deepEqual(await buy("h@p.test", { phone: "12345" }), [400, { error: "check_phone" }]);
  assert.deepEqual(await buy("h@p.test", { age_confirmed: false }), [400, { error: "age_not_confirmed" }]);
  await db.query("update courses set published = false where id = $1", [course]);
  assert.deepEqual(await buy("h@p.test"), [400, { error: "batch_not_open" }]);
});
test("without Razorpay keys, checkout is off and no seat is held", async () => {
  const r = await fetch(BASE + "/api/checkout", { method: "POST", body: JSON.stringify({ batch, email: "i@p.test", name: "I", phone: "9876543210", age_confirmed: true }), headers: { "content-type": "application/json" } });
  assert.deepEqual([r.status, await r.json()], [503, { error: "payments_not_set_up" }]);
});
test("only the buying page may load Razorpay", async () => {
  const policy = async (path) => (await fetch(PAY_BASE + path)).headers.get("content-security-policy");
  assert.match(await policy("/join/"), /^default-src 'self'; script-src 'self' https:\/\/checkout\.razorpay\.com;[^,]*$/);
  assert.doesNotMatch(await policy("/admin/"), /razorpay/);
});

// ---- receipts, refunds, approvals and emails
const until = async (what, check) => { for (let i = 0; i < 60; i++) { const v = await check(); if (v) return v; await new Promise((ok) => setTimeout(ok, 150)); } assert.fail(`never happened: ${what}`); };
const mailed = (to, subject) => until(`email to ${to}: ${subject}`, () => mail.letters().find((l) => l.to === to && l.subject.includes(subject)));
const login = async (email) => { const [, { code }] = await post("/api/login/start", { email }); const r = await fetch(PAY_BASE + "/api/login/finish", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, code }) }); return { cookie: r.headers.get("set-cookie").split(";")[0] }; };
const act = (name, body, who) => post(`/api/do/${name}`, body, who);
const get = async (path, who) => { const r = await fetch(PAY_BASE + path, { headers: who }); return [r.status, r.headers.get("content-type").includes("json") ? await r.json() : await r.text()]; };
const refundOf = async (email) => (await db.query("select r.* from refunds r join payments p on p.id = r.payment_id join profiles f on f.id = p.profile_id where f.email = $1 order by r.created_at desc limit 1", [email])).rows[0];
const buyer = async (email) => { const [, o] = await buy(email); const id = `pay_${email.split("@")[0]}`; pay(id, o.order); assert.deepEqual(await finish(o.order, id), [200, { result: "paid" }]); const who = await login(email); const [, my] = await get("/api/my", who); return { who, seat: my.payments[0].seat_id, payment: my.payments[0].id }; };
const approve = async (email, amount = 49900) => act("decide_refund", { refund: (await refundOf(email)).id, approve: true, amount, reason: "Fine" }, boss);
let boss, helper;

test("staff log in for the money tests", async () => {
  await db.query("update courses set published = true where id = $1", [course]);
  await db.query("insert into sessions (batch_id, number, starts_at, ends_at) values ($1, 1, now() + interval '100 days', now() + interval '100 days 3 hours')", [batch]);
  await db.query("insert into profiles (email, role) values ('boss@p.test','owner'), ('helper@p.test','coordinator')");
  [boss, helper] = [await login("boss@p.test"), await login("helper@p.test")];
});
test("a buyer is emailed the receipt, and only they and staff can open it", async () => {
  const { who, payment } = await buyer("r1@p.test");
  const letter = await mailed("r1@p.test", "Your seat is booked: Pay, P1");
  assert.match(letter.text, new RegExp(`https://site.test/my/receipt/\\?id=${payment}`));
  assert.match(letter.text, /₹499[\s\S]*Class 1:/);
  const [status, receipt] = await get(`/api/receipt?id=${payment}`, who);
  assert.deepEqual([status, receipt.amount_paise, receipt.receipt.course, receipt.gateway_payment_id], [200, 49900, "Pay", "pay_r1"]);
  assert.equal((await get(`/api/receipt?id=${payment}`, boss))[0], 200);
  assert.equal((await get(`/api/receipt?id=${payment}`, await login("a@p.test")))[0], 404);
  assert.equal((await get(`/api/receipt?id=${payment}`))[0], 401);
  assert.equal((await get("/api/receipt?id=nonsense", who))[0], 400);
});
test("refund: the learner asks, only the owner approves, Razorpay sends it, everyone is told", async () => {
  const { who, seat, payment } = await buyer("r2@p.test");
  assert.equal((await act("request_refund", { seat, reason: "Travel" }, who))[0], 200);
  assert.match((await mailed("boss@p.test", "Refund request: Asha")).text, /Travel/);
  await mailed("r2@p.test", "We received your refund request");
  assert.equal((await act("decide_refund", { refund: (await refundOf("r2@p.test")).id, approve: true, amount: 49900, reason: "x" }, helper))[0], 403);
  assert.equal((await approve("r2@p.test"))[0], 200);
  await until("refund finished", async () => (await refundOf("r2@p.test")).status === "processed");
  assert.deepEqual([refunds.at(-1).amount, refunds.at(-1).payment_id], [49900, "pay_r2"]);
  await mailed("r2@p.test", "Refund approved: ₹499"); await mailed("r2@p.test", "Refund sent: ₹499");
  assert.equal(await seats("r2@p.test"), 0);
  assert.equal((await get(`/api/receipt?id=${payment}`, who))[1].refunds[0].amount_paise, 49900);
});
test("a learner can take the request back and keeps the seat", async () => {
  const { who, seat } = await buyer("r3@p.test");
  await act("request_refund", { seat, reason: "Hmm" }, who);
  assert.equal((await act("withdraw_refund", { refund: (await refundOf("r3@p.test")).id }, who))[0], 200);
  assert.deepEqual(await approve("r3@p.test"), [400, { error: "already_decided" }]);
  assert.equal(await seats("r3@p.test"), 1);
});
test("a slow refund finishes when Razorpay's message comes, once", async () => {
  const { who, seat } = await buyer("r4@p.test");
  await act("request_refund", { seat, reason: "Ill" }, who);
  refundRule = "pending"; await approve("r4@p.test", 20000);
  const mine = await until("sent to Razorpay", async () => { const r = await refundOf("r4@p.test"); return r.gateway_refund_id && r; });
  assert.deepEqual([mine.status, mine.amount_paise], ["approved", 20000]);
  assert.deepEqual(await act("mark_refund_paid", { refund: mine.id, reference: "X" }, boss), [400, { error: "cannot_mark_paid" }]);
  const news = JSON.stringify({ event: "refund.processed", payload: { refund: { entity: refunds.at(-1) } } });
  const tell = (secret) => post("/api/razorpay", news, { "x-razorpay-signature": sign(secret, news) });
  assert.equal((await tell("guess"))[0], 400);
  assert.deepEqual([await tell("hook-secret"), await tell("hook-secret")], [[200, { result: "noted" }], [200, { result: "ignored" }]]);
  assert.equal((await refundOf("r4@p.test")).status, "processed");
  refundRule = "processed";
});
test("Razorpay says no: the owner is told, and can retry or pay by hand", async () => {
  const { who, seat } = await buyer("r5@p.test");
  await act("request_refund", { seat, reason: "Ill" }, who);
  refundRule = "poor"; await approve("r5@p.test");
  const stuck = await until("refund stuck", async () => { const r = await refundOf("r5@p.test"); return r.by_hand_ok && r; });
  assert.match(stuck.problem, /enough balance/);
  await mailed("boss@p.test", "Refund not sent");
  refundRule = "processed";
  assert.equal((await act("retry_refund", { refund: stuck.id }, helper))[0], 403);
  assert.equal((await act("retry_refund", { refund: stuck.id }, boss))[0], 200);
  await until("retry works", async () => (await refundOf("r5@p.test")).status === "processed");
  assert.deepEqual(keys.slice(-2), [`${stuck.id}-1`, `${stuck.id}-2`]);
});
test("a lost answer never pays twice", async () => {
  const { who, seat } = await buyer("r6@p.test");
  await act("request_refund", { seat, reason: "Ill" }, who);
  refundRule = "lost"; await approve("r6@p.test");
  await until("answer lost", async () => (await refundOf("r6@p.test")).problem);
  assert.equal((await refundOf("r6@p.test")).by_hand_ok, false);
  refundRule = "processed";
  assert.equal((await fetch(PAY_BASE + "/cdn-cgi/handler/scheduled")).status, 200);
  await until("found again", async () => (await refundOf("r6@p.test")).status === "processed");
  assert.equal(refunds.filter((x) => x.payment_id === "pay_r6").length, 1);
});
test("the hourly check finds a payment nobody told us about", async () => {
  const [, o] = await buy("r7@p.test"); pay("pay_r7", o.order);
  await db.query("update payments set created_at = now() - interval '20 minutes' where gateway_order_id = $1", [o.order]);
  // Others are waiting too and each run looks at a few, so make this the only one.
  await db.query("update payments set created_at = now() - interval '1 day' where status in ('created', 'failed') and gateway_order_id <> $1", [o.order]);
  await fetch(PAY_BASE + "/cdn-cgi/handler/scheduled");
  await until("seat found", async () => (await seats("r7@p.test")) === 1);
});
test("direct payment: seat, receipt, and paying back by hand", async () => {
  const add = { batch, email: "R8@p.test", name: "Dev", phone: "9876543210", paise: 45000, method: "upi", reference: "UTR1", age_confirmed: true };
  assert.equal((await act("record_payment", add, helper))[0], 403);
  assert.deepEqual(await act("record_payment", { ...add, email: "two words@p.test" }, boss), [400, { error: "bad_email" }]);
  const [status, { result: payment }] = await act("record_payment", add, boss);
  assert.equal(status, 200);
  await mailed("r8@p.test", "Your seat is booked");
  const seat = (await db.query("select seat_id from payments where id = $1", [payment])).rows[0].seat_id;
  assert.equal((await act("ask_refund_for", { seat, reason: "Called us" }, helper))[0], 200);
  const before = refunds.length; await approve("r8@p.test", 45000);
  assert.match((await mailed("r8@p.test", "Refund approved")).text, /send it to you directly/);
  assert.equal((await act("mark_refund_paid", { refund: (await refundOf("r8@p.test")).id, reference: "UTR2" }, boss))[0], 200);
  assert.match((await mailed("r8@p.test", "Refund sent: ₹450")).text, /UTR2/);
  assert.equal(refunds.length, before);
});
test("the admin page and the accountant's file show the money; learners get neither", async () => {
  const [, data] = await get("/api/admin", helper);
  assert.ok(data.payments.some((p) => p.source === "direct" && p.refunded_paise === 45000));
  assert.ok(data.refunds.length >= 5 && data.pay_mode === "test" && data.seller.name === "EHS Expert Zone");
  await db.query("update payments set receipt = jsonb_set(receipt, '{name}', '\"=cmd()\"') where gateway_payment_id = 'pay_r1'");
  const [status, csv] = await get("/api/admin/payments.csv", boss);
  assert.equal(status, 200);
  assert.match(csv, /"'=cmd\(\)"/); assert.match(csv, /"Refund","\d+","Dev".*"450\.00","paid back"/);
  assert.equal((await get("/api/admin/payments.csv", helper))[0], 403);
  assert.equal((await post("/api/admin/seller", { name: "X" }, helper))[0], 403);
  assert.equal((await post("/api/admin/seller", { name: "EHS Expert Zone", address: "Chennai" }, boss))[0], 200);
});
test("one refused address does not stop the other emails", async () => {
  mail.rules.refuseTo = "r9@p.test";
  const ids = (await db.query("insert into profiles (email) values ('r9@p.test'), ('r10@p.test') returning id")).rows;
  for (const { id } of ids) await db.query("select private.queue($1, 'waitlist_joined', 'x')", [id]);
  await post("/api/admin/seller", { name: "EHS Expert Zone" }, boss);
  await mailed("r10@p.test", "waiting list");
  const state = async () => (await db.query("select m.status, m.attempts from messages m join profiles p on p.id = m.profile_id where p.email = 'r9@p.test'")).rows[0];
  await until("put back in the queue", async () => (await state()).status === "queued" && (await state()).attempts === 1);
});
test("a whole class: link, reminder, attendance, letters", async () => {
  const b2 = (await db.query("insert into batches (course_id, name, enrol_closes_at, status) values ($1, 'L1', now() + interval '1 day', 'open') returning id", [course])).rows[0].id;
  const cls = (await db.query("insert into sessions (batch_id, number, starts_at, ends_at) values ($1, 1, now() + interval '65 minutes', now() + interval '245 minutes') returning id", [b2])).rows[0].id;
  const add = async (n) => { assert.equal((await act("record_payment", { batch: b2, email: `l${n}@p.test`, name: `Learner ${n}`, phone: "9876543210", paise: 49900, method: "cash", reference: "", age_confirmed: true }, boss))[0], 200); return login(`l${n}@p.test`); };
  const [one, two, three] = [await add(1), await add(2), await add(3)];
  assert.deepEqual(await act("set_meeting", { session: cls, link: "https://us05web.zoom.us/j/77?pwd=q", later: true }, helper), [200, { result: 1 }]);
  await fetch(PAY_BASE + "/cdn-cgi/handler/scheduled");
  const reminder = await mailed("l1@p.test", "Your class starts at");
  assert.match(reminder.text, /set your name to: Learner 1 \d{4}/);
  assert.doesNotMatch(reminder.text, /zoom\.us/);
  const [, before] = await get("/api/my", one);
  assert.ok(!JSON.stringify(before).includes("zoom.us") && before.classes.find((c) => c.id === cls).has_link);
  assert.deepEqual(await act("join_class", { session: cls }, one), [400, { error: "too_early" }]);
  await db.query("update sessions set starts_at = now() + interval '10 minutes' where id = $1", [cls]);
  assert.deepEqual(await act("join_class", { session: cls }, one), [200, { result: "https://us05web.zoom.us/j/77?pwd=q" }]);
  assert.deepEqual(await act("join_class", { session: cls }, await login("a@p.test")), [400, { error: "class_not_found" }]);
  await db.query("update sessions set starts_at = now() - interval '300 minutes', ends_at = now() - interval '130 minutes' where id = $1", [cls]);
  await fetch(PAY_BASE + "/cdn-cgi/handler/scheduled");
  await mailed("boss@p.test", "Add attendance: Pay, L1, class 1");

  assert.equal((await get(`/api/admin/batch?id=${b2}`, one))[0], 403);
  const [, x] = await get(`/api/admin/batch?id=${b2}`, helper), seat = (n) => x.learners.find((l) => l.email === `l${n}@p.test`).seat;
  assert.deepEqual(await act("save_attendance", { session: cls, rows: [{ seat: seat(1), minutes: 170 }, { seat: seat(2), minutes: 60 }] }, helper), [200, { result: { present: 1, locked: 0 } }]);
  assert.equal((await act("prepare_letters_now", { batch: b2 }, helper))[1].result, 3);
  assert.deepEqual(await act("decide_letter", { seat: seat(1), send: true }, helper), [400, { error: "signatory_missing" }]);
  await post("/api/admin/seller", { name: "EHS Expert Zone", signatory: "K. Natrajan", signatory_title: "Mentor" }, boss);
  assert.equal((await act("set_letter_name", { seat: seat(1), name: "Learner One" }, one))[0], 200);
  assert.deepEqual(await act("send_full_letters", { batch: b2 }, helper), [200, { result: 1 }]);
  assert.match((await mailed("l1@p.test", "Your completion letter")).text, new RegExp(`my/letter/\\?id=${seat(1)}[\\s\\S]*Learner One`));
  await until("letter marked as sent", async () => (await db.query("select sent_at from letters where seat_id = $1", [seat(1)])).rows[0].sent_at);
  const [, letter] = await get(`/api/letter?id=${seat(1)}`, one);
  assert.deepEqual([letter.letter.name, letter.letter.attended, letter.letter.total, letter.letter.seller.signatory], ["Learner One", 1, 1, "K. Natrajan"]);
  assert.equal((await get(`/api/letter?id=${seat(1)}`, two))[0], 404);
  assert.equal((await act("decide_letter", { seat: seat(2), send: false, reason: "Left early" }, helper))[0], 200);
  assert.match((await mailed("l2@p.test", "About your completion letter")).text, /Reason: Left early/);
  assert.equal((await act("save_attendance", { session: cls, rows: [{ seat: seat(1), minutes: 170 }, { seat: seat(2), minutes: 165 }, { seat: seat(3), minutes: 0 }], reason: "Second device" }, helper))[0], 200);
  assert.equal((await act("decide_letter", { seat: seat(2), send: true, reason: "secret staff note" }, helper))[0], 200);
  assert.doesNotMatch((await mailed("l2@p.test", "Your completion letter")).text, /secret/);
  assert.ok(!JSON.stringify((await get("/api/my", two))[1]).includes("secret"));
  assert.ok((await get("/api/my", three))[1].classes.find((c) => c.id === cls).attended === false);
});
test("a large group is told in one go, and only staff can push it", async () => {
  const many = (await db.query("insert into profiles (email) select 'g' || n || '@p.test' from generate_series(1, 35) n returning id")).rows;
  for (const { id } of many) await db.query("select private.queue($1, 'waitlist_joined', 'group')", [id]);
  assert.equal((await post("/api/admin/emails", {}, await login("a@p.test"))).at(0), 403);
  await until("everyone told", async () => (await post("/api/admin/emails", {}, helper))[1].waiting === 0 && mail.letters().filter((l) => /^g\d+@/.test(l.to)).length === 35);
});
test("every message the database can queue has words", async () => {
  await fetch(PAY_BASE + "/cdn-cgi/handler/scheduled");
  await until("queue empty", async () => (await db.query("select count(*)::int n from messages m join profiles p on p.id = m.profile_id where p.email like '%@p.test' and p.email <> 'r9@p.test' and m.status in ('queued','sending') and m.send_after <= now()")).rows[0].n === 0);
  for (const l of mail.letters()) assert.doesNotMatch(l.subject + l.text, /undefined|null|NaN|Invalid/);
});
