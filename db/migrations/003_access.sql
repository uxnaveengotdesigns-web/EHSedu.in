-- Who can read and write what. Everything is closed first, then opened one by one.
-- The server connects as the database owner, then drops to one of these two roles for each request.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'visitor') then create role visitor nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'member') then create role member nologin; end if;
end $$;
grant visitor, member to current_user;
grant usage on schema public to visitor, member;
do $$ declare t record; begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t.tablename);
  end loop;
end $$;
revoke all on all tables in schema public from public, visitor, member;
revoke all on all sequences in schema public from public, visitor, member;
revoke all on all functions in schema public from public, visitor, member;
revoke all on all functions in schema private from public, visitor, member;
revoke all on schema private from public, visitor;
grant usage on schema private to member;
grant execute on function private.me(), private.is_staff(), private.is_owner() to member;

-- Public website
grant select on public.courses, public.page_content to visitor, member;
create policy "published courses" on public.courses for select to visitor, member using (published);
create policy "published pages" on public.page_content for select to visitor, member using (published);
grant execute on function public.open_batches() to visitor, member;

-- Reading: own rows for learners, everything needed for staff
grant select on public.profiles, public.batches, public.sessions, public.seats, public.payments, public.refunds,
  public.attendance, public.resources, public.downloads, public.letters, public.waitlist, public.leads, public.consents,
  public.testimonials, public.messages, public.settings, public.activity_log to member;

create policy "own profile" on public.profiles for select to member using (id = (select private.me()) or (select private.is_staff()));
create policy "own seats" on public.seats for select to member using (profile_id = (select private.me()) or (select private.is_staff()));
create policy "own payments" on public.payments for select to member using (profile_id = (select private.me()) or (select private.is_staff()));
create policy "own waitlist" on public.waitlist for select to member using (profile_id = (select private.me()) or (select private.is_staff()));
create policy "own consents" on public.consents for select to member using (profile_id = (select private.me()) or (select private.is_staff()));
create policy "own downloads" on public.downloads for select to member using (profile_id = (select private.me()) or (select private.is_staff()));
create policy "own refunds" on public.refunds for select to member using ((select private.is_staff())
  or payment_id in (select id from public.payments where profile_id = (select private.me())));
create policy "own attendance" on public.attendance for select to member using ((select private.is_staff())
  or seat_id in (select id from public.seats where profile_id = (select private.me())));
create policy "own letters" on public.letters for select to member using ((select private.is_staff())
  or (decision <> 'pending' and seat_id in (select id from public.seats where profile_id = (select private.me()))));
create policy "own testimonials" on public.testimonials for select to member using ((select private.is_staff())
  or seat_id in (select id from public.seats where profile_id = (select private.me())));
create policy "my batches" on public.batches for select to member using ((select private.is_staff())
  or id in (select batch_id from public.seats where profile_id = (select private.me()) and status = 'active'));
create policy "my sessions" on public.sessions for select to member using ((select private.is_staff())
  or batch_id in (select batch_id from public.seats where profile_id = (select private.me()) and status = 'active'));
create policy "resources after the session" on public.resources for select to member using ((select private.is_staff())
  or session_id in (select s.id from public.sessions s join public.seats st on st.batch_id = s.batch_id
       where st.profile_id = (select private.me()) and st.status = 'active' and s.ends_at <= now()));
create policy "staff leads" on public.leads for select to member using ((select private.is_staff()));
create policy "staff messages" on public.messages for select to member using ((select private.is_staff()));
create policy "staff settings" on public.settings for select to member using ((select private.is_staff()));
create policy "owner log" on public.activity_log for select to member using ((select private.is_owner()));
create policy "staff courses" on public.courses for select to member using ((select private.is_staff()));
create policy "staff pages" on public.page_content for select to member using ((select private.is_staff()));

-- Staff writing. Price, status, money and letters are left out on purpose: those go through functions.
grant insert (kind, title, summary), update (title, summary, published) on public.courses to member;
grant insert (course_id, name, teaching_language, enrol_closes_at), update (name, teaching_language, enrol_closes_at) on public.batches to member;
grant insert (batch_id, number, title, starts_at, ends_at, meeting_ref), update (title, starts_at, ends_at, meeting_ref) on public.sessions to member;
grant insert, delete on public.resources to member;
grant insert (section, version, body, published), update (body, published) on public.page_content to member;
grant update (published) on public.testimonials to member;
grant update (value) on public.settings to member;
create policy "staff add courses" on public.courses for insert to member with check ((select private.is_staff()));
create policy "staff edit courses" on public.courses for update to member using ((select private.is_staff()));
create policy "staff add batches" on public.batches for insert to member with check ((select private.is_staff()));
create policy "staff edit batches" on public.batches for update to member using ((select private.is_staff()));
create policy "staff add sessions" on public.sessions for insert to member with check ((select private.is_staff()));
create policy "staff edit sessions" on public.sessions for update to member using ((select private.is_staff()));
create policy "staff add resources" on public.resources for insert to member with check ((select private.is_staff()));
create policy "staff delete resources" on public.resources for delete to member using ((select private.is_staff()));
create policy "staff add pages" on public.page_content for insert to member with check ((select private.is_staff()));
create policy "staff edit pages" on public.page_content for update to member using ((select private.is_staff()));
create policy "staff publish testimonials" on public.testimonials for update to member using ((select private.is_staff()));
create policy "owner edits settings" on public.settings for update to member using ((select private.is_owner()));

grant execute on function public.open_batch(uuid), public.set_course_price(uuid, integer), public.set_batch_price(uuid, integer),
  public.cancel_batch(uuid, text), public.record_attendance(uuid, uuid, integer, text), public.decide_letter(uuid, boolean, text),
  public.request_refund(uuid, text), public.open_refund_for_review(uuid), public.decide_refund(uuid, boolean, integer, text),
  public.update_my_details(text, text, text, text) to member;
