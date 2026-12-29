-- Making a batch with all its classes in one go, and moving a class.
insert into public.settings (key, value, note) values
  ('course_enrol_closes_hours', 24, 'Hours before class 1 when course sales stop'),
  ('webinar_enrol_closes_hours', 0, 'Hours before the webinar when sales stop');

create function private.check_class(p_starts timestamptz, p_ends timestamptz, p_ignore uuid default null) returns void
language plpgsql stable security definer set search_path = '' as $$
declare v_other text;
begin
  if p_starts is null or p_ends is null then raise exception 'date_missing'; end if;
  if p_starts <= now() then raise exception 'date_in_past'; end if;
  if p_ends <= p_starts then raise exception 'end_before_start'; end if;
  if p_ends - p_starts > interval '12 hours' then raise exception 'class_too_long'; end if;
  select b.name || ', class ' || s.number into v_other from public.sessions s join public.batches b on b.id = s.batch_id
    where s.status = 'scheduled' and s.id is distinct from p_ignore
      and tstzrange(s.starts_at, s.ends_at) && tstzrange(p_starts, p_ends) order by s.starts_at limit 1;
  if v_other is not null then raise exception 'time_clash' using errcode = '23P01', detail = v_other; end if;
end $$;

create function private.reset_enrol_close(p_batch uuid) returns void language sql security definer set search_path = '' as $$
  update public.batches b set enrol_closes_at =
    (select min(s.starts_at) from public.sessions s where s.batch_id = b.id and s.status = 'scheduled')
      - make_interval(hours => private.setting(c.kind || '_enrol_closes_hours'))
  from public.courses c where b.id = p_batch and c.id = b.course_id
    and exists (select 1 from public.sessions s where s.batch_id = b.id and s.status = 'scheduled')
$$;

-- p_sessions: [{"starts_at": "...", "ends_at": "..."}]. All of it is saved, or none of it.
create function public.create_batch(p_course uuid, p_name text, p_language text, p_sessions jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_batch uuid; r record; v_number integer := 0;
begin
  perform private.need_staff();
  if coalesce(btrim(p_name), '') = '' then raise exception 'name_missing'; end if;
  if not exists (select 1 from public.courses where id = p_course) then raise exception 'course_not_found'; end if;
  if jsonb_typeof(p_sessions) is distinct from 'array' or jsonb_array_length(p_sessions) not between 1 and 20 then raise exception 'date_missing'; end if;
  insert into public.batches (course_id, name, teaching_language, enrol_closes_at)
    values (p_course, btrim(p_name), nullif(p_language, ''), now()) returning id into v_batch;
  for r in select x.starts_at, x.ends_at from jsonb_to_recordset(p_sessions) as x(starts_at timestamptz, ends_at timestamptz) order by x.starts_at loop
    perform private.check_class(r.starts_at, r.ends_at);
    v_number := v_number + 1;
    insert into public.sessions (batch_id, number, starts_at, ends_at) values (v_batch, v_number, r.starts_at, r.ends_at);
  end loop;
  perform private.reset_enrol_close(v_batch);
  if (select enrol_closes_at from public.batches where id = v_batch) <= now() then raise exception 'too_soon'; end if;
  return v_batch;
end $$;

-- Everyone with a seat is told. Returns how many.
create function public.move_session(p_session uuid, p_starts timestamptz, p_ends timestamptz) returns integer
language plpgsql security definer set search_path = '' as $$
declare s public.sessions; r record; v_told integer := 0;
begin
  perform private.need_staff();
  select * into s from public.sessions where id = p_session for update;
  if s.status is distinct from 'scheduled' then raise exception 'class_not_found'; end if;
  if s.ends_at <= now() then raise exception 'class_is_over'; end if;
  if s.starts_at = p_starts and s.ends_at = p_ends then return 0; end if;
  perform private.check_class(p_starts, p_ends, p_session);
  update public.sessions set starts_at = p_starts, ends_at = p_ends where id = p_session;
  perform private.reset_enrol_close(s.batch_id);
  for r in select profile_id from public.seats where batch_id = s.batch_id and status = 'active' loop
    perform private.queue(r.profile_id, 'class_moved', p_session || '@' || extract(epoch from now()),
      jsonb_build_object('session_id', p_session, 'starts_at', p_starts, 'was', s.starts_at));
    v_told := v_told + 1;
  end loop;
  return v_told;
end $$;

-- Times now change only through move_session, so nobody is left uninformed.
revoke update (starts_at, ends_at) on public.sessions from member;
revoke all on function private.check_class(timestamptz, timestamptz, uuid), private.reset_enrol_close(uuid),
  public.create_batch(uuid, text, text, jsonb), public.move_session(uuid, timestamptz, timestamptz) from public;
grant execute on function public.create_batch(uuid, text, text, jsonb), public.move_session(uuid, timestamptz, timestamptz) to member;
