// A pretend mail server that keeps what it is given.
import { createServer } from "node:net";

export function pretendMail() {
  const got = [], rules = { refuseLogin: false, refuseTo: "" };
  const server = createServer((s) => {
    let buffer = "", inMessage = false; let mail = { said: [] };
    s.on("error", () => {});
    s.write("220 pretend\r\n");
    s.on("data", (d) => {
      buffer += d;
      for (let end; (end = buffer.indexOf(inMessage ? "\r\n.\r\n" : "\r\n")) >= 0; ) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + (inMessage ? 5 : 2));
        if (inMessage) { mail.message = line; got.push(mail); mail = { said: [] }; inMessage = false; s.write("250 ok\r\n"); continue; }
        mail.said.push(line);
        if (line.startsWith("EHLO")) s.write("250-pretend\r\n250-SIZE 100\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH")) s.write(rules.refuseLogin ? "535 no\r\n" : "235 ok\r\n");
        else if (rules.refuseTo && line.includes(rules.refuseTo)) s.write("550 no such person\r\n");
        else if (line === "RSET") { mail = { said: [] }; s.write("250 ok\r\n"); }
        else if (line === "DATA") { inMessage = true; s.write("354 go\r\n"); }
        else if (line === "QUIT") s.end("221 bye\r\n");
        else s.write("250 ok\r\n");
      }
    });
  });
  /** Every email kept so far, readable. */
  const letters = () => got.map((m) => ({
    to: m.said.findLast((l) => l.startsWith("RCPT")).slice(9, -1),
    subject: Buffer.from(m.message.match(/Subject: =\?UTF-8\?B\?(.*)\?=/)[1], "base64").toString(),
    text: Buffer.from(m.message.split("\r\n\r\n")[1], "base64").toString(),
  }));
  return { got, rules, server, letters };
}
