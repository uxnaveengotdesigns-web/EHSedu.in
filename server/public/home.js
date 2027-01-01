import { $, call, clock, el, rupees } from "/common.js";
const day = (t, more) => new Date(t).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", ...more });
const classTime = (t, gap = ", ") => day(t, { weekday: "short" }) + gap + clock(t);
const go = (href, text) => el("a", { className: "button white", href, textContent: text });
const words = (text) => el("p", { className: "batch-text", textContent: text });
const fact = (name, value) => el("div", { className: "fact" }, el("dt", { className: "fact-name", textContent: name }), el("dd", { className: "fact-value", textContent: value }));

/** The next batch in one of its moments: seats free, waiting list first, full, or no dates yet. */
export function nextBatch({ batch: b, classes, course, booking }) {
  const head = (title, small, more) => el("div", { className: "batch-head" }, el("h2", { className: "h3", textContent: title }), el("p", { className: "soft", textContent: small }), more ? el("p", { className: "soft", textContent: more }) : null);
  if (!b) {
    return [head("New dates are coming", "3 live classes of 3 hours"),
      words(course ? "No batch is open right now. Leave your details and we will email you first when the dates are set." : "We are fixing the dates for the next batch. Please check back soon."),
      course && go(`/join/?course=${course.id}`, "Tell me when it opens")];
  }
  const link = `/join/?batch=${b.batch_id}`;
  if (!b.seats_left) return [head(`${b.name} is full`, "All seats are taken"), words("Leave your details and pay nothing now. When the next batch opens, you can book 24 hours before everyone else."), go(link, "Join the waiting list")];
  return [head(b.waitlist_only ? "Waiting list books first" : "Next batch", `Starts ${day(b.first_session)}, ${rupees(b.price_paise)}`, b.waitlist_only && "Opens to everyone else within a day."),
    el("dl", { className: "facts" }, ...classes.map((t, i) => fact(`Class ${i + 1}`, classTime(t, "\n"))), fact("Seats left", `${b.seats_left} of ${b.seat_limit}`)),
    booking ? go(link, "Book my seat") : el("p", { className: "batch-text", textContent: "Online booking opens soon." })];
}

const box = $("#next");
if (box) {
  try {
    const home = await call("/api/home");
    box.replaceChildren(...nextBatch(home).filter(Boolean));
    const course = home.batch ?? home.course, web = home.webinar;
    if (course?.price_paise) $("#course-price").textContent = rupees(course.price_paise);
    if (web) {
      $("#webinar-price").textContent = $("#webinar-price-2").textContent = rupees(web.price_paise);
      const label = !web.seats_left ? "This webinar is full." : home.booking ? "" : "Online booking opens soon.";
      $("#webinar-action").replaceChildren(el("p", { className: "soft", textContent: `${classTime(web.first_session)}. ${label}` }), ...(label ? [] : [el("a", { className: "button mint", href: `/join/?batch=${web.batch_id}`, textContent: "Join the webinar" })]));
    }
  } catch {
    box.replaceChildren(el("div", { className: "batch-head" }, el("h2", { className: "h3", textContent: "Next batch" }), el("p", { className: "soft", textContent: "The dates could not load. Reload the page to try again." })));
  }
}
