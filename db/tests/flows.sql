-- Walks the rulebook. Any broken rule stops the run with an error.
\set ON_ERROR_STOP on
\set QUIET on
create schema t;
create function t.ok(p boolean, name text) returns void language plpgsql as
$$ begin if p is not true then raise exception 'FAILED: %', name; end if; raise notice 'ok   %', name; end $$;
create function t.fails(q text, want text, name text) returns void language plpgsql as $$
begin
  begin execute q; exception when others then
    if position(want in sqlerrm || ' ' || sqlstate) = 0 then raise exception 'FAILED: % (got %)', name, sqlerrm; end if;
    raise notice 'ok   %', name; return;
  end;
  raise exception 'FAILED: % (nothing stopped it)', name;
end $$;
create function t.login(mail text) returns void language plpgsql security definer as $$
begin perform set_config('app.profile_id', coalesce((select id::text from public.profiles where email = mail), ''), false); end $$;
create function t.batch(n text) returns uuid language sql security definer as $$ select id from public.batches where name = n $$;
create function t.seat(b text, mail text) returns uuid language sql security definer as
$$ select s.id from public.seats s join public.profiles p on p.id = s.profile_id where s.batch_id = t.batch(b) and p.email = mail order by s.created_at desc limit 1 $$;
create function t.buy(b text, mail text) returns text language plpgsql security definer as $$
declare c record; r record; begin
  select * into c from public.start_checkout(t.batch(b), mail, 'Test ' || mail, '9000000000', true);
  perform public.set_gateway_order(c.payment_id, 'order_' || c.payment_id);
  select * into r from public.confirm_payment('evt_' || c.payment_id, 'order_' || c.payment_id, 'pay_' || c.payment_id, c.amount_paise, 'upi');
  return r.result; end $$;
grant usage on schema t to member, visitor;
grant execute on all functions in schema t to member, visitor;

insert into public.profiles (email, role) values ('owner@x.test', 'owner'), ('coord@x.test', 'coordinator'), ('a@x.test', 'learner'), ('b@x.test', 'learner');

\echo '--- login'
select t.ok(public.start_login(' A@X.test ', 'h1'), 'a login code can be sent');
select t.ok(public.finish_login('a@x.test', 'wrong', 'tok0') is null, 'a wrong code is refused');
select t.ok(public.finish_login('a@x.test', 'h1', 'tok1') = (select id from public.profiles where email = 'a@x.test'), 'the right code logs in the right person');
select t.ok(public.finish_login('a@x.test', 'h1', 'tok2') is null, 'a code works only once');
select t.ok(public.who_is('tok1') is not null and public.who_is('nope') is null, 'only a real session is recognised');
select public.end_login('tok1') \g /dev/null
select t.ok(public.who_is('tok1') is null, 'logging out ends the session');
select t.ok(public.start_login('b@x.test', 'h2'), 'a second person asks for a code');
select t.ok(bool_and(public.finish_login('b@x.test', 'guess' || n, 'x' || n) is null), 'five wrong guesses fail') from generate_series(1, 5) n;
select t.ok(public.finish_login('b@x.test', 'h2', 'tok3') is null, 'after five guesses even the right code is refused');
select t.ok(count(*) filter (where public.start_login('spam@x.test', 'h' || n)) = 5, 'at most five codes an hour') from generate_series(1, 8) n;
select t.ok(public.start_login('owner@x.test', 'h3') and public.finish_login('owner@x.test', 'h3', 'tok4') is not null, 'the owner logs in');
select t.ok(expires_at < now() + interval '13 hours', 'staff are logged out after 12 hours') from private.login_sessions where token_hash = 'tok4';
update private.login_codes set code_hash = 'h4', wrong_tries = 0, expires_at = now() - interval '1 second' where email = 'b@x.test';
select t.ok(public.finish_login('b@x.test', 'h4', 'tok5') is null, 'an old code is refused');

\echo '--- setup by staff'
select t.login('coord@x.test'); set role member;
insert into public.courses (kind, title) values ('course', 'Zero to EHS Professional'), ('webinar', 'Webinar');
insert into public.batches (course_id, name, enrol_closes_at) select id, 'B1', now() + interval '9 days' from public.courses where kind = 'course';
insert into public.batches (course_id, name, enrol_closes_at) select id, 'W1', now() + interval '1 day' from public.courses where kind = 'webinar';
insert into public.sessions (batch_id, number, starts_at, ends_at) select t.batch('B1'), n, now() + make_interval(days => 9 + n), now() + make_interval(days => 9 + n, hours => 3) from generate_series(1, 3) n;
select t.ok((select seat_limit = 50 from public.batches where name = 'B1'), 'a course batch has 50 seats');
select t.ok((select seat_limit = 95 from public.batches where name = 'W1'), 'a webinar has 95 seats');
select t.fails($$insert into public.sessions (batch_id, number, starts_at, ends_at) values (t.batch('W1'), 1, now() + interval '10 days 1 hour', now() + interval '10 days 2 hours')$$, 'one_mentor_no_overlap', 'two classes at the same time are refused');
select t.fails($$select public.open_batch(t.batch('B1'))$$, 'no_price', 'a batch without a price cannot open');
select t.fails($$select public.set_course_price((select id from public.courses where kind = 'course'), 49900)$$, 'owner_only', 'the coordinator cannot set prices');
select t.fails($$update public.courses set price_paise = 1$$, '42501', 'the coordinator cannot edit a price directly');
select t.fails($$update public.batches set status = 'open'$$, '42501', 'a batch cannot be opened by editing the record');
reset role; select t.login('owner@x.test'); set role member;
select public.set_course_price(id, 49900) from public.courses where kind = 'course';
update public.courses set published = true;
select t.ok(public.open_batch(t.batch('B1')) = 0, 'the owner opens batch 1');
reset role; select t.login(null);

\echo '--- seats and payments'
select t.ok(t.buy('B1', 'a@x.test') = 'paid', 'a payment gives a seat');
select t.ok((select receipt_number = 1 from public.payments where status = 'paid'), 'the first receipt is number 1');
select t.ok((select result = 'paid' from public.confirm_payment('evt_again', (select gateway_order_id from public.payments), (select gateway_payment_id from public.payments), 49900, 'upi'))
  and (select count(*) = 1 from public.seats), 'the same payment sent twice gives one seat');
select t.fails($$select * from public.start_checkout(t.batch('B1'), 'A@x.test ', 'x', '1', true)$$, 'already_has_seat', 'one person cannot buy two seats in a batch');
select t.fails($$select * from public.start_checkout(t.batch('B1'), 'kid@x.test', 'x', '1', false)$$, 'age_not_confirmed', 'age must be confirmed');
select t.ok(bool_and(t.buy('B1', 'buyer' || n || '@x.test') = 'paid'), '47 more people buy') from generate_series(1, 47) n;
select * from public.start_checkout(t.batch('B1'), 'b@x.test', 'B', '1', true) \gset b_
select * from public.start_checkout(t.batch('B1'), 'late@x.test', 'Late', '1', true) \gset late_
select t.ok(private.free_seats(t.batch('B1')) = 0, '48 paid and 2 held leaves none');
select t.fails($$select * from public.start_checkout(t.batch('B1'), 'c@x.test', 'C', '1', true)$$, 'batch_full', 'person 51 is refused');
select t.ok((select count(*) = 1 from public.start_checkout(t.batch('B1'), 'b@x.test', 'B', '1', true) x where x.payment_id = :'b_payment_id'), 'reopening checkout keeps the same hold');
update public.seat_holds set expires_at = now() - interval '1 second' where payment_id = :'late_payment_id';
select t.ok(t.buy('B1', 'c@x.test') = 'paid', 'an expired hold goes back on sale');
select public.set_gateway_order(:'late_payment_id', 'order_late'), public.set_gateway_order(:'b_payment_id', 'order_b') \g /dev/null
select t.ok((select result = 'needs_review' from public.confirm_payment('e_b', 'order_b', 'pay_b', 100, 'upi')), 'a wrong amount never gives a seat');
select t.ok(t.buy('B1', 'last@x.test') = 'paid', 'seat 50 is sold');
select t.ok((select count(*) = 50 from public.seats where status = 'active'), 'exactly 50 seats are sold');
select t.ok((select count(*) = 2 from public.messages where template = 'batch_full_no_next'), 'both staff hear that no next batch exists');
select t.ok((select result = 'needs_review' from public.confirm_payment('e_l', 'order_late', 'pay_l', 49900, 'upi')), 'a late payment to a full batch goes to admin');

\echo '--- waiting list'
select t.ok(public.join_waitlist((select id from public.courses where kind = 'course'), 'w' || n || '@x.test', 'W', '1') = n, 'waiting place ' || n) from generate_series(1, 2) n;
select t.ok(public.join_waitlist((select id from public.courses where kind = 'course'), 'w1@x.test', 'W', '1') = 1, 'joining twice keeps the first place');
select t.login('owner@x.test'); set role member;
insert into public.batches (course_id, name, enrol_closes_at) select id, 'B2', now() + interval '19 days' from public.courses where kind = 'course';
insert into public.sessions (batch_id, number, starts_at, ends_at) select t.batch('B2'), n, now() + make_interval(days => 19 + n), now() + make_interval(days => 19 + n, hours => 3) from generate_series(1, 3) n;
select t.ok(public.open_batch(t.batch('B2')) = 2, 'opening batch 2 emails both people waiting');
reset role; select t.login(null);
select t.fails($$select * from public.start_checkout(t.batch('B2'), 'new@x.test', 'N', '1', true)$$, 'waitlist_only', 'others wait 24 hours');
select t.ok(t.buy('B2', 'w1@x.test') = 'paid', 'a waiting person can buy early');
update public.batches set opened_at = now() - interval '3 days', public_from = now() - interval '2 days' where name = 'B2';
select public.scheduled_jobs(), public.scheduled_jobs() \g /dev/null
select t.ok((select count(*) = 1 from public.messages where template = 'waitlist_reminder'), 'only the unpaid person is reminded, once');
select t.ok(t.buy('B2', 'new@x.test') = 'paid', 'after 24 hours anyone can buy');

\echo '--- making and moving batches'
select t.login('coord@x.test'); set role member;
select t.ok(public.create_batch((select id from public.courses where kind = 'course'), 'M1', 'English', jsonb_build_array(
  jsonb_build_object('starts_at', now() + interval '62 days', 'ends_at', now() + interval '62 days 3 hours'),
  jsonb_build_object('starts_at', now() + interval '60 days', 'ends_at', now() + interval '60 days 3 hours'))) is not null, 'a batch and its classes are made together');
select t.ok((select enrol_closes_at = now() + interval '59 days' or abs(extract(epoch from enrol_closes_at - now() - interval '59 days')) < 5 from public.batches where name = 'M1'), 'sales stop a day before class 1, even when dates are out of order');
select t.fails($$select public.create_batch((select id from public.courses where kind = 'webinar'), 'M2', '', jsonb_build_array(
  jsonb_build_object('starts_at', now() + interval '70 days', 'ends_at', now() + interval '70 days 1 hour'),
  jsonb_build_object('starts_at', now() + interval '60 days 1 hour', 'ends_at', now() + interval '60 days 2 hours')))$$, 'time_clash', 'one clashing class refuses the whole batch');
select t.ok(not exists (select 1 from public.batches where name = 'M2'), 'and leaves nothing half-made');
select t.fails($$select public.create_batch((select id from public.courses where kind = 'course'), 'M3', '', jsonb_build_array(
  jsonb_build_object('starts_at', now() + interval '5 hours', 'ends_at', now() + interval '6 hours')))$$, 'too_soon', 'a course cannot start tomorrow with sales already closed');
select t.fails($$select public.create_batch((select id from public.courses where kind = 'course'), 'M4', '', '[]')$$, 'date_missing', 'a batch needs a class');
select t.fails($$update public.sessions set starts_at = now()$$, '42501', 'times cannot be edited behind the learners'' backs');
select t.ok(public.move_session((select id from public.sessions where batch_id = t.batch('B2') and number = 1), now() + interval '18 days', now() + interval '18 days 3 hours') = (select count(*) from public.seats where batch_id = t.batch('B2') and status = 'active'), 'moving a class tells everyone with a seat');
select t.ok((select count(*) from public.messages where template = 'class_moved') > 0, 'the messages are queued');
select t.fails($$select public.move_session((select id from public.sessions where batch_id = t.batch('M1') and number = 1), now() + interval '62 days', now() + interval '62 days 1 hour')$$, 'time_clash', 'a class cannot move onto another');
reset role; select t.login('b@x.test'); set role member;
select t.fails($$select public.create_batch(gen_random_uuid(), 'x', '', '[]')$$, 'staff_only', 'a learner cannot make a batch');
reset role; select t.login(null);

\echo '--- classes and letters'
update public.sessions set starts_at = starts_at - interval '20 days', ends_at = ends_at - interval '20 days' where batch_id = t.batch('B1');
select t.ok(public.record_attendance(t.seat('B1','a@x.test'), id, 135), 'exactly 75% counts') from public.sessions where batch_id = t.batch('B1') and number = 1;
select t.ok(not public.record_attendance(t.seat('B1','c@x.test'), id, 134), 'one minute less does not') from public.sessions where batch_id = t.batch('B1') and number = 1;
select public.record_attendance(t.seat('B1','a@x.test'), id, 180) from public.sessions where batch_id = t.batch('B1') \g /dev/null
select public.scheduled_jobs() \g /dev/null
select t.ok((select count(*) = 50 from public.letters where decision = 'pending'), 'every learner waits for a decision, nothing is sent');
select t.login('a@x.test'); set role member;
select t.ok((select count(*) = 0 from public.letters), 'a learner cannot see an undecided letter');
select t.fails($$select public.decide_letter(t.seat('B1','a@x.test'), true)$$, 'staff_only', 'a learner cannot approve a letter');
reset role; select t.login('coord@x.test'); set role member;
select t.ok(public.decide_letter(t.seat('B1','a@x.test'), true) = 1, 'full attendance: sent without a reason');
select t.fails($$select public.decide_letter(t.seat('B1','c@x.test'), true, 'kind')$$, 'did_not_attend', 'no letter for zero sessions');
select t.fails($$select public.record_attendance(t.seat('B1','c@x.test'), (select id from public.sessions where batch_id = t.batch('B1') and number = 1), 180)$$, 'reason_needed', 'a correction needs a reason');
select t.ok(public.record_attendance(t.seat('B1','c@x.test'), (select id from public.sessions where batch_id = t.batch('B1') and number = 1), 180, 'Internet dropped'), 'a correction with a reason counts');
select t.fails($$select public.decide_letter(t.seat('B1','c@x.test'), true)$$, 'reason_needed', '1 of 3 needs a reason');
select t.ok(public.decide_letter(t.seat('B1','c@x.test'), true, 'Medical leave') = 2, 'admin can still choose to send');
reset role; select t.login(null);
select t.ok(public.record_attendance(t.seat('B1','last@x.test'), (select id from public.sessions where batch_id = t.batch('B1') and number = 1), 0) = false, 'import works for others');

\echo '--- refunds'
select t.login('b@x.test'); set role member;
select t.fails($$select public.request_refund(t.seat('B1','a@x.test'), 'mine')$$, 'seat_not_found', 'nobody can ask for another person''s refund');
reset role;
select t.login('new@x.test'); set role member;
select public.request_refund(t.seat('B2','new@x.test'), 'Cannot attend') as refund \gset
select t.fails(format('select public.decide_refund(%L, true, 100, %L)', :'refund', 'x'), 'owner_only', 'a learner cannot approve a refund');
reset role; select t.login('coord@x.test'); set role member;
select t.fails(format('select public.decide_refund(%L, true, 100, %L)', :'refund', 'x'), 'owner_only', 'the coordinator cannot approve a refund');
reset role; select t.login('owner@x.test'); set role member;
select t.fails(format('select public.decide_refund(%L, true, 49901, %L)', :'refund', 'x'), 'wrong_refund_amount', 'a refund cannot be more than was paid');
select public.decide_refund(:'refund', true, 49900, 'Asked in time') \g /dev/null
reset role;
select t.ok((select status = 'refunded' from public.seats where id = t.seat('B2','new@x.test')), 'access closes when a refund is approved');
select t.ok(private.free_seats(t.batch('B2')) = 49, 'the seat goes back on sale');
select t.login('owner@x.test'); set role member;
select t.ok(public.cancel_batch(t.batch('B2'), 'Mentor ill') = 1, 'cancelling a batch covers every seat');
select t.ok((select count(*) = 1 from public.refunds where reason like 'Batch cancelled%'), 'and opens a refund for each');
reset role;

\echo '--- privacy'
select t.login('a@x.test'); set role member;
select t.ok((select count(*) = 1 from public.payments) and (select count(*) = 1 from public.seats) and (select count(*) = 1 from public.profiles), 'a learner sees only their own records');
select t.ok((select count(*) = 3 from public.sessions), 'and only their own batch');
select t.ok((select count(*) = 0 from public.activity_log) and (select count(*) = 0 from public.messages), 'and no staff records');
select t.fails($$update public.profiles set role = 'owner'$$, '42501', 'a learner cannot make themselves owner');
select t.fails($$insert into public.seats (batch_id, profile_id, price_paise) values (t.batch('B1'), gen_random_uuid(), 1)$$, '42501', 'a seat cannot be added by hand');
select t.fails($$select * from public.confirm_payment('x','x','x',1,'x')$$, '42501', 'a browser cannot confirm a payment');
select t.fails($$select * from public.start_checkout(t.batch('B1'),'x@x.test','x','1',true)$$, '42501', 'checkout runs only on the server');
select t.fails($$select public.finish_login('owner@x.test','x','x')$$, '42501', 'login runs only on the server');
select t.fails($$select * from private.login_sessions$$, '42501', 'nobody can read login sessions');
reset role; select t.login('owner@x.test'); set role member;
select t.ok((select count(*) > 0 from public.activity_log where actor_id is not null), 'the owner sees who changed what');
reset role; select t.login(null); set role visitor;
select t.fails($$select * from public.profiles$$, '42501', 'visitors cannot read people');
select t.fails($$select * from public.sessions$$, '42501', 'visitors cannot read class links');
select t.ok((select count(*) = 1 from public.open_batches()), 'visitors can read the open batch list');
reset role;
select t.ok((select bool_and(relrowsecurity) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'), 'every table has access rules on');
