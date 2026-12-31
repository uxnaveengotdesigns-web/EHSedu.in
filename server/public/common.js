export const $ = (q, at = document) => at.querySelector(q);
/** Makes an element. Text is always set as text, so nothing a person typed can run as code. */
export function el(tag, props = {}, ...kids) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids.filter((k) => k !== null && k !== undefined));
  return node;
}
export const rupees = (paise) => "₹" + (paise / 100).toLocaleString("en-IN");
const IST = "Asia/Kolkata";
export const when = (t) => new Date(t).toLocaleString("en-IN", { timeZone: IST, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
export const clock = (t) => new Date(t).toLocaleTimeString("en-IN", { timeZone: IST, hour: "numeric", minute: "2-digit" });
export const date = (t) => new Date(t).toLocaleDateString("en-IN", { timeZone: IST, day: "numeric", month: "long", year: "numeric" });
export async function call(path, body, words = {}) {
  let reply;
  try { reply = await fetch(path, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); } catch { throw new Error("No connection. Check your internet and try again."); }
  const data = await reply.json().catch(() => ({}));
  if (reply.ok) return data;
  throw Object.assign(new Error(words[data.error] ?? "Something went wrong. Try again."), { status: reply.status, code: data.error });
}
