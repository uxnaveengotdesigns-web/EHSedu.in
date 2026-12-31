import { $, el, date, call } from "/common.js";
const id = new URLSearchParams(location.search).get("id") ?? "";
const p = (...kids) => el("p", {}, ...kids);
try {
  const l = await call(`/api/letter?id=${encodeURIComponent(id)}`), t = l.letter, s = t.seller, one = date(t.first) === date(t.last);
  $("#letter").replaceChildren(
    p(el("strong", { textContent: s.name }), ...[s.address, [s.email, s.phone].filter(Boolean).join(" · ")].filter(Boolean).flatMap((x) => [el("br"), x])),
    p(`Letter number: ${l.number}`, el("br"), `Date: ${date(l.decided_at)}`),
    el("h1", { textContent: "Course completion letter" }),
    p("This is to confirm that ", el("strong", { textContent: t.name }), " took part in the online course ", el("strong", { textContent: t.course }), ` (batch ${t.batch}), held ${one ? `on ${date(t.first)}` : `from ${date(t.first)} to ${date(t.last)}`}.`),
    p(`The course had ${t.total} live ${t.total === 1 ? "class" : "classes"}, ${Number(t.hours)} hours in total. ${t.name} attended ${t.attended === t.total ? (t.total === 1 ? "it" : `all ${t.total}`) : `${t.attended} of the ${t.total}`}.`),
    p("We wish them success in their career in environment, health and safety."),
    el("p", { className: "sign" }, el("strong", { textContent: s.signatory }), ...[s.signatory_title, s.name].filter(Boolean).flatMap((x) => [el("br"), x])),
    el("p", { className: "quiet", textContent: "This letter records attendance. It is not a certificate, licence or government-recognised qualification." }));
  document.title = `Completion letter ${l.number} | ${t.name}`;
  $("#status").hidden = true; $("#letter").hidden = $("#print").hidden = false;
  $("#print").onclick = () => print();
} catch (e) {
  if (e.status === 401) location.replace(`/my/?letter=${encodeURIComponent(id)}`);
  else $("#status").textContent = e.status === 404 || e.status === 400 ? "We could not find this letter. Log in with the email you booked with." : e.message;
}
