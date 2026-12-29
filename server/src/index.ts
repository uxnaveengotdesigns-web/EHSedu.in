import type { Client } from "pg";
import { actions } from "./actions";
import { withDb, type Who } from "./db";
import { sendLoginCode, type Mail } from "./mail";

interface Env extends Mail {
  DB: Hyperdrive;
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

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const db = env.DB.connectionString;
  const route = `${request.method} ${url.pathname}`;

  if (route === "GET /api/health") {
    // Names of missing settings only, never their values.
    const missing = (["LOGIN_SECRET", "MAIL_USER", "MAIL_PASSWORD"] as const).filter((name) => !env[name]);
    const database = await withDb(db, { role: "server" }, (c) => c.query("select 1")).then(() => "ok", (error) => {
      console.error("database not reachable", (error as Error).message);
      return "not reachable";
    });
    return json({ ok: database === "ok" && !!env.LOGIN_SECRET, database, missing }, database === "ok" && env.LOGIN_SECRET ? 200 : 503);
  }
  if (!env.LOGIN_SECRET) throw new Refused(503, "not_set_up");
  if (route === "GET /api/batches") {
    return json(await withDb(db, { role: "visitor" }, async (c) => (await c.query("select * from public.open_batches()")).rows));
  }
  if (route === "POST /api/waitlist") {
    const b = await readBody(request, url);
    const place = await withDb(db, { role: "server" }, async (c) =>
      (await c.query("select public.join_waitlist($1, $2, $3, $4) as place", [text(b, "course", 36), text(b, "email"), text(b, "name", 120), text(b, "phone", 20)])).rows[0].place);
    return json({ place });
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
          (select min(s.starts_at) from public.sessions s where s.batch_id = b.id) as first_class
          from public.batches b order by first_class desc nulls first`),
        sessions: await rows("select id, batch_id, number, starts_at, ends_at, meeting_ref, status from public.sessions order by starts_at"),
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
  if (route === "POST /api/admin/meeting") {
    const who = await whoIs(request, env);
    const b = await readBody(request, url);
    await withDb(db, who, async (c) => {
      await onlyStaff(c, who.id);
      const done = await c.query("update public.sessions set meeting_ref = nullif(btrim($2), '') where id = $1", [b.session, String(b.meeting_ref ?? "").slice(0, 200)]);
      if (!done.rowCount) throw new Refused(404, "not_found");
    });
    return json({ ok: true });
  }
  const action = request.method === "POST" && url.pathname.match(/^\/api\/do\/([a-z_]+)$/)?.[1];
  if (action && Object.hasOwn(actions, action)) {
    const who = await whoIs(request, env);
    const b = await readBody(request, url);
    const inputs = actions[action]!;
    const call = `select public.${action}(${inputs.map((_, i) => `$${i + 1}`).join(", ")}) as result`;
    const result = await withDb(db, who, async (c) => (await c.query(call, inputs.map((name) => asInput(b[name])))).rows[0].result);
    return json({ result: result === "" ? null : result });
  }
  throw new Refused(404, "not_found");
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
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
    await withDb(env.DB.connectionString, { role: "server" }, (c) => c.query("select public.scheduled_jobs()"));
  },
} satisfies ExportedHandler<Env>;
