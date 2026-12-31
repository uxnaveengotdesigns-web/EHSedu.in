export interface Pay {
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  /** Tests only: a pretend Razorpay. */
  RAZORPAY_API?: string;
}
export type Paid = { id: string; order_id: string | null; amount: number; currency: string; status: string; method: string };

/** The key itself says which mode it is, so nobody has to remember. */
export const payMode = (env: Pay) =>
  !env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET ? "off" : env.RAZORPAY_KEY_ID.startsWith("rzp_live_") ? "live" : "test";

/** Razorpay answered, but not with a yes. */
export class RazorpayNo extends Error {
  constructor(readonly status: number, message: string) { super(message); }
  /** It understood the request and turned it down, so nothing happened. Anything else may still have worked. */
  get final() { return this.status >= 400 && this.status < 500 && ![401, 403, 408, 409, 429].includes(this.status); }
}

export async function razorpay<T>(env: Pay, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const reply = await fetch(`${env.RAZORPAY_API ?? "https://api.razorpay.com"}/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`, "content-type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  if (!reply.ok) {
    const said = (await reply.json().catch(() => null)) as { error?: { description?: string } } | null;
    throw new RazorpayNo(reply.status, said?.error?.description?.slice(0, 180) || `Razorpay answered ${reply.status}`);
  }
  return reply.json() as Promise<T>;
}

export const newOrder = async (env: Pay, payment: string, paise: number) =>
  (await razorpay<{ id: string }>(env, "orders", { amount: paise, currency: "INR", receipt: payment })).id;

/** Asks Razorpay itself what happened to a payment, and collects it if the bank has only approved it. Null = no money yet. */
export async function collected(env: Pay, id: string): Promise<Paid | null> {
  if (!/^pay_[A-Za-z0-9]{1,40}$/.test(id)) return null;
  let paid = await razorpay<Paid>(env, `payments/${id}`);
  if (paid.status === "authorized") {
    // Fails harmlessly if Razorpay collected it a moment ago; the next look settles it.
    await razorpay(env, `payments/${id}/capture`, { amount: paid.amount, currency: paid.currency }).catch(() => {});
    paid = await razorpay<Paid>(env, `payments/${id}`);
  }
  return paid.status === "captured" && paid.currency === "INR" ? paid : null;
}

/** True only if the text was signed with this secret. The comparison takes the same time either way. */
export async function signedWith(secret: string, text: string, signature: string) {
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const bytes = Uint8Array.from(signature.match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(text));
}
