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
select t.fails($$select public.decide_letter(t.seat('B1','a@x.test'), true)$$, 'attendance_missing', 'no letter while a class has no attendance');
reset role; update public.sessions set attendance_at = now() where batch_id = t.batch('B1'); set role member;
select t.fails($$select public.decide_letter(t.seat('B1','a@x.test'), true)$$, 'signatory_missing', 'no letter without a name to sign it');
reset role; update public.seller set signatory = 'K. Natrajan', signatory_title = 'Mentor'; set role member;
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

\echo '--- receipts, direct payments and refunds to the end'
create function t.refund(mail text) returns uuid language sql security definer as
$$ select r.id from public.refunds r join public.payments p on p.id = r.payment_id join public.profiles f on f.id = p.profile_id where f.email = mail order by r.created_at desc limit 1 $$;
create function t.rf(mail text) returns public.refunds language sql security definer as $$ select r from public.refunds r where r.id = t.refund(mail) $$;
create function t.pay(mail text) returns uuid language sql security definer as
$$ select p.id from public.payments p join public.profiles f on f.id = p.profile_id where f.email = mail order by p.created_at desc limit 1 $$;
create function t.add(mail text, ref text, how text default 'upi') returns uuid language sql as $$ select public.record_payment(t.batch('M1'), mail, 'Direct ' || mail, '9000000000', 49900, how, ref, true) $$;
grant execute on all functions in schema t to member;
select t.ok((select receipt ->> 'course' = 'Zero to EHS Professional' and receipt ->> 'batch' = 'B1' and receipt #>> '{seller,name}' = 'EHS Expert Zone' from public.payments where receipt_number = 1), 'a receipt keeps its own copy of the details');
select t.login('coord@x.test'); set role member;
select t.fails($$select t.add('d1@x.test', 'R1')$$, 'owner_only', 'the coordinator cannot record money');
update public.seller set name = 'Hacked';
select t.ok((select name = 'EHS Expert Zone' from public.seller), 'the coordinator cannot change who receipts are from');
reset role; select t.login('owner@x.test'); set role member;
select t.fails($$select t.add('d1@x.test', 'R1')$$, 'batch_not_open', 'a draft batch takes no payment');
select public.open_batch(t.batch('M1')) \g /dev/null
select t.fails($$select t.add('d1@x.test', ' ')$$, 'reference_needed', 'a UPI payment needs its reference');
select t.ok(t.add('d1@x.test', 'R1') is not null, 'the owner records a direct payment');
select t.fails($$select t.add('d2@x.test', 'R1')$$, 'reference_used', 'one bank reference cannot pay twice');
select t.fails($$select t.add('d1@x.test', 'R2')$$, 'already_has_seat', 'and one person gets one seat');
select t.ok(t.add('d2@x.test', '', 'cash') is not null, 'cash needs no reference');
update public.seller set name = 'New Name';
reset role;
select t.ok((select receipt #>> '{seller,name}' = 'EHS Expert Zone' from public.payments where id = t.pay('d1@x.test')), 'old receipts never change');
select t.login('d1@x.test'); set role member;
select public.request_refund(t.seat('M1','d1@x.test'), 'Changed my mind') \g /dev/null
select t.fails($$select public.request_refund(t.seat('M1','d1@x.test'), 'again')$$, 'already_requested', 'one request at a time');
reset role; select t.login('d2@x.test'); set role member;
select t.fails(format('select public.withdraw_refund(%L)', t.refund('d1@x.test')), 'already_decided', 'nobody can withdraw another person''s request');
reset role; select t.login('d1@x.test'); set role member;
select public.withdraw_refund(t.refund('d1@x.test')) \g /dev/null
select t.ok((select count(*) = 1 from public.seats where status = 'active'), 'withdrawing keeps the seat');
reset role; select t.login('coord@x.test'); set role member;
select public.ask_refund_for(t.seat('M1','d1@x.test'), 'Asked on WhatsApp') \g /dev/null
reset role; select t.login('owner@x.test'); set role member;
select public.decide_refund(t.refund('d1@x.test'), true, 20000, 'Half used') \g /dev/null
select t.fails(format('select public.mark_refund_paid(%L, %L)', t.refund('d1@x.test'), ''), 'reference_needed', 'paying back needs a reference');
select public.mark_refund_paid(t.refund('d1@x.test'), 'UTR9') \g /dev/null
select t.fails(format('select public.mark_refund_paid(%L, %L)', t.refund('d1@x.test'), 'UTR9'), 'cannot_mark_paid', 'and happens once');
select t.ok((select status = 'processed' and refund_number = 1 and amount_paise = 20000 from t.rf('d1@x.test')), 'a direct refund is finished with its own number');

reset role; select t.login(null);
update public.batches set public_from = null where name = 'M1';
select t.ok(t.buy('M1', 'g1@x.test') = 'paid', 'a Razorpay buyer joins');
select t.login('coord@x.test'); set role member; select public.ask_refund_for(t.seat('M1','g1@x.test'), 'Ill') \g /dev/null
reset role; select t.login('owner@x.test'); set role member; select public.decide_refund(t.refund('g1@x.test'), true, 49900, 'Ill') \g /dev/null
select t.fails(format('select public.mark_refund_paid(%L, %L)', t.refund('g1@x.test'), 'x'), 'cannot_mark_paid', 'a Razorpay refund on its way cannot also be paid by hand');
select t.fails(format('select public.refund_news(%L, %L, 1, true)', 'rfnd_x', t.refund('g1@x.test')), '42501', 'only the server hears from Razorpay');
reset role;
select public.refund_problem(t.refund('g1@x.test'), 1, 'No answer', false) \g /dev/null
select t.ok((select not by_hand_ok and attempt = 1 from t.rf('g1@x.test')), 'no answer is not a no: paying by hand stays blocked');
select public.refund_started(t.refund('g1@x.test'), 1, 'rfnd_1') \g /dev/null
select t.ok(public.refund_news('rfnd_1', null, null, false), 'Razorpay reports a failure');
select t.ok((select by_hand_ok and attempt = 2 and gateway_refund_id is null from t.rf('g1@x.test')), 'then the owner may retry or pay by hand');
select t.ok(not public.refund_news('rfnd_1', t.refund('g1@x.test'), 1, true), 'late news about the old try is ignored');
select t.login('owner@x.test'); set role member; select public.retry_refund(t.refund('g1@x.test')) \g /dev/null
select t.fails(format('select public.mark_refund_paid(%L, %L)', t.refund('g1@x.test'), 'x'), 'cannot_mark_paid', 'after a retry, by hand is blocked again');
reset role;
select t.ok(public.refund_news('rfnd_2', t.refund('g1@x.test'), 2, true) and not public.refund_news('rfnd_2', t.refund('g1@x.test'), 2, true), 'the second try works, and is counted once');
select t.ok((select status = 'processed' and refund_number = 2 from t.rf('g1@x.test')), 'refund numbers have no gaps');

select t.login('owner@x.test'); set role member;
select t.ok(public.give_seat(t.pay('late@x.test'), t.batch('M1')) is not null, 'a late payment moves to the next batch');
select t.fails(format('select public.give_seat(%L, %L)', t.pay('late@x.test'), t.batch('M1')), 'already_has_seat', 'once');
select public.open_refund_for_review(t.pay('b@x.test')) \g /dev/null
select t.fails(format('select public.open_refund_for_review(%L)', t.pay('b@x.test')), 'already_requested', 'a payment in review is refunded once');
select t.fails(format('select public.give_seat(%L, %L)', t.pay('b@x.test'), t.batch('M1')), 'not_in_review', 'and cannot get a seat as well');
select t.fails($$select public.approve_batch_refunds(t.batch('M1'), 'x')$$, 'batch_not_cancelled', 'refunding everyone needs a cancelled batch');
select t.ok(public.cancel_batch(t.batch('M1'), 'Not enough people') = 2, 'the batch is cancelled');
select t.ok(public.approve_batch_refunds(t.batch('M1'), 'Batch cancelled') = 2, 'and everyone is approved in one go');
select t.ok((select amount_paise = 49900 and status = 'approved' from t.rf('d2@x.test')), 'in full');
reset role; select t.login(null);
select t.ok((select count(*) = 0 from (select receipt_number - row_number() over (order by receipt_number) as gap from public.payments where receipt_number is not null) x where gap <> 0), 'receipt numbers have no gaps');

\echo '--- emails'
create table t.mail as select * from public.claim_messages(5000);
select t.ok((select count(*) = 0 from public.claim_messages(5000)), 'an email is taken by one run only');
select t.ok((select count(*) = 2 and bool_and(facts ->> 'letter_number' is not null and not data ? 'reason') from t.mail where template = 'completion_letter'), 'a letter email knows its number and never carries the staff note');
select t.ok((select facts ->> 'receipt_number' is not null and jsonb_array_length(facts -> 'classes') = 3 from t.mail where template = 'seat_confirmed' and email = 'a@x.test'), 'a confirmation knows the receipt and classes');
select t.ok((select facts ->> 'refund_number' = '1' and facts ->> 'refund_direct' = 'true' from t.mail where template = 'refund_paid' and email = 'd1@x.test'), 'a refund email knows the refund');
select public.finish_message((select min(id) from t.mail), false), public.finish_message((select max(id) from t.mail), true) \g /dev/null
select t.ok((select status = 'queued' and send_after > now() from public.messages where id = (select min(id) from t.mail)), 'a failed email waits and tries again');
update public.messages set attempts = 5, status = 'sending' where id = (select min(id) from t.mail);
select public.finish_message((select min(id) from t.mail), false) \g /dev/null
select t.ok((select status = 'failed' from public.messages where id = (select min(id) from t.mail)), 'and stops after five tries');

\echo '--- class links, attendance and letters for a whole batch'
reset role;
create function t.class(b text, n integer) returns uuid language sql security definer as $$ select id from public.sessions where batch_id = t.batch(b) and number = n $$;
grant execute on all functions in schema t to member; select t.login('coord@x.test'); set role member;
insert into public.batches (course_id, name, enrol_closes_at) select id, 'C1', now() + interval '50 days' from public.courses where kind = 'course';
insert into public.sessions (batch_id, number, starts_at, ends_at) select t.batch('C1'), n, now() + make_interval(days => 50 + n), now() + make_interval(days => 50 + n, hours => 3) from generate_series(1, 2) n;
reset role; grant execute on all functions in schema t to member; select t.login('owner@x.test'); set role member;
select public.open_batch(t.batch('C1')) \g /dev/null
reset role; update public.batches set public_from = null where name = 'C1';
select t.login(null); select t.buy('C1', m || '@c.test') from unnest(array['p','q','r']) m \g /dev/null
select t.ok((select count(distinct code) = count(*) and min(code) >= 1001 from public.seats), 'every seat has its own number');
select t.login('coord@x.test'); set role member;
select t.fails($$select public.set_meeting(t.class('C1',1), 'https://evil.test/zoom.us/j/1', false)$$, 'bad_link', 'only Zoom and Meet links are accepted');
select t.fails($$select public.set_meeting(t.class('C1',1), 'javascript:alert(1)', false)$$, 'bad_link', 'and nothing that could run');
select t.fails($$update public.sessions set meeting_ref = 'x'$$, '42501', 'a link cannot skip that check');
select t.ok(public.set_meeting(t.class('C1',1), 'https://us02web.zoom.us/j/123?pwd=abc', true) = 2, 'one link can serve all later classes');
reset role; select t.login('p@c.test'); set role member;
select t.fails($$select public.join_class(t.class('C1',1))$$, 'too_early', 'the link is not given out early');
reset role; update public.sessions set starts_at = now() + interval '20 minutes', ends_at = now() + interval '200 minutes' where id = t.class('C1',1);
set role member;
select t.ok(public.join_class(t.class('C1',1)) like '%zoom.us/j/123%', 'a learner gets it near the start');
reset role; select t.login('a@x.test'); set role member;
select t.fails($$select public.join_class(t.class('C1',1))$$, 'class_not_found', 'someone without a seat does not');
select t.fails($$select public.save_attendance(t.class('C1',1), '[]', null)$$, 'staff_only', 'a learner cannot save attendance');
reset role; select public.class_jobs() \g /dev/null
select public.class_jobs() \g /dev/null
select t.ok((select count(*) = 3 from public.messages where template = 'class_soon'), 'each learner gets one reminder');
select t.ok((select count(*) = 0 from public.messages where template = 'link_missing'), 'staff are left alone when the link is there');
update public.sessions set starts_at = now() + interval '20 hours', ends_at = now() + interval '23 hours', meeting_ref = null where id = t.class('C1',1);
select public.class_jobs() \g /dev/null
select t.ok((select count(*) = 3 from public.messages where template = 'class_tomorrow') and (select count(*) = 2 from public.messages where template = 'link_missing'), 'a day before: learners are reminded, staff are told the link is missing');
select t.ok((select count(*) = 0 from public.claim_messages(500) where template = 'class_soon'), 'an outdated reminder is not sent');
select t.ok((select count(*) = 3 from public.messages where template = 'class_soon' and status = 'skipped'), 'a reminder for the old time is dropped');
select t.login('coord@x.test'); set role member;
select t.fails($$select public.save_attendance(t.class('C1',1), '[]', null)$$, 'class_not_over', 'no attendance before the class ends');
select t.fails($$select public.prepare_letters_now(t.batch('C1'))$$, 'classes_not_over', 'no letters before the last class');
reset role; update public.sessions set starts_at = now() - make_interval(days => 200 + number), ends_at = now() - make_interval(days => 200 + number) + interval '3 hours' where batch_id = t.batch('C1');
set role member;
select t.fails($$select public.prepare_letters_now(t.batch('C1'))$$, 'attendance_missing', 'no letters without attendance');
select t.fails(format('select public.save_attendance(t.class(''C1'',1), %L, null)', jsonb_build_array(jsonb_build_object('seat', t.seat('B1','a@x.test'), 'minutes', 180))), 'seat_not_in_session', 'a learner from another batch is refused');
select t.ok(public.save_attendance(t.class('C1',1), jsonb_build_array(jsonb_build_object('seat', t.seat('C1','p@c.test'), 'minutes', 135), jsonb_build_object('seat', t.seat('C1','q@c.test'), 'minutes', 134)), null) ->> 'present' = '1', '135 of 180 minutes counts, 134 does not');
select t.ok((select minutes = 0 and not counted from public.attendance where seat_id = t.seat('C1','r@c.test')), 'anyone not in the file was absent');
select t.fails(format('select public.save_attendance(t.class(''C1'',1), %L, null)', jsonb_build_array(jsonb_build_object('seat', t.seat('C1','q@c.test'), 'minutes', 180))), 'reason_needed', 'changing it later needs a reason');
select public.save_attendance(t.class('C1',1), jsonb_build_array(jsonb_build_object('seat', t.seat('C1','p@c.test'), 'minutes', 135), jsonb_build_object('seat', t.seat('C1','q@c.test'), 'minutes', 180)), 'Joined by phone') \g /dev/null
select t.ok((select corrected_by is not null and correction_reason = 'Joined by phone' from public.attendance where seat_id = t.seat('C1','q@c.test')) and (select corrected_by is null from public.attendance where seat_id = t.seat('C1','p@c.test')), 'only what changed is marked as corrected');
select public.save_attendance(t.class('C1',2), jsonb_build_array(jsonb_build_object('seat', t.seat('C1','p@c.test'), 'minutes', 180)), null) \g /dev/null
select t.ok(public.prepare_letters_now(t.batch('C1')) = 3, 'three letters wait for a decision');
reset role; select t.login('p@c.test'); set role member;
select public.set_letter_name(t.seat('C1','p@c.test'), 'Priya S') \g /dev/null
select t.fails($$select public.set_letter_name(t.seat('C1','q@c.test'), 'Hacked')$$, 'seat_not_found', 'nobody names another person''s letter');
reset role; select t.login('coord@x.test'); set role member;
select t.ok(public.send_full_letters(t.batch('C1')) = 1, 'one click sends to full attendance only');
select t.ok((select letter ->> 'name' = 'Priya S' and letter ->> 'attended' = '2' and (letter ->> 'hours')::numeric = 6 and letter #>> '{seller,signatory}' = 'K. Natrajan' from public.letters where seat_id = t.seat('C1','p@c.test')), 'the letter uses the chosen name and true numbers');
select public.decide_letter(t.seat('C1','q@c.test'), false, 'Missed class 2') \g /dev/null
select t.ok(public.decide_letter(t.seat('C1','q@c.test'), true, 'Watched it later') is not null, 'a no can become a yes');
select t.fails($$select public.decide_letter(t.seat('C1','q@c.test'), false, 'x')$$, 'already_decided', 'a sent letter stays sent');
select t.ok(public.save_attendance(t.class('C1',2), '[]', 'test') ->> 'locked' = '1', 'attendance behind a sent letter is locked');
select public.correct_letter_name(t.seat('C1','p@c.test'), 'Priya Sundar') \g /dev/null
select t.ok((select letter ->> 'name' = 'Priya Sundar' and letter ->> 'course' is not null from public.letters where seat_id = t.seat('C1','p@c.test')), 'staff can fix a spelling mistake');
reset role; select t.login('p@c.test'); set role member;
select t.fails($$select public.set_letter_name(t.seat('C1','p@c.test'), 'X')$$, 'letter_already_sent', 'the learner cannot change a sent letter');
reset role; select t.login(null);
update public.batches set status = 'closed' where name = 'C1';
select t.ok((select count(*) = 0 from (select number - row_number() over (order by number) as gap from public.letters where number is not null) x where gap <> 0), 'letter numbers have no gaps');

update public.messages set status = 'sent' where status in ('sending', 'queued');
insert into public.messages (profile_id, template, dedupe_key, status, claimed_at) select (select id from public.profiles limit 1), 'waitlist_joined', 'busy' || n, 'sending', now() from generate_series(1, 21) n;
select private.queue((select id from public.profiles limit 1), 'waitlist_joined', 'next') \g /dev/null
select t.ok((select count(*) = 0 from public.next_messages(10)), 'a fourth sender waits while three are busy');
update public.messages set status = 'sent' where dedupe_key like 'busy%';
select t.ok((select count(*) > 0 from public.next_messages(10)), 'and sending goes on once they are done');

\echo '--- privacy'
select t.login('a@x.test'); set role member;
select t.ok((select count(*) = 1 from public.payments) and (select count(*) = 1 from public.seats) and (select count(*) = 1 from public.profiles), 'a learner sees only their own records');
select t.ok((select count(*) = 3 from public.sessions), 'and only their own batch');
select t.ok((select count(*) = 0 from public.activity_log) and (select count(*) = 0 from public.messages), 'and no staff records');
select t.fails($$update public.profiles set role = 'owner'$$, '42501', 'a learner cannot make themselves owner');
select t.fails($$insert into public.seats (batch_id, profile_id, price_paise) values (t.batch('B1'), gen_random_uuid(), 1)$$, '42501', 'a seat cannot be added by hand');
select t.fails($$select * from public.confirm_payment('x','x','x',1,'x')$$, '42501', 'a browser cannot confirm a payment');
select t.fails($$select * from public.start_checkout(t.batch('B1'),'x@x.test','x','1',true)$$, '42501', 'checkout runs only on the server');
select t.fails($$select * from public.claim_messages(1)$$, '42501', 'a browser cannot read outgoing emails');
select t.ok((select count(*) = 0 from public.seller), 'learners read seller details only on their receipt');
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
