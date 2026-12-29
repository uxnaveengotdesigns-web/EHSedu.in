# EHS Expert Zone

Sells and runs live EHS courses: a ₹19 webinar, then a ₹499 course in batches of 50.

Neon holds the database. Cloudflare Workers runs the server.

## What works now

- **Database:** seats, checkout holds, waiting list, attendance, letters, refunds and access rules.
- **Server:** email-code login, three roles, open batches, waiting list and staff actions.

- **Admin screens:** plain pages for courses, prices, batches and classes. Learners have no screens yet.

There are no payments yet. Login codes are emailed through Google Workspace once its app password is set. The database is on Neon; the server is not online.

| Folder | What is inside |
| --- | --- |
| `db/migrations` | Tables, then the rulebook as functions, then who can access what |
| `db/tests` | Walks through every rule on a throwaway database |
| `server/src` | The server. `actions.ts` lists everything a browser may ask for |
| `server/public` | The screens. Plain on purpose until step 9 |
| `server/test` | Talks to the running server like a browser would |

## Rules to keep

- Seats, money, refunds and letters change only through the database functions.
- The server connects as the database owner, then drops to `visitor` or `member` for each request. Use the `server` role only for work no browser should do.
- `confirm_payment` must be called only after Razorpay's signature is checked.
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
That command also hands `LOGIN_SECRET`, `MAIL_USER` and `MAIL_PASSWORD` to the site if they are saved as build secrets.
`/api/health` lists the names of any that are missing.

## Make the first owner

The person logs in once with their email. Then run this in Neon's SQL editor:

    update public.profiles set role = 'owner' where email = 'person@example.com';

## Build order

- [x] A. Code home
- [x] B. Database: on Neon as `ehs-dev` (Singapore, database `ehs`)
- [ ] C. Login and roles: server tested, screens and emails to come
- [ ] D. Admin: built and tested, not yet online
- [ ] E. Checkout and payments
- [ ] F. Classes, letters and refunds
- [ ] G. Full rehearsal
