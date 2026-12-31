import { $, el, rupees, date, call } from "/common.js";
const id = new URLSearchParams(location.search).get("id") ?? "";
const METHODS = { upi: "UPI", bank: "Bank transfer", cash: "Cash", card: "Card", netbanking: "Net banking", wallet: "Wallet", emi: "EMI", paylater: "Pay later" };
const row = (name, value, className = "") => value ? el("tr", { className }, el("th", { scope: "row", textContent: name }), el("td", { textContent: value })) : null;
try {
  const p = await call(`/api/receipt?id=${encodeURIComponent(id)}`), r = p.receipt, back = p.refunds.reduce((t, x) => t + x.amount_paise, 0);
  $("#receipt").replaceChildren(
    el("h1", { textContent: "Payment receipt" }),
    el("p", {}, el("strong", { textContent: r.seller.name }), ...[r.seller.address, [r.seller.email, r.seller.phone].filter(Boolean).join(" · ")].filter(Boolean).flatMap((t) => [el("br"), t])),
    el("table", {}, el("tbody", {},
      row("Receipt number", String(p.receipt_number)), row("Date", date(p.paid_at)), row("Received from", `${r.name} (${r.email})`), row("For", `${r.course}, ${r.batch}`),
      row("Paid by", METHODS[p.method] ?? p.method), row("Payment reference", p.reference ?? p.gateway_payment_id), row("Amount received", rupees(p.amount_paise), "total"),
      ...p.refunds.map((x) => row(`Refund ${x.refund_number}, ${date(x.processed_at)}`, `− ${rupees(x.amount_paise)}`)), back ? row("Amount kept", rupees(p.amount_paise - back), "total") : null)),
    el("p", { className: "quiet", textContent: "This is a receipt for money received. It is not a GST tax invoice, and no GST was charged." }));
  document.title = `Receipt ${p.receipt_number} | ${r.seller.name}`;
  $("#status").hidden = true; $("#receipt").hidden = $("#print").hidden = false;
  $("#print").onclick = () => print();
} catch (e) {
  if (e.status === 401) location.replace(`/my/?receipt=${encodeURIComponent(id)}`);
  else $("#status").textContent = e.status === 404 || e.status === 400 ? "We could not find this receipt. Log in with the email you booked with." : e.message;
}
