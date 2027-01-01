// One whole batch, from opening day to the last letter, through the real server. Run: REHEARSAL=yes bash test/run.sh
// Razorpay and the mail server are pretend. Time is moved by shifting every date in the throwaway database.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import pg from "pg";
import { matchLearners, readReport } from "../public/admin/zoom.js";
import { pretendMail } from "./pretend-mail.mjs";

const { PAY_BASE, PAY_PORT, PAY_MAIL_PORT, DATABASE_URL } = process.env;
const db = new pg.Client({ connectionString: DATABASE_URL }), one = async (sql, v) => (await db.query(sql, v)).rows[0];
const mail = pretendMail(), bank = new Map(), sentBack = [];
let orders = 0, mailNow = 0, mailMost = 0;
mail.server.on("connection", (s) => { mailMost = Math.max(mailMost, ++mailNow); s.on("close", () => mailNow--); });
const razorpay = createServer(async (req, res) => {
  let raw = ""; for await (const part of req) raw += part;
  const answer = (data, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data)), path = req.url.replace("/v1/", "");
  if (path === "orders") return answer({ id: `order_${++orders}`, ...JSON.parse(raw) });
  let m;
  if ((m = path.match(/^orders\/(\w+)\/payments$/))) return answer({ items: [...bank.values()].filter((p) => p.order_id === m[1]) });
  if ((m = path.match(/^payments\/(\w+)\/refunds$/))) return answer({ items: sentBack.filter((r) => r.payment_id === m[1]) });
  if ((m = path.match(/^payments\/(\w+)\/refund$/))) { const r = { id: `rfnd_${sentBack.length + 1}`, payment_id: m[1], status: "processed", ...JSON.parse(raw) }; sentBack.push(r); return answer(r); }
  if ((m = path.match(/^payments\/(\w+)$/)) && bank.has(m[1])) return answer(bank.get(m[1]));
  answer({}, 404);
});
const sign = (secret, text) => createHmac("sha256", secret).update(text).digest("hex");
const post = async (path, body, who = {}) => { const r = await fetch(PAY_BASE + path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", ...who } }); return { status: r.status, ...(await r.json()) }; };
const get = async (path, who) => { const r = await fetch(PAY_BASE + path, { headers: who }); return r.headers.get("content-type").includes("json") ? r.json() : r.text(); };
const act = async (name, body, who) => { const r = await post(`/api/do/${name}`, body, who); assert.equal(r.status, 200, `${name}: ${JSON.stringify(r)}`); return r.result; };
const login = async (email) => { const { code } = await post("/api/login/start", { email }); const r = await fetch(PAY_BASE + "/api/login/finish", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, code }) }); assert.equal(r.status, 200, `login ${email}`); return { cookie: r.headers.get("set-cookie").split(";")[0] }; };
const until = async (what, check) => { for (let i = 0; i < 150; i++) { if (await check()) return; await new Promise((ok) => setTimeout(ok, 200)); } assert.fail(`never happened: ${what}`); };
const hour = () => fetch(PAY_BASE + "/cdn-cgi/handler/scheduled").then((r) => assert.equal(r.status, 200));
const quiet = () => until("all emails sent", async () => (await one("select count(*)::int n from messages where status in ('queued','sending') and send_after <= now()")).n === 0);
const count = (subject, to) => mail.letters().filter((l) => l.subject.includes(subject) && (!to || l.to === to)).length;
/** Everything in the database becomes this much older. Classes go earliest first, so that they never touch. */
async function pass(time) {
  for (const s of (await db.query("select id from sessions order by starts_at")).rows) await db.query("update sessions set starts_at = starts_at - $2::interval, ends_at = ends_at - $2::interval where id = $1", [s.id, time]);
  await db.query("update batches set enrol_closes_at = enrol_closes_at - $1::interval, public_from = public_from - $1::interval, opened_at = opened_at - $1::interval", [time]);
  await db.query("update payments set created_at = created_at - $1::interval", [time]);
  await db.query("update letters set created_at = created_at - $1::interval", [time]);
  await db.query("update messages set send_after = send_after - $1::interval where status = 'queued'", [time]);
  await db.query("update refunds set created_at = created_at - $1::interval, decided_at = decided_at - $1::interval", [time]);

  await db.query("do $$ declare r record; begin for r in select table_name t, column_name c from information_schema.columns where table_schema = 'public' and column_name = 'expires_at' loop execute format('update public.%I set %I = %I - interval ' || quote_literal('" + time + "'), r.t, r.c, r.c); end loop; end $$");
}
let steps = 0; const done = (text) => console.log(`${String(++steps).padStart(2)}. ${text}`);

await db.connect(); await new Promise((ok) => razorpay.listen(PAY_PORT, ok)); await new Promise((ok) => mail.server.listen(PAY_MAIL_PORT, ok));
try {
  // ---- the owner sets up
  await db.query("insert into profiles (email, role) values ('owner@r.test','owner'), ('helper@r.test','coordinator')");
  const owner = await login("owner@r.test"), helper = await login("helper@r.test");
  assert.equal((await post("/api/admin/seller", { name: "EHS Expert Zone", signatory: "K. Natrajan", signatory_title: "Mentor" }, owner)).status, 200);
  const made = await post("/api/admin/course", { kind: "course", title: "Zero to EHS", published: true }, owner); assert.equal(made.status, 200);
  const course = (await one("select id from courses")).id; await db.query("update courses set published = true");
  await act("set_course_price", { course, paise: 49900 }, owner);
  const at = (d, h) => new Date(Math.ceil(Date.now() / 36e5) * 36e5 + d * 864e5 + h * 36e5).toISOString(), classes = (...days) => days.map((d) => ({ starts_at: at(d, 0), ends_at: at(d, 3) }));
  const b1 = await act("create_batch", { course, name: "R1", language: "English", sessions: classes(5, 7, 11) }, helper); await act("open_batch", { batch: b1 }, helper);
  done("Course added, batch R1 opened with 3 classes and 50 seats");

  // ---- 60 people press Pay in the same second
  const person = (n) => ({ email: `p${n}@r.test`, name: `Person ${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n % 26))}`, phone: `98765${String(43000 + n)}` });
  const checkout = (n, batch) => post("/api/checkout", { batch, ...person(n), age_confirmed: true });
  const hook = (event, entity) => { const raw = JSON.stringify({ event, payload: { payment: { entity } } }); return post("/api/razorpay", raw, { "x-razorpay-signature": sign("hook-secret", raw), "x-razorpay-event-id": `evt_${event}_${entity.id}` }); };
  const paid = (n, order, status = "captured") => { const id = `pay_${n}x${bank.size}`; bank.set(id, { id, order_id: order, amount: 49900, currency: "INR", status, method: "upi" }); return bank.get(id); };
  const back = (p) => post("/api/checkout/finish", { order: p.order_id, payment: p.id, signature: sign("key-secret", `${p.order_id}|${p.id}`) });
  const buy = async (n, batch) => { const o = await checkout(n, batch); assert.equal(o.status, 200, JSON.stringify(o)); const p = paid(n, o.order); assert.equal((await back(p)).result, "paid"); await hook("payment.captured", p); };
  let clock = Date.now();
  const first = await Promise.all(Array.from({ length: 60 }, (_, n) => checkout(n, b1))), held = first.flatMap((r, n) => (r.status === 200 ? [n] : [])), refused = first.flatMap((r, n) => (r.status === 200 ? [] : [n]));
  assert.deepEqual([held.length, refused.length], [50, 10]); assert.ok(refused.every((n) => first[n].error === "batch_full"));
  done(`60 people pressed Pay together: 50 got a place, 10 were told it is full, before paying (${((Date.now() - clock) / 1000).toFixed(1)} s)`);

  const [walkedAway, lost, ...others] = held; clock = Date.now();
  const results = await Promise.all(others.map(async (n, i) => {
    const order = first[n].order;
    if (i < 5) await hook("payment.failed", paid(n, order, "failed"));        // first try fails
    const p = paid(n, order);
    if (i >= 5 && i < 8) return (await hook("payment.captured", p)).result;   // closed the page
    return (await Promise.all([back(p), hook("payment.captured", p)]))[0].result;
  }));
  assert.ok(results.every((r) => r === "paid"));
  const gone = paid(lost, first[lost].order);                                 // nobody tells us
  await pass("15 minutes"); await hour();
  const active = async (b) => (await one("select count(*)::int n from seats where batch_id = $1 and status = 'active'", [b])).n;
  await until("lost payment found", async () => (await active(b1)) === 49);
  done(`49 paid. 5 failed once and tried again, 3 closed the page early, 1 payment message was lost: all 49 have a seat (${((Date.now() - clock) / 1000).toFixed(1)} s)`);

  // ---- the waiting list

  await buy(refused[0], b1); assert.equal(await active(b1), 50);
  const places = []; for (const n of refused.slice(1)) places.push((await post("/api/waitlist", { course, ...person(n) })).place);
  assert.deepEqual(places, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal((await checkout(99, b1)).error, "batch_full");
  const late = paid(walkedAway, first[walkedAway].order); assert.equal((await back(late)).result, "needs_review");
  await quiet(); assert.ok(count("Batch full", "owner@r.test") === 1 && count("payment needs review", "owner@r.test") === 1 && count("You are on the waiting list") === 9);
  done("1 person never paid, so the seat went to the next buyer. 9 joined the waiting list in order. The late payment was flagged, not lost");

  const b2 = await act("create_batch", { course, name: "R2", language: "English", sessions: classes(20, 22, 24) }, helper); assert.equal(await act("open_batch", { batch: b2 }, helper), 9);
  await quiet(); assert.equal(count("A new batch is open"), 9);
  assert.equal((await checkout(99, b2)).error, "waitlist_only");
  for (const n of refused.slice(1, 5)) await buy(n, b2);
  await act("give_seat", { payment: (await one("select id from payments where status = 'needs_review'")).id, batch: b2 }, owner);
  assert.equal(await active(b2), 5);
  await pass("49 hours"); await hour(); await quiet(); assert.equal(count("Seats are still free"), 5); await hour(); await quiet(); assert.equal(count("Seats are still free"), 5);
  await buy(99, b2); assert.equal(await active(b2), 6);
  done("R2 opened: 9 emailed, strangers held back for 24 hours, 4 booked, the late payer got a seat, the other 5 got one reminder");

  // ---- changes before class
  const mine = async (n) => { const who = await login(person(n).email), my = await get("/api/my", who); return { who, my, seat: my.payments.find((p) => p.seat_status === "active")?.seat_id }; };
  const [x, y, z] = others.slice(10, 13), asked = {};
  for (const n of [x, y, z]) { asked[n] = await mine(n); asked[n].refund = await act("request_refund", { seat: asked[n].seat, reason: "Cannot come" }, asked[n].who); }
  await act("withdraw_refund", { refund: asked[x].refund }, asked[x].who);
  await act("decide_refund", { refund: asked[y].refund, approve: true, amount: 49900, reason: "Before class 1" }, owner);
  await act("decide_refund", { refund: asked[z].refund, approve: false, amount: null, reason: "Please talk to us" }, owner);
  await until("refund sent", async () => sentBack.length === 1); await quiet();
  assert.equal(await active(b1), 49); assert.deepEqual([count("Refund sent", person(y).email), count("not approved", person(z).email)], [1, 1]);
  done("3 asked for refunds: 1 changed their mind, 1 was refunded through Razorpay, 1 was declined");

  const sessions = async (b) => (await db.query("select * from sessions where batch_id = $1 order by starts_at", [b])).rows;
  let list = await sessions(b1);
  await act("set_meeting", { session: list[0].id, link: "https://us02web.zoom.us/j/99?pwd=r", later: true }, helper);
  const day = 864e5; assert.equal(await act("move_session", { session: list[1].id, starts_at: new Date(+list[1].starts_at + day).toISOString(), ends_at: new Date(+list[1].ends_at + day).toISOString() }, helper), 49);
  await quiet(); assert.equal(count("Class time changed"), 49);
  done("Zoom link added once for all 3 classes. Class 2 moved by a day: 49 emails");

  // ---- three classes
  const learners = (await get(`/api/admin/batch?id=${b1}`, helper)).learners, people = await Promise.all(learners.map(async (l) => ({ ...l, who: await login(l.email) })));
  const [never, phone, ...rest] = people, missTwo = rest.slice(0, 3);
  for (const k of [0, 1, 2]) {
    const before = (await sessions(b1))[k], wait = (ms) => `${Math.round((+before.starts_at - Date.now() - ms) / 1000)} seconds`;
    await pass(wait(20 * 36e5)); await hour(); await quiet();
    await pass(`${20 * 60 - 50} minutes`); await hour(); await quiet();
    assert.equal(count("Your class is coming up"), 49 * (k + 1)); assert.equal(count("Your class starts at"), 49 * (k + 1));
    assert.equal((await post("/api/do/join_class", { session: before.id }, people[5].who)).error, "too_early");
    await pass("35 minutes");
    const links = await Promise.all(people.map((p) => act("join_class", { session: before.id }, p.who))); assert.ok(links.every((l) => l.includes("zoom.us/j/99")));
    await pass("5 hours 20 minutes"); await hour(); await quiet(); assert.equal(count("Add attendance", "helper@r.test"), k + 1);

    const s = (await sessions(b1))[k], t = (m) => new Date(+s.starts_at + m * 6e4).toLocaleString("en-US", { timeZone: "Asia/Kolkata", month: "2-digit", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }).replace(",", "");
    const row = (name, from, to) => `"${name}",,${t(from)},${t(to)},${to - from},Yes,No`, rows = [row("K. Natrajan (Host)", -20, 190), row("iPhone 13", 1, 179)];
    for (const [i, p] of rest.entries()) {
      if (k === 1 && missTwo.includes(p)) { if (p === missTwo[0]) rows.push(row(`${p.name} ${p.code}`, 0, 60)); continue; }
      if (i % 7 === 0) rows.push(row(`${p.name} ${p.code}`, -8, 70), row(`${p.name} ${p.code}`, 76, 181));       // internet dropped
      else if (i % 7 === 1) rows.push(row(p.name, 2, 180));                                                        // forgot the number
      else if (i % 7 === 2) rows.push(row(`${p.code} ${p.name.split(" ")[1]}`, 0, 180), row(`phone ${p.code}`, 0, 90)); // two devices
      else rows.push(row(`${p.name} ${p.code}`, 3, 178));
    }
    const report = readReport(`Name (original name),Email,Join time,Leave time,Duration (minutes),Guest,In waiting room\n${rows.join("\n")}`, +s.starts_at, +s.ends_at), found = matchLearners(report.people, learners);
    assert.equal(report.warning, ""); assert.deepEqual(found.unknown.map((u) => u.name), ["K. Natrajan (Host)", "iPhone 13"]);
    found.minutes.set(phone.seat, found.unknown[1].minutes);
    const r = await act("save_attendance", { session: s.id, rows: learners.map((l) => ({ seat: l.seat, minutes: found.minutes.get(l.seat) ?? 0 })), reason: null }, helper);
    assert.equal(r.present, k === 1 ? 45 : 48);
    done(`Class ${k + 1}: 49 reminders the day before, 49 before the start, all 49 could join, the Zoom file matched ${found.minutes.size - 1} by itself and 1 by hand, ${r.present} counted`);
  }

  // ---- letters
  await pass("25 hours"); await hour(); await quiet(); assert.equal(count("Letters to decide", "helper@r.test"), 1);
  assert.equal(await act("send_full_letters", { batch: b1 }, helper), 45);
  for (const p of missTwo) await act("decide_letter", { seat: p.seat, send: true, reason: "Caught up later" }, helper);
  assert.equal((await post("/api/do/decide_letter", { seat: never.seat, send: true, reason: "x" }, helper)).error, "did_not_attend");
  await act("decide_letter", { seat: never.seat, send: false, reason: "Did not join any class" }, helper);
  await hour(); await quiet(); await hour(); await quiet();
  assert.deepEqual([count("Your completion letter"), count("About your completion letter")], [48, 1]);
  const letters = await Promise.all(people.filter((p) => p !== never).map(async (p) => ({ p, l: await get(`/api/letter?id=${p.seat}`, p.who) })));
  assert.ok(letters.every(({ p, l }) => l.letter.name === p.name && l.letter.total === 3 && l.letter.attended === (missTwo.includes(p) ? 2 : 3)));
  assert.deepEqual(letters.map(({ l }) => l.number).sort((a, b) => a - b), Array.from({ length: 48 }, (_, i) => i + 1));
  done("Letters: 45 sent in one click, 3 chosen by hand (2 of 3 classes), 1 not sent. Each learner opened their own, numbered 1 to 48");

  // ---- the second batch is cancelled
  assert.equal(await act("cancel_batch", { batch: b2, reason: "Mentor is ill" }, owner), 6);
  assert.equal(await act("approve_batch_refunds", { batch: b2, reason: "Batch cancelled" }, owner), 6);
  await quiet(); await hour(); await until("all refunds sent", async () => sentBack.length === 7); await quiet();
  assert.deepEqual([count("Batch cancelled"), count("Refund sent")], [6, 7]);
  done("R2 cancelled: 6 people told, 6 full refunds sent, nobody missed");

  // ---- does the money add up, and is anything left over?
  const good = [...bank.values()].filter((p) => p.status === "captured"), csv = (await get("/api/admin/payments.csv", owner)).split("\r\n").slice(1);
  const sum = (kind) => csv.filter((l) => l.includes(`"${kind}"`)).reduce((t, l) => t + Number(l.match(/"(\d+\.\d\d)"/)[1]), 0), total = (a) => a.reduce((t, x) => t + x.amount, 0) / 100;
  assert.deepEqual([sum("Payment"), sum("Refund")], [total(good), total(sentBack)]);
  done(`Money: ₹${total(good).toLocaleString("en-IN")} came in, ₹${total(sentBack).toLocaleString("en-IN")} went back. Razorpay's side and the accountant's file agree to the rupee`);
  const all = mail.letters(), twice = all.filter((l, i) => all.findIndex((m) => m.to === l.to && m.subject === l.subject && m.text === l.text) !== i);
  assert.equal(twice.length, 0, `sent twice: ${JSON.stringify(twice[0])}`);
  assert.ok(all.every((l) => !/undefined|null|NaN|Invalid/.test(l.subject + l.text)));
  assert.equal((await one("select count(*)::int n from messages where status not in ('sent','skipped')")).n, 0);
  assert.equal((await one("select max(attempts)::int n from messages")).n, 1);
  done(`Emails: ${all.length} sent, none twice, none failed, none with missing words. Busiest moment: ${mailMost} connections to the mail server`);
  console.log("REHEARSAL PASSED");
} catch (error) { console.error(error); process.exitCode = 1; } finally { await db.end(); razorpay.closeAllConnections(); razorpay.close(); mail.server.close(); setTimeout(() => process.exit(), 500).unref(); }
