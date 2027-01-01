// Work that no browser waits for: giving seats, sending refunds and emails, and catching anything Razorpay's messages missed.
import { withDb } from "./db";
import { write, type Queued } from "./emails";
import { sendAll, type Mail } from "./mail";
import { collected, payMode, razorpay, RazorpayNo, type Paid, type Pay } from "./pay";

export interface Work extends Mail, Pay { DB: Hyperdrive; SITE: string }
const server = { role: "server" } as const;
const log = (what: string) => (error: unknown) => console.error(`${what}:`, (error as Error).message);

/** Gives the seat once Razorpay itself says the money is in. Safe to call twice: the buyer's page and Razorpay both do. */
export async function settle(env: Work, order: string, payment: string, event: string) {
  const db = env.DB.connectionString;
  const ours = await withDb(db, server, async (c) => (await c.query("select 1 from public.payments where gateway_order_id = $1", [order])).rowCount);
  if (!ours) return "not_ours";
  const paid = await collected(env, payment);
  if (!paid || paid.order_id !== order) return "waiting";
  return withDb(db, server, async (c) =>
    (await c.query("select result from public.confirm_payment($1, $2, $3, $4, $5)", [event, order, paid.id, paid.amount, paid.method])).rows[0].result as string);
}

type Refund = { id: string; status: "pending" | "processed" | "failed"; notes?: { refund?: string; attempt?: string } };
async function note(env: Work, sql: string, values: unknown[]) {
  await withDb(env.DB.connectionString, server, (c) => c.query(`select ${sql}`, values));
}

/** Hands approved refunds to Razorpay. The key it sends makes a repeated request harmless. */
async function sendRefunds(env: Work, limit: number) {
  if (payMode(env) === "off") return;
  const due = await withDb(env.DB.connectionString, server, async (c) => (await c.query(`select r.id, r.attempt, r.amount_paise, r.problem, p.gateway_payment_id as payment
    from public.refunds r join public.payments p on p.id = r.payment_id
    where r.status = 'approved' and p.source = 'razorpay' and p.gateway_payment_id is not null and r.gateway_refund_id is null and not r.by_hand_ok order by r.decided_at limit $1`, [limit])).rows);
  for (const r of due) {
    try {
      let sent: Refund | undefined;
      // The last try got no clear answer, so first look whether it went through after all.
      if (r.problem) sent = (await razorpay<{ items: Refund[] }>(env, `payments/${r.payment}/refunds`)).items.find((x) => x.notes?.refund === r.id && x.notes?.attempt === String(r.attempt));
      sent ??= await razorpay<Refund>(env, `payments/${r.payment}/refund`, { amount: r.amount_paise, notes: { refund: r.id, attempt: String(r.attempt) } }, { "x-refund-idempotency": `${r.id}-${r.attempt}` });
      await note(env, "public.refund_started($1, $2, $3)", [r.id, r.attempt, sent.id]);
      if (sent.status !== "pending") await note(env, "public.refund_news($1, $2, $3, $4)", [sent.id, r.id, r.attempt, sent.status === "processed"]);
    } catch (error) {
      const no = error instanceof RazorpayNo && error.final;
      await note(env, "public.refund_problem($1, $2, $3, $4)", [r.id, r.attempt, no ? (error as Error).message : "No clear answer from Razorpay yet. Trying again every hour.", no]).catch(log("refund note"));
    }
  }
}

/** Asks about refunds and payments whose message from Razorpay never came. */
async function catchUp(env: Work) {
  if (payMode(env) === "off") return;
  const { refunds, orders } = await withDb(env.DB.connectionString, server, async (c) => ({
    refunds: (await c.query("select gateway_refund_id as id from public.refunds where status = 'approved' and gateway_refund_id is not null and decided_at < now() - interval '1 hour' order by random() limit 8")).rows,
    orders: (await c.query(`select gateway_order_id as id from public.payments where status in ('created', 'failed') and gateway_order_id is not null
      and created_at between now() - interval '4 hours' and now() - interval '12 minutes' order by random() limit 8`)).rows,
  }));
  for (const { id } of refunds) {
    const now = await razorpay<Refund>(env, `refunds/${id}`).catch(log("refund check"));
    if (now && now.status !== "pending") await note(env, "public.refund_news($1, null, null, $2)", [id, now.status === "processed"]).catch(log("refund check"));
  }
  for (const { id } of orders) {
    const tries = await razorpay<{ items: Paid[] }>(env, `orders/${id}/payments`).catch(log("payment check"));
    const good = tries?.items.find((p) => p.status === "captured" || p.status === "authorized");
    if (good) await settle(env, id, good.id, `check:${good.id}`).catch(log("payment check"));
  }
}

/** Sends waiting emails. Returns how many it took. */
async function sendEmails(env: Work, limit: number) {
  if (!env.MAIL_USER || !env.MAIL_PASSWORD) return 0;
  const taken = await withDb(env.DB.connectionString, server, async (c) => (await c.query("select * from public.next_messages($1)", [limit])).rows as Queued[]);
  if (!taken.length) return 0;
  const letters = taken.map((m) => {
    // An empty address is never sent to, so one bad message cannot hold up the rest.
    try { return { to: m.email, ...write(m, env.SITE) }; } catch (error) { log("email words")(error); return { to: "", subject: "", text: "" }; }
  });
  const results = await sendAll(env, letters).catch((error) => { log("emails")(error); return taken.map(() => false); });
  await withDb(env.DB.connectionString, server, async (c) => { for (const [i, m] of taken.entries()) await c.query("select public.finish_message($1, $2)", [m.id, results[i] === true]); });
  return results.some(Boolean) ? taken.length : 0; // nothing got through: stop, and try again later
}

/** Sends until nothing is waiting or time is up. Small rounds, so that being cut off leaves little unfinished. */
export async function sendWaiting(env: Work, seconds: number) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end && (await sendEmails(env, 10).catch((e) => { log("emails")(e); return 0; })) === 10);
}
export async function afterwards(env: Work) {
  await sendRefunds(env, 5).catch(log("refunds"));
  await sendWaiting(env, 12); // Cloudflare stops work about 30 seconds after the reply
}
export async function hourly(env: Work) {
  await catchUp(env).catch(log("catching up"));
  await withDb(env.DB.connectionString, server, (c) => c.query("select public.scheduled_jobs()")).catch(log("hourly jobs"));
  await withDb(env.DB.connectionString, server, (c) => c.query("select public.class_jobs()")).catch(log("class jobs"));
  await sendRefunds(env, 8).catch(log("refunds"));
  await sendWaiting(env, 300);
}
