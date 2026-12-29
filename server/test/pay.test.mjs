// A pretend Razorpay checks the whole purchase. Needs PAY_BASE, PAY_PORT and DATABASE_URL (see run.sh).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { test, before, after } from "node:test";
import pg from "pg";

const { PAY_BASE, PAY_PORT, BASE, DATABASE_URL } = process.env;
const db = new pg.Client({ connectionString: DATABASE_URL });
const bank = {}, orders = [];
let down = false;
const razorpay = createServer(async (req, res) => {
  let raw = ""; for await (const part of req) raw += part;
  const answer = (status, data) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data)); };
  if (down) return answer(500, {});
  if (req.headers.authorization !== "Basic " + Buffer.from("rzp_test_abc:key-secret").toString("base64")) return answer(401, {});
  if (req.url === "/v1/orders") { const o = { id: `order_${orders.length + 1}`, ...JSON.parse(raw) }; orders.push(o); return answer(200, o); }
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
  await db.connect(); await new Promise((ok) => razorpay.listen(PAY_PORT, ok));
  course = (await db.query("insert into courses (kind, title, price_paise, published) values ('course','Pay',49900,true) returning id")).rows[0].id;
  batch = (await db.query("insert into batches (course_id, name, enrol_closes_at, status) values ($1,'P1', now() + interval '9 days', 'open') returning id", [course])).rows[0].id;
});
after(async () => { await db.end(); razorpay.close(); });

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
