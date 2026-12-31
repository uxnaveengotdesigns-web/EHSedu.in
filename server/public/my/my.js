import { $, el, rupees, when, clock, call as plainCall } from "/common.js";
const WORDS = {
  wrong_code: "That code is wrong or too old. Try again or ask for a new one.", too_many_codes: "Five codes were sent this hour. Wait a while and try again.", email_not_sent: "The code could not be emailed. Check the address and try again.",
  already_requested: "You already asked for a refund for this seat.", already_decided: "The team already decided this. Reload the page.", seat_not_found: "This seat is no longer active. Reload the page.", reason_needed: "Write a reason.",
  too_early: "The class opens 30 minutes before it starts. Come back then.", no_link_yet: "The team has not added the class link yet. Try again in a few minutes.", class_is_over: "This class is over.", class_not_found: "This class was changed. Reload the page.",
  person_name_missing: "Write your name.", letter_already_sent: "Your letter is already sent. Reply to its email if the name is wrong.",
};
const call = (path, body) => plainCall(path, body, WORDS);
const query = new URLSearchParams(location.search), receipt = query.get("receipt"), letterAsked = query.get("letter");

const show = (name) => { $("#login").hidden = name !== "login"; $("#mine").hidden = $("header").hidden = name !== "mine"; };
const button = (text, onclick) => el("button", { type: "button", textContent: text, onclick });

async function load(said = "") {
  let data;
  try { data = await call("/api/my"); } catch (e) { show("login"); if (e.status !== 401) $("#login-problem").textContent = e.message; return; }
  if (/^[0-9a-f-]{36}$/.test(receipt ?? "")) { location.replace(`/my/receipt/?id=${receipt}`); return; }
  if (/^[0-9a-f-]{36}$/.test(letterAsked ?? "")) { location.replace(`/my/letter/?id=${letterAsked}`); return; }
  show("mine"); $("#who").textContent = data.profile.email; $("#said").textContent = said;
  $("#courses").replaceChildren(...(data.payments.length ? data.payments.map((p) => card(p, data)) : [el("p", { textContent: "No bookings with this email yet." })]));
}
function card(p, data) {
  const refund = data.refunds.find((r) => r.payment_id === p.id), active = p.seat_status === "active";
  const classes = active ? data.classes.filter((c) => c.batch_id === p.batch_id) : [];
  const letter = active ? data.letters.find((l) => l.seat_id === p.seat_id) : null, zoomName = `${data.profile.full_name || "Learner"} ${p.code}`;
  const next = classes.find((c) => c.status === "scheduled" && new Date(c.ends_at) > Date.now()), open = next && new Date(next.starts_at) - Date.now() <= 30 * 60000;
  const state = p.status === "needs_review" ? "being checked" : active ? "booked" : p.seat_status === "refunded" ? "seat closed" : "batch cancelled";
  const news = !refund ? "" : {
    requested: "Refund request sent. The team will email you the decision.", declined: `Refund not approved. Reason: ${refund.decision_reason}`,
    approved: `Refund of ${rupees(refund.amount_paise)} approved. It is on its way.`, processed: refund.amount_paise ? `Refund of ${rupees(refund.amount_paise)} sent on ${when(refund.processed_at)}.` : "",
  }[refund.status];
  return el("div", { className: "card" },
    el("div", { className: "line" }, el("h3", { textContent: p.receipt ? `${p.receipt.course}, ${p.receipt.batch}` : "Payment received" }), el("span", { className: active ? "tag open" : "tag", textContent: state })),
    el("p", { textContent: p.status === "needs_review" ? `We received ${rupees(p.amount_paise)} and are checking it. Please do not pay again.` : `Paid ${rupees(p.amount_paise)} on ${when(p.paid_at)}.` }),
    classes.length ? el("ul", { className: "classes" }, ...classes.map((c) => el("li", {}, el("span", { textContent: `Class ${c.number}: ${when(c.starts_at)} to ${clock(c.ends_at)}` }), c.status === "cancelled" ? el("span", { className: "quiet", textContent: "cancelled" }) : c.attended === null ? null : el("span", { className: c.attended ? "tag open" : "tag", textContent: c.attended ? "attended" : "not attended" })))) : null,
    next ? el("p", {}, "In Zoom, set your name to ", el("strong", { textContent: zoomName }), ". We use the number to mark your attendance.") : null,
    next ? el("div", { className: "line" }, open ? el("button", { type: "button", className: "main", textContent: `Join class ${next.number}`, onclick: () => join(next) }) : el("span", { className: "quiet", textContent: `The join button appears here 30 minutes before class ${next.number}.` })) : null,
    letter?.decision === "send" ? el("p", {}, el("a", { className: "main", href: `/my/letter/?id=${p.seat_id}`, textContent: "Open my completion letter" })) : letter ? el("p", { textContent: `No completion letter for now. Reason: ${letter.reason}` }) : null,
    active && letter?.decision !== "send" ? el("div", { className: "line" }, el("span", { textContent: `Name on your completion letter: ${p.letter_name || data.profile.full_name || "not set"}` }), button("Change name", () => rename(p, data))) : null,
    news ? el("p", { textContent: news }) : null,
    el("div", { className: "line" }, p.receipt_number ? el("a", { href: `/my/receipt/?id=${p.id}`, textContent: `Receipt ${p.receipt_number}` }) : null,
      active && refund?.status === "requested" ? button("Take back my refund request", async () => { try { await call("/api/do/withdraw_refund", { refund: refund.id }); await load("Request taken back. You keep your seat."); } catch (e) { $("#said").textContent = e.message; } }) : null,
      active && refund?.status !== "requested" ? button("Cancel and ask for a refund", () => askRefund(p)) : null));
}
async function join(c) {
  try { const { result } = await call("/api/do/join_class", { session: c.id }); location.href = result; } catch (e) { $("#said").textContent = e.message; }
}
function rename(p, data) {
  const box = $("#name-box"), form = $("form", box), problem = $("[role=alert]", box);
  problem.textContent = ""; form.elements.name.value = p.letter_name || data.profile.full_name || "";
  form.onsubmit = async (e) => { e.preventDefault(); try { await call("/api/do/set_letter_name", { seat: p.seat_id, name: form.elements.name.value }); box.close(); await load("Name saved."); } catch (err) { problem.textContent = err.message; } };
  box.showModal();
}
$("#name-close").onclick = () => $("#name-box").close();
function askRefund(p) {
  const box = $("#refund-box"), form = $("form", box), problem = $("[role=alert]", box), go = $("#send");
  form.reset(); problem.textContent = ""; go.disabled = false;
  form.onsubmit = async (e) => {
    e.preventDefault(); go.disabled = true;
    try { await call("/api/do/request_refund", { seat: p.seat_id, reason: form.elements.reason.value }); box.close(); await load("Refund request sent."); } catch (err) { problem.textContent = err.message; } finally { go.disabled = false; }
  };
  box.showModal();
}
$("#close").onclick = () => $("#refund-box").close();

const askForm = $("#ask-code"), codeForm = $("#give-code");
askForm.onsubmit = async (e) => {
  e.preventDefault(); const go = $("button", askForm), email = askForm.elements.email.value.trim(); go.disabled = true; $("#login-problem").textContent = "";
  try {
    const { code } = await call("/api/login/start", { email });
    askForm.hidden = true; codeForm.hidden = false; codeForm.elements.code.focus();
    $("#sent-to").textContent = code ? `Test mode. Your code is ${code}.` : `We emailed a code to ${email}. It works for 10 minutes.`;
  } catch (err) { $("#login-problem").textContent = err.message; } finally { go.disabled = false; }
};
const back = () => { askForm.hidden = false; codeForm.hidden = true; $("#login-problem").textContent = ""; };
codeForm.onsubmit = async (e) => {
  e.preventDefault(); $("#login-problem").textContent = "";
  try { await call("/api/login/finish", { email: askForm.elements.email.value.trim(), code: codeForm.elements.code.value }); codeForm.reset(); back(); await load(); } catch (err) { $("#login-problem").textContent = err.message; }
};
$("#again").onclick = back;
$("#out").onclick = async () => { await call("/api/logout", {}).catch(() => {}); show("login"); };
load();
// Someone waiting on this page for class to open sees the button without reloading.
setInterval(() => { if (!document.hidden && !$("#mine").hidden && !$("dialog[open]")) load($("#said").textContent); }, 120000);
