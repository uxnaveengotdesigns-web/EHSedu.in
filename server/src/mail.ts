import { connect } from "cloudflare:sockets";

export interface Mail {
  /** The Google Workspace address that sends, and its app password (not the normal password). */
  MAIL_USER?: string;
  MAIL_PASSWORD?: string;
  /** Optional: an alias of MAIL_USER to show as the sender. */
  MAIL_FROM?: string;
  /** Tests point this at a pretend mail server on this computer. */
  MAIL_HOST?: string;
}

const base64 = (text: string) => btoa(Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join(""));

/** Sends one plain email through Google's mail server. Throws if any step is refused. */
async function send(env: Mail, to: string, subject: string, text: string) {
  const { MAIL_USER: user, MAIL_PASSWORD: password } = env;
  if (!user || !password) throw new Error("mail is not set up");
  const from = env.MAIL_FROM || user;
  // An address may not carry a line break or extra addresses into the message.
  for (const address of [from, to]) if (!/^[^\s<>",;:\\@]+@[^\s<>",;:\\@]+$/.test(address)) throw new Error("bad address");

  const [hostname = "", port = "465"] = (env.MAIL_HOST || "smtp.gmail.com:465").split(":");
  const socket = connect({ hostname, port: Number(port) }, { secureTransport: hostname === "localhost" ? "off" : "on", allowHalfOpen: false });
  const timer = setTimeout(() => void socket.close().catch(() => {}), 15_000);
  try {
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    const decoder = new TextDecoder();
    let waiting = "";
    // A reply may span lines: "250-..." continues, "250 ..." ends it.
    const reply = async (want: number, step: string) => {
      for (;;) {
        const end = waiting.match(/^(\d{3}) .*\r\n/m);
        if (end) {
          waiting = waiting.slice(end.index! + end[0].length);
          if (Number(end[1]) !== want) throw new Error(`mail server said ${end[1]} at ${step}`);
          return;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error(`mail server hung up at ${step}`);
        waiting += decoder.decode(value, { stream: true });
      }
    };
    const say = async (line: string, want: number, step: string) => {
      await writer.write(new TextEncoder().encode(`${line}\r\n`));
      await reply(want, step);
    };
    const domain = from.split("@")[1]!;
    await reply(220, "hello");
    await say(`EHLO ${domain}`, 250, "hello");
    await say(`AUTH PLAIN ${base64(`\0${user}\0${password.replace(/\s/g, "")}`)}`, 235, "login"); // Google shows app passwords with spaces
    await say(`MAIL FROM:<${from}>`, 250, "sender");
    await say(`RCPT TO:<${to}>`, 250, "receiver");
    await say("DATA", 354, "message");
    await say([
      `From: EHS Expert Zone <${from}>`, `To: <${to}>`, `Subject: =?UTF-8?B?${base64(subject)}?=`, `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
      `Message-ID: <${crypto.randomUUID()}@${domain}>`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "Auto-Submitted: auto-generated",
      "", base64(text).replace(/.{76}/g, "$&\r\n"), ".",
    ].join("\r\n"), 250, "message");
    await writer.write(new TextEncoder().encode("QUIT\r\n")).catch(() => {});
  } finally {
    clearTimeout(timer);
    await socket.close().catch(() => {});
  }
}

/** False when the email could not be handed over. The code and password are never logged. */
export async function sendLoginCode(env: Mail, to: string, code: string): Promise<boolean> {
  try {
    await send(env, to, `${code} is your EHS Expert Zone login code`,
      `Your login code is ${code}\n\nIt works once, for 10 minutes. If you did not ask for it, ignore this email. We will never ask you for this code.\n`);
    return true;
  } catch (error) {
    console.error("mail not sent:", (error as Error).message);
    return false;
  }
}
