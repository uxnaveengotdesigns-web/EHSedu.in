# EHS Expert Zone

Sells and runs live EHS courses: a ₹19 webinar, then a ₹499 course in batches of 50.

Neon holds the database. Cloudflare Workers runs the server.

## What works now

- **Database:** seats, checkout holds, waiting list, attendance, letters, refunds and access rules.
- **Server:** email-code login, three roles, open batches, waiting list and staff actions.

- **Admin screens:** plain pages for courses, prices, batches, classes and the latest payments.
- **Home page:** `/` shows the next batch, seats left and prices from the live system.
- **Checkout:** `/join/` lists open batches and takes payment through Razorpay.
- **Learners:** `/my/` shows their seats, classes, receipts and refund requests.
- **Money:** receipts, direct payments (UPI, bank, cash), refund approval, refunds sent through Razorpay or by hand, and a file for the accountant.
- **Classes:** Zoom or Meet links, reminders the day before and the hour before, attendance from Zoom's report or by hand, and completion letters.
- **Emails:** queued by the database, sent right after a change and again every hour. All wording is in `server/src/emails.ts`.

Online at https://ehsedu-in.ehsexpertzone.workers.dev. Payments stay off until the Razorpay keys are set.

| Folder | What is inside |
| --- | --- |
| `db/migrations` | Tables, then the rulebook as functions, then who can access what |
| `db/tests` | Walks through every rule on a throwaway database |
| `server/src` | The server. `actions.ts` lists everything a browser may ask for |
| `server/public` | The screens. `home.css` styles the home page, `plain.css` the rest |
| `server/test` | Talks to the running server like a browser would |

## Rules to keep

- Seats, money, refunds and letters change only through the database functions.
- The server connects as the database owner, then drops to `visitor` or `member` for each request. Use the `server` role only for work no browser should do.
- Only the owner approves refunds, records direct payments and marks refunds as paid.
- A Razorpay refund can be paid by hand only after Razorpay clearly refused it. "No answer" is not a refusal.
- Receipts are not GST tax invoices. If the business registers for GST, build proper tax invoices first.
- A learner gets the class link only from their own page, from 30 minutes before the class. It is never emailed.
- Attendance is matched by the number in the learner's Zoom name, because Zoom often leaves emails out of its report.
- No letter goes out until every class has attendance. A sent letter, and the attendance behind it, cannot change; only the spelling of the name can.
- `confirm_payment` must be called only after Razorpay's signature is checked.
- A seat is given only after Razorpay itself confirms the money, never on the word of the browser.
- Before real sales, add a bot check to checkout: a script could hold every seat for 10 minutes at a time.
- `SHOW_CODES` is for local testing. Online, it would let anyone log in as anyone.
- Amounts are in paise and times are in UTC.
- Never commit keys, passwords or the Neon connection string.
- After a migration has run on Neon, never edit it. Add a new one.
- Scheduled work runs hourly. Running it every few minutes would keep Neon awake and use up its free hours.

## Run it

With Postgres 16 or newer running, and `PGHOST` and `PGUSER` set:

    bash db/tests/run.sh
    cd server && npm ci && bash test/run.sh

To update a database:

    DATABASE_URL=... bash db/migrate.sh

To prove two databases have the same tables, rules and access, run `db/tests/fingerprint.sql` on both and compare.

## Put it online

Cloudflare builds every push to `main`: root directory `server`, deploy command `npm run deploy`.
That command also hands these to the site if they are saved as build secrets: `LOGIN_SECRET`, `MAIL_USER`, `MAIL_PASSWORD`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`.
`/api/health` lists the names of any that are missing.

## Rehearsal

`REHEARSAL=yes bash test/run.sh` (in `server`) plays one whole batch on a throwaway database: 60 people buying at once, a waiting list, refunds, three classes, letters and a cancelled batch. GitHub runs it on every push.

## Razorpay

Webhook address: `/api/razorpay`. Events: `payment.authorized`, `payment.captured`, `payment.failed`, `refund.processed`, `refund.failed`.
`rzp_test_` keys move no real money. `/api/health` shows `payments` as `off`, `test` or `live`.

## Make the first owner

The person logs in once with their email. Then run this in Neon's SQL editor:

    update public.profiles set role = 'owner' where email = 'person@example.com';

## Build order

- [x] A. Code home
- [x] B. Database: on Neon as `ehs-dev` (Singapore, database `ehs`)
- [x] C. Login and roles: staff login works online with emailed codes
- [x] D. Admin: online, first batch saved
- [ ] E. Checkout, receipts and refunds: built and tested, waiting for Razorpay test keys
- [x] F. Attendance, letters and Zoom details
- [x] G. Full rehearsal
