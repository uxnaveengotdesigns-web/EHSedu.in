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

export type Letter = { to: string; subject: string; text: string };
// An address may not carry a line break or extra addresses into the message.
const plainAddress = (address: string) => /^[^\s<>",;:\\@]+@[^\s<>",;:\\@]+$/.test(address);

/** Sends plain emails through Google over one connection. Says for each one whether Google accepted it. Throws if Google cannot be reached or refuses the login. */
export async function sendAll(env: Mail, letters: Letter[]): Promise<boolean[]> {
  const { MAIL_USER: user, MAIL_PASSWORD: password } = env;
  if (!user || !password) throw new Error("mail is not set up");
  const from = env.MAIL_FROM || user;
  if (!plainAddress(from)) throw new Error("bad sender address");
  const results = letters.map(() => false);
  if (!letters.some((l) => plainAddress(l.to))) return results;

  const [hostname = "", port = "465"] = (env.MAIL_HOST || "smtp.gmail.com:465").split(":");
  const socket = connect({ hostname, port: Number(port) }, { secureTransport: hostname === "localhost" ? "off" : "on", allowHalfOpen: false });
  const timer = setTimeout(() => void socket.close().catch(() => {}), 15_000 + letters.length * 1_000);
  try {
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    const decoder = new TextDecoder();
    let waiting = "";
    // A reply may span lines: "250-..." continues, "250 ..." ends it.
    const reply = async (step: string) => {
      for (;;) {
        const end = waiting.match(/^(\d{3}) .*\r\n/m);
        if (end) {
          waiting = waiting.slice(end.index! + end[0].length);
          return Number(end[1]);
        }
        const { value, done } = await reader.read();
        if (done) throw new Error(`mail server hung up at ${step}`);
        waiting += decoder.decode(value, { stream: true });
      }
    };
    const ask = async (line: string, step: string) => {
      await writer.write(new TextEncoder().encode(`${line}\r\n`));
      return reply(step);
    };
    const must = async (got: Promise<number>, want: number, step: string) => {
      const said = await got;
      if (said !== want) throw new Error(`mail server said ${said} at ${step}`);
    };
    const domain = from.split("@")[1]!;
    await must(reply("hello"), 220, "hello");
    await must(ask(`EHLO ${domain}`, "hello"), 250, "hello");
    await must(ask(`AUTH PLAIN ${base64(`\0${user}\0${password.replace(/\s/g, "")}`)}`, "login"), 235, "login"); // Google shows app passwords with spaces
    try {
      for (const [i, { to, subject, text }] of letters.entries()) {
        if (!plainAddress(to)) continue;
        // One refused address must not stop the others.
        const steps: [string, number][] = [[`MAIL FROM:<${from}>`, 250], [`RCPT TO:<${to}>`, 250], ["DATA", 354], [[
          `From: EHS Expert Zone <${from}>`, `To: <${to}>`, `Subject: =?UTF-8?B?${base64(subject)}?=`, `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
          `Message-ID: <${crypto.randomUUID()}@${domain}>`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "Auto-Submitted: auto-generated",
          "", base64(text).replace(/.{76}/g, "$&\r\n"), ".",
        ].join("\r\n"), 250]];
        results[i] = true;
        for (const [line, want] of steps) {
          const said = await ask(line, "message").catch((error) => { results[i] = false; throw error; });
          if (said !== want) {
            results[i] = false;
            console.error(`mail server said ${said} to one email`);
            await must(ask("RSET", "reset"), 250, "reset");
            break;
          }
        }
      }
    } catch (error) {
      console.error("mail stopped early:", (error as Error).message); // what was sent stays marked as sent
    }
    await writer.write(new TextEncoder().encode("QUIT\r\n")).catch(() => {});
    return results;
  } finally {
    clearTimeout(timer);
    await socket.close().catch(() => {});
  }
}

/** False when the email could not be handed over. The code and password are never logged. */
export async function sendLoginCode(env: Mail, to: string, code: string): Promise<boolean> {
  return sendAll(env, [{ to, subject: `${code} is your EHS Expert Zone login code`,
    text: `Your login code is ${code}\n\nIt works once, for 10 minutes. If you did not ask for it, ignore this email. We will never ask you for this code.\n` }])
    .then(([sent]) => sent === true, (error) => {
      console.error("mail not sent:", (error as Error).message);
      return false;
    });
}
