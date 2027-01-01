-- At most about three senders at a time, so that a rush of buyers does not open dozens of connections to Google.
-- Whoever is already sending keeps going until nothing is left.
create function public.next_messages(p_limit integer) returns table (id bigint, email text, name text, template text, data jsonb, facts jsonb)
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(7001);
  if (select count(*) from public.messages m where m.status = 'sending' and m.claimed_at > now() - interval '2 minutes') > 2 * p_limit then return; end if;
  return query select * from public.claim_messages(p_limit);
end $$;
revoke all on function public.next_messages(integer) from public;
