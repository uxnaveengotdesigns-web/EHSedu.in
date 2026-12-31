-- Class links, reminders, attendance for a whole class at once, and the completion letter.

-- A short number each learner adds to their Zoom name. Zoom often hides emails, so this is how a report is matched.
alter table public.seats add column code integer generated always as identity (start with 1001);
alter table public.seats add constraint seats_code_key unique (code);

alter table public.sessions add column attendance_at timestamptz, add column attendance_by uuid references public.profiles (id);
create index on public.sessions (attendance_by);

alter table public.letters add column letter jsonb;     -- exactly what the letter says
alter table public.seller add column signatory text not null default '', add column signatory_title text not null default '';
grant update (signatory, signatory_title) on public.seller to member;

-- The class link. Learners never see it early: the server hands it out near the start.
create function public.set_meeting(p_session uuid, p_link text, p_later boolean) returns integer language plpgsql security definer set search_path = '' as $$
declare s public.sessions; v_link text := nullif(btrim(p_link), ''); v_count integer;
begin
  perform private.need_staff();
  if v_link is not null and (length(v_link) > 500 or v_link !~* '^https://([a-z0-9-]+\.)*(zoom\.us|meet\.google\.com)/[^\s<>"]+$') then raise exception 'bad_link'; end if;
  select * into s from public.sessions where id = p_session;
  if s.id is null or s.status <> 'scheduled' then raise exception 'class_not_found'; end if;
  update public.sessions set meeting_ref = v_link where status = 'scheduled'
    and (id = p_session or (p_later is true and batch_id = s.batch_id and starts_at > s.starts_at));
  get diagnostics v_count = row_count;
  return v_count;
end $$;
revoke insert (meeting_ref), update (meeting_ref) on public.sessions from member;

-- The link for one learner, from 30 minutes before the class until it ends.
create function public.join_class(p_session uuid) returns text language plpgsql stable security definer set search_path = '' as $$
declare s public.sessions;
begin
  select x.* into s from public.sessions x where x.id = p_session and x.status = 'scheduled'
    and (private.is_staff() or exists (select 1 from public.seats t where t.batch_id = x.batch_id and t.profile_id = private.me() and t.status = 'active'));
  if s.id is null then raise exception 'class_not_found'; end if;
  if s.ends_at <= now() then raise exception 'class_is_over'; end if;
  if s.starts_at > now() + interval '30 minutes' then raise exception 'too_early'; end if;
  if s.meeting_ref is null then raise exception 'no_link_yet'; end if;
  return s.meeting_ref;
end $$;

-- Attendance for everyone in one class. p_rows: [{"seat": "...", "minutes": 170}]. Anyone left out was absent.
-- The first save is free. Every later change needs a reason and is marked as a correction.
create function public.save_attendance(p_session uuid, p_rows jsonb, p_reason text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_by uuid := private.need_staff(); s public.sessions; r record; v_again boolean; v_need numeric; v_present integer := 0; v_locked integer := 0; v_reason text := nullif(btrim(p_reason), '');
begin
  select * into s from public.sessions where id = p_session for update;
  if s.id is null or s.status <> 'scheduled' then raise exception 'class_not_found'; end if;
  if s.ends_at > now() then raise exception 'class_not_over'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception 'check_your_input'; end if;
  if exists (select 1 from jsonb_to_recordset(p_rows) as x(seat uuid, minutes integer) where x.minutes is null or x.minutes not between 0 and 1440
      or not exists (select 1 from public.seats t where t.id = x.seat and t.batch_id = s.batch_id)) then raise exception 'seat_not_in_session'; end if;
  v_again := s.attendance_at is not null;
  v_need := extract(epoch from (s.ends_at - s.starts_at)) / 60 * private.setting('attended_percent') / 100;
  for r in select t.id, coalesce((select max(x.minutes) from jsonb_to_recordset(p_rows) as x(seat uuid, minutes integer) where x.seat = t.id), 0) as minutes,
      a.minutes as before, exists (select 1 from public.letters l where l.seat_id = t.id and l.decision = 'send') as locked
    from public.seats t left join public.attendance a on a.seat_id = t.id and a.session_id = p_session
    where t.batch_id = s.batch_id and t.status = 'active' order by t.id loop
    if r.before is distinct from r.minutes then
      if r.locked then v_locked := v_locked + 1; continue; end if;   -- a letter already states the old number
      if v_again and v_reason is null then raise exception 'reason_needed'; end if;
      insert into public.attendance (seat_id, session_id, minutes, counted, corrected_by, correction_reason)
        values (r.id, p_session, r.minutes, r.minutes >= v_need, case when v_again then v_by end, case when v_again then v_reason end)
      on conflict (seat_id, session_id) do update set minutes = excluded.minutes, counted = excluded.counted,
        corrected_by = excluded.corrected_by, correction_reason = excluded.correction_reason;
    end if;
    if r.minutes >= v_need then v_present := v_present + 1; end if;
  end loop;
  update public.sessions set attendance_at = now(), attendance_by = v_by where id = p_session;
  update public.letters l set sessions_attended = (select count(*) from public.attendance a where a.seat_id = l.seat_id and a.counted)
    from public.seats t where t.id = l.seat_id and t.batch_id = s.batch_id and l.decision <> 'send';
  return jsonb_build_object('present', v_present, 'locked', v_locked);
end $$;

-- The learner chooses how their name appears, until the letter is sent.
create function public.set_letter_name(p_seat uuid, p_name text) returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(btrim(p_name), '') = '' or length(p_name) > 120 then raise exception 'person_name_missing'; end if;
  if exists (select 1 from public.letters where seat_id = p_seat and decision = 'send') then raise exception 'letter_already_sent'; end if;
  update public.seats set letter_name = btrim(p_name) where id = p_seat and profile_id = private.me() and status = 'active';
  if not found then raise exception 'seat_not_found'; end if;
end $$;
-- Staff fix a spelling mistake. The number and everything else stay the same.
create function public.correct_letter_name(p_seat uuid, p_name text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.need_staff();
  if coalesce(btrim(p_name), '') = '' or length(p_name) > 120 then raise exception 'person_name_missing'; end if;
  update public.seats set letter_name = btrim(p_name) where id = p_seat;
  if not found then raise exception 'seat_not_found'; end if;
  update public.letters set letter = jsonb_set(letter, '{name}', to_jsonb(btrim(p_name))) where seat_id = p_seat and letter is not null;
end $$;

create function private.attendance_missing(p_batch uuid) returns boolean language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.sessions where batch_id = p_batch and status = 'scheduled' and attendance_at is null) $$;

-- Staff need not wait for the next day once the last class is over.
create function public.prepare_letters_now(p_batch uuid) returns integer language plpgsql security definer set search_path = '' as $$
begin
  perform private.need_staff();
  if not exists (select 1 from public.batches b join public.courses c on c.id = b.course_id where b.id = p_batch and c.kind = 'course' and b.status in ('open', 'closed')) then raise exception 'no_letters_here'; end if;
  if exists (select 1 from public.sessions where batch_id = p_batch and status = 'scheduled' and ends_at > now()) then raise exception 'classes_not_over'; end if;
  if private.attendance_missing(p_batch) then raise exception 'attendance_missing'; end if;
  return private.prepare_letters(p_batch);
end $$;

-- "Do not send" can later become "send". A sent letter stays sent.
create or replace function public.decide_letter(p_seat uuid, p_send boolean, p_reason text default null) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_by uuid := private.need_staff(); l public.letters; t public.seats; v_number integer; v_letter jsonb;
begin
  if p_send is null then raise exception 'check_your_input'; end if;
  select * into l from public.letters where seat_id = p_seat for update;
  if l.seat_id is null then raise exception 'letter_not_ready'; end if;
  if l.decision = 'send' or (l.decision = 'withhold' and not p_send) then raise exception 'already_decided'; end if;
  select * into t from public.seats where id = p_seat;
  if t.status <> 'active' then raise exception 'seat_not_active'; end if;
  if private.attendance_missing(t.batch_id) then raise exception 'attendance_missing'; end if;
  if p_send and l.sessions_attended = 0 then raise exception 'did_not_attend'; end if;
  if (not p_send or l.sessions_attended < l.sessions_total) and coalesce(btrim(p_reason), '') = '' then raise exception 'reason_needed'; end if;
  if p_send then
    select jsonb_build_object('seller', to_jsonb(s) - 'only_one', 'name', coalesce(nullif(t.letter_name, ''), nullif(p.full_name, ''), p.email), 'course', c.title, 'batch', b.name,
      'attended', l.sessions_attended, 'total', l.sessions_total, 'first', x.first, 'last', x.last, 'hours', x.hours) into v_letter
    from public.seller s, public.profiles p, public.batches b join public.courses c on c.id = b.course_id,
      lateral (select min(starts_at) as first, max(starts_at) as last, round(sum(extract(epoch from ends_at - starts_at)) / 3600, 1) as hours from public.sessions where batch_id = b.id and status = 'scheduled') x
    where p.id = t.profile_id and b.id = t.batch_id;
    if v_letter #>> '{seller,signatory}' = '' then raise exception 'signatory_missing'; end if;
    v_number := private.next_number('letter');
  end if;
  update public.letters set decision = case when p_send then 'send' else 'withhold' end, decided_by = v_by,
    decided_at = now(), reason = p_reason, number = v_number, letter = v_letter where seat_id = p_seat;
  perform private.queue(t.profile_id, case when p_send then 'completion_letter' else 'letter_withheld' end, p_seat::text,
    jsonb_build_object('seat_id', p_seat, 'batch_id', t.batch_id, 'attended', l.sessions_attended, 'total', l.sessions_total) || case when p_send then '{}' else jsonb_build_object('reason', p_reason) end);
  return v_number;
end $$;
create function public.send_full_letters(p_batch uuid) returns integer language plpgsql security definer set search_path = '' as $$
declare r record; v_count integer := 0;
begin
  perform private.need_staff();
  for r in select l.seat_id from public.letters l join public.seats t on t.id = l.seat_id join public.profiles p on p.id = t.profile_id
    where t.batch_id = p_batch and t.status = 'active' and l.decision = 'pending' and l.sessions_attended = l.sessions_total and l.sessions_total > 0 order by p.full_name, l.seat_id loop
    perform public.decide_letter(r.seat_id, true, null);
    v_count := v_count + 1;
  end loop;
  return v_count;
end $$;

-- Added to the hourly work: class reminders for learners, and nudges for staff.
create function public.class_jobs() returns void language plpgsql security definer set search_path = '' as $$
declare s record; r record; v_soon boolean;
begin
  for s in select x.*, x.id || '@' || extract(epoch from x.starts_at)::bigint as key from public.sessions x join public.batches b on b.id = x.batch_id
    where x.status = 'scheduled' and b.status in ('open', 'closed') and x.starts_at > now() and x.starts_at <= now() + interval '24 hours' loop
    v_soon := s.starts_at <= now() + interval '70 minutes';
    for r in select profile_id from public.seats where batch_id = s.batch_id and status = 'active' loop
      perform private.queue(r.profile_id, case when v_soon then 'class_soon' else 'class_tomorrow' end, s.key,
        jsonb_build_object('session_id', s.id, 'batch_id', s.batch_id, 'starts_at', s.starts_at));
    end loop;
    if s.meeting_ref is null and exists (select 1 from public.seats where batch_id = s.batch_id and status = 'active') then
      perform private.tell_staff('link_missing', s.key, jsonb_build_object('session_id', s.id, 'batch_id', s.batch_id, 'starts_at', s.starts_at));
    end if;
  end loop;
  for s in select x.id, x.batch_id from public.sessions x join public.batches b on b.id = x.batch_id join public.courses c on c.id = b.course_id
    where x.status = 'scheduled' and c.kind = 'course' and b.status in ('open', 'closed') and x.attendance_at is null
      and x.ends_at between now() - interval '14 days' and now() - interval '2 hours'
      and exists (select 1 from public.seats where batch_id = x.batch_id and status = 'active') loop
    perform private.tell_staff('attendance_needed', s.id::text, jsonb_build_object('session_id', s.id, 'batch_id', s.batch_id));
  end loop;
end $$;

-- Letters are ready to go out now. A reminder for a class that moved, began or was left is dropped.
create or replace function public.claim_messages(p_limit integer) returns table (id bigint, email text, name text, template text, data jsonb, facts jsonb)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  update public.messages m set status = 'skipped' where m.status = 'queued' and m.template = 'payment_failed'
    and exists (select 1 from public.payments p join public.payments f on f.batch_id = p.batch_id and f.profile_id = p.profile_id
      where f.id = (m.data ->> 'payment_id')::uuid and p.status in ('paid', 'needs_review'));
  update public.messages m set status = 'skipped' where m.status = 'queued' and m.template in ('class_tomorrow', 'class_soon')
    and not exists (select 1 from public.sessions x join public.seats t on t.batch_id = x.batch_id and t.status = 'active' and t.profile_id = m.profile_id
      where x.id = (m.data ->> 'session_id')::uuid and x.status = 'scheduled' and x.starts_at = (m.data ->> 'starts_at')::timestamptz and x.starts_at > now());
  return query
  with mine as (
    select m.id from public.messages m
    where m.status = 'queued' and m.send_after <= now() or m.status = 'sending' and m.claimed_at < now() - interval '15 minutes'
    order by m.template <> 'class_soon', m.id limit p_limit for update skip locked
  ), taken as (
    update public.messages m set status = 'sending', claimed_at = now(), attempts = m.attempts + 1 from mine where m.id = mine.id returning m.*
  )
  select m.id, p.email, p.full_name, m.template, m.data, jsonb_strip_nulls(jsonb_build_object(
    'course', c.title, 'batch', b.name,
    'classes', (select jsonb_agg(jsonb_build_object('number', x.number, 'starts_at', x.starts_at, 'ends_at', x.ends_at) order by x.starts_at)
      from public.sessions x where x.batch_id = b.id and x.status = 'scheduled'),
    'class_number', ss.number, 'payment_id', pay.id, 'paid_paise', pay.amount_paise, 'receipt_number', pay.receipt_number,
    'refund_paise', r.amount_paise, 'refund_number', r.refund_number, 'refund_reason', r.reason, 'refund_reference', r.reference, 'refund_problem', r.problem,
    'refund_direct', pay.source = 'direct' or r.reference is not null, 'person', buyer.full_name, 'person_email', buyer.email,
    'zoom_name', (select coalesce(nullif(p.full_name, ''), 'Learner') || ' ' || t.code from public.seats t where t.batch_id = b.id and t.profile_id = p.id and t.status = 'active'),
    'letter_number', l.number, 'letter_name', l.letter ->> 'name'))
  from taken m join public.profiles p on p.id = m.profile_id
    left join public.refunds r on r.id = (m.data ->> 'refund_id')::uuid
    left join public.payments pay on pay.id = coalesce(r.payment_id, (m.data ->> 'payment_id')::uuid, (select y.id from public.payments y where y.seat_id = (m.data ->> 'seat_id')::uuid limit 1))
    left join public.profiles buyer on buyer.id = pay.profile_id
    left join public.sessions ss on ss.id = (m.data ->> 'session_id')::uuid
    left join public.batches b on b.id = coalesce((m.data ->> 'batch_id')::uuid, ss.batch_id, pay.batch_id)
    left join public.courses c on c.id = b.course_id
    left join public.letters l on l.seat_id = (m.data ->> 'seat_id')::uuid
  order by m.id;
end $$;
create or replace function public.finish_message(p_id bigint, p_sent boolean) returns void language plpgsql security definer set search_path = '' as $$
declare m public.messages;
begin
  update public.messages set status = case when p_sent then 'sent' when attempts >= 5 then 'failed' else 'queued' end,
    sent_at = case when p_sent then now() end, send_after = now() + make_interval(mins => 10 * attempts) where id = p_id and status = 'sending' returning * into m;
  if p_sent and m.template = 'completion_letter' then update public.letters set sent_at = now() where seat_id = (m.data ->> 'seat_id')::uuid; end if;
end $$;

revoke all on function private.attendance_missing(uuid), public.set_meeting(uuid, text, boolean), public.join_class(uuid), public.save_attendance(uuid, jsonb, text), public.set_letter_name(uuid, text),
  public.correct_letter_name(uuid, text), public.prepare_letters_now(uuid), public.send_full_letters(uuid), public.class_jobs() from public;
grant execute on function public.set_meeting(uuid, text, boolean), public.join_class(uuid), public.save_attendance(uuid, jsonb, text), public.set_letter_name(uuid, text),
  public.correct_letter_name(uuid, text), public.prepare_letters_now(uuid), public.send_full_letters(uuid) to member;
