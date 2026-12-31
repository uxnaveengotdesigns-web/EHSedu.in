/** Words for every automatic email. One place, so they can be read and changed together. */
export type Queued = { id: string; email: string; name: string; template: string; data: Record<string, any>; facts: Record<string, any> };

const IST = "Asia/Kolkata";
const rupees = (paise: number) => "₹" + (paise / 100).toLocaleString("en-IN");
const when = (t: string) => new Date(t).toLocaleString("en-IN", { timeZone: IST, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
const clock = (t: string) => new Date(t).toLocaleTimeString("en-IN", { timeZone: IST, hour: "numeric", minute: "2-digit" });

export function write(m: Queued, site: string): { subject: string; text: string } {
  const { facts: f, data: d } = m;
  const course = `${f.course}, ${f.batch}`, my = `${site}/my/`, join = `${site}/join/`, admin = `${site}/admin/`;
  const classes = ((f.classes ?? []) as { number: number; starts_at: string; ends_at: string }[]).map((c) => `Class ${c.number}: ${when(c.starts_at)} to ${clock(c.ends_at)}`).join("\n");
  const buyer = f.person || f.person_email;
  const learner = (subject: string, ...parts: string[]) => ({ subject, text: [`Hello${m.name ? ` ${m.name}` : ""},`, ...parts.filter(Boolean), "EHS Expert Zone"].join("\n\n") + "\n" });
  const staff = (subject: string, ...parts: string[]) => ({ subject, text: [...parts, `Open the admin page: ${admin}`].join("\n\n") + "\n" });

  switch (m.template) {
    case "seat_confirmed": return learner(`Your seat is booked: ${course}`,
      `We received your payment of ${rupees(f.paid_paise)}. Your seat in ${course} is booked.`, classes && `${classes}\n(India time)`,
      `Receipt number ${f.receipt_number}: ${site}/my/receipt/?id=${f.payment_id}`, `Log in with this email address to see your seat: ${my}`);
    case "payment_failed": return learner(`Your payment did not go through: ${course}`,
      "Your payment did not go through, so no seat is booked. If money left your account, your bank normally returns it by itself.", `You can try again here: ${join}`);
    case "payment_being_checked": return learner("We are checking your payment", "Your payment reached us, but we could not book your seat automatically. Please do not pay again. We are checking it and will email you.");
    case "waitlist_joined": return learner("You are on the waiting list", "You are on the waiting list. We will email you as soon as a new batch opens. You have not paid anything.");
    case "waitlist_batch_open": return learner(`A new batch is open: ${course}`, `${course} is open. People on the waiting list can book before everyone else for the first 24 hours.`, classes && `${classes}\n(India time)`, `Book with this same email address: ${join}`);
    case "waitlist_reminder": return learner(`Seats are still free: ${course}`, `${course} still has seats. This is the only reminder we will send about this batch.`, `Book here: ${join}`);
    case "class_moved": return learner(`Class time changed: ${course}`, `Class ${f.class_number} has moved.`, `Old time: ${when(d.was)}\nNew time: ${when(d.starts_at)}\n(India time)`, `See all your classes: ${my}`);
    case "class_tomorrow": return learner(`Your class is coming up: ${course}`, `Class ${f.class_number} starts ${when(d.starts_at)} (India time).`, `Join from this page. The button works from 30 minutes before the class: ${my}`,
      `In Zoom, set your name to: ${f.zoom_name}\nWe use that number to mark your attendance.`);
    case "class_soon": return learner(`Your class starts at ${clock(d.starts_at)}: ${course}`, `Class ${f.class_number} starts at ${clock(d.starts_at)} (India time).`, `Join here: ${my}`, `In Zoom, set your name to: ${f.zoom_name}\nWe use that number to mark your attendance.`);
    case "completion_letter": return learner(`Your completion letter: ${f.course}`, `Your letter for ${course} is ready. You attended ${d.attended} of ${d.total} classes.`, `Open it to read, print or save as PDF: ${site}/my/letter/?id=${d.seat_id}`, `Letter number: ${f.letter_number}. The name on it is ${f.letter_name}. If that is misspelt, reply to this email.`);
    case "letter_withheld": return learner(`About your completion letter: ${f.course}`, `We are not sending a completion letter for ${course} at this time. You attended ${d.attended} of ${d.total} classes.`, `Reason: ${d.reason}`, "If you think this is wrong, reply to this email.");
    case "batch_cancelled": return learner(`Batch cancelled: ${course}`, `We are sorry. ${course} has been cancelled.`, `Reason: ${d.reason}`, "You do not need to ask for a refund. One has been opened for you, and we will email you when it is approved.");
    case "refund_received": return learner("We received your refund request", `We received your refund request for ${course}. We will review it and email you the decision.`, "You keep your seat until then.", `To cancel the request, open: ${my}`);
    case "refund_approved": return learner(`Refund approved: ${rupees(f.refund_paise)}`, `Your refund of ${rupees(f.refund_paise)} for ${course} is approved. Your seat in this batch is now closed.`, `Note from the team: ${d.reason}`,
      f.refund_direct ? "We will send it to you directly and email you when it is done." : "It goes back to the account or card you paid with. Banks usually take 5 to 7 working days.");
    case "refund_declined": return learner("Your refund request was not approved", `Your refund request for ${course} was not approved. You still have your seat.`, `Reason: ${d.reason}`, "To talk about it, reply to this email.");
    case "refund_paid": return learner(`Refund sent: ${rupees(f.refund_paise)}`, `We have sent your refund of ${rupees(f.refund_paise)} for ${course}. Refund number: ${f.refund_number}.`,
      f.refund_reference ? `Payment reference: ${f.refund_reference}` : "It can take 5 to 7 working days to show in your account.", `Your receipt now shows the refund: ${site}/my/receipt/?id=${f.payment_id}`);

    case "refund_requested": return staff(`Refund request: ${buyer}, ${course}`, `${buyer} asked for a refund of a ${rupees(f.paid_paise)} payment for ${course}.`, `Reason: ${f.refund_reason}`, "Only the owner can approve or decline it.");
    case "refund_stuck": return staff(`Refund not sent: ${buyer}`, `Razorpay did not send the ${rupees(f.refund_paise)} refund to ${buyer}.`, `Razorpay said: ${f.refund_problem ?? "no reason given"}`, "The owner can try again, or pay it by hand and record the reference.");
    case "payment_needs_review": return staff("A payment needs review", `Money came in, but no seat was given. Reason: ${String(d.reason).replaceAll("_", " ")}.`, "Give a seat in another batch, or refund it.");
    case "batch_full_no_next": return staff(`Batch full: ${course}`, `${course} is full, and no other batch is open. New people can only join the waiting list until you open one.`);
    case "link_missing": return staff(`No class link yet: ${course}`, `Class ${f.class_number} of ${course} starts ${when(d.starts_at)} (India time), and it has no Zoom link. Learners cannot join until you add it.`);
    case "attendance_needed": return staff(`Add attendance: ${course}, class ${f.class_number}`, `Class ${f.class_number} of ${course} is over. Upload the Zoom participant report, or fill in the minutes by hand.`);
    case "letters_to_decide": return staff(`Letters to decide: ${course}`, `${d.learners} learners in ${course} are waiting for your decision on their completion letter.`);
    case "letters_reminder": return staff(`Reminder, letters to decide: ${course}`, `Some learners in ${course} are still waiting for a decision on their completion letter.`);
    default: throw new Error(`no words for ${m.template}`);
  }
}
