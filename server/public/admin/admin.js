import { matchLearners, readReport } from "/admin/zoom.js";
const $ = (q, at = document) => at.querySelector(q);
const WORDS = {
  not_set_up: "The server is not fully set up yet. LOGIN_SECRET is missing in Cloudflare.",
  wrong_code: "That code is wrong or too old. Try again or ask for a new one.", too_many_codes: "Five codes were sent this hour. Wait a while and try again.",
  email_not_sent: "The code could not be emailed. Email may not be set up yet.", bad_email: "Check the email address.",
  not_allowed: "Your login cannot do this.", staff_only: "This page is for staff only.", owner_only: "Only the owner can do this.",
  no_price: "Set a price first. Only the owner can.", no_sessions: "Add at least one class first.", not_a_draft: "This batch is already open or cancelled.",
  enrolment_already_closed: "Sales for this batch would already be closed. Move class 1 later.", date_in_past: "A class date is in the past.",
  end_before_start: "A class ends before it starts.", class_too_long: "A class is longer than 12 hours. Check the times.", date_missing: "Fill in the date and times.",
  name_missing: "Give the batch a name.", too_soon: "Class 1 is too soon. Course sales stop 24 hours before it.", class_is_over: "This class is already over.",
  reason_needed: "Write a reason.", cannot_cancel: "This batch is already cancelled.", check_your_input: "Check what you typed.",
};
Object.assign(WORDS, {
  already_requested: "A refund for this payment is already open or done.", already_decided: "This was already decided. Reload the page.", wrong_refund_amount: "The refund must be more than zero and not more than what is left of the payment.",
  seat_not_found: "This seat is no longer active.", reference_needed: "Write the payment reference, such as the UPI reference number.", reference_used: "This reference is already recorded for another payment.",
  already_has_seat: "This person already has a seat in that batch.", batch_full: "That batch is full.", batch_not_open: "That batch is not open yet, or it was cancelled.", classes_over: "All classes in that batch are over.",
  person_name_missing: "Write the learner's name.", wrong_amount: "Check the amount.", age_not_confirmed: "Confirm that the learner is 18 or older.", check_phone: "Check the phone number. Use 10 digits, or start with + and the country code.",
  not_in_review: "This payment is already settled. Reload the page.", cannot_mark_paid: "Razorpay may still be sending this refund, so it cannot be marked as paid by hand.", cannot_retry: "This refund is already on its way.", batch_not_cancelled: "Only a cancelled batch can be refunded in one go.",
});
Object.assign(WORDS, {
  bad_link: "That is not a Zoom or Google Meet link. Paste the full link, starting with https://.", class_not_found: "This class was cancelled or changed. Reload the page.", class_not_over: "Wait until the class is over.", seat_not_in_session: "One learner is no longer in this batch. Reload the page.",
  classes_not_over: "The last class is not over yet.", attendance_missing: "Add attendance for every class first.", no_letters_here: "Letters are only for course batches that are not cancelled.", letter_not_ready: "Prepare the letters first.",
  did_not_attend: "This learner did not attend any class, so no letter can be sent.", signatory_missing: "First add who signs the letters. The owner does this under Receipt and letter details.", seat_not_active: "This seat is no longer active.",
});
const PAY = { created: "not paid", failed: "failed", paid: "paid", needs_review: "needs review" };
const explain = (e) => (e.error === "time_clash" ? `Same time as another class${e.with ? `: ${e.with}` : ""}. Nothing was saved.` : WORDS[e.error] ?? "Something went wrong. Nothing was saved. Try again.");

async function call(path, body) {
  let reply;
  try {
    reply = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  } catch { throw new Error("No connection. Check your internet and try again."); }
  const data = await reply.json().catch(() => ({}));
  if (reply.ok) return data;
  if (reply.status === 401 && data.error === "please_log_in") show("login");
  throw Object.assign(new Error(explain(data)), { status: reply.status });
}

/** Makes an element. Text is always set as text, so nothing a person typed can run as code. */
function el(tag, props = {}, ...kids) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids.filter((k) => k !== null && k !== undefined));
  return node;
}
const button = (text, onclick, className = "") => el("button", { type: "button", textContent: text, onclick, className });
const rupees = (paise) => "₹" + (paise / 100).toLocaleString("en-IN");
const IST = "Asia/Kolkata";
const when = (t) => new Date(t).toLocaleString("en-IN", { timeZone: IST, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
const clock = (t) => new Date(t).toLocaleTimeString("en-IN", { timeZone: IST, hour: "numeric", minute: "2-digit" });
const day = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: IST });
const hhmm = (t) => new Date(t).toLocaleTimeString("en-GB", { timeZone: IST, hour: "2-digit", minute: "2-digit" });
const toTime = (date, time) => `${date}T${time}:00+05:30`;

let data;
function show(name) {
  $("#login").hidden = name !== "login"; $("header").hidden = name === "login"; $("#admin").hidden = name !== "admin"; $("#batch").hidden = name !== "batch";
  if (name === "login") $("dialog").open && $("dialog").close();
}
let page = null; // the batch shown on its own page, if any
async function load(message = "") {
  try { data = await call("/api/admin"); } catch (e) {
    if (e.status === 403) { show("login"); $("#login-problem").textContent = "This login is not a staff login."; await call("/api/logout", {}).catch(() => {}); }
    else if (e.status !== 401) { show("login"); $("#login-problem").textContent = e.message; }
    return;
  }
  show("admin");
  $("#who").textContent = `${data.me.email} (${data.me.role})`;
  $("#said").textContent = message;
  draw();
  if (page) await drawPage(message);
  if (data.emails_waiting) tellEveryone(data.emails_waiting);
}
let telling = false;
/** A large group takes a little while. Keeps going while this page is open; the hourly run finishes the rest. */
async function tellEveryone(waiting) {
  if (telling) return;
  telling = true;
  try {
    while (waiting) { $("#sending").textContent = `Sending ${waiting} ${waiting === 1 ? "email" : "emails"}…`; const left = (await call("/api/admin/emails", {})).waiting; if (left >= waiting) break; waiting = left; }
  } catch { /* the hourly run picks it up */ } finally { telling = false; $("#sending").textContent = ""; }
}

function field(f) {
  if (f.type === "note") return el("p", { textContent: f.label });
  const input = f.options ? el("select", {}, ...f.options.map(([value, text]) => el("option", { value, textContent: text }))) : el("input", { type: f.type ?? "text" });
  input.name = f.name;
  if (f.type === "checkbox") input.checked = !!f.value; else if (f.value !== undefined) input.value = f.value;
  for (const k of ["required", "min", "step", "maxLength"]) if (f[k] !== undefined) input[k] = f[k];
  return f.type === "checkbox" ? el("label", { className: "tick" }, input, f.label) : el("label", {}, f.label, input);
}
/** Opens a form. It stays open with the reason if the server says no. */
function ask(title, fields, saveText, save) {
  const box = $("dialog"), form = $("form", box), problem = $("[role=alert]", box), go = $("#save");
  $("h2", box).textContent = title; $("#fields").replaceChildren(...fields.map((f) => (f instanceof Node ? f : field(f))));
  problem.textContent = ""; go.textContent = saveText; go.disabled = false;
  form.onsubmit = async (e) => {
    e.preventDefault(); go.disabled = true; problem.textContent = "";
    try { const said = await save(Object.fromEntries(new FormData(form)), form); box.close(); await load(said); }
    catch (err) { problem.textContent = err.message; } finally { go.disabled = false; }
  };
  box.showModal();
}
$("#close").onclick = () => $("dialog").close();

const priceFields = (paise) => [{ name: "rupees", label: "Price in rupees", type: "number", min: 1, step: "0.01", value: paise ? paise / 100 : "", required: true }];
const toPaise = (v) => Math.round(Number(v.rupees) * 100);

function draw() {
  const owner = data.me.role === "owner";
  $("#courses").replaceChildren(...(data.courses.length ? data.courses.map((c) => el("div", { className: "card" },
    el("div", { className: "line" }, el("h3", { textContent: c.title }), el("span", { className: "tag", textContent: c.kind }), el("span", { className: c.published ? "tag open" : "tag", textContent: c.published ? "on the website" : "hidden" })),
    el("p", { textContent: `Price: ${c.price_paise ? rupees(c.price_paise) : "not set"}. Waiting list: ${c.waiting}.` }),
    el("div", { className: "line" },
      button("Edit", () => ask("Edit course", [{ name: "title", label: "Name", value: c.title, required: true, maxLength: 120 }, { name: "summary", label: "Short description", value: c.summary, maxLength: 500 }, { name: "published", label: "Show on the website", type: "checkbox", value: c.published }], "Save",
        async (v) => { await call("/api/admin/course", { id: c.id, title: v.title, summary: v.summary, published: v.published === "on" }); return "Course saved."; })),
      owner ? button("Set price", () => ask(`Price of ${c.title}`, [...priceFields(c.price_paise), { type: "note", label: "People who already paid are not affected." }], "Save price",
        async (v) => { await call("/api/do/set_course_price", { course: c.id, paise: toPaise(v) }); return "Price saved."; })) : null))) : [el("p", { textContent: "No courses yet. Add one to start." })]));
  $("#add-batch").disabled = !data.courses.length;
  drawMoney(owner);
  $("#batches").replaceChildren(...(data.batches.length ? data.batches.map((b) => batchCard(b, owner)) : [el("p", { textContent: "No batches yet." })]));
}

const who = (x) => x.full_name || x.email;
const reasonField = { name: "reason", label: "Note, shown to the learner", required: true, maxLength: 300 };
const line = (text, ...rest) => el("li", {}, el("span", { textContent: text }), ...rest);

function drawMoney(owner) {
  const review = data.payments.filter((p) => p.status === "needs_review" && !p.has_refund);
  const asked = data.refunds.filter((r) => r.status === "requested"), stuck = data.refunds.filter((r) => r.status === "approved" && (r.by_hand_ok || r.source === "direct"));
  const cancelled = data.batches.filter((b) => b.status === "cancelled" && asked.some((r) => r.batch_id === b.id));
  const wait = owner ? null : el("p", { className: "quiet", textContent: "Waiting for the owner." });
  const cards = [
    ...cancelled.map((b) => { const n = asked.filter((r) => r.batch_id === b.id).length; return el("div", { className: "card" }, el("h3", { textContent: `${b.name} was cancelled` }), el("p", { textContent: `${n} ${n === 1 ? "refund is" : "refunds are"} waiting. You can approve all of them in full together.` }),
      wait?.cloneNode(true) ?? button(`Refund all ${n} in full`, () => ask(`Refund everyone in ${b.name}?`, [{ type: "note", label: `${n} full refunds, ${rupees(asked.filter((r) => r.batch_id === b.id).reduce((t, r) => t + r.paid_paise - r.already_paise, 0))} in total. This cannot be undone.` }, { ...reasonField, value: "Batch cancelled" }], "Approve all",
        async (v) => `${(await call("/api/do/approve_batch_refunds", { batch: b.id, reason: v.reason })).result} refunds approved.`), "main")); }),
    ...asked.map((r) => { const left = r.paid_paise - r.already_paise; return el("div", { className: "card" }, el("h3", { textContent: `Refund request: ${who(r)}` }),
      el("p", { textContent: `${r.batch}. Paid ${rupees(r.paid_paise)} on ${when(r.paid_at)}. Classes held: ${r.classes_held} of ${r.classes_total}, attended: ${r.attended}.` }), el("p", { textContent: `Reason: ${r.reason}` }), el("p", { className: "quiet", textContent: [r.email, r.phone].filter(Boolean).join(" · ") }),
      wait?.cloneNode(true) ?? el("div", { className: "line" },
        button("Approve", () => ask(`Approve refund for ${who(r)}`, [{ name: "rupees", label: `Amount in rupees (up to ${left / 100})`, type: "number", min: 1, step: "0.01", value: left / 100, required: true }, reasonField,
          { type: "note", label: `The seat closes at once and goes back on sale. ${r.source === "direct" ? "This was paid directly, so you must send the money yourself." : "Razorpay sends the money back."}` }], "Approve refund",
          async (v) => { await call("/api/do/decide_refund", { refund: r.id, approve: true, amount: toPaise(v), reason: v.reason }); return "Refund approved. The learner will be told."; }), "main"),
        button("Decline", () => ask(`Decline refund for ${who(r)}`, [{ type: "note", label: "The learner keeps the seat." }, reasonField], "Decline",
          async (v) => { await call("/api/do/decide_refund", { refund: r.id, approve: false, amount: null, reason: v.reason }); return "Refund declined. The learner will be told."; })))); }),
    ...stuck.map((r) => el("div", { className: "card" }, el("h3", { textContent: r.source === "direct" ? `Pay back ${rupees(r.amount_paise)} to ${who(r)}` : `Refund to ${who(r)} was not sent` }),
      el("p", { textContent: r.source === "direct" ? `Paid by ${r.method}. Send ${rupees(r.amount_paise)} yourself, then record the reference here.` : `Razorpay said: ${r.problem}` }), el("p", { className: "quiet", textContent: [r.email, r.phone].filter(Boolean).join(" · ") }),
      wait?.cloneNode(true) ?? el("div", { className: "line" }, r.source === "razorpay" ? button("Try again", async () => { try { await call("/api/do/retry_refund", { refund: r.id }); await load("Trying again. Reload in a minute to see the result."); } catch (e) { $("#said").textContent = e.message; } }, "main") : null,
        button("Mark as paid back", () => ask(`Paid back ${rupees(r.amount_paise)} to ${who(r)}?`, [{ name: "reference", label: "Payment reference, shown to the learner", required: true, maxLength: 100 }, { type: "note", label: "Do this only after you have sent the money." }], "Mark as paid back",
          async (v) => { await call("/api/do/mark_refund_paid", { refund: r.id, reference: v.reference }); return "Refund finished. The learner will be told."; }))))),
    ...data.batches.filter((b) => b.sold && b.status !== "cancelled").flatMap((b) => {
      const kind = data.courses.find((c) => c.id === b.course_id).kind, due = data.sessions.filter((s) => s.batch_id === b.id && s.status === "scheduled" && new Date(s.ends_at) <= Date.now() && !s.attendance_at);
      const soon = data.sessions.find((s) => s.batch_id === b.id && s.status === "scheduled" && !s.meeting_ref && new Date(s.ends_at) > Date.now() && new Date(s.starts_at) < Date.now() + 2 * 864e5);
      return [
        soon ? el("div", { className: "card" }, el("h3", { textContent: `${b.name}, class ${soon.number} has no link` }), el("p", { textContent: `It starts ${when(soon.starts_at)}. Learners cannot join without it.` }), button("Add the link", () => changeClass(b, soon), "main")) : null,
        kind === "course" && due.length ? el("div", { className: "card" }, el("h3", { textContent: `Add attendance: ${b.name}` }), el("p", { textContent: `Class ${due.map((s) => s.number).join(", ")} ${due.length === 1 ? "is" : "are"} over.` }), button("Add attendance", () => openPage(b.id), "main")) : null,
        b.letters_pending ? el("div", { className: "card" }, el("h3", { textContent: `Letters to decide: ${b.name}` }), el("p", { textContent: `${b.letters_pending} waiting.` }), button("Decide letters", () => openPage(b.id), "main")) : null,
      ].filter(Boolean);
    }),
    ...review.map((p) => { const open = data.batches.filter((b) => ["open", "closed"].includes(b.status) && b.sold < b.seat_limit); return el("div", { className: "card" }, el("h3", { textContent: `Payment without a seat: ${who(p)}` }),
      el("p", { textContent: `${rupees(p.amount_paise)} for ${p.batch}, ${when(p.at)}. Reason: ${p.review_reason.replaceAll("_", " ")}.` }), el("p", { className: "quiet", textContent: p.email }),
      el("div", { className: "line" }, owner && open.length ? button("Give a seat", () => ask(`Seat for ${who(p)}`, [{ name: "batch", label: "Batch", options: open.map((b) => [b.id, `${b.name} (${b.seat_limit - b.sold} free)`]) }, { type: "note", label: "Ask the learner first if this is not the batch they chose." }], "Give this seat",
        async (v) => { await call("/api/do/give_seat", { payment: p.id, batch: v.batch }); return "Seat given. The learner will be told."; }), "main") : null,
        button("Refund", async () => { try { await call("/api/do/open_refund_for_review", { payment: p.id }); await load("Refund request opened. The owner decides it here."); } catch (e) { $("#said").textContent = e.message; } }))); }),
  ];
  $("#todo").hidden = !cards.length; $("#decisions").replaceChildren(...cards);
  $("#csv").hidden = $("#seller").hidden = !owner;
  $("#pay-mode").textContent = `${{ off: "Online payment is off until the Razorpay keys are added.", test: "Razorpay is in test mode. No real money moves.", live: "Razorpay is live." }[data.pay_mode]} Showing the latest 100.${data.emails_failed ? ` ${data.emails_failed} emails could not be sent after five tries.` : ""}`;
  $("#payments").replaceChildren(...(data.payments.length ? data.payments.map((p) => line(
    `${who(p)} · ${p.batch} · ${rupees(p.amount_paise)} · ${when(p.at)}${p.source === "direct" ? ` · paid directly by ${p.method}${p.reference ? `, ref ${p.reference}` : ""}` : ""}${p.refunded_paise ? ` · ${rupees(p.refunded_paise)} paid back` : ""}`,
    el("span", { className: p.status === "paid" ? "tag open" : "tag", textContent: PAY[p.status] }),
    p.receipt_number ? el("a", { href: `/my/receipt/?id=${p.id}`, target: "_blank", textContent: `Receipt ${p.receipt_number}` }) : null,
    p.seat_status === "active" && !data.refunds.some((r) => r.payment_id === p.id && ["requested", "approved"].includes(r.status)) ? button("Ask for refund", () => ask(`Refund request for ${who(p)}`, [{ type: "note", label: "For a learner who asked by phone or WhatsApp. The owner still decides." }, { name: "reason", label: "Reason", required: true, maxLength: 300 }], "Open request",
      async (v) => { await call("/api/do/ask_refund_for", { seat: p.seat_id, reason: v.reason }); return "Refund request opened."; })) : null)) : [line("No payments yet.")]));
  const done = data.refunds.filter((r) => r.status !== "requested").reverse();
  $("#refunds").replaceChildren(...(done.length ? done.map((r) => line(`${who(r)} · ${r.batch}${r.amount_paise ? ` · ${rupees(r.amount_paise)}` : ""}${r.refund_number ? ` · refund ${r.refund_number}` : ""}${r.reference ? ` · ref ${r.reference}` : ""}${r.decision_reason ? ` · ${r.decision_reason}` : ""}`,
    el("span", { className: r.status === "processed" ? "tag open" : "tag", textContent: r.status === "processed" ? "paid back" : r.status !== "approved" ? r.status : r.source === "direct" ? "to pay by hand" : r.by_hand_ok ? "not sent" : r.with_razorpay ? "with Razorpay" : r.problem ? "trying again" : "being sent" }))) : [line("No refunds yet.")]));
}
$("#seller").onclick = () => ask("Receipt and letter details", [{ type: "note", label: "Used on every new receipt and letter. Ones already issued do not change." }, { name: "name", label: "Business or person name", value: data.seller.name, required: true, maxLength: 120 }, { name: "address", label: "Address", value: data.seller.address, maxLength: 300 },
  { name: "email", label: "Email", type: "email", value: data.seller.email, maxLength: 120 }, { name: "phone", label: "Phone", value: data.seller.phone, maxLength: 30 },
  { name: "signatory", label: "Letters are signed by (name)", value: data.seller.signatory, maxLength: 120 }, { name: "signatory_title", label: "Their title, such as Founder and Mentor", value: data.seller.signatory_title, maxLength: 120 }], "Save", async (v) => { await call("/api/admin/seller", v); return "Details saved."; });
const addLearner = (b, course) => ask(`Add a learner to ${b.name}`, [{ type: "note", label: "For someone who paid you directly. They get a seat, a receipt and an email." },
  { name: "name", label: "Full name", required: true, maxLength: 120 }, { name: "email", label: "Email", type: "email", required: true }, { name: "phone", label: "WhatsApp number", type: "tel", required: true, maxLength: 20 },
  { name: "rupees", label: "Amount received in rupees", type: "number", min: 1, step: "0.01", value: (b.price_paise ?? course.price_paise) / 100, required: true }, { name: "method", label: "Paid by", options: [["upi", "UPI"], ["bank", "Bank transfer"], ["cash", "Cash"]] },
  { name: "reference", label: "Payment reference (not needed for cash)", maxLength: 100 }, { name: "age", label: "They confirmed they are 18 or older", type: "checkbox", required: true }], "Add learner",
  async (v) => { await call("/api/do/record_payment", { batch: b.id, email: v.email, name: v.name, phone: v.phone, paise: toPaise(v), method: v.method, reference: v.reference, age_confirmed: v.age === "on" }); return `${v.name} has a seat in ${b.name}.`; });

function batchCard(b, owner) {
  const course = data.courses.find((c) => c.id === b.course_id), classes = data.sessions.filter((s) => s.batch_id === b.id), now = Date.now();
  const closed = b.status === "open" && new Date(b.enrol_closes_at) <= now;
  const notes = [`${course.title}. ${b.sold} of ${b.seat_limit} seats sold. Price: ${rupees(b.price_paise ?? course.price_paise)}${b.price_paise ? " (this batch only)" : ""}.`,
    b.teaching_language ? `Taught in ${b.teaching_language}.` : "", b.status === "cancelled" ? "" : `Sales ${closed ? "closed" : "close"} ${when(b.enrol_closes_at)}.`,
    b.status === "open" && b.public_from && new Date(b.public_from) > now ? `Waiting list only until ${when(b.public_from)}.` : "", b.status === "open" && !course.published ? "The course is hidden, so nobody can see this batch." : ""];
  return el("div", { className: "card" },
    el("div", { className: "line" }, el("h3", { textContent: b.name }), el("span", { className: b.status === "open" && !closed ? "tag open" : "tag", textContent: closed ? "sales closed" : b.status })),
    el("p", { textContent: notes.filter(Boolean).join(" ") }),
    el("ul", { className: "classes" }, ...classes.map((s) => el("li", {}, el("span", { textContent: `Class ${s.number}: ${when(s.starts_at)} to ${clock(s.ends_at)}` }),
      el("span", { className: "quiet", textContent: s.status === "cancelled" ? "cancelled" : new Date(s.ends_at) <= now ? (s.attendance_at ? "attendance saved" : b.sold ? "attendance needed" : "over") : s.meeting_ref ? "link added" : "no link yet" }),
      s.status === "scheduled" && new Date(s.ends_at) > now ? button("Change", () => changeClass(b, s)) : null))),
    el("div", { className: "line" },
      b.sold ? button("Learners, attendance and letters", () => openPage(b.id), "main") : null,
      b.status === "draft" ? button("Open for sale", () => openBatch(b, course), "main") : null,
      owner && ["open", "closed"].includes(b.status) && b.sold < b.seat_limit && classes.some((s) => s.status === "scheduled" && new Date(s.ends_at) > now) ? button("Add learner", () => addLearner(b, course)) : null,
      classes.length ? button("Copy", () => batchForm(b, classes)) : null,
      owner && b.status !== "cancelled" ? button("Set price", () => ask(`Price of ${b.name}`, [...priceFields(b.price_paise ?? course.price_paise), { type: "note", label: "This changes this batch only. People who already paid are not affected." }], "Save price",
        async (v) => { await call("/api/do/set_batch_price", { batch: b.id, paise: toPaise(v) }); return "Price saved."; })) : null,
      owner && b.status !== "cancelled" ? button("Cancel batch", () => ask(`Cancel ${b.name}?`, [{ type: "note", label: `This cannot be undone. ${b.sold} ${b.sold === 1 ? "person" : "people"} will be told, and a refund request opens for each.` }, { name: "reason", label: "Reason, shown to learners", required: true, maxLength: 300 }], "Cancel this batch",
        async (v) => { const { result } = await call("/api/do/cancel_batch", { batch: b.id, reason: v.reason }); return `Batch cancelled. ${result} seats cancelled.`; })) : null));
}
const openBatch = (b, course) => ask(`Open ${b.name} for sale?`, [{ type: "note", label: `${b.seat_limit} seats at ${rupees(b.price_paise ?? course.price_paise)}. ${course.waiting ? `${course.waiting} on the waiting list will get an email and can buy 24 hours before everyone else.` : "Nobody is on the waiting list."}` }], "Open for sale",
  async () => { const { result } = await call("/api/do/open_batch", { batch: b.id }); return `${b.name} is open. ${result} people on the waiting list will be told.`; });

const changeClass = (b, s) => ask(`${b.name}, class ${s.number}`, [
  { name: "date", label: "Date", type: "date", value: day(s.starts_at), required: true }, { name: "from", label: "Starts", type: "time", value: hhmm(s.starts_at), required: true }, { name: "to", label: "Ends", type: "time", value: hhmm(s.ends_at), required: true },
  { name: "link", label: "Zoom or Meet link", type: "url", value: s.meeting_ref ?? "", maxLength: 500 }, { name: "later", label: "Use this link for all later classes in this batch too", type: "checkbox", value: true }, { type: "note", label: "Learners get the link on their page from 30 minutes before the class." }, { type: "note", label: b.sold ? `If you change the time, ${b.sold} learners will be told.` : "Nobody has bought a seat yet." }], "Save",
  async (v) => {
    const starts_at = toTime(v.date, v.from), ends_at = toTime(v.date, v.to);
    const moved = v.date !== day(s.starts_at) || v.from !== hhmm(s.starts_at) || v.to !== hhmm(s.ends_at); // what the person changed, not hidden seconds
    const told = moved ? (await call("/api/do/move_session", { session: s.id, starts_at, ends_at })).result : 0;
    if (v.link.trim() !== (s.meeting_ref ?? "")) await call("/api/do/set_meeting", { session: s.id, link: v.link, later: v.later === "on" });
    return moved ? `Class moved. ${told} learners will be told.` : "Class saved.";
  });

function batchForm(from, classes) {
  const list = el("div"), later = (t) => day(+new Date(t) + 7 * 864e5);
  const renumber = () => [...list.children].forEach((f, i) => { $("legend", f).textContent = `Class ${i + 1}`; $("button", f).hidden = list.children.length === 1; });
  const add = (d = "", a = "10:00", z = "13:00") => {
    const set = el("fieldset", {}, el("legend"), el("div", { className: "pair" }, field({ name: "date", label: "Date", type: "date", value: d, required: true }), field({ name: "from", label: "Starts", type: "time", value: a, required: true }), field({ name: "to", label: "Ends", type: "time", value: z, required: true })), button("Remove", () => { set.remove(); renumber(); }));
    list.append(set); renumber();
  };
  if (classes) classes.forEach((s) => add(later(s.starts_at), hhmm(s.starts_at), hhmm(s.ends_at))); else for (let i = 0; i < 3; i++) add();
  const course = field({ name: "course", label: "Course", options: data.courses.map((c) => [c.id, `${c.title} (${c.kind})`]), value: from?.course_id });
  if (!from) $("select", course).onchange = (e) => {
    const webinar = data.courses.find((c) => c.id === e.target.value).kind === "webinar";
    if ([...list.querySelectorAll("[name=date]")].some((i) => i.value)) return; // never throw away typed dates
    list.replaceChildren(); if (webinar) add("", "19:00", "21:00"); else for (let i = 0; i < 3; i++) add();
  };
  if (!from) queueMicrotask(() => $("select", course).onchange({ target: $("select", course) }));
  ask(from ? `Copy ${from.name}` : "Add batch", [course, { name: "name", label: "Batch name", required: true, maxLength: 80, value: from ? `${from.name} copy` : "" },
    { name: "language", label: "Taught in", options: [["", "Not decided"], ["English", "English"], ["Tamil", "Tamil"], ["Tamil and English", "Tamil and English"]], value: from?.teaching_language ?? "" },
    ...(from ? [{ type: "note", label: "Dates are set one week later. Check them." }] : []), list, button("Add another class", () => add())], "Save as draft",
  async (v, form) => {
    const sessions = [...list.children].map((f) => { const g = (n) => $(`[name=${n}]`, f).value; return { starts_at: toTime(g("date"), g("from")), ends_at: toTime(g("date"), g("to")) }; });
    await call("/api/do/create_batch", { course: v.course, name: v.name, language: v.language, sessions });
    return `${v.name} saved as a draft. Open it when you are ready to sell.`;
  });
}
$("#add-batch").onclick = () => batchForm();
$("#add-course").onclick = () => ask("Add course", [{ name: "kind", label: "Type", options: [["course", "Course (50 seats)"], ["webinar", "Webinar (95 seats)"]] }, { name: "title", label: "Name", required: true, maxLength: 120 }, { name: "summary", label: "Short description", maxLength: 500 }], "Add course",
  async (v) => { await call("/api/admin/course", v); return "Course added. It stays hidden until you show it on the website."; });

// ---- one batch: classes, attendance, letters
async function openPage(id) { page = id; try { await drawPage(); scrollTo(0, 0); } catch (e) { page = null; $("#said").textContent = e.message; } }
$("#back").onclick = () => { page = null; load(); };
async function drawPage(message = "") {
  const b = data.batches.find((x) => x.id === page), course = data.courses.find((c) => c.id === b.course_id), x = await call(`/api/admin/batch?id=${page}`), now = Date.now();
  show("batch"); $("#batch-name").textContent = `${course.title}, ${b.name}`; $("#batch-said").textContent = message;
  const live = x.classes.filter((s) => s.status === "scheduled"), over = live.length && live.every((s) => new Date(s.ends_at) <= now), missing = live.filter((s) => !s.attendance_at);
  $("#batch-classes").replaceChildren(...x.classes.map((s) => { const ended = new Date(s.ends_at) <= now; return line(`Class ${s.number}: ${when(s.starts_at)} to ${clock(s.ends_at)}`,
    el("span", { className: "quiet", textContent: s.status === "cancelled" ? "cancelled" : s.attendance_at ? "attendance saved" : ended ? "attendance needed" : s.meeting_ref ? "link added" : "no link yet" }),
    s.status === "scheduled" && ended ? button(s.attendance_at ? "Change attendance" : "Add attendance", () => takeAttendance(b, s, x), s.attendance_at ? "" : "main") : null,
    s.status === "scheduled" && !ended ? button("Change", () => changeClass(b, s)) : null); }));
  const prepared = x.learners.some((l) => l.decision), full = x.learners.filter((l) => l.decision === "pending" && l.sessions_attended === l.sessions_total && l.sessions_total > 0).length;
  $("#batch-note").textContent = course.kind !== "course" ? "Webinars have no letters." : !over ? "Letters open after the last class." : missing.length ? "Add attendance for every class to open the letters." : `A class counts when the learner stayed for ${x.percent}% of it.`;
  $("#batch-actions").replaceChildren(...[
    course.kind === "course" && over && !missing.length && x.learners.some((l) => !l.decision) ? button("Prepare letters", async () => { try { await call("/api/do/prepare_letters_now", { batch: b.id }); await load("Letters are ready for your decision."); } catch (e) { $("#batch-said").textContent = e.message; } }, "main") : null,
    full && !missing.length ? button(`Send to all ${full} with full attendance`, () => ask("Send letters", [{ type: "note", label: `${full} learners attended every class. Each gets a letter and an email. A sent letter cannot be taken back.` }], `Send ${full} letters`, async () => `${(await call("/api/do/send_full_letters", { batch: b.id })).result} letters sent.`), "main") : null].filter(Boolean));
  const cell = (l, s) => { const a = x.attendance.find((y) => y.seat_id === l.seat && y.session_id === s.id); return el("td", { title: a?.correction_reason ? `Corrected: ${a.correction_reason}` : "", textContent: !s.attendance_at ? "–" : `${a?.counted ? "Yes" : "No"}, ${a?.minutes ?? 0} min${a?.correction_reason ? " *" : ""}` }); };
  $("#learners").replaceChildren(el("thead", {}, el("tr", {}, ...["Learner", "Zoom number", ...live.map((s) => `Class ${s.number}`), "Letter"].map((t) => el("th", { scope: "col", textContent: t })))),
    el("tbody", {}, ...x.learners.map((l) => el("tr", {}, el("td", {}, el("strong", { textContent: l.name }), el("br"), el("span", { className: "quiet", textContent: [l.email, l.phone].filter(Boolean).join(" · ") })), el("td", { textContent: l.code }), ...live.map((s) => cell(l, s)),
      el("td", {}, ...letterCell(l, missing.length > 0))))));
}
function letterCell(l, missing) {
  if (!l.decision) return ["–"];
  if (l.decision === "send") return [el("a", { href: `/my/letter/?id=${l.seat}`, target: "_blank", textContent: `Letter ${l.letter_number}` }), " ", button("Fix name", () => ask(`Name on ${l.name}'s letter`, [{ name: "name", label: "Name", value: l.letter_name ?? l.name, required: true, maxLength: 120 }, { type: "note", label: "The letter changes at once. No new email is sent." }], "Save name",
    async (v) => { await call("/api/do/correct_letter_name", { seat: l.seat, name: v.name }); return "Name corrected."; }))];
  const all = l.sessions_attended === l.sessions_total, count = `${l.sessions_attended} of ${l.sessions_total}`;
  const send = l.sessions_attended && !missing ? button("Send", () => ask(`Send ${l.name}'s letter`, [{ type: "note", label: `Attended ${count} classes. The letter says so. It cannot be taken back.` }, ...(all ? [] : [{ name: "reason", label: "Why send it anyway? Only staff see this.", required: true, maxLength: 300 }])], "Send letter",
    async (v) => { await call("/api/do/decide_letter", { seat: l.seat, send: true, reason: v.reason ?? null }); return `Letter sent to ${l.name}.`; }), "main") : null;
  const hold = l.decision === "pending" && !missing ? button("Do not send", () => ask(`No letter for ${l.name}?`, [{ type: "note", label: `Attended ${count} classes. You can still send it later.` }, { name: "reason", label: "Reason, shown to the learner", required: true, maxLength: 300 }], "Do not send",
    async (v) => { await call("/api/do/decide_letter", { seat: l.seat, send: false, reason: v.reason }); return `${l.name} will be told.`; })) : null;
  return [l.decision === "withhold" ? `Not sent: ${l.reason} ` : `${count} `, send, " ", hold].filter(Boolean);
}
function takeAttendance(b, s, x) {
  const length = Math.round((new Date(s.ends_at) - new Date(s.starts_at)) / 60000), need = Math.ceil(length * x.percent / 100);
  const found = el("p", { role: "status" }), left = el("div");
  const file = el("input", { type: "file", accept: ".csv,text/csv" });
  const rows = x.learners.map((l) => { const a = x.attendance.find((y) => y.seat_id === l.seat && y.session_id === s.id); const input = el("input", { type: "number", min: 0, max: 1440, step: 1, value: a?.minutes ?? 0 }); input.required = true; input.setAttribute("aria-label", `Minutes for ${l.name}`);
    const mark = el("span", { className: "quiet" }); const show = () => { mark.textContent = Number(input.value) >= need ? "counts" : "does not count"; }; input.oninput = show; show();
    return { l, input, show, node: el("li", {}, el("span", { textContent: `${l.name} (${l.code})` }), mark, input, button("Full", () => { input.value = length; show(); })) }; });
  file.onchange = async () => {
    left.replaceChildren(); found.textContent = "";
    if (!file.files[0]) return;
    try {
      const report = readReport(await file.files[0].text(), +new Date(s.starts_at), +new Date(s.ends_at)), m = matchLearners(report.people, x.learners);
      for (const r of rows) { r.input.value = m.minutes.get(r.l.seat) ?? 0; r.show(); }
      found.textContent = `Found ${m.minutes.size} of ${rows.length} learners in the file.${report.warning ? ` ${report.warning}` : ""}`;
      if (m.unknown.length) left.replaceChildren(el("p", { textContent: "These names did not match anyone. Choose who they are, or leave them if they are staff or guests." }), ...m.unknown.map((p) => {
        const pick = el("select", {}, el("option", { value: "", textContent: "Not a learner" }), ...rows.map((r) => el("option", { value: r.l.seat, textContent: `${r.l.name} (${r.l.code})` }))); let was = null;
        pick.onchange = () => { if (was) { was.input.value = Math.max(0, was.input.value - p.minutes); was.show(); } was = rows.find((r) => r.l.seat === pick.value) ?? null; if (was) { was.input.value = Math.min(length, Number(was.input.value) + p.minutes); was.show(); } };
        return el("label", {}, `${p.name}, ${p.minutes} min`, pick); }));
    } catch (e) { found.textContent = e.message; }
  };
  ask(`Attendance: ${b.name}, class ${s.number}`, [{ type: "note", label: `The class was ${length} minutes. ${need} minutes or more counts.` }, el("label", {}, "Zoom participant report (CSV), if you have one", file), found, left,
    el("ul", { className: "classes minutes" }, ...rows.map((r) => r.node)), ...(s.attendance_at ? [{ name: "reason", label: "Reason for the change", required: true, maxLength: 300 }] : [])], "Save attendance",
    async (v) => { const { result } = await call("/api/do/save_attendance", { session: s.id, rows: rows.map((r) => ({ seat: r.l.seat, minutes: Math.round(Number(r.input.value)) })), reason: v.reason ?? null });
      return `Attendance saved. ${result.present} of ${rows.length} counted.${result.locked ? ` ${result.locked} not changed, because their letter is already sent.` : ""}`; });
}

$("#ask-code").onsubmit = async (e) => {
  e.preventDefault(); const email = e.target.email.value.trim(), go = $("button", e.target); go.disabled = true; $("#login-problem").textContent = "";
  try {
    const { code } = await call("/api/login/start", { email });
    $("#ask-code").hidden = true; $("#give-code").hidden = false; $("#give-code").code.focus();
    $("#sent-to").textContent = code ? `Test mode. Your code is ${code}.` : `We emailed a code to ${email}. It works for 10 minutes.`;
  } catch (err) { $("#login-problem").textContent = err.message; } finally { go.disabled = false; }
};
$("#give-code").onsubmit = async (e) => {
  e.preventDefault(); $("#login-problem").textContent = "";
  try { await call("/api/login/finish", { email: $("#ask-code").email.value.trim(), code: e.target.code.value }); e.target.reset(); backToEmail(); await load(); }
  catch (err) { $("#login-problem").textContent = err.message; }
};
const backToEmail = () => { $("#ask-code").hidden = false; $("#give-code").hidden = true; $("#login-problem").textContent = ""; };
$("#again").onclick = backToEmail;
$("#out").onclick = async () => { await call("/api/logout", {}).catch(() => {}); show("login"); };
load();
