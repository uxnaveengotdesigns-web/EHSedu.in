-- The rulebook as functions. Screens call these; they never write seats, money or letters directly.

create function private.setting(p_key text) returns integer language sql stable security definer set search_path = '' as
$$ select value from public.settings where key = p_key $$;

create function private.me() returns uuid language sql stable security definer set search_path = '' as
$$ select nullif(current_setting('app.profile_id', true), '')::uuid $$;

create function private.my_role() returns text language sql stable security definer set search_path = '' as
$$ select role from public.profiles where id = private.me() $$;

create function private.is_staff() returns boolean language sql stable security definer set search_path = '' as
$$ select coalesce(private.my_role() in ('coordinator', 'owner'), false) $$;

create function private.is_owner() returns boolean language sql stable security definer set search_path = '' as
$$ select coalesce(private.my_role() = 'owner', false) $$;

create function private.need_staff() returns uuid language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_staff() then raise exception 'staff_only' using errcode = '42501'; end if;
  return private.me();
end $$;

create function private.need_owner() returns uuid language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_owner() then raise exception 'owner_only' using errcode = '42501'; end if;
  return private.me();
end $$;

create function private.next_number(p_name text) returns integer language sql security definer set search_path = '' as
$$ update private.counters set value = value + 1 where name = p_name returning value $$;

create function private.queue(p_profile uuid, p_template text, p_key text, p_data jsonb default '{}')
returns void language sql security definer set search_path = '' as $$
  insert into public.messages (profile_id, template, data, dedupe_key)
  values (p_profile, p_template, p_data, p_template || ':' || p_key || ':' || p_profile)
  on conflict (dedupe_key) do nothing
$$;

create function private.tell_staff(p_template text, p_key text, p_data jsonb default '{}')
returns void language sql security definer set search_path = '' as $$
  select private.queue(id, p_template, p_key, p_data) from public.profiles where role in ('coordinator', 'owner')
$$;

create function private.free_seats(p_batch uuid, p_ignore_profile uuid default null)
returns integer language sql stable security definer set search_path = '' as $$
  select b.seat_limit
    - (select count(*) from public.seats s where s.batch_id = b.id and s.status = 'active')::integer
    - (select count(*) from public.seat_holds h where h.batch_id = b.id and not h.used
         and h.expires_at > now() and h.profile_id is distinct from p_ignore_profile)::integer
  from public.batches b where b.id = p_batch
$$;

-- Seat limit comes from settings, by type of course.
create function private.set_seat_limit() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.seat_limit is null then
    select private.setting(kind || '_seat_limit') into new.seat_limit from public.courses where id = new.course_id;
  end if;
  return new;
end $$;
create trigger set_seat_limit before insert on public.batches for each row execute function private.set_seat_limit();

-- Server only. The code itself is emailed by the server and never stored.
create function public.start_login(p_email text, p_code_hash text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_email text := lower(btrim(p_email)); v_sent integer;
begin
  if v_email not like '%_@_%' or length(v_email) > 254 then raise exception 'bad_email'; end if;
  insert into private.login_codes as c (email, code_hash, expires_at)
  values (v_email, p_code_hash, now() + interval '10 minutes')
  on conflict (email) do update set
    code_hash = excluded.code_hash, expires_at = excluded.expires_at, wrong_tries = 0,
    sent_in_window = case when c.window_started_at < now() - interval '1 hour' then 1 else c.sent_in_window + 1 end,
    window_started_at = case when c.window_started_at < now() - interval '1 hour' then now() else c.window_started_at end
    where c.sent_in_window < 5 or c.window_started_at < now() - interval '1 hour'
  returning sent_in_window into v_sent;
  return v_sent is not null;   -- false: five codes already sent this hour
end $$;

-- Server only. Returns nothing for a wrong, old or over-tried code. Staff stay logged in for 12 hours, learners for 30 days.
create function public.finish_login(p_email text, p_code_hash text, p_token_hash text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_email text := lower(btrim(p_email)); c private.login_codes; v_id uuid; v_role text;
begin
  select * into c from private.login_codes where email = v_email for update;
  if c.email is null or c.expires_at <= now() or c.wrong_tries >= 5 then return null; end if;
  if c.code_hash <> p_code_hash then
    update private.login_codes set wrong_tries = wrong_tries + 1 where email = v_email;
    return null;
  end if;
  update private.login_codes set expires_at = now() where email = v_email;   -- works once
  insert into public.profiles (email) values (v_email) on conflict (email) do update set email = excluded.email
    returning id, role into v_id, v_role;
  insert into private.login_sessions (token_hash, profile_id, expires_at)
  values (p_token_hash, v_id, now() + case when v_role = 'learner' then interval '30 days' else interval '12 hours' end);
  return v_id;
end $$;

create function public.who_is(p_token_hash text) returns uuid language sql stable security definer set search_path = '' as
$$ select profile_id from private.login_sessions where token_hash = p_token_hash and expires_at > now() $$;

create function public.end_login(p_token_hash text) returns void language sql security definer set search_path = '' as
$$ delete from private.login_sessions where token_hash = p_token_hash $$;

create function private.log_change() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.activity_log (actor_id, action, table_name, before, after)
  values (private.me(), tg_op, tg_table_name,
    case when tg_op <> 'INSERT' then to_jsonb(old) end, case when tg_op <> 'DELETE' then to_jsonb(new) end);
  return null;
end $$;
do $$ declare t text; begin
  foreach t in array array['settings','courses','batches','sessions','seats','refunds','attendance','letters','page_content','testimonials'] loop
    execute format('create trigger log_change after insert or update or delete on public.%I for each row execute function private.log_change()', t);
  end loop;
end $$;

-- What the public website shows. Never exposes meeting details.
create function public.open_batches() returns table (
  batch_id uuid, course_id uuid, kind text, title text, name text, teaching_language text,
  price_paise integer, seats_left integer, waitlist_only boolean, first_session timestamptz, enrol_closes_at timestamptz
) language sql stable security definer set search_path = '' as $$
  select b.id, c.id, c.kind, c.title, b.name, b.teaching_language, coalesce(b.price_paise, c.price_paise),
    greatest(private.free_seats(b.id), 0), coalesce(b.public_from > now(), false),
    (select min(starts_at) from public.sessions s where s.batch_id = b.id and s.status = 'scheduled'), b.enrol_closes_at
  from public.batches b join public.courses c on c.id = b.course_id
  where b.status = 'open' and b.enrol_closes_at > now() and c.published
  order by 10
$$;

create function private.person_for(p_email text, p_name text, p_phone text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  -- Existing details are never overwritten: anyone can type any email at checkout.
  insert into public.profiles (email, full_name, phone) values (lower(btrim(p_email)), btrim(p_name), p_phone)
  on conflict (email) do update set
    full_name = case when public.profiles.full_name = '' then excluded.full_name else public.profiles.full_name end,
    phone = coalesce(public.profiles.phone, excluded.phone)
  returning id into v_id;
  return v_id;
end $$;

-- Server only. Holds a seat and fixes the price.
create function public.start_checkout(p_batch uuid, p_email text, p_name text, p_phone text, p_age_confirmed boolean)
returns table (payment_id uuid, amount_paise integer, hold_expires_at timestamptz)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare b public.batches; v_person uuid; v_price integer; v_payment uuid; v_until timestamptz;
begin
  if p_age_confirmed is not true then raise exception 'age_not_confirmed'; end if;
  select * into b from public.batches where id = p_batch for update;   -- one buyer at a time
  if b.id is null or b.status <> 'open' or b.enrol_closes_at <= now() then raise exception 'batch_not_open'; end if;
  v_person := private.person_for(p_email, p_name, p_phone);
  update public.profiles set age_confirmed = true where id = v_person and not age_confirmed;
  if exists (select 1 from public.seats where batch_id = p_batch and profile_id = v_person and status = 'active') then
    raise exception 'already_has_seat'; end if;
  if b.public_from > now() and not exists
     (select 1 from public.waitlist where course_id = b.course_id and profile_id = v_person and status = 'waiting') then
    raise exception 'waitlist_only'; end if;

  return query select h.payment_id, p.amount_paise, h.expires_at from public.seat_holds h
    join public.payments p on p.id = h.payment_id
    where h.batch_id = p_batch and h.profile_id = v_person and not h.used and h.expires_at > now();
  if found then return; end if;

  if private.free_seats(p_batch) <= 0 then raise exception 'batch_full'; end if;
  select coalesce(b.price_paise, c.price_paise) into v_price from public.courses c where c.id = b.course_id;
  insert into public.payments (batch_id, profile_id, amount_paise) values (p_batch, v_person, v_price) returning id into v_payment;
  v_until := now() + make_interval(mins => private.setting('hold_minutes'));
  insert into public.seat_holds (batch_id, profile_id, payment_id, expires_at) values (p_batch, v_person, v_payment, v_until);
  return query select v_payment, v_price, v_until;
end $$;

create function public.set_gateway_order(p_payment uuid, p_order text) returns void
language sql security definer set search_path = '' as
$$ update public.payments set gateway_order_id = p_order where id = p_payment and gateway_order_id is null $$;

-- Server only, after the gateway signature is checked. Safe to call twice.
create function public.confirm_payment(p_event text, p_order text, p_gateway_payment text, p_amount integer, p_method text)
returns table (result text, seat_id uuid) language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare pay public.payments; b public.batches; v_seat uuid; v_problem text;
begin
  select * into pay from public.payments where gateway_order_id = p_order;
  if pay.id is null then raise exception 'unknown_order'; end if;
  select * into b from public.batches where id = pay.batch_id for update;
  select * into pay from public.payments where id = pay.id for update;
  insert into public.gateway_events (id) values (p_event) on conflict do nothing;

  if pay.status in ('paid', 'needs_review') then
    if pay.gateway_payment_id is distinct from p_gateway_payment
       and not exists (select 1 from public.payments where gateway_payment_id = p_gateway_payment) then
      insert into public.payments (batch_id, profile_id, amount_paise, gateway_payment_id, method, status, review_reason, paid_at)
      values (pay.batch_id, pay.profile_id, p_amount, p_gateway_payment, p_method, 'needs_review', 'paid_twice', now());
      perform private.tell_staff('payment_needs_review', p_gateway_payment, jsonb_build_object('reason', 'paid_twice'));
      return query select 'needs_review'::text, null::uuid; return;
    end if;
    return query select pay.status, pay.seat_id; return;
  end if;

  v_problem := case
    when p_amount <> pay.amount_paise then 'wrong_amount'
    when b.status = 'cancelled' then 'batch_cancelled'
    when exists (select 1 from public.seats s where s.batch_id = b.id and s.profile_id = pay.profile_id and s.status = 'active') then 'paid_twice'
    when private.free_seats(b.id, pay.profile_id) <= 0 then 'batch_full' end;
  update public.seat_holds set used = true where payment_id = pay.id;

  if v_problem is not null then
    update public.payments set status = 'needs_review', review_reason = v_problem, gateway_payment_id = p_gateway_payment,
      amount_paise = p_amount, method = p_method, paid_at = now() where id = pay.id;
    perform private.tell_staff('payment_needs_review', pay.id::text, jsonb_build_object('reason', v_problem));
    perform private.queue(pay.profile_id, 'payment_being_checked', pay.id::text);
    return query select 'needs_review'::text, null::uuid; return;
  end if;

  insert into public.seats (batch_id, profile_id, price_paise) values (b.id, pay.profile_id, pay.amount_paise) returning id into v_seat;
  update public.payments set status = 'paid', seat_id = v_seat, gateway_payment_id = p_gateway_payment, method = p_method,
    paid_at = now(), receipt_number = private.next_number('receipt') where id = pay.id;
  update public.waitlist set status = 'bought' where course_id = b.course_id and profile_id = pay.profile_id and status = 'waiting';
  perform private.queue(pay.profile_id, 'seat_confirmed', v_seat::text, jsonb_build_object('seat_id', v_seat));
  if private.free_seats(b.id) <= 0 and not exists
     (select 1 from public.batches n where n.course_id = b.course_id and n.id <> b.id and n.status = 'open'
        and n.enrol_closes_at > now() and private.free_seats(n.id) > 0) then
    perform private.tell_staff('batch_full_no_next', b.id::text, jsonb_build_object('batch_id', b.id));
  end if;
  return query select 'paid'::text, v_seat;
end $$;

create function public.fail_payment(p_order text) returns void language plpgsql security definer set search_path = '' as $$
declare pay public.payments;
begin
  update public.payments set status = 'failed' where gateway_order_id = p_order and status = 'created' returning * into pay;
  if pay.id is not null then perform private.queue(pay.profile_id, 'payment_failed', pay.id::text); end if;
end $$;

-- Server only. No money is taken.
create function public.join_waitlist(p_course uuid, p_email text, p_name text, p_phone text) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_person uuid; v_place integer;
begin
  if not exists (select 1 from public.courses where id = p_course and published) then raise exception 'course_not_found'; end if;
  if exists (select 1 from public.batches b where b.course_id = p_course and b.status = 'open' and b.enrol_closes_at > now()
       and coalesce(b.public_from <= now(), true) and private.free_seats(b.id) > 0) then raise exception 'seats_available'; end if;
  v_person := private.person_for(p_email, p_name, p_phone);
  insert into public.waitlist (course_id, profile_id) values (p_course, v_person) on conflict do nothing;
  perform private.queue(v_person, 'waitlist_joined', p_course::text);
  select count(*) into v_place from public.waitlist w where w.course_id = p_course and w.status = 'waiting'
    and w.id <= (select id from public.waitlist where course_id = p_course and profile_id = v_person and status = 'waiting');
  return v_place;
end $$;

create function public.open_batch(p_batch uuid) returns integer language plpgsql security definer set search_path = '' as $$
declare b public.batches; v_price integer; v_waiting integer; r record;
begin
  perform private.need_staff();
  select * into b from public.batches where id = p_batch for update;
  if b.status is distinct from 'draft' then raise exception 'not_a_draft'; end if;
  if b.enrol_closes_at <= now() then raise exception 'enrolment_already_closed'; end if;
  if not exists (select 1 from public.sessions where batch_id = p_batch and status = 'scheduled') then raise exception 'no_sessions'; end if;
  select coalesce(b.price_paise, price_paise) into v_price from public.courses where id = b.course_id;
  if v_price <= 0 then raise exception 'no_price'; end if;
  select count(*) into v_waiting from public.waitlist where course_id = b.course_id and status = 'waiting';
  update public.batches set status = 'open', opened_at = now(),
    public_from = case when v_waiting > 0 then now() + make_interval(hours => private.setting('waitlist_head_start_hours')) end
    where id = p_batch;
  for r in select profile_id from public.waitlist where course_id = b.course_id and status = 'waiting' order by id loop
    perform private.queue(r.profile_id, 'waitlist_batch_open', p_batch::text, jsonb_build_object('batch_id', p_batch));
  end loop;
  return v_waiting;
end $$;

create function public.set_course_price(p_course uuid, p_paise integer) returns void language plpgsql security definer set search_path = '' as $$
begin perform private.need_owner(); update public.courses set price_paise = p_paise where id = p_course; end $$;

create function public.set_batch_price(p_batch uuid, p_paise integer) returns void language plpgsql security definer set search_path = '' as $$
begin perform private.need_owner(); update public.batches set price_paise = p_paise where id = p_batch; end $$;

create function public.cancel_batch(p_batch uuid, p_reason text) returns integer language plpgsql security definer set search_path = '' as $$
declare r record; v_count integer := 0;
begin
  perform private.need_owner();
  if coalesce(btrim(p_reason), '') = '' then raise exception 'reason_needed'; end if;
  update public.batches set status = 'cancelled' where id = p_batch and status <> 'cancelled';
  if not found then raise exception 'cannot_cancel'; end if;
  update public.sessions set status = 'cancelled' where batch_id = p_batch;
  for r in update public.seats set status = 'cancelled' where batch_id = p_batch and status = 'active' returning id, profile_id loop
    insert into public.refunds (payment_id, reason) select id, 'Batch cancelled: ' || p_reason from public.payments
      where seat_id = r.id on conflict do nothing;
    perform private.queue(r.profile_id, 'batch_cancelled', p_batch::text, jsonb_build_object('reason', p_reason));
    v_count := v_count + 1;
  end loop;
  return v_count;
end $$;

-- Server import, or a staff correction with a reason.
create function public.record_attendance(p_seat uuid, p_session uuid, p_minutes integer, p_reason text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_by uuid; v_counted boolean;
begin
  if private.me() is not null then
    v_by := private.need_staff();
    if coalesce(btrim(p_reason), '') = '' then raise exception 'reason_needed'; end if;
  end if;
  select p_minutes * 100 >= extract(epoch from (se.ends_at - se.starts_at)) / 60 * private.setting('attended_percent')
    into v_counted from public.sessions se join public.seats st on st.batch_id = se.batch_id
    where se.id = p_session and st.id = p_seat;
  if v_counted is null then raise exception 'seat_not_in_session'; end if;
  if exists (select 1 from public.letters where seat_id = p_seat and decision <> 'pending') then raise exception 'letter_already_decided'; end if;
  insert into public.attendance values (p_seat, p_session, p_minutes, v_counted, v_by, p_reason)
  on conflict (seat_id, session_id) do update set minutes = excluded.minutes, counted = excluded.counted,
    corrected_by = excluded.corrected_by, correction_reason = excluded.correction_reason
    where excluded.corrected_by is not null or public.attendance.corrected_by is null;  -- an import never undoes a correction
  update public.letters l set sessions_attended =
    (select count(*) from public.attendance a where a.seat_id = p_seat and a.counted) where l.seat_id = p_seat;
  return v_counted;
end $$;

create function private.prepare_letters(p_batch uuid) returns integer language plpgsql security definer set search_path = '' as $$
declare v_total integer; v_made integer;
begin
  select count(*) into v_total from public.sessions where batch_id = p_batch and status = 'scheduled';
  insert into public.letters (seat_id, sessions_attended, sessions_total)
  select s.id, (select count(*) from public.attendance a where a.seat_id = s.id and a.counted), v_total
  from public.seats s where s.batch_id = p_batch and s.status = 'active' on conflict do nothing;
  get diagnostics v_made = row_count;
  if v_made > 0 then perform private.tell_staff('letters_to_decide', p_batch::text, jsonb_build_object('batch_id', p_batch, 'learners', v_made)); end if;
  return v_made;
end $$;

create function public.decide_letter(p_seat uuid, p_send boolean, p_reason text default null) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_by uuid := private.need_staff(); l public.letters; v_number integer;
begin
  select * into l from public.letters where seat_id = p_seat for update;
  if l.seat_id is null then raise exception 'letter_not_ready'; end if;
  if l.decision <> 'pending' then raise exception 'already_decided'; end if;
  if (select status from public.seats where id = p_seat) <> 'active' then raise exception 'seat_not_active'; end if;
  if p_send and l.sessions_attended = 0 then raise exception 'did_not_attend'; end if;
  if (not p_send or l.sessions_attended < l.sessions_total) and coalesce(btrim(p_reason), '') = '' then raise exception 'reason_needed'; end if;
  if p_send then v_number := private.next_number('letter'); end if;
  update public.letters set decision = case when p_send then 'send' else 'withhold' end, decided_by = v_by,
    decided_at = now(), reason = p_reason, number = v_number where seat_id = p_seat;
  perform private.queue((select profile_id from public.seats where id = p_seat),
    case when p_send then 'completion_letter' else 'letter_withheld' end, p_seat::text,
    jsonb_build_object('attended', l.sessions_attended, 'total', l.sessions_total, 'reason', p_reason));
  return v_number;
end $$;

create function public.request_refund(p_seat uuid, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_payment uuid; v_id uuid;
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'reason_needed'; end if;
  select p.id into v_payment from public.payments p join public.seats s on s.id = p.seat_id
    where s.id = p_seat and s.status = 'active' and s.profile_id = private.me();
  if v_payment is null then raise exception 'seat_not_found'; end if;
  if exists (select 1 from public.refunds where payment_id = v_payment and status in ('requested', 'approved')) then
    raise exception 'already_requested'; end if;
  insert into public.refunds (payment_id, reason) values (v_payment, p_reason) returning id into v_id;
  perform private.tell_staff('refund_requested', v_id::text, jsonb_build_object('refund_id', v_id));
  return v_id;
end $$;

-- For a payment that never got a seat: paid twice, or the batch was full.
create function public.open_refund_for_review(p_payment uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform private.need_staff();
  insert into public.refunds (payment_id, reason) select id, 'Needs review: ' || review_reason from public.payments
    where id = p_payment and status = 'needs_review' returning id into v_id;
  if v_id is null then raise exception 'not_in_review'; end if;
  return v_id;
end $$;

create function public.decide_refund(p_refund uuid, p_approve boolean, p_amount integer, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_by uuid := private.need_owner(); r public.refunds; pay public.payments; v_given integer;
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'reason_needed'; end if;
  select * into r from public.refunds where id = p_refund for update;
  if r.status is distinct from 'requested' then raise exception 'already_decided'; end if;
  select * into pay from public.payments where id = r.payment_id for update;
  if p_approve then
    select coalesce(sum(amount_paise), 0) into v_given from public.refunds where payment_id = pay.id and status in ('approved', 'processed');
    if p_amount is null or p_amount <= 0 or v_given + p_amount > pay.amount_paise then raise exception 'wrong_refund_amount'; end if;
  end if;
  update public.refunds set status = case when p_approve then 'approved' else 'declined' end,
    amount_paise = case when p_approve then p_amount end, decided_by = v_by, decided_at = now(), decision_reason = p_reason where id = p_refund;
  if p_approve then update public.seats set status = 'refunded' where id = pay.seat_id and status = 'active'; end if;
  perform private.queue(pay.profile_id, case when p_approve then 'refund_approved' else 'refund_declined' end, p_refund::text,
    jsonb_build_object('reason', p_reason, 'amount_paise', case when p_approve then p_amount end));
end $$;

-- Server only, when the gateway says the money has gone back.
create function public.refund_processed(p_refund uuid, p_gateway_refund text) returns void language sql security definer set search_path = '' as
$$ update public.refunds set status = 'processed', gateway_refund_id = p_gateway_refund where id = p_refund and status = 'approved' $$;

create function public.update_my_details(p_name text, p_phone text, p_zoom_email text, p_stage text) returns void
language sql security definer set search_path = '' as $$
  update public.profiles set full_name = btrim(p_name), phone = p_phone, zoom_email = nullif(lower(btrim(p_zoom_email)), ''), stage = p_stage
  where id = private.me()
$$;

-- Run every hour by the scheduler. Safe to repeat: each message is queued once.
create function public.scheduled_jobs() returns void language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  delete from private.login_sessions where expires_at <= now();
  delete from private.login_codes where window_started_at < now() - interval '1 day';
  for r in select b.id from public.batches b join public.courses c on c.id = b.course_id
    where c.kind = 'course' and b.status in ('open', 'closed') and now() - interval '1 day' >=
      (select max(ends_at) from public.sessions s where s.batch_id = b.id and s.status = 'scheduled') loop
    perform private.prepare_letters(r.id);
  end loop;
  for r in select distinct s.batch_id from public.letters l join public.seats s on s.id = l.seat_id
    where l.decision = 'pending' and l.created_at < now() - make_interval(days => private.setting('letter_reminder_days')) loop
    perform private.tell_staff('letters_reminder', r.batch_id::text, jsonb_build_object('batch_id', r.batch_id));
  end loop;
  for r in select w.profile_id, b.id from public.waitlist w join public.batches b on b.course_id = w.course_id
    where w.status = 'waiting' and b.status = 'open' and b.enrol_closes_at > now()
      and b.opened_at < now() - make_interval(days => private.setting('waitlist_reminder_days'))
      and exists (select 1 from public.messages m where m.profile_id = w.profile_id and m.dedupe_key = 'waitlist_batch_open:' || b.id || ':' || w.profile_id)
      and private.free_seats(b.id) > 0 loop
    perform private.queue(r.profile_id, 'waitlist_reminder', r.id::text, jsonb_build_object('batch_id', r.id));
  end loop;
end $$;
