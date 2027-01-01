const $ = (q) => document.querySelector(q);
const WORDS = {
  batch_full: "This batch just filled up. No money was taken.", batch_not_open: "This batch is closed for sale.", already_has_seat: "This email already has a seat in this batch.",
  waitlist_only: "This batch is open only to people on the waiting list for now.", seats_available: "Seats are free. Reload the page and book one.",
  check_phone: "Check the phone number. Use 10 digits, or start with + and the country code.", check_your_input: "Check what you typed.", bad_email: "Check the email address.",
  age_not_confirmed: "This course is for people aged 18 or older.", payments_not_set_up: "Payments are not switched on yet.",
  payment_not_started: "The payment could not start. No money was taken. Try again.",
};
const PAID_BUT = "If money left your account, do not pay again. We will check the payment and email you.";
async function call(path, body) {
  let reply;
  try { reply = await fetch(path, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); } catch { throw new Error("No connection. Check your internet and try again."); }
  const data = await reply.json().catch(() => ({}));
  if (reply.ok) return data;
  throw new Error(WORDS[data.error] ?? "Something went wrong. Try again.");
}
const el = (tag, props, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const rupees = (paise) => "₹" + (paise / 100).toLocaleString("en-IN");
const when = (t) => new Date(t).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const say = (text) => { $("#status").textContent = text; };

let batch;
function choose(b) {
  batch = b;
  const full = b.seats_left === 0;
  $("#chosen").textContent = b.name ? `${b.title}, ${b.name}` : `${b.title}, next batch`;
  $("#age").hidden = full; $("#details").elements.age.required = !full; // only a buyer confirms their age
  $("#go").textContent = full ? "Join waiting list" : `Pay ${rupees(b.price_paise)}`;
  $("#problem").textContent = ""; say("");
  $("#batches").hidden = true; $("#details").hidden = false;
  $("#details").elements.name.focus();
}
async function list(message = "") {
  $("#details").hidden = true; $("#batches").hidden = false;
  const batches = await call("/api/batches");
  $("#batches").replaceChildren(...batches.map((b) => el("div", { className: "card" },
    el("h3", { textContent: `${b.title}, ${b.name}` }),
    el("p", { textContent: `Starts ${when(b.first_session)} (India time). ${rupees(b.price_paise)}. ${b.seats_left ? `${b.seats_left} seats left.` : "Full."}` }),
    el("button", { type: "button", className: "main", textContent: b.seats_left ? "Book a seat" : "Join waiting list", onclick: () => choose(b) }))));
  // With nothing open, a visitor can still ask to be told about the next dates.
  const course = batches.some((b) => b.kind === "course") ? null : (await call("/api/home")).course;
  if (course) $("#batches").append(el("div", { className: "card" }, el("h3", { textContent: course.title }), el("p", { textContent: "New dates are coming. Leave your details and we will email you first. It costs nothing." }),
    el("button", { type: "button", className: "main", textContent: "Tell me when it opens", onclick: () => choose({ course_id: course.id, title: course.title, seats_left: 0 }) })));
  say(message || (batches.length || course ? "" : "No batch is open right now. Please check back soon."));
  return { batches, course };
}

function openRazorpay(o) {
  if (!window.Razorpay) throw new Error("The payment window could not load. Turn off any ad blocker and try again.");
  let done = false;
  const box = new window.Razorpay({
    key: o.key, order_id: o.order, amount: o.amount, currency: "INR", name: "EHS Expert Zone", description: `${batch.title}, ${batch.name}`,
    prefill: { name: o.name, email: o.email, contact: o.phone },
    timeout: Math.max(o.seconds, 60), // the seat is only held this long
    handler: async (r) => {
      done = true;
      $("#details").hidden = true; say("Checking your payment…");
      try {
        const { result } = await call("/api/checkout/finish", { order: o.order, payment: r.razorpay_payment_id, signature: r.razorpay_signature });
        say(result === "paid" ? `Payment received. Your seat in ${batch.name} is booked. We are emailing your receipt. Log in at “My courses” with the same email any time.` : `Your seat is not confirmed yet. ${PAID_BUT}`);
      } catch { say(`We could not confirm your seat yet. ${PAID_BUT}`); }
    },
    modal: { ondismiss: () => { if (!done) $("#problem").textContent = `Payment not finished. Your seat is held for a few minutes. ${PAID_BUT}`; } },
  });
  box.open();
}

$("#back").onclick = () => list().catch((e) => say(e.message));
$("#details").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target.elements, go = $("#go"); go.disabled = true; $("#problem").textContent = "";
  const person = { name: f.name.value, email: f.email.value, phone: f.phone.value };
  try {
    if (batch.seats_left === 0) {
      const { place } = await call("/api/waitlist", { course: batch.course_id, ...person });
      await list(`You are number ${place} on the waiting list. No money was taken.`);
    } else openRazorpay(await call("/api/checkout", { batch: batch.batch_id, ...person, age_confirmed: f.age.checked }));
  } catch (err) { $("#problem").textContent = err.message; } finally { go.disabled = false; }
};
list().then(({ batches, course }) => {
  // The home page links straight to one batch, or to the list for the next one.
  const asked = new URLSearchParams(location.search), b = batches.find((x) => x.batch_id === asked.get("batch"));
  if (b) choose(b); else if (course && course.id === asked.get("course")) choose({ course_id: course.id, title: course.title, seats_left: 0 });
}).catch((e) => say(e.message));
fetch("/api/health").then((r) => r.json()).then((h) => { $("#test-mode").hidden = h.payments !== "test"; }).catch(() => {});
