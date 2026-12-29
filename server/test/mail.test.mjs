import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { sendLoginCode } from "../src/mail.ts";

test("the login code goes to the right person, and a refusal is noticed", async () => {
  let got, answer = 201;
  const brevo = createServer((q, a) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { got = { key: q.headers["api-key"], ...JSON.parse(b) }; a.writeHead(answer).end("{}"); }); });
  await new Promise((r) => brevo.listen(0, r));
  const env = { BREVO_KEY: "k", MAIL_FROM: "from@x.test", MAIL_URL: `http://localhost:${brevo.address().port}` };
  assert.equal(await sendLoginCode(env, "to@x.test", "012345"), true);
  assert.deepEqual([got.key, got.to, got.sender.email], ["k", [{ email: "to@x.test" }], "from@x.test"]);
  assert.match(got.textContent, /012345/);
  answer = 401;
  assert.equal(await sendLoginCode(env, "to@x.test", "012345"), false);
  assert.equal(await sendLoginCode({}, "to@x.test", "012345"), false);
  brevo.close();
});
