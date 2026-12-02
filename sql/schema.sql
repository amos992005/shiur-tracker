-- ============================================================================
-- Shiur Tracker — סכימת אבטחה v4 (מצב היעד אחרי המיגרציה)
-- יושם בפרויקט באמצעות Supabase Migrations:
--   1. create_shiur_tracker_tables + v2 quota + v3 metadata (היסטוריה)
--   2. shiur_security_v4_server_side_auth
--   3. shiur_quota_intervals_security_definer
--   4. shiur_admin_login_soft_errors
--
-- עקרון: הדפדפן אינו גבול אבטחה. anon/authenticated אינם רשאים לגעת
-- ב-shiur_students/shiur_absences ישירות; כל פעולה עוברת ב-RPC בלבד.
-- קובץ זה הוא תמצית מצב היעד; לפרטי ההיסטוריה יש להחיל את כל המיגרציות
-- הרלוונטיות. אין להריץ grants פומביים או Realtime ישנים.
-- ============================================================================

-- טבלאות בסיס (קיים):
--   shiur_students (id, name, is_admin, created_at)
--   shiur_absences (id, student_id, absence_date, start_time, end_time,
--                   reason, created_at, updated_at, created_by)
--
-- אבטחה מוחלטת:
alter table public.shiur_students enable row level security;
alter table public.shiur_absences enable row level security;
revoke all on public.shiur_students  from anon, authenticated;
revoke all on public.shiur_absences  from anon, authenticated;
drop policy if exists "shiur_students_public_all" on public.shiur_students;
drop policy if exists "shiur_absences_public_all" on public.shiur_absences;

-- Realtime הוסר: אין יותר postgres_changes בדפדפן (polling בלבד).
do $$
begin
    if exists (select 1 from pg_publication_tables
               where pubname='supabase_realtime' and schemaname='public'
                 and tablename='shiur_students') then
        alter publication supabase_realtime drop table public.shiur_students;
    end if;
    if exists (select 1 from pg_publication_tables
               where pubname='supabase_realtime' and schemaname='public'
                 and tablename='shiur_absences') then
        alter publication supabase_realtime drop table public.shiur_absences;
    end if;
end $$;

-- פונקציית המכסה הציבורית: counts-only SECURITY DEFINER.
-- (הגוף המלא ב-sql/security-migration-v4.sql, סעיף 14.)

-- מערכת האימות וה-RPCs המלאה (auth/sessions/validation/admin/student):
-- ============================================================================
-- Shiur Tracker v4 — אבטחה אמיתית בצד השרת (הדפדפן אינו גבול אבטחה)
-- מותר לגעת אך ורק באובייקטים בקידומת shiur_. אין מחיקת נתונים.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1א. סגירת הטבלאות בפני anon/authenticated: RLS נשאר, policies פומביות נמחקות
-- ----------------------------------------------------------------------------
drop policy if exists "shiur_students_public_all" on public.shiur_students;
drop policy if exists "shiur_absences_public_all" on public.shiur_absences;

revoke all on public.shiur_students from anon, authenticated;
revoke all on public.shiur_absences from anon, authenticated;
revoke all on public.shiur_students from public;
revoke all on public.shiur_absences from public;

alter table public.shiur_students enable row level security;
alter table public.shiur_absences enable row level security;

-- הסרת הטבלאות מ-Realtime (בלי SELECT ל-anon הוא לא יכול לעבוד)
do $$
begin
    if exists (select 1 from pg_publication_tables
               where pubname = 'supabase_realtime' and schemaname = 'public'
                 and tablename = 'shiur_students') then
        alter publication supabase_realtime drop table public.shiur_students;
    end if;
    if exists (select 1 from pg_publication_tables
               where pubname = 'supabase_realtime' and schemaname = 'public'
                 and tablename = 'shiur_absences') then
        alter publication supabase_realtime drop table public.shiur_absences;
    end if;
end $$;

-- ----------------------------------------------------------------------------
-- 1ב. טבלאות עזר — RLS מופעל, ללא policies וללא grants ל-anon/authenticated
-- ----------------------------------------------------------------------------
create table if not exists public.shiur_admin_config (
    id int primary key default 1,
    password_hash text not null,
    updated_at timestamptz not null default now(),
    constraint shiur_admin_config_singleton check (id = 1)
);

create table if not exists public.shiur_admin_sessions (
    token_hash text primary key,
    expires_at timestamptz not null,
    created_at timestamptz not null default now()
);

create table if not exists public.shiur_login_attempts (
    id bigint generated always as identity primary key,
    attempted_at timestamptz not null default now(),
    success boolean not null default false
);

create index if not exists idx_shiur_login_attempts_time
    on public.shiur_login_attempts (attempted_at);

alter table public.shiur_admin_config enable row level security;
alter table public.shiur_admin_sessions enable row level security;
alter table public.shiur_login_attempts enable row level security;

revoke all on public.shiur_admin_config from anon, authenticated, public;
revoke all on public.shiur_admin_sessions from anon, authenticated, public;
revoke all on public.shiur_login_attempts from anon, authenticated, public;

-- סימון מנהל בטבלת התלמידים
alter table public.shiur_students
    add column if not exists is_admin boolean not null default false;
update public.shiur_students set is_admin = true where name = 'עמוס עובדיה';

-- ----------------------------------------------------------------------------
-- 1ג. פונקציות עזר פנימיות (אין EXECUTE ל-anon)
-- ----------------------------------------------------------------------------
create or replace function public.shiur_assert_valid_absence(
    p_date date, p_start time, p_end time, p_reason text
)
returns void
language plpgsql
immutable
set search_path = public, extensions
as $$
begin
    if p_date is null or p_start is null or p_end is null then
        raise exception 'חסרים פרטי היעדרות';
    end if;
    if extract(dow from p_date) not in (0, 1, 2, 3, 4) then
        raise exception 'ימי המעקב הם ראשון–חמישי בלבד';
    end if;
    if p_start < time '08:30' or p_end > time '18:00' then
        raise exception 'השעות חייבות להיות בטווח 08:30–18:00';
    end if;
    if p_start >= p_end then
        raise exception 'שעת הסיום חייבת להיות אחרי שעת ההתחלה';
    end if;
    if p_reason is not null and char_length(p_reason) > 200 then
        raise exception 'הסיבה ארוכה מדי (עד 200 תווים)';
    end if;
end;
$$;

create or replace function public.shiur_assert_student(p_student_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
begin
    if not exists (select 1 from public.shiur_students where id = p_student_id) then
        raise exception 'תלמיד לא נמצא';
    end if;
    if exists (select 1 from public.shiur_students
               where id = p_student_id and is_admin) then
        raise exception 'תלמיד מנהל פועל רק דרך ממשק המנהל';
    end if;
end;
$$;

create or replace function public.shiur_assert_admin(p_token text)
returns void
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
begin
    if p_token is null or p_token = '' then
        raise exception 'טוקן מנהל לא תקף';
    end if;
    if not exists (
        select 1 from public.shiur_admin_sessions
        where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
          and expires_at > now()
    ) then
        raise exception 'טוקן מנהל לא תקף';
    end if;
end;
$$;

revoke all on function public.shiur_assert_valid_absence(date, time, time, text) from public, anon, authenticated;
revoke all on function public.shiur_assert_student(uuid) from public, anon, authenticated;
revoke all on function public.shiur_assert_admin(text) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 1ד. הגדרת סיסמת מנהל — להפעלה ידנית בלבד ע"י הבעלים ב-SQL Editor
-- ----------------------------------------------------------------------------
create or replace function public.shiur_set_admin_password(new_password text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
    if new_password is null or char_length(new_password) < 10 then
        raise exception 'הסיסמה חייבת להכיל לפחות 10 תווים';
    end if;
    insert into public.shiur_admin_config (id, password_hash, updated_at)
    values (1, extensions.crypt(new_password, extensions.gen_salt('bf')), now())
    on conflict (id) do update
        set password_hash = excluded.password_hash, updated_at = now();
end;
$$;
revoke all on function public.shiur_set_admin_password(text) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- כניסה/יציאה של מנהל
-- ----------------------------------------------------------------------------
drop function if exists public.shiur_admin_login(text);
create function public.shiur_admin_login(p_password text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
    v_hash text;
    v_token text;
    v_failures int;
begin
    select count(*) into v_failures
    from public.shiur_login_attempts
    where success = false and attempted_at > now() - interval '10 minutes';

    if v_failures > 5 then
        return jsonb_build_object('ok', false, 'error', 'locked',
                                  'message', 'יותר מדי ניסיונות כושלים. נסה מאוחר יותר');
    end if;

    select password_hash into v_hash from public.shiur_admin_config where id = 1;

    if v_hash is null or p_password is null
       or extensions.crypt(p_password, v_hash) <> v_hash then
        -- שגיאה "רכה" ב-JSON (לא exception) כדי שרישום הכשלון יישמר ב-commit
        insert into public.shiur_login_attempts (success) values (false);
        perform pg_sleep(1);
        return jsonb_build_object('ok', false, 'error', 'bad_password',
                                  'message', 'סיסמה שגויה');
    end if;

    insert into public.shiur_login_attempts (success) values (true);
    delete from public.shiur_login_attempts where attempted_at < now() - interval '1 day';
    delete from public.shiur_admin_sessions where expires_at <= now();

    v_token := encode(extensions.gen_random_bytes(32), 'hex');
    insert into public.shiur_admin_sessions (token_hash, expires_at)
    values (encode(extensions.digest(v_token, 'sha256'), 'hex'),
            now() + interval '12 hours');
    return jsonb_build_object('ok', true, 'token', v_token);
end;
$$;
revoke all on function public.shiur_admin_login(text) from public;
grant execute on function public.shiur_admin_login(text) to anon, authenticated;

create or replace function public.shiur_admin_logout(p_token text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
    delete from public.shiur_admin_sessions
    where token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
end;
$$;
revoke all on function public.shiur_admin_logout(text) from public;
grant execute on function public.shiur_admin_logout(text) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- רשימת תלמידים ציבורית — id, name, is_admin בלבד (בלי שום מידע היעדרות)
-- ----------------------------------------------------------------------------
create or replace function public.shiur_list_students()
returns table (id uuid, name text, is_admin boolean)
language sql
stable
security definer
set search_path = public, extensions
as $$
    select s.id, s.name, s.is_admin
    from public.shiur_students s
    order by s.name;
$$;
revoke all on function public.shiur_list_students() from public;
grant execute on function public.shiur_list_students() to anon, authenticated;

-- ----------------------------------------------------------------------------
-- פונקציות מנהל — כולן דורשות טוקן תקף
-- ----------------------------------------------------------------------------
create or replace function public.shiur_admin_list_absences(
    p_token text, p_from date, p_to date
)
returns table (
    id uuid, student_id uuid, student_name text,
    absence_date date, start_time time, end_time time, reason text,
    created_at timestamptz, updated_at timestamptz, created_by text
)
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
begin
    perform public.shiur_assert_admin(p_token);
    return query
        select a.id, a.student_id, s.name, a.absence_date,
               a.start_time, a.end_time, a.reason,
               a.created_at, a.updated_at, a.created_by
        from public.shiur_absences a
        join public.shiur_students s on s.id = a.student_id
        where a.absence_date >= p_from and a.absence_date <= p_to
        order by a.absence_date, a.start_time;
end;
$$;
revoke all on function public.shiur_admin_list_absences(text, date, date) from public;
grant execute on function public.shiur_admin_list_absences(text, date, date) to anon, authenticated;

create or replace function public.shiur_admin_create_absence(
    p_token text, p_student_id uuid, p_date date,
    p_start time, p_end time, p_reason text
)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v_id uuid;
begin
    perform public.shiur_assert_admin(p_token);
    perform public.shiur_assert_valid_absence(p_date, p_start, p_end, p_reason);
    if not exists (select 1 from public.shiur_students where id = p_student_id) then
        raise exception 'תלמיד לא נמצא';
    end if;
    insert into public.shiur_absences
        (student_id, absence_date, start_time, end_time, reason, created_by)
    values (p_student_id, p_date, p_start, p_end, p_reason, 'admin')
    returning id into v_id;
    return v_id;
end;
$$;
revoke all on function public.shiur_admin_create_absence(text, uuid, date, time, time, text) from public;
grant execute on function public.shiur_admin_create_absence(text, uuid, date, time, time, text) to anon, authenticated;

create or replace function public.shiur_admin_update_absence(
    p_token text, p_id uuid, p_student_id uuid, p_date date,
    p_start time, p_end time, p_reason text
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
    perform public.shiur_assert_admin(p_token);
    perform public.shiur_assert_valid_absence(p_date, p_start, p_end, p_reason);
    if not exists (select 1 from public.shiur_students where id = p_student_id) then
        raise exception 'תלמיד לא נמצא';
    end if;
    -- created_at ו-created_by אינם נדרסים לעולם
    update public.shiur_absences
    set student_id = p_student_id,
        absence_date = p_date,
        start_time = p_start,
        end_time = p_end,
        reason = p_reason
    where id = p_id;
    if not found then
        raise exception 'היעדרות לא נמצאה';
    end if;
end;
$$;
revoke all on function public.shiur_admin_update_absence(text, uuid, uuid, date, time, time, text) from public;
grant execute on function public.shiur_admin_update_absence(text, uuid, uuid, date, time, time, text) to anon, authenticated;

create or replace function public.shiur_admin_delete_absence(p_token text, p_id uuid)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
    perform public.shiur_assert_admin(p_token);
    delete from public.shiur_absences where id = p_id;
    if not found then
        raise exception 'היעדרות לא נמצאה';
    end if;
end;
$$;
revoke all on function public.shiur_admin_delete_absence(text, uuid) from public;
grant execute on function public.shiur_admin_delete_absence(text, uuid) to anon, authenticated;

create or replace function public.shiur_admin_add_student(p_token text, p_name text)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v_name text := btrim(coalesce(p_name, '')); v_id uuid;
begin
    perform public.shiur_assert_admin(p_token);
    if v_name = '' or char_length(v_name) > 60 then
        raise exception 'שם תלמיד לא תקין';
    end if;
    if exists (select 1 from public.shiur_students where name = v_name) then
        raise exception 'תלמיד בשם זה כבר קיים';
    end if;
    insert into public.shiur_students (name) values (v_name) returning id into v_id;
    return v_id;
end;
$$;
revoke all on function public.shiur_admin_add_student(text, text) from public;
grant execute on function public.shiur_admin_add_student(text, text) to anon, authenticated;

create or replace function public.shiur_admin_rename_student(
    p_token text, p_id uuid, p_name text
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v_name text := btrim(coalesce(p_name, ''));
begin
    perform public.shiur_assert_admin(p_token);
    if v_name = '' or char_length(v_name) > 60 then
        raise exception 'שם תלמיד לא תקין';
    end if;
    if exists (select 1 from public.shiur_students
               where name = v_name and id <> p_id) then
        raise exception 'תלמיד בשם זה כבר קיים';
    end if;
    update public.shiur_students set name = v_name where id = p_id;
    if not found then
        raise exception 'תלמיד לא נמצא';
    end if;
end;
$$;
revoke all on function public.shiur_admin_rename_student(text, uuid, text) from public;
grant execute on function public.shiur_admin_rename_student(text, uuid, text) to anon, authenticated;

create or replace function public.shiur_admin_delete_student(p_token text, p_id uuid)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
    perform public.shiur_assert_admin(p_token);
    if exists (select 1 from public.shiur_students where id = p_id and is_admin) then
        raise exception 'לא ניתן למחוק תלמיד מנהל';
    end if;
    delete from public.shiur_students where id = p_id;
    if not found then
        raise exception 'תלמיד לא נמצא';
    end if;
end;
$$;
revoke all on function public.shiur_admin_delete_student(text, uuid) from public;
grant execute on function public.shiur_admin_delete_student(text, uuid) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- פונקציות תלמיד — p_student_id הוא הגבול; אין גישה למנהל או לאחרים
-- ----------------------------------------------------------------------------
create or replace function public.shiur_student_absences(p_student_id uuid)
returns table (
    id uuid, student_id uuid, absence_date date,
    start_time time, end_time time, reason text,
    created_at timestamptz, updated_at timestamptz, created_by text
)
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
begin
    perform public.shiur_assert_student(p_student_id);
    return query
        select a.id, a.student_id, a.absence_date,
               a.start_time, a.end_time, a.reason,
               a.created_at, a.updated_at, a.created_by
        from public.shiur_absences a
        where a.student_id = p_student_id
        order by a.absence_date, a.start_time;
end;
$$;
revoke all on function public.shiur_student_absences(uuid) from public;
grant execute on function public.shiur_student_absences(uuid) to anon, authenticated;

create or replace function public.shiur_student_create_absence(
    p_student_id uuid, p_date date, p_start time, p_end time, p_reason text
)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v_id uuid;
begin
    perform public.shiur_assert_student(p_student_id);
    perform public.shiur_assert_valid_absence(p_date, p_start, p_end, p_reason);
    insert into public.shiur_absences
        (student_id, absence_date, start_time, end_time, reason, created_by)
    values (p_student_id, p_date, p_start, p_end, p_reason, 'student')
    returning id into v_id;
    return v_id;
end;
$$;
revoke all on function public.shiur_student_create_absence(uuid, date, time, time, text) from public;
grant execute on function public.shiur_student_create_absence(uuid, date, time, time, text) to anon, authenticated;

create or replace function public.shiur_student_update_absence(
    p_student_id uuid, p_id uuid, p_date date,
    p_start time, p_end time, p_reason text
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
    perform public.shiur_assert_student(p_student_id);
    perform public.shiur_assert_valid_absence(p_date, p_start, p_end, p_reason);
    -- created_at / created_by אינם נדרסים; בעלות נאכפת ב-WHERE
    update public.shiur_absences
    set absence_date = p_date,
        start_time = p_start,
        end_time = p_end,
        reason = p_reason
    where id = p_id and student_id = p_student_id;
    if not found then
        raise exception 'ההיעדרות לא נמצאה או שאינה שלך';
    end if;
end;
$$;
revoke all on function public.shiur_student_update_absence(uuid, uuid, date, time, time, text) from public;
grant execute on function public.shiur_student_update_absence(uuid, uuid, date, time, time, text) to anon, authenticated;

create or replace function public.shiur_student_delete_absence(
    p_student_id uuid, p_id uuid
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
    perform public.shiur_assert_student(p_student_id);
    delete from public.shiur_absences
    where id = p_id and student_id = p_student_id;
    if not found then
        raise exception 'ההיעדרות לא נמצאה או שאינה שלך';
    end if;
end;
$$;
revoke all on function public.shiur_student_delete_absence(uuid, uuid) from public;
grant execute on function public.shiur_student_delete_absence(uuid, uuid) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- שימור פונקציית המכסה הציבורית — ספירות בלבד, ללא שמות.
-- כעת SECURITY DEFINER כדי שתמשיך לעבוד גם אחרי סגירת הטבלאות.
-- ----------------------------------------------------------------------------
create or replace function public.shiur_quota_intervals(
    p_date date,
    p_start time default '08:30',
    p_end time default '18:00',
    p_student uuid default null
)
returns table (iv_start time, iv_end time, others int)
language sql
stable
security definer
set search_path = public, extensions
as $$
    with ov as (
        select a.student_id, a.start_time, a.end_time
        from public.shiur_absences a
        where a.absence_date = p_date
          and a.start_time < p_end
          and a.end_time > p_start
          and (p_student is null or a.student_id <> p_student)
    ),
    bounds as (
        select distinct b from (
            select least(p_end, start_time) as b from ov
            union
            select greatest(p_start, end_time) from ov
            union
            select p_start
            union
            select p_end
        ) u
        where b >= p_start and b <= p_end
    ),
    pairs as (
        select b as s, lead(b) over (order by b) as e from bounds
    )
    select
        pr.s as iv_start,
        pr.e as iv_end,
        (select count(distinct o.student_id) from ov o
          where o.start_time < pr.e and o.end_time > pr.s)::int as others
    from pairs pr
    where pr.e is not null and pr.e > pr.s
$$;
revoke all on function public.shiur_quota_intervals(date, time, time, uuid) from public;
grant execute on function public.shiur_quota_intervals(date, time, time, uuid) to anon, authenticated;