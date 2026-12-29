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
  $("#login").hidden = name !== "login"; $("#admin").hidden = $("header").hidden = name !== "admin";
  if (name === "login") $("dialog").open && $("dialog").close();
}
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
  $("#payments").replaceChildren(...(data.payments.length ? data.payments.map((p) => el("li", {},
    el("span", { textContent: `${p.full_name || p.email} · ${p.batch} · ${rupees(p.amount_paise)} · ${when(p.at)}${p.receipt_number ? ` · receipt ${p.receipt_number}` : ""}` }),
    el("span", { className: p.status === "paid" ? "tag open" : "tag", textContent: PAY[p.status] + (p.review_reason ? `: ${p.review_reason.replaceAll("_", " ")}` : "") }))) : [el("li", { textContent: "No payments yet." })]));
  $("#batches").replaceChildren(...(data.batches.length ? data.batches.map((b) => batchCard(b, owner)) : [el("p", { textContent: "No batches yet." })]));
}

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
      el("span", { className: "quiet", textContent: s.status === "cancelled" ? "cancelled" : s.meeting_ref ? `Zoom ${s.meeting_ref}` : "no Zoom ID yet" }),
      s.status === "scheduled" && new Date(s.ends_at) > now ? button("Change", () => changeClass(b, s)) : null))),
    el("div", { className: "line" },
      b.status === "draft" ? button("Open for sale", () => openBatch(b, course), "main") : null,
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
  { name: "meeting_ref", label: "Zoom meeting ID", value: s.meeting_ref ?? "", maxLength: 200 }, { type: "note", label: b.sold ? `If you change the time, ${b.sold} learners will be told.` : "Nobody has bought a seat yet." }], "Save",
  async (v) => {
    const starts_at = toTime(v.date, v.from), ends_at = toTime(v.date, v.to);
    const moved = +new Date(starts_at) !== +new Date(s.starts_at) || +new Date(ends_at) !== +new Date(s.ends_at);
    const told = moved ? (await call("/api/do/move_session", { session: s.id, starts_at, ends_at })).result : 0;
    if (v.meeting_ref.trim() !== (s.meeting_ref ?? "")) await call("/api/admin/meeting", { session: s.id, meeting_ref: v.meeting_ref });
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
