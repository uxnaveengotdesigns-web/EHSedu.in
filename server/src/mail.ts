export interface Mail {
  BREVO_KEY?: string;
  MAIL_FROM?: string;
  /** Tests point this at a pretend mail service. */
  MAIL_URL?: string;
}

/** False when email is not set up, or Brevo did not accept it. The code is never logged. */
export async function sendLoginCode(env: Mail, to: string, code: string): Promise<boolean> {
  if (!env.BREVO_KEY || !env.MAIL_FROM) return false;
  try {
    const reply = await fetch(env.MAIL_URL ?? "https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.BREVO_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        sender: { name: "EHS Expert Zone", email: env.MAIL_FROM },
        to: [{ email: to }],
        subject: `${code} is your EHS Expert Zone login code`,
        textContent: `Your login code is ${code}\n\nIt works once, for 10 minutes. If you did not ask for it, ignore this email. We will never ask you for this code.`,
      }),
    });
    if (!reply.ok) console.error("mail refused", reply.status);
    return reply.ok;
  } catch {
    console.error("mail service not reachable");
    return false;
  }
}
