// Puts the server online. Any of these settings saved as Cloudflare build secrets are handed to the site as secrets.
// Prints names only, never values. Settings that are not found here keep whatever the site already has.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const names = ["LOGIN_SECRET", "MAIL_USER", "MAIL_PASSWORD", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"];
const found = Object.fromEntries(names.filter((n) => process.env[n]?.trim()).map((n) => [n, process.env[n].trim()]));
const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => !names.includes(n)));
const folder = mkdtempSync(join(tmpdir(), "ehs-"));
const file = join(folder, "secrets.json");
const args = ["wrangler", "deploy", ...process.argv.slice(2)];
console.log(`Settings found: ${Object.keys(found).join(", ") || "none"}`);
let status = 1;
try {
  if (Object.keys(found).length) {
    writeFileSync(file, JSON.stringify(found), { mode: 0o600 });
    args.push("--secrets-file", file);
  }
  status = spawnSync("npx", args, { stdio: "inherit", env }).status ?? 1;
} finally {
  rmSync(folder, { recursive: true, force: true });
}
process.exit(status);
