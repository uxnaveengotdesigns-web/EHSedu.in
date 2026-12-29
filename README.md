# EHS Expert Zone

Sells and runs live EHS courses: a ₹19 webinar, then a ₹499 course in batches of 50.

## What works now

The database foundation: seats, checkout holds, waiting list, attendance, letters, refunds and access rules.
There are no screens, no real payments and no live database yet.

| Folder | What is inside |
| --- | --- |
| `supabase/migrations` | Tables, then the rulebook as functions, then who can access what |
| `tests` | Walks through every rule on a throwaway database |
| `.github/workflows` | Runs those tests on every change |

## Rules to keep

- Seats, money, refunds and letters change only through the functions, never by editing records.
- `start_checkout`, `confirm_payment`, `fail_payment`, `join_waitlist` and `refund_processed` run only on the server.
- `confirm_payment` must be called only after Razorpay's signature is checked.
- Amounts are in paise and times are in UTC.
- Never commit keys or passwords. They go in Supabase's function secrets.
- A migration that has been applied is never edited. Add a new one.

## Run the tests

With Postgres 16 or newer running, and `PGHOST` and `PGUSER` set:

    bash tests/run.sh

## Make the first owner

The person logs in once with their email. Then run this in the Supabase SQL editor:

    update public.profiles set role = 'owner' where email = 'person@example.com';

## Build order

- [x] A. Code home
- [ ] B. Database: written and tested, not yet on Supabase
- [ ] C. Login and roles
- [ ] D. Admin
- [ ] E. Checkout and payments
- [ ] F. Classes, letters and refunds
- [ ] G. Full rehearsal
