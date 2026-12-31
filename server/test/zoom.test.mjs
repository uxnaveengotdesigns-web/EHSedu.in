import assert from "node:assert/strict";
import { test } from "node:test";
import { matchLearners, readReport } from "../public/admin/zoom.js";

const start = Date.parse("2027-01-02T10:00:00+05:30"), end = Date.parse("2027-01-02T13:00:00+05:30");
const learners = [{ seat: "s1", code: 1001, name: "Asha Raman", email: "asha@x.test" }, { seat: "s2", code: 1002, name: "Bala K", email: "bala@x.test", zoom_email: "b@z.test" }, { seat: "s3", code: 1003, name: "Chitra", email: "c@x.test" }];
const read = (text) => { const r = readReport(text, start, end); return { ...matchLearners(r.people, learners), warning: r.warning }; };
const HEAD = "Name (original name),Email,Join time,Leave time,Duration (minutes),Guest,In waiting room\r\n";

test("early arrival, leaving and coming back, and two devices are counted once", () => {
  const r = read(HEAD + [
    '"Raman, Asha 1001",,01/02/2027 09:30:00 AM,01/02/2027 11:00:00 AM,90,Yes,No',
    '"Raman, Asha 1001",,01/02/2027 11:30:00 AM,01/02/2027 01:20:00 PM,110,Yes,No',
    'iPhone 1001,,01/02/2027 10:00:00 AM,01/02/2027 10:30:00 AM,30,Yes,No',
    'someone,B@z.test,01/02/2027 10:00:00 AM,01/02/2027 01:00:00 PM,180,Yes,No',
    'Chitra,,01/02/2027 09:50:00 AM,01/02/2027 10:00:00 AM,10,Yes,Yes',
    'Killi (Host),k@x.test,01/02/2027 09:50:00 AM,01/02/2027 01:05:00 PM,195,No,No'].join("\r\n"));
  assert.deepEqual([...r.minutes], [["s1", 150], ["s2", 180]]);
  assert.deepEqual(r.unknown.map((p) => p.name), ["Killi (Host)"]);
  assert.equal(r.warning, "");
});
test("day-first dates, a title block above the list, and a byte mark are understood", () => {
  const r = read("\ufeffMeeting ID,Topic,Duration (Minutes),Participants\n123,EHS,185,3\n\n" + HEAD + "chitra,,02/01/2027 10:00:00,02/01/2027 12:15:00,135,Yes,No");
  assert.deepEqual([...r.minutes], [["s3", 135]]);
});
test("a file without times uses the total, never more than the class", () => {
  const r = read("Name (original name),Email,Total duration (minutes),Guest\nAsha 1001,,240,Yes");
  assert.deepEqual([...r.minutes], [["s1", 180]]);
  assert.match(r.warning, /no join and leave times/);
});
test("another day's file gives a warning, and other files are refused", () => {
  assert.match(read(HEAD + "Asha 1001,,03/09/2027 10:00:00 AM,03/09/2027 01:00:00 PM,180,Yes,No").warning, /not match this class/);
  assert.throws(() => read("Date,Type\n1,2"), /does not look like a Zoom/);
});
test("a phone number is not mistaken for a learner's number, and two people with one name are left to staff", () => {
  const r = matchLearners([{ name: "919876541001", email: "", visits: [], minutes: 5 }, { name: "Sam", email: "", visits: [], minutes: 9 }], [...learners, { seat: "a", code: 1010, name: "Sam", email: "1" }, { seat: "b", code: 1011, name: "Sam", email: "2" }]);
  assert.equal(r.minutes.size, 0); assert.equal(r.unknown.length, 2);
});
