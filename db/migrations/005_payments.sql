-- Receipts, payments taken outside Razorpay, the rest of the refund journey, and sending queued emails.

-- Who the receipt is from. One row. A receipt keeps the details it was issued with.
create table public.seller (
  only_one boolean primary key default true check (only_one),
  name text not null default 'EHS Expert Zone' check (btrim(name) <> ''),
  address text not null default '',
  email text not null default '',
  phone text not null default ''
);
insert into public.seller default values;
alter table public.seller enable row level security;
revoke all on public.seller from public, visitor, member;
grant select, update (name, address, email, phone) on public.seller to member;
create policy "staff seller" on public.seller for select to member using ((select private.is_staff()));
create policy "owner edits seller" on public.seller for update to member using ((select private.is_owner()));
create trigger log_change after insert or update or delete on public.seller for each row execute function private.log_change();
create trigger log_change after insert or update or delete on public.payments for each row execute function private.log_change();

alter table public.payments
  add column source text not null default 'razorpay' check (source in ('razorpay', 'direct')),
  add column reference text,
  add column receipt jsonb;
create unique index one_reference on public.payments (method, reference) where reference is not null;

alter table public.refunds
  add column attempt integer not null default 1,             -- goes up each time Razorpay says no
  add column problem text,                                   -- why the money has not gone yet
  add column by_hand_ok boolean not null default false,      -- true only once Razorpay has definitely not paid
  add column refund_number integer unique,
  add column reference text,
  add column processed_at timestamptz;
alter table public.refunds drop constraint refunds_status_check, drop constraint refunds_check;
alter table public.refunds
  add constraint refunds_status_check check (status in ('requested', 'withdrawn', 'approved', 'declined', 'processed')),
  add constraint refunds_check check (status in ('requested', 'withdrawn') or (decided_by is not null and decision_reason <> ''));
insert into private.counters values ('refund', 0);

alter table public.messages
  add column send_after timestamptz not null default now(),
  add column attempts integer not null default 0,
  add column claimed_at timestamptz;
alter table public.messages drop constraint messages_status_check;
alter table public.messages add constraint messages_status_check check (status in ('queued', 'sending', 'sent', 'failed', 'skipped'));

-- The receipt is written once, at the moment it gets its number.
create function private.write_receipt() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.receipt_number is not null and new.receipt is null then
    select jsonb_build_object('seller', to_jsonb(s) - 'only_one', 'name', coalesce(nullif(p.full_name, ''), p.email), 'email', p.email,
      'course', c.title, 'batch', b.name) into new.receipt
    from public.profiles p, public.seller s, public.batches b join public.courses c on c.id = b.course_id
    where p.id = new.profile_id and b.id = new.batch_id;
  end if;
  return new;
end $$;
create trigger write_receipt before insert or update on public.payments for each row execute function private.write_receipt();

-- After a seat is given: leave the waiting list, tell the learner, and warn staff if nothing is left to sell.
create function private.seat_given(p_seat uuid) returns void language plpgsql security definer set search_path = '' as $$
declare s public.seats; b public.batches;
begin
  select * into s from public.seats where id = p_seat;
  select * into b from public.batches where id = s.batch_id;
  update public.waitlist set status = 'bought' where course_id = b.course_id and profile_id = s.profile_id and status = 'waiting';
  perform private.queue(s.profile_id, 'seat_confirmed', p_seat::text, jsonb_build_object('seat_id', p_seat));
  if private.free_seats(b.id) <= 0 and not exists
     (select 1 from public.batches n where n.course_id = b.course_id and n.id <> b.id and n.status = 'open'
        and n.enrol_closes_at > now() and private.free_seats(n.id) > 0) then
    perform private.tell_staff('batch_full_no_next', b.id::text, jsonb_build_object('batch_id', b.id));
  end if;
end $$;

-- Locks the batch and checks that this person can still get a seat in it, even if online sales have closed.
create function private.need_seat_free(p_batch uuid, p_person uuid) returns void language plpgsql security definer set search_path = '' as $$
declare b public.batches;
begin
  select * into b from public.batches where id = p_batch for update;
  if b.id is null or b.status not in ('open', 'closed') then raise exception 'batch_not_open'; end if;
  if not exists (select 1 from public.sessions where batch_id = p_batch and status = 'scheduled' and ends_at > now()) then raise exception 'classes_over'; end if;
  if exists (select 1 from public.seats where batch_id = p_batch and profile_id = p_person and status = 'active') then raise exception 'already_has_seat'; end if;
  if private.free_seats(p_batch, p_person) <= 0 then raise exception 'batch_full'; end if;
end $$;

-- Owner only: money that came straight to the business by UPI, bank or cash.
create function public.record_payment(p_batch uuid, p_email text, p_name text, p_phone text, p_paise integer, p_method text, p_reference text, p_age_confirmed boolean)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_person uuid; v_seat uuid; v_payment uuid; v_ref text := nullif(btrim(p_reference), '');
begin
  perform private.need_owner();
  if p_age_confirmed is not true then raise exception 'age_not_confirmed'; end if;
  if coalesce(btrim(p_name), '') = '' then raise exception 'person_name_missing'; end if;
  if coalesce(p_paise, 0) <= 0 then raise exception 'wrong_amount'; end if;
  if p_method is null or p_method not in ('upi', 'bank', 'cash') then raise exception 'wrong_method'; end if;
  if p_method <> 'cash' and v_ref is null then raise exception 'reference_needed'; end if;
  v_person := private.person_for(p_email, p_name, p_phone);
  update public.profiles set age_confirmed = true where id = v_person and not age_confirmed;
  perform private.need_seat_free(p_batch, v_person);
  if exists (select 1 from public.payments where method = p_method and reference = v_ref) then raise exception 'reference_used'; end if;
  insert into public.seats (batch_id, profile_id, price_paise) values (p_batch, v_person, p_paise) returning id into v_seat;
  insert into public.payments (batch_id, profile_id, seat_id, amount_paise, method, status, source, reference, paid_at, receipt_number)
    values (p_batch, v_person, v_seat, p_paise, p_method, 'paid', 'direct', v_ref, now(), private.next_number('receipt')) returning id into v_payment;
  perform private.seat_given(v_seat);
  return v_payment;
end $$;

-- Owner only: a payment that came in without a seat gets one, in this batch or the next.
create function public.give_seat(p_payment uuid, p_batch uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare pay public.payments; v_seat uuid;
begin
  perform private.need_owner();
  select * into pay from public.payments where id = p_payment;
  if pay.id is null then raise exception 'not_in_review'; end if;
  perform private.need_seat_free(p_batch, pay.profile_id);
  select * into pay from public.payments where id = p_payment for update;
  if pay.status <> 'needs_review' or exists (select 1 from public.refunds where payment_id = p_payment and status in ('requested', 'approved', 'processed')) then
    raise exception 'not_in_review'; end if;
  insert into public.seats (batch_id, profile_id, price_paise) values (p_batch, pay.profile_id, pay.amount_paise) returning id into v_seat;
  update public.payments set status = 'paid', batch_id = p_batch, seat_id = v_seat, receipt_number = private.next_number('receipt') where id = p_payment;
  perform private.seat_given(v_seat);
  return v_seat;
end $$;

-- Asking for a refund. The seat stays until the owner decides.
create function private.open_refund(p_seat uuid, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare pay public.payments; v_id uuid;
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'reason_needed'; end if;
  select p.* into pay from public.payments p join public.seats s on s.id = p.seat_id where s.id = p_seat and s.status = 'active' for update of p;
  if pay.id is null then raise exception 'seat_not_found'; end if;
  if exists (select 1 from public.refunds where payment_id = pay.id and status in ('requested', 'approved')) then raise exception 'already_requested'; end if;
  insert into public.refunds (payment_id, reason) values (pay.id, btrim(p_reason)) returning id into v_id;
  perform private.tell_staff('refund_requested', v_id::text, jsonb_build_object('refund_id', v_id));
  perform private.queue(pay.profile_id, 'refund_received', v_id::text, jsonb_build_object('refund_id', v_id));
  return v_id;
end $$;
create or replace function public.request_refund(p_seat uuid, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.seats where id = p_seat and profile_id = private.me()) then raise exception 'seat_not_found'; end if;
  return private.open_refund(p_seat, p_reason);
end $$;
-- For a learner who asked by phone or WhatsApp.
create function public.ask_refund_for(p_seat uuid, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
begin perform private.need_staff(); return private.open_refund(p_seat, p_reason); end $$;

create function public.withdraw_refund(p_refund uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.refunds r set status = 'withdrawn' from public.payments p join public.seats s on s.id = p.seat_id
    where r.id = p_refund and p.id = r.payment_id and r.status = 'requested' and s.status = 'active' and p.profile_id = private.me();
  if not found then raise exception 'already_decided'; end if;
end $$;

create or replace function public.open_refund_for_review(p_payment uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare pay public.payments; v_id uuid;
begin
  perform private.need_staff();
  select * into pay from public.payments where id = p_payment for update;
  if pay.status is distinct from 'needs_review' then raise exception 'not_in_review'; end if;
  if exists (select 1 from public.refunds where payment_id = p_payment and status in ('requested', 'approved', 'processed')) then raise exception 'already_requested'; end if;
  insert into public.refunds (payment_id, reason) values (p_payment, 'No seat was given: ' || replace(pay.review_reason, '_', ' ')) returning id into v_id;
  return v_id;
end $$;

-- Owner only: a cancelled batch is refunded in full in one go.
create function public.approve_batch_refunds(p_batch uuid, p_reason text) returns integer language plpgsql security definer set search_path = '' as $$
declare r record; v_count integer := 0;
begin
  perform private.need_owner();
  if not exists (select 1 from public.batches where id = p_batch and status = 'cancelled') then raise exception 'batch_not_cancelled'; end if;
  for r in select f.id, p.amount_paise - coalesce((select sum(x.amount_paise) from public.refunds x where x.payment_id = p.id and x.status in ('approved', 'processed')), 0) as due
    from public.refunds f join public.payments p on p.id = f.payment_id where p.batch_id = p_batch and f.status = 'requested' order by f.id for update of f loop
    perform public.decide_refund(r.id, true, r.due::integer, p_reason);
    v_count := v_count + 1;
  end loop;
  return v_count;
end $$;

-- Sending the money back. Only the server calls these four, with what Razorpay answered.
create function public.refund_started(p_refund uuid, p_attempt integer, p_gateway text) returns void language sql security definer set search_path = '' as $$
  update public.refunds set gateway_refund_id = p_gateway, problem = null
  where id = p_refund and status = 'approved' and attempt = p_attempt and gateway_refund_id is null
$$;
create function private.finish_refund(p_refund uuid) returns void language plpgsql security definer set search_path = '' as $$
declare v_person uuid;
begin
  update public.refunds r set status = 'processed', processed_at = now(), problem = null, refund_number = private.next_number('refund')
    from public.payments p where r.id = p_refund and p.id = r.payment_id and r.status = 'approved' returning p.profile_id into v_person;
  if v_person is not null then perform private.queue(v_person, 'refund_paid', p_refund::text, jsonb_build_object('refund_id', p_refund)); end if;
end $$;
create or replace function public.refund_processed(p_refund uuid, p_gateway_refund text) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.refunds set gateway_refund_id = p_gateway_refund where id = p_refund and status = 'approved'
    and (gateway_refund_id is null or gateway_refund_id = p_gateway_refund);
  if found then perform private.finish_refund(p_refund); end if;
end $$;
-- p_final: Razorpay clearly said no, so another way is safe. Otherwise it may still have worked, and paying by hand could pay twice.
create function public.refund_problem(p_refund uuid, p_attempt integer, p_problem text, p_final boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.refunds set problem = left(p_problem, 200), by_hand_ok = p_final,
    attempt = attempt + p_final::integer, gateway_refund_id = case when p_final then null else gateway_refund_id end
    where id = p_refund and status = 'approved' and attempt = p_attempt;
  if found and p_final then perform private.tell_staff('refund_stuck', p_refund || '#' || p_attempt, jsonb_build_object('refund_id', p_refund)); end if;
end $$;
create function public.refund_news(p_gateway text, p_refund uuid, p_attempt integer, p_ok boolean) returns boolean
language plpgsql security definer set search_path = '' as $$
declare r public.refunds;
begin
  select * into r from public.refunds where status = 'approved'
    and (gateway_refund_id = p_gateway or (id = p_refund and attempt = p_attempt and gateway_refund_id is null)) for update;
  if r.id is null then return false; end if;
  if p_ok then perform public.refund_processed(r.id, p_gateway); else perform public.refund_problem(r.id, r.attempt, 'Razorpay could not send it', true); end if;
  return true;
end $$;

-- Owner only.
create function public.retry_refund(p_refund uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.need_owner();
  update public.refunds r set problem = null, by_hand_ok = false from public.payments p
    where r.id = p_refund and p.id = r.payment_id and p.source = 'razorpay' and r.status = 'approved' and r.by_hand_ok;
  if not found then raise exception 'cannot_retry'; end if;
end $$;
create function public.mark_refund_paid(p_refund uuid, p_reference text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.need_owner();
  if coalesce(btrim(p_reference), '') = '' then raise exception 'reference_needed'; end if;
  update public.refunds r set reference = btrim(p_reference) from public.payments p
    where r.id = p_refund and p.id = r.payment_id and r.status = 'approved' and (p.source = 'direct' or r.by_hand_ok);
  if not found then raise exception 'cannot_mark_paid'; end if;
  perform private.finish_refund(p_refund);
end $$;

-- A failed try waits 20 minutes before the email: most people simply try again.
create or replace function public.fail_payment(p_order text) returns void language plpgsql security definer set search_path = '' as $$
declare pay public.payments;
begin
  update public.payments set status = 'failed' where gateway_order_id = p_order and status = 'created' returning * into pay;
  if pay.id is not null then
    perform private.queue(pay.profile_id, 'payment_failed', pay.id::text, jsonb_build_object('payment_id', pay.id, 'batch_id', pay.batch_id));
    update public.messages set send_after = now() + interval '20 minutes' where dedupe_key = 'payment_failed:' || pay.id || ':' || pay.profile_id;
  end if;
end $$;

-- Server only. Takes the next emails to send, with the facts each one needs. Two runs never take the same one.
create function public.claim_messages(p_limit integer) returns table (id bigint, email text, name text, template text, data jsonb, facts jsonb)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  update public.messages m set status = 'skipped' where m.status = 'queued' and m.template = 'payment_failed'
    and exists (select 1 from public.payments p join public.payments f on f.batch_id = p.batch_id and f.profile_id = p.profile_id
      where f.id = (m.data ->> 'payment_id')::uuid and p.status in ('paid', 'needs_review'));
  return query
  with mine as (
    select m.id from public.messages m
    where (m.status = 'queued' and m.send_after <= now() or m.status = 'sending' and m.claimed_at < now() - interval '15 minutes')
      and m.template not in ('completion_letter', 'letter_withheld')   -- these wait until the letter itself is built
    order by m.id limit p_limit for update skip locked
  ), taken as (
    update public.messages m set status = 'sending', claimed_at = now(), attempts = m.attempts + 1 from mine where m.id = mine.id returning m.*
  )
  select m.id, p.email, p.full_name, m.template, m.data, jsonb_strip_nulls(jsonb_build_object(
    'course', c.title, 'batch', b.name,
    'classes', (select jsonb_agg(jsonb_build_object('number', x.number, 'starts_at', x.starts_at, 'ends_at', x.ends_at) order by x.starts_at)
      from public.sessions x where x.batch_id = b.id and x.status = 'scheduled'),
    'class_number', ss.number, 'payment_id', pay.id, 'paid_paise', pay.amount_paise, 'receipt_number', pay.receipt_number,
    'refund_paise', r.amount_paise, 'refund_number', r.refund_number, 'refund_reason', r.reason, 'refund_reference', r.reference, 'refund_problem', r.problem,
    'refund_direct', pay.source = 'direct' or r.reference is not null, 'person', buyer.full_name, 'person_email', buyer.email))
  from taken m join public.profiles p on p.id = m.profile_id
    left join public.refunds r on r.id = (m.data ->> 'refund_id')::uuid
    left join public.payments pay on pay.id = coalesce(r.payment_id, (m.data ->> 'payment_id')::uuid, (select y.id from public.payments y where y.seat_id = (m.data ->> 'seat_id')::uuid limit 1))
    left join public.profiles buyer on buyer.id = pay.profile_id
    left join public.sessions ss on ss.id = (m.data ->> 'session_id')::uuid
    left join public.batches b on b.id = coalesce((m.data ->> 'batch_id')::uuid, ss.batch_id, pay.batch_id)
    left join public.courses c on c.id = b.course_id
  order by m.id;
end $$;
create function public.finish_message(p_id bigint, p_sent boolean) returns void language sql security definer set search_path = '' as $$
  update public.messages set status = case when p_sent then 'sent' when attempts >= 5 then 'failed' else 'queued' end,
    sent_at = case when p_sent then now() end, send_after = now() + make_interval(mins => 10 * attempts) where id = p_id and status = 'sending'
$$;

-- decide_refund and cancel_batch now carry what their emails need.
create or replace function public.decide_refund(p_refund uuid, p_approve boolean, p_amount integer, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_by uuid := private.need_owner(); r public.refunds; pay public.payments; v_given integer;
begin
  if p_approve is null then raise exception 'reason_needed'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception 'reason_needed'; end if;
  select * into r from public.refunds where id = p_refund for update;
  if r.status is distinct from 'requested' then raise exception 'already_decided'; end if;
  select * into pay from public.payments where id = r.payment_id for update;
  if p_approve then
    select coalesce(sum(amount_paise), 0) into v_given from public.refunds where payment_id = pay.id and status in ('approved', 'processed');
    if p_amount is null or p_amount <= 0 or v_given + p_amount > pay.amount_paise then raise exception 'wrong_refund_amount'; end if;
  end if;
  update public.refunds set status = case when p_approve then 'approved' else 'declined' end,
    amount_paise = case when p_approve then p_amount end, decided_by = v_by, decided_at = now(), decision_reason = btrim(p_reason) where id = p_refund;
  if p_approve then update public.seats set status = 'refunded' where id = pay.seat_id and status = 'active'; end if;
  perform private.queue(pay.profile_id, case when p_approve then 'refund_approved' else 'refund_declined' end, p_refund::text,
    jsonb_build_object('refund_id', p_refund, 'reason', btrim(p_reason)));
end $$;
create or replace function public.cancel_batch(p_batch uuid, p_reason text) returns integer language plpgsql security definer set search_path = '' as $$
declare r record; v_count integer := 0;
begin
  perform private.need_owner();
  if coalesce(btrim(p_reason), '') = '' then raise exception 'reason_needed'; end if;
  update public.batches set status = 'cancelled' where id = p_batch and status <> 'cancelled';
  if not found then raise exception 'cannot_cancel'; end if;
  update public.sessions set status = 'cancelled' where batch_id = p_batch and ends_at > now();   -- classes already held stay on record
  for r in update public.seats set status = 'cancelled' where batch_id = p_batch and status = 'active' returning id, profile_id loop
    insert into public.refunds (payment_id, reason) select id, 'Batch cancelled: ' || btrim(p_reason) from public.payments
      where seat_id = r.id on conflict do nothing;
    perform private.queue(r.profile_id, 'batch_cancelled', p_batch::text, jsonb_build_object('batch_id', p_batch, 'reason', btrim(p_reason)));
    v_count := v_count + 1;
  end loop;
  return v_count;
end $$;

revoke all on function private.write_receipt(), private.seat_given(uuid), private.need_seat_free(uuid, uuid), private.open_refund(uuid, text), private.finish_refund(uuid),
  public.record_payment(uuid, text, text, text, integer, text, text, boolean), public.give_seat(uuid, uuid), public.ask_refund_for(uuid, text), public.withdraw_refund(uuid),
  public.approve_batch_refunds(uuid, text), public.refund_started(uuid, integer, text), public.refund_problem(uuid, integer, text, boolean), public.refund_news(text, uuid, integer, boolean),
  public.retry_refund(uuid), public.mark_refund_paid(uuid, text), public.claim_messages(integer), public.finish_message(bigint, boolean) from public;
grant execute on function public.record_payment(uuid, text, text, text, integer, text, text, boolean), public.give_seat(uuid, uuid), public.ask_refund_for(uuid, text),
  public.withdraw_refund(uuid), public.approve_batch_refunds(uuid, text), public.retry_refund(uuid), public.mark_refund_paid(uuid, text) to member;
