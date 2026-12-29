-- One line per part of the database. Run it on two databases: equal output means equal rules, tables and access.
select part, count(*) as items, md5(string_agg(line, E'\n' order by line collate "C")) as fingerprint from (
  select 'functions' as part, p.oid::regprocedure || pg_get_function_result(p.oid) || p.prosecdef || p.provolatile::text || coalesce(p.proconfig::text, '') || md5(p.prosrc) as line
    from pg_proc p where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
  union all select 'columns', table_schema || '.' || table_name || '.' || column_name || data_type || is_nullable || coalesce(column_default, '')
    from information_schema.columns where table_schema in ('public', 'private')
  union all select 'constraints', conrelid::regclass || conname || pg_get_constraintdef(oid) from pg_constraint
    where connamespace in ('public'::regnamespace, 'private'::regnamespace) and contype <> 'n'
  union all select 'indexes', indexdef from pg_indexes where schemaname in ('public', 'private')
  union all select 'triggers', pg_get_triggerdef(oid) from pg_trigger where not tgisinternal
  union all select 'policies', tablename || policyname || cmd || roles::text || coalesce(qual, '') || coalesce(with_check, '') from pg_policies where schemaname = 'public'
  union all select 'row security', relname || relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'
  union all select 'table access', grantee || table_schema || table_name || column_name || privilege_type from information_schema.column_privileges
    where grantee in ('visitor', 'member', 'PUBLIC') and table_schema in ('public', 'private')
  union all select 'row access', grantee || table_name || privilege_type from information_schema.table_privileges
    where grantee in ('visitor', 'member', 'PUBLIC') and table_schema in ('public', 'private')
  union all select 'function access', r.rolname || p.oid::regprocedure from pg_proc p cross join pg_roles r
    where r.rolname in ('visitor', 'member') and p.pronamespace in ('public'::regnamespace, 'private'::regnamespace) and has_function_privilege(r.oid, p.oid, 'execute')
  union all select 'settings', key || value from public.settings
) x group by part order by part
