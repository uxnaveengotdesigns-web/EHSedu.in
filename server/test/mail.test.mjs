// The server on MAIL_BASE runs without SHOW_CODES and talks to the pretend mail server below.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test, before, after } from "node:test";

const got = [];
let refuseLogin = false;
const server = createServer((s) => {
  let buffer = "", inMessage = false; const mail = { said: [] };
  s.on("error", () => {});
  s.write("220 pretend\r\n");
  s.on("data", (d) => {
    buffer += d;
    for (let end; (end = buffer.indexOf(inMessage ? "\r\n.\r\n" : "\r\n")) >= 0; ) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + (inMessage ? 5 : 2));
      if (inMessage) { mail.message = line; got.push(mail); inMessage = false; s.write("250 ok\r\n"); continue; }
      mail.said.push(line);
      if (line.startsWith("EHLO")) s.write("250-pretend\r\n250-SIZE 100\r\n250 AUTH PLAIN\r\n");
      else if (line.startsWith("AUTH")) s.write(refuseLogin ? "535 no\r\n" : "235 ok\r\n");
      else if (line === "DATA") { inMessage = true; s.write("354 go\r\n"); }
      else if (line === "QUIT") s.end("221 bye\r\n");
      else s.write("250 ok\r\n");
    }
  });
});
before(() => new Promise((r) => server.listen(Number(process.env.MAIL_PORT), r)));
after(() => server.close());
const post = (path, body) => fetch(process.env.MAIL_BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("the emailed code logs the person in, and the website never shows it", async () => {
  const start = await post("/api/login/start", { email: "mail@s.test" });
  assert.deepEqual([start.status, await start.json()], [200, { sent: true }]);
  const [mail] = got;
  assert.ok(mail.said.includes("RCPT TO:<mail@s.test>"));
  assert.equal(Buffer.from(mail.said.find((l) => l.startsWith("AUTH")).slice(11), "base64").toString(), "\0sender@x.test\0abcdefgh");
  const text = Buffer.from(mail.message.split("\r\n\r\n")[1], "base64").toString();
  const code = text.match(/\d{6}/)[0];
  assert.equal((await post("/api/login/finish", { email: "mail@s.test", code })).status, 200);
});
test("an address cannot smuggle in extra lines or people", async () => {
  const before = got.length;
  for (const email of ["a@s.test>\r\nRCPT TO:<b@s.test", "a@s.test,b@s.test", "a b@s.test"])
    assert.equal((await post("/api/login/start", { email })).status, 503);
  assert.equal(got.length, before);
});
test("a refused mail login is reported, not hidden", async () => {
  refuseLogin = true;
  const r = await post("/api/login/start", { email: "other@s.test" });
  assert.deepEqual([r.status, await r.json()], [503, { error: "email_not_sent" }]);
});
