-- EHS Expert Zone: records. Money is in paise, times are UTC.
create schema if not exists private;

create table public.settings (
  key text primary key,
  value integer not null check (value >= 0),
  note text not null
);
insert into public.settings (key, value, note) values
  ('course_seat_limit', 50, 'Seats in a course batch'),
  ('webinar_seat_limit', 95, 'Zoom Pro holds 100 people, staff included'),
  ('hold_minutes', 10, 'How long checkout holds a seat'),
  ('attended_percent', 75, 'Share of a session needed to count as attended'),
  ('waitlist_head_start_hours', 24, 'Waiting list buys before everyone else'),
  ('waitlist_reminder_days', 2, 'Days before the one reminder'),
  ('letter_reminder_days', 3, 'Days before admin is reminded about letters');

create table public.profiles (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(btrim(email)) and email like '%_@_%'),
  full_name text not null default '',
  phone text,
  zoom_email text check (zoom_email = lower(btrim(zoom_email))),
  stage text check (stage in ('fresher', 'professional')),
  age_confirmed boolean not null default false,
  role text not null default 'learner' check (role in ('learner', 'coordinator', 'owner')),
  created_at timestamptz not null default now()
);

create table public.leads (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid references public.profiles (id) on delete cascade,
  source text, campaign text,
  created_at timestamptz not null default now()
);

create table public.courses (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('webinar', 'course')),
  title text not null,
  summary text not null default '',
  price_paise integer not null default 0 check (price_paise >= 0),
  published boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.batches (
  id uuid primary key default gen_random_uuid(),
  course_id uuid not null references public.courses (id),
  name text not null,
  teaching_language text check (teaching_language in ('Tamil', 'English', 'Tamil and English')),
  seat_limit integer not null check (seat_limit > 0),
  price_paise integer check (price_paise > 0),       -- empty = the course price
  enrol_closes_at timestamptz not null,
  public_from timestamptz,                            -- before this, waiting list only
  opened_at timestamptz,
  status text not null default 'draft' check (status in ('draft', 'open', 'closed', 'cancelled')),
  created_at timestamptz not null default now()
);
create index on public.batches (course_id);

create table public.sessions (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.batches (id) on delete cascade,
  number integer not null check (number > 0),
  title text not null default '',
  starts_at timestamptz not null,
  ends_at timestamptz not null check (ends_at > starts_at),
  meeting_ref text,
  status text not null default 'scheduled' check (status in ('scheduled', 'cancelled')),
  unique (batch_id, number),
  -- One mentor: no two live sessions may overlap, in any batch.
  constraint one_mentor_no_overlap exclude using gist
    (tstzrange(starts_at, ends_at) with &&) where (status = 'scheduled')
);

create table public.seats (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.batches (id),
  profile_id uuid not null references public.profiles (id),
  price_paise integer not null check (price_paise > 0),
  status text not null default 'active' check (status in ('active', 'refunded', 'cancelled')),
  letter_name text,
  created_at timestamptz not null default now()
);
create unique index one_active_seat_per_batch on public.seats (batch_id, profile_id) where status = 'active';
create index on public.seats (profile_id);

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.batches (id),
  profile_id uuid not null references public.profiles (id),
  seat_id uuid references public.seats (id),
  amount_paise integer not null check (amount_paise > 0),
  gateway_order_id text unique,
  gateway_payment_id text unique,
  method text,
  status text not null default 'created' check (status in ('created', 'failed', 'paid', 'needs_review')),
  review_reason text,
  receipt_number integer unique,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);
create index on public.payments (batch_id);
create index on public.payments (profile_id);
create index on public.payments (seat_id);

create table public.seat_holds (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.batches (id),
  profile_id uuid not null references public.profiles (id),
  payment_id uuid not null unique references public.payments (id),
  expires_at timestamptz not null,
  used boolean not null default false
);
create index on public.seat_holds (batch_id, expires_at) where not used;
create index on public.seat_holds (profile_id);

create table public.gateway_events (
  id text primary key,
  received_at timestamptz not null default now()
);

create table public.waitlist (
  id bigint generated always as identity primary key, -- also the joining order
  course_id uuid not null references public.courses (id),
  profile_id uuid not null references public.profiles (id),
  joined_at timestamptz not null default now(),
  status text not null default 'waiting' check (status in ('waiting', 'bought', 'left'))
);
create unique index one_wait_per_course on public.waitlist (course_id, profile_id) where status = 'waiting';
create index on public.waitlist (profile_id);

create table public.refunds (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.payments (id),
  reason text not null,
  status text not null default 'requested' check (status in ('requested', 'approved', 'declined', 'processed')),
  amount_paise integer check (amount_paise > 0),
  decided_by uuid references public.profiles (id),
  decided_at timestamptz,
  decision_reason text,
  gateway_refund_id text unique,
  created_at timestamptz not null default now(),
  check (status = 'requested' or (decided_by is not null and decision_reason <> '')),
  check (status not in ('approved', 'processed') or amount_paise is not null)
);
create unique index one_open_refund on public.refunds (payment_id) where status in ('requested', 'approved');
create index on public.refunds (decided_by);

create table public.attendance (
  seat_id uuid not null references public.seats (id),
  session_id uuid not null references public.sessions (id),
  minutes integer not null check (minutes >= 0),
  counted boolean not null,
  corrected_by uuid references public.profiles (id),
  correction_reason text,
  primary key (seat_id, session_id),
  check (corrected_by is null or correction_reason <> '')
);
create index on public.attendance (session_id);
create index on public.attendance (corrected_by);

create table public.resources (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions (id) on delete cascade,
  title text not null,
  file_path text not null,
  created_at timestamptz not null default now()
);
create index on public.resources (session_id);

create table public.downloads (
  id bigint generated always as identity primary key,
  resource_id uuid not null references public.resources (id) on delete cascade,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now()
);
create index on public.downloads (resource_id);
create index on public.downloads (profile_id);

create table public.letters (
  seat_id uuid primary key references public.seats (id),
  sessions_attended integer not null,
  sessions_total integer not null,
  decision text not null default 'pending' check (decision in ('pending', 'send', 'withhold')),
  decided_by uuid references public.profiles (id),
  decided_at timestamptz,
  reason text,
  number integer unique,
  file_path text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  check (decision = 'pending' or decided_by is not null),
  check ((decision = 'send') = (number is not null)),
  check (sent_at is null or decision = 'send')
);
create index on public.letters (decided_by);

create table public.messages (
  id bigint generated always as identity primary key,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  template text not null,
  data jsonb not null default '{}',
  dedupe_key text not null unique,                    -- the same message is never queued twice
  status text not null default 'queued' check (status in ('queued', 'sent', 'failed')),
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index on public.messages (profile_id);
create index on public.messages (id) where status = 'queued';

create table public.consents (
  id bigint generated always as identity primary key,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  purpose text not null check (purpose in ('service', 'marketing', 'testimonial', 'no_recording')),
  text_version text not null,
  granted boolean not null,
  created_at timestamptz not null default now()
);
create index on public.consents (profile_id);

create table public.testimonials (
  id uuid primary key default gen_random_uuid(),
  seat_id uuid not null references public.seats (id),
  words text not null,
  consent boolean not null default false,
  published boolean not null default false,
  created_at timestamptz not null default now(),
  check (not published or consent)
);
create index on public.testimonials (seat_id);

create table public.page_content (
  id bigint generated always as identity primary key,
  section text not null,
  version integer not null,
  body jsonb not null,
  published boolean not null default false,
  unique (section, version)
);

create table public.activity_log (
  id bigint generated always as identity primary key,
  actor_id uuid,                                      -- empty = the system
  action text not null,
  table_name text not null,
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now()
);

create table private.counters (name text primary key, value integer not null);
insert into private.counters values ('receipt', 0), ('letter', 0);

-- Login. Only hashes are kept, so a copy of the database cannot be used to log in.
create table private.login_codes (
  email text primary key,
  code_hash text not null,
  expires_at timestamptz not null,
  wrong_tries integer not null default 0,
  sent_in_window integer not null default 1,
  window_started_at timestamptz not null default now()
);
create table private.login_sessions (
  token_hash text primary key,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index on private.login_sessions (profile_id);
