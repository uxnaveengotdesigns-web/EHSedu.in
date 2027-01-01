import type { Client } from "pg";
import { actions } from "./actions";
import { withDb, type Who } from "./db";
import { sendLoginCode } from "./mail";
import { newOrder, payMode, signedWith } from "./pay";
import { afterwards, hourly, sendWaiting, settle, type Work } from "./work";

interface Env extends Work {
  LOGIN_SECRET: string;
  /** Local testing only: returns the login code instead of emailing it. */
  SHOW_CODES?: string;
}

class Refused extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const COOKIE = "__Host-ehs";
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });

const hex = (bytes: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
const randomHex = () => hex(crypto.getRandomValues(new Uint8Array(32)));

async function keyedHash(secret: string, text: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

function sixDigits() {
  const limit = 4_294_000_000; // a multiple of a million, so every code is equally likely
  for (;;) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0]!;
    if (n < limit) return String(n % 1_000_000).padStart(6, "0");
  }
}

function text(body: Record<string, unknown>, name: string, max = 254) {
  const value = body[name];
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Refused(400, `check_${name}`);
  return value.trim();
}

async function readBody(request: Request, url: URL): Promise<Record<string, unknown>> {
  // Another website cannot send this on a learner's behalf: wrong origin, or not JSON.
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) throw new Refused(403, "wrong_site");
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw new Refused(415, "json_only");
  const raw = await request.text();
  if (raw.length > 20_000) throw new Refused(413, "too_big");
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw new Refused(400, "bad_json"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refused(400, "bad_json");
  return body as Record<string, unknown>;
}

const sessionToken = (request: Request) =>
  request.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);

async function whoIs(request: Request, env: Env): Promise<Who & { role: "member" }> {
  const token = sessionToken(request);
  if (!token) throw new Refused(401, "please_log_in");
  const hash = await keyedHash(env.LOGIN_SECRET, token);
  const id = await withDb(env.DB.connectionString, { role: "server" }, async (db) =>
    (await db.query("select public.who_is($1) as id", [hash])).rows[0]?.id as string | null);
  if (!id) throw new Refused(401, "please_log_in");
  return { role: "member", id };
}

/** Lists travel as JSON text; everything else goes in as it is. */
const asInput = (value: unknown) => (value === undefined ? null : typeof value === "object" && value !== null ? JSON.stringify(value) : value);

async function onlyStaff(c: Client, id: string) {
  const role = (await c.query("select role from public.profiles where id = $1", [id])).rows[0]?.role;
  if (role !== "owner" && role !== "coordinator") throw new Refused(403, "not_allowed");
}

/** Keeps the digits. Ten digits are taken as an Indian mobile number. */
function phoneNumber(typed: string) {
  const digits = typed.replace(/[\s()-]/g, "");
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^\+[1-9]\d{7,14}$/.test(digits)) return digits;
  throw new Refused(400, "check_phone");
}

/** One address that can really receive mail. */
function emailAddress(typed: string) {
  if (!/^[^\s<>",;:\\@]+@[^\s<>",;:\\@]+\.[^\s<>",;:\\@.]{2,}$/.test(typed)) throw new Refused(400, "bad_email");
  return typed.toLowerCase();
}

/** One line of a spreadsheet file. A cell that starts like a formula is made plain text. */
const csvLine = (cells: unknown[]) => cells.map((c) => `"${String(c ?? "").replace(/^[=+\-@\t\r]/, "'$&").replaceAll('"', '""')}"`).join(",");

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const db = env.DB.connectionString;
  const route = `${request.method} ${url.pathname}`;

  if (route === "GET /api/health") {
    // Names of missing settings only, never their values.
    const missing = (["LOGIN_SECRET", "MAIL_USER", "MAIL_PASSWORD", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"] as const).filter((name) => !env[name]);
    const database = await withDb(db, { role: "server" }, (c) => c.query("select 1")).then(() => "ok", (error) => {
      console.error("database not reachable", (error as Error).message);
      return "not reachable";
    });
    return json({ ok: database === "ok" && !!env.LOGIN_SECRET, database, payments: payMode(env), missing }, database === "ok" && env.LOGIN_SECRET ? 200 : 503);
  }
  if (!env.LOGIN_SECRET) throw new Refused(503, "not_set_up");
  if (route === "GET /api/batches") {
    return json(await withDb(db, { role: "visitor" }, async (c) => (await c.query("select * from public.open_batches()")).rows));
  }
  if (route === "GET /api/home") {
    // What the home page shows. Class times only: links and learners are never included.
    return json(await withDb(db, { role: "server" }, async (c) => {
      const open = (await c.query("select o.*, b.seat_limit from public.open_batches() o join public.batches b on b.id = o.batch_id order by o.first_session")).rows;
      const next = (kind: string) => open.find((b) => b.kind === kind && b.seats_left > 0) ?? open.find((b) => b.kind === kind) ?? null;
      const batch = next("course");
      return {
        batch,
        webinar: next("webinar"),
        classes: batch ? (await c.query("select starts_at from public.sessions where batch_id = $1 and status = 'scheduled' order by starts_at", [batch.batch_id])).rows.map((s) => s.starts_at) : [],
        course: (await c.query("select id, title, price_paise from public.courses where kind = 'course' and published order by created_at limit 1")).rows[0] ?? null,
        booking: payMode(env) !== "off",
      };
    }));
  }
  if (route === "POST /api/waitlist") {
    const b = await readBody(request, url);
    const place = await withDb(db, { role: "server" }, async (c) =>
      (await c.query("select public.join_waitlist($1, $2, $3, $4) as place", [text(b, "course", 36), emailAddress(text(b, "email")), text(b, "name", 120), phoneNumber(text(b, "phone", 20))])).rows[0].place);
    return json({ place });
  }
  if (route === "POST /api/checkout") {
    const b = await readBody(request, url);
    const [batch, email, name, phone] = [text(b, "batch", 36), emailAddress(text(b, "email")), text(b, "name", 120), phoneNumber(text(b, "phone", 20))];
    if (payMode(env) === "off") throw new Refused(503, "payments_not_set_up");
    const held = await withDb(db, { role: "server" }, async (c) => {
      const shown = await c.query("select 1 from public.batches b join public.courses c on c.id = b.course_id where b.id = $1 and c.published", [batch]);
      if (!shown.rowCount) throw new Refused(400, "batch_not_open");
      return (await c.query(`select s.*, p.gateway_order_id, extract(epoch from s.hold_expires_at - now())::int as seconds
        from public.start_checkout($1, $2, $3, $4, $5) s left join public.payments p on p.id = s.payment_id`, [batch, email, name, phone, b.age_confirmed === true])).rows[0];
    });
    let order = held.gateway_order_id as string | null;
    if (!order) {
      const made = await newOrder(env, held.payment_id, held.amount_paise).catch((error) => {
        console.error("order not made", (error as Error).message);
        throw new Refused(502, "payment_not_started");
      });
      order = await withDb(db, { role: "server" }, async (c) => {
        await c.query("select public.set_gateway_order($1, $2)", [held.payment_id, made]);
        return (await c.query("select gateway_order_id from public.payments where id = $1", [held.payment_id])).rows[0].gateway_order_id;
      });
    }
    return json({ order, key: env.RAZORPAY_KEY_ID, amount: held.amount_paise, seconds: held.seconds, name, email, phone });
  }
  if (route === "POST /api/checkout/finish") {
    const b = await readBody(request, url);
    const [order, payment, signature] = [text(b, "order", 60), text(b, "payment", 60), text(b, "signature", 64)];
    if (payMode(env) === "off") throw new Refused(503, "payments_not_set_up");
    if (!(await signedWith(env.RAZORPAY_KEY_SECRET!, `${order}|${payment}`, signature))) throw new Refused(400, "payment_not_genuine");
    return json({ result: await settle(env, order, payment, `page:${payment}`) });
  }
  if (route === "POST /api/razorpay") {
    // Razorpay calls this itself, so a seat is given even if the buyer closes the page.
    const raw = await request.text();
    if (!env.RAZORPAY_WEBHOOK_SECRET || payMode(env) === "off") throw new Refused(503, "payments_not_set_up");
    if (!(await signedWith(env.RAZORPAY_WEBHOOK_SECRET, raw, request.headers.get("x-razorpay-signature") ?? ""))) throw new Refused(400, "payment_not_genuine");
    const event = JSON.parse(raw) as { event: string; payload?: {
      payment?: { entity?: { id: string; order_id: string | null } }; refund?: { entity?: { id: string; notes?: { refund?: string; attempt?: string } } } } };
    if (event.event === "refund.processed" || event.event === "refund.failed") {
      const refund = event.payload?.refund?.entity;
      if (!refund) return json({ result: "ignored" });
      const { refund: ours = "", attempt = "" } = refund.notes ?? {};
      const known = await withDb(db, { role: "server" }, async (c) => (await c.query("select public.refund_news($1, $2, $3, $4) as known",
        [refund.id, /^[0-9a-f-]{36}$/.test(ours) ? ours : null, /^\d{1,6}$/.test(attempt) ? attempt : null, event.event === "refund.processed"])).rows[0].known);
      return json({ result: known ? "noted" : "ignored" });
    }
    const paid = event.payload?.payment?.entity;
    if (!paid?.order_id) return json({ result: "ignored" });
    if (event.event === "payment.failed") {
      await withDb(db, { role: "server" }, (c) => c.query("select public.fail_payment($1)", [paid.order_id]));
      return json({ result: "failed" });
    }
    if (event.event !== "payment.captured" && event.event !== "payment.authorized") return json({ result: "ignored" });
    return json({ result: await settle(env, paid.order_id, paid.id, request.headers.get("x-razorpay-event-id") ?? `hook:${paid.id}`) });
  }
  if (route === "POST /api/login/start") {
    const email = text(await readBody(request, url), "email").toLowerCase();
    const code = sixDigits();
    const hash = await keyedHash(env.LOGIN_SECRET, `${email}:${code}`);
    const sent = await withDb(db, { role: "server" }, async (c) => (await c.query("select public.start_login($1, $2) as sent", [email, hash])).rows[0].sent);
    if (!sent) throw new Refused(429, "too_many_codes");
    if (env.SHOW_CODES === "yes") return json({ sent: true, code });
    if (!(await sendLoginCode(env, email, code))) throw new Refused(503, "email_not_sent");
    return json({ sent: true });
  }
  if (route === "POST /api/login/finish") {
    const b = await readBody(request, url);
    const email = text(b, "email").toLowerCase();
    const token = randomHex();
    const id = await withDb(db, { role: "server" }, async (c) =>
      (await c.query("select public.finish_login($1, $2, $3) as id", [email, await keyedHash(env.LOGIN_SECRET, `${email}:${text(b, "code", 6)}`), await keyedHash(env.LOGIN_SECRET, token)])).rows[0].id);
    if (!id) throw new Refused(401, "wrong_code");
    return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` });
  }
  if (route === "POST /api/logout") {
    await readBody(request, url);
    const token = sessionToken(request);
    if (token) {
      const hash = await keyedHash(env.LOGIN_SECRET, token);
      await withDb(db, { role: "server" }, (c) => c.query("select public.end_login($1)", [hash]));
    }
    return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
  }
  if (route === "GET /api/me") {
    const who = await whoIs(request, env);
    return json(await withDb(db, who, async (c) => ({
      profile: (await c.query("select id, email, full_name, phone, zoom_email, stage, role from public.profiles where id = $1", [who.id])).rows[0],
      seats: (await c.query("select id, batch_id, status, price_paise from public.seats where profile_id = $1 order by created_at", [who.id])).rows,
    })));
  }
  if (route === "GET /api/my") {
    // Staff can see everyone, so this asks for one person's records by name.
    const who = await whoIs(request, env);
    return json(await withDb(db, who, async (c) => {
      const rows = async (sql: string) => (await c.query(sql, [who.id])).rows;
      return {
        profile: (await rows("select email, full_name, role from public.profiles where id = $1"))[0],
        payments: await rows(`select p.id, p.amount_paise, p.status, p.paid_at, p.receipt_number, p.receipt, s.id as seat_id, s.status as seat_status, s.code, s.letter_name, p.batch_id
          from public.payments p left join public.seats s on s.id = p.seat_id where p.profile_id = $1 and p.status in ('paid', 'needs_review') order by p.paid_at desc`),
        refunds: await rows(`select r.id, r.payment_id, r.status, r.reason, r.amount_paise, r.decision_reason, r.processed_at
          from public.refunds r join public.payments p on p.id = r.payment_id where p.profile_id = $1 and r.status <> 'withdrawn' order by r.created_at desc`),
        letters: await rows(`select l.seat_id, l.decision, l.number, l.reason, l.sessions_attended, l.sessions_total from public.letters l join public.seats s on s.id = l.seat_id where s.profile_id = $1 and l.decision <> 'pending'`)
          .then((all) => all.map((l) => (l.decision === "send" ? { ...l, reason: null } : l))), // the staff note on a sent letter is private
        classes: await rows(`select x.id, x.batch_id, x.number, x.starts_at, x.ends_at, x.status, x.meeting_ref is not null as has_link, case when x.attendance_at is not null then coalesce(a.counted, false) end as attended
          from public.sessions x left join public.seats t on t.batch_id = x.batch_id and t.profile_id = $1 and t.status = 'active' left join public.attendance a on a.session_id = x.id and a.seat_id = t.id
          where x.batch_id in (select batch_id from public.seats where profile_id = $1 and status = 'active') order by x.starts_at`),
      };
    }));
  }
  if (route === "GET /api/receipt") {
    const who = await whoIs(request, env);
    return json(await withDb(db, who, async (c) => {
      const found = (await c.query("select id, amount_paise, method, source, reference, gateway_payment_id, paid_at, receipt_number, receipt from public.payments where id = $1 and receipt_number is not null", [url.searchParams.get("id")])).rows[0];
      if (!found) throw new Refused(404, "not_found");
      found.refunds = (await c.query("select refund_number, amount_paise, processed_at from public.refunds where payment_id = $1 and status = 'processed' order by refund_number", [found.id])).rows;
      return found;
    }));
  }
  if (route === "GET /api/letter") {
    const who = await whoIs(request, env);
    const found = await withDb(db, who, async (c) => (await c.query("select number, decided_at, letter from public.letters where seat_id = $1 and decision = 'send'", [url.searchParams.get("id")])).rows[0]);
    if (!found) throw new Refused(404, "not_found");
    return json(found);
  }
  if (route === "GET /api/admin/batch") {
    // One batch in full: who is in it, what they attended, and where their letter stands.
    const who = await whoIs(request, env);
    return json(await withDb(db, who, async (c) => {
      await onlyStaff(c, who.id);
      const rows = async (sql: string) => (await c.query(sql, [url.searchParams.get("id")])).rows;
      return {
        classes: await rows("select id, number, starts_at, ends_at, status, meeting_ref, attendance_at from public.sessions where batch_id = $1 order by starts_at"),
        learners: await rows(`select s.id as seat, s.code, coalesce(nullif(p.full_name, ''), p.email) as name, p.email, p.phone, p.zoom_email, s.letter_name,
          l.decision, l.number as letter_number, l.sessions_attended, l.sessions_total, l.reason, l.sent_at
          from public.seats s join public.profiles p on p.id = s.profile_id left join public.letters l on l.seat_id = s.id where s.batch_id = $1 and s.status = 'active' order by lower(p.full_name), s.code`),
        attendance: await rows("select a.seat_id, a.session_id, a.minutes, a.counted, a.correction_reason from public.attendance a join public.sessions x on x.id = a.session_id where x.batch_id = $1"),
        percent: (await c.query("select value from public.settings where key = 'attended_percent'")).rows[0].value,
      };
    }));
  }
  if (route === "GET /api/admin/payments.csv") {
    const who = await whoIs(request, env);
    const rows = await withDb(db, who, async (c) => {
      if ((await c.query("select role from public.profiles where id = $1", [who.id])).rows[0]?.role !== "owner") throw new Refused(403, "not_allowed");
      return (await c.query({ rowMode: "array", text: `select * from (
        select to_char(p.paid_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') as at, 'Payment', p.receipt_number::text, coalesce(p.receipt ->> 'name', f.full_name), f.email, b.name, p.source, p.method, coalesce(p.reference, p.gateway_payment_id), (p.amount_paise / 100.0)::numeric(12,2)::text, p.status
          from public.payments p join public.profiles f on f.id = p.profile_id join public.batches b on b.id = p.batch_id where p.status in ('paid', 'needs_review')
        union all select to_char(r.processed_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI'), 'Refund', r.refund_number::text, coalesce(p.receipt ->> 'name', f.full_name), f.email, b.name, p.source, p.method, coalesce(r.reference, r.gateway_refund_id), (r.amount_paise / 100.0)::numeric(12,2)::text, 'paid back'
          from public.refunds r join public.payments p on p.id = r.payment_id join public.profiles f on f.id = p.profile_id join public.batches b on b.id = p.batch_id where r.status = 'processed'
      ) x order by at` })).rows as unknown[][];
    });
    const head = ["Date (India)", "Type", "Receipt or refund no.", "Name", "Email", "Batch", "Paid through", "Method", "Reference", "Rupees", "Status"];
    return new Response("\ufeff" + [head, ...rows].map(csvLine).join("\r\n"), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="ehs-payments.csv"', "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  }
  if (route === "POST /api/admin/emails") {
    // The admin page calls this until a large group has been told.
    const who = await whoIs(request, env);
    await readBody(request, url);
    await withDb(db, who, (c) => onlyStaff(c, who.id));
    await sendWaiting(env, 10);
    return json({ waiting: (await withDb(db, { role: "server" }, (c) => c.query("select count(*)::int as n from public.messages where status = 'queued' and send_after <= now()"))).rows[0].n });
  }
  if (route === "POST /api/admin/seller") {
    const who = await whoIs(request, env);
    const b = await readBody(request, url);
    const part = (name: string) => (typeof b[name] === "string" ? (b[name] as string).trim().slice(0, 300) : "");
    const done = await withDb(db, who, async (c) => (await c.query("update public.seller set name = $1, address = $2, email = $3, phone = $4, signatory = $5, signatory_title = $6", [text(b, "name", 120), part("address"), part("email"), part("phone"), part("signatory"), part("signatory_title")])).rowCount);
    if (!done) throw new Refused(403, "not_allowed");
    return json({ ok: true });
  }
  if (route === "GET /api/admin") {
    const who = await whoIs(request, env);
    return json(await withDb(db, who, async (c) => {
      await onlyStaff(c, who.id);
      const rows = async (sql: string) => (await c.query(sql)).rows;
      return {
        me: (await c.query("select email, role from public.profiles where id = $1", [who.id])).rows[0],
        courses: await rows(`select c.id, c.kind, c.title, c.summary, c.price_paise, c.published,
          (select count(*)::int from public.waitlist w where w.course_id = c.id and w.status = 'waiting') as waiting
          from public.courses c order by c.created_at`),
        batches: await rows(`select b.id, b.course_id, b.name, b.teaching_language, b.seat_limit, b.price_paise, b.status, b.enrol_closes_at, b.public_from,
          (select count(*)::int from public.seats s where s.batch_id = b.id and s.status = 'active') as sold,
          (select count(*)::int from public.letters l join public.seats s on s.id = l.seat_id where s.batch_id = b.id and s.status = 'active' and l.decision = 'pending') as letters_pending,
          (select min(s.starts_at) from public.sessions s where s.batch_id = b.id) as first_class
          from public.batches b order by first_class desc nulls first`),
        sessions: await rows("select id, batch_id, number, starts_at, ends_at, meeting_ref, status, attendance_at from public.sessions order by starts_at"),
        payments: await rows(`select p.id, p.batch_id, p.seat_id, f.full_name, f.email, b.name as batch, p.amount_paise, p.status, p.review_reason, p.receipt_number, p.source, p.method, p.reference,
          coalesce(p.paid_at, p.created_at) as at, s.status as seat_status,
          (select coalesce(sum(r.amount_paise), 0)::int from public.refunds r where r.payment_id = p.id and r.status = 'processed') as refunded_paise,
          exists (select 1 from public.refunds r where r.payment_id = p.id and r.status in ('requested', 'approved', 'processed')) as has_refund
          from public.payments p join public.profiles f on f.id = p.profile_id join public.batches b on b.id = p.batch_id left join public.seats s on s.id = p.seat_id
          order by (p.status = 'needs_review' and not exists (select 1 from public.refunds r where r.payment_id = p.id and r.status in ('requested', 'approved', 'processed'))) desc, p.created_at desc limit 100`),
        refunds: await rows(`select r.id, r.status, r.reason, r.amount_paise, r.problem, r.by_hand_ok, r.gateway_refund_id is not null as with_razorpay, r.refund_number, r.reference, r.decision_reason, r.created_at, r.processed_at,
          p.id as payment_id, p.batch_id, p.amount_paise as paid_paise, p.source, p.method, p.paid_at, f.full_name, f.email, f.phone, b.name as batch,
          (select coalesce(sum(x.amount_paise), 0)::int from public.refunds x where x.payment_id = p.id and x.status in ('approved', 'processed') and x.id <> r.id) as already_paise,
          (select count(*)::int from public.sessions s where s.batch_id = p.batch_id and s.ends_at <= now()) as classes_held,
          (select count(*)::int from public.sessions s where s.batch_id = p.batch_id) as classes_total,
          (select count(*)::int from public.attendance a where a.seat_id = p.seat_id and a.counted) as attended
          from public.refunds r join public.payments p on p.id = r.payment_id join public.profiles f on f.id = p.profile_id join public.batches b on b.id = p.batch_id
          where r.status in ('requested', 'approved') or r.created_at > now() - interval '60 days' order by r.created_at limit 300`),
        seller: (await c.query("select name, address, email, phone, signatory, signatory_title from public.seller")).rows[0],
        emails_failed: (await c.query("select count(*)::int as n from public.messages where status = 'failed'")).rows[0].n,
        emails_waiting: env.MAIL_USER ? (await c.query("select count(*)::int as n from public.messages where status = 'queued' and send_after <= now()")).rows[0].n : 0,
        pay_mode: payMode(env),
      };
    }));
  }
  if (route === "POST /api/admin/course") {
    const who = await whoIs(request, env);
    const b = await readBody(request, url);
    const [title, summary] = [text(b, "title", 120), typeof b.summary === "string" ? b.summary.slice(0, 500) : ""];
    await withDb(db, who, async (c) => {
      await onlyStaff(c, who.id);
      if (b.id) {
        const done = await c.query("update public.courses set title = $2, summary = $3, published = $4 where id = $1", [b.id, title, summary, b.published === true]);
        if (!done.rowCount) throw new Refused(404, "not_found");
      } else await c.query("insert into public.courses (kind, title, summary) values ($1, $2, $3)", [b.kind, title, summary]);
    });
    return json({ ok: true });
  }
  const action = request.method === "POST" && url.pathname.match(/^\/api\/do\/([a-z_]+)$/)?.[1];
  if (action && Object.hasOwn(actions, action)) {
    const who = await whoIs(request, env);
    const b = await readBody(request, url);
    const inputs = actions[action]!;
    if (action === "record_payment") { b.email = emailAddress(text(b, "email")); b.phone = phoneNumber(text(b, "phone", 20)); }
    const call = `select public.${action}(${inputs.map((_, i) => `$${i + 1}`).join(", ")}) as result`;
    const result = await withDb(db, who, async (c) => (await c.query(call, inputs.map((name) => asInput(b[name])))).rows[0].result);
    return json({ result: result === "" ? null : result });
  }
  throw new Refused(404, "not_found");
}

export default {
  async fetch(request, env, ctx) {
    try {
      const reply = await handle(request, env);
      // Whatever just changed may have queued an email or a refund. Send it now, without making the person wait.
      if (request.method === "POST" && reply.ok && !/^\/api\/(log(in|out)|admin\/emails)/.test(new URL(request.url).pathname)) ctx.waitUntil(afterwards(env));
      return reply;
    } catch (error) {
      if (error instanceof Refused) return json({ error: error.message }, error.status);
      const { code, message, detail } = error as { code?: string; message: string; detail?: string };
      if (code === "P0001") return json({ error: message }, 400);          // a rulebook rule said no
      if (code === "42501") return json({ error: "not_allowed" }, 403);
      if (code === "23P01") return json({ error: "time_clash", ...(message === "time_clash" && { with: detail }) }, 409);
      if (code?.startsWith("22") || code?.startsWith("23")) return json({ error: "check_your_input" }, 400);
      console.error("server error", code ?? "", message);
      return json({ error: "something_went_wrong" }, 500);
    }
  },
  async scheduled(_event, env) {
    await hourly(env);
  },
} satisfies ExportedHandler<Env>;
