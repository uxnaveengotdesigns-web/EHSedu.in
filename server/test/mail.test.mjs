// The server on MAIL_BASE runs without SHOW_CODES and talks to the pretend mail server below.
import assert from "node:assert/strict";
import { test, before, after } from "node:test";

import { pretendMail } from "./pretend-mail.mjs";

const { got, server, rules } = pretendMail();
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
  rules.refuseLogin = true;
  const r = await post("/api/login/start", { email: "other@s.test" });
  assert.deepEqual([r.status, await r.json()], [503, { error: "email_not_sent" }]);
});
