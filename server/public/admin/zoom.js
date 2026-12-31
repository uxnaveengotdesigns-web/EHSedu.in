// Reads the participant report that Zoom exports, and matches the people in it to learners.

/** Splits CSV text into rows, minding quotes. */
function csv(text) {
  const rows = [[""]]; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], row = rows.at(-1);
    if (quoted) { if (c === '"') { if (text[i + 1] === '"') { row[row.length - 1] += '"'; i++; } else quoted = false; } else row[row.length - 1] += c; }
    else if (c === '"') quoted = true;
    else if (c === ",") row.push("");
    else if (c === "\n") rows.push([""]);
    else if (c !== "\r") row[row.length - 1] += c;
  }
  return rows.map((r) => r.map((v) => v.trim()));
}

/** Zoom writes dates the way each account is set up, so every reading is tried. Times are taken as India time. */
function times(text) {
  const m = text.match(/^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?$/i);
  if (!m) return [];
  const [a, b, c] = [m[1], m[2], m[3]].map(Number), hour = (Number(m[4]) % (m[7] ? 12 : 24)) + (/pm/i.test(m[7] ?? "") ? 12 : 0), full = (y) => (y < 100 ? y + 2000 : y);
  const at = (y, mo, d) => (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? Date.UTC(full(y), mo - 1, d, hour, Number(m[5]), Number(m[6] ?? 0)) - 330 * 60000 : NaN);
  return a > 31 ? [at(a, b, c), at(a, b, c)] : [at(c, a, b), at(c, b, a)]; // month first, day first
}

/** Minutes covered by a set of visits. Two devices at once count once. */
function covered(visits, from, to) {
  let total = 0, end = from;
  for (const [a, b] of visits.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).sort((x, y) => x[0] - y[0])) { if (b > Math.max(a, end)) { total += b - Math.max(a, end); end = b; } }
  return total / 60000;
}

/** Returns each person once, with the minutes they were in the class itself. */
export function readReport(text, start, end) {
  const rows = csv(text.replace(/^\ufeff/, ""));
  const at = rows.findIndex((r) => /^(name|participant)/i.test(r[0]) && r.some((h) => /duration/i.test(h)));
  if (at < 0) throw new Error("This does not look like a Zoom participant report. In Zoom, open Reports, then Usage, click the number of participants and choose Export.");
  const head = rows[at], col = (re) => head.findIndex((h) => re.test(h)), [email, join, leave, minutes, waiting] = [col(/email/i), col(/^join/i), col(/^leave/i), col(/duration/i), col(/waiting room/i)];
  const people = new Map(), length = (end - start) / 60000;
  for (const r of rows.slice(at + 1)) {
    if (!r[0] || (waiting >= 0 && /^yes$/i.test(r[waiting] ?? ""))) continue;
    const mail = (email >= 0 && r[email] || "").toLowerCase(), key = `${r[0].toLowerCase()}|${mail}`;
    if (!people.has(key)) people.set(key, { name: r[0], email: mail, visits: [], reported: 0 });
    const p = people.get(key), a = join >= 0 ? times(r[join] ?? "") : [], b = leave >= 0 ? times(r[leave] ?? "") : [];
    p.reported += Number(r[minutes]) || 0;
    if (a.length && b.length) p.visits.push([a, b]);
  }
  if (!people.size) throw new Error("This report has no participants in it.");
  const all = [...people.values()], timed = all.every((p) => p.visits.length);
  const reading = (i) => all.reduce((sum, p) => sum + covered(p.visits.map(([a, b]) => [a[i], b[i]]).filter((v) => v.every(Number.isFinite)), start, end), 0);
  const best = timed ? (reading(0) >= reading(1) ? 0 : 1) : 0;
  const inClass = timed && reading(best) > 0;
  const inside = ([a, b]) => [Math.max(a, start), Math.min(b, end)]; // early arrivals and staying on after do not count
  return {
    people: all.map(({ name, email: mail, visits, reported }) => {
      const mine = inClass ? visits.map(([a, b]) => inside([a[best], b[best]])).filter(([a, b]) => b > a) : [];
      return { name, email: mail, timed: inClass, visits: mine, minutes: Math.round(inClass ? covered(mine, start, end) : Math.min(reported, length)) };
    }),
    warning: timed && !inClass ? "The times in this file do not match this class. Check that it is the right file before you save." : timed ? "" : "This file has no join and leave times, so total minutes were used.",
  };
}

/** Finds each learner by the number in their Zoom name, then by email, then by exact name. */
export function matchLearners(people, learners) {
  const plain = (t) => t.toLowerCase().replace(/\(.*?\)/g, " ").replace(/[^\p{L}\p{M}]+/gu, " ").trim();
  const found = new Map(), unknown = [];
  for (const p of people) {
    const codes = p.name.match(/(?<!\d)\d{4,7}(?!\d)/g) ?? [], byCode = learners.filter((l) => codes.includes(String(l.code)));
    const byMail = p.email ? learners.filter((l) => [l.email, l.zoom_email].includes(p.email)) : [], byName = learners.filter((l) => plain(l.name) && plain(l.name) === plain(p.name));
    const one = [byCode, byMail, byName].find((list) => list.length === 1)?.[0];
    if (!one) unknown.push(p); else if (found.has(one.seat)) found.get(one.seat).push(p); else found.set(one.seat, [p]);
  }
  // Phone and laptop together are one person, so their time is joined, not added up.
  const minutes = new Map([...found].map(([seat, list]) => [seat, list[0].timed ? Math.round(covered(list.flatMap((p) => p.visits), -Infinity, Infinity)) : Math.max(...list.map((p) => p.minutes))]));
  return { minutes, unknown };
}
