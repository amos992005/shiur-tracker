-- ============================================================================
-- Shiur Tracker — סכימת מסד הנתונים (Supabase / PostgreSQL)
-- יושם בפרויקט באמצעות Supabase Migration: create_shiur_tracker_tables
-- נוצרו שתי טבלאות חדשות בלבד עם קידומת shiur_ — ללא כל שינוי בטבלאות קיימות.
-- ============================================================================

-- 1) תלמידים
create table if not exists public.shiur_students (
    id uuid primary key default gen_random_uuid(),
    name text not null,
    created_at timestamptz not null default now()
);

-- 2) היעדרויות (מקושרות לתלמיד עם ON DELETE CASCADE)
create table if not exists public.shiur_absences (
    id uuid primary key default gen_random_uuid(),
    student_id uuid not null
        references public.shiur_students (id) on delete cascade,
    absence_date date not null,
    start_time time not null,
    end_time time not null,
    reason text,
    created_at timestamptz not null default now(),
    constraint shiur_absences_valid_time check (end_time > start_time)
);

create index if not exists idx_shiur_absences_date
    on public.shiur_absences (absence_date);
create index if not exists idx_shiur_absences_student
    on public.shiur_absences (student_id);

-- 3) RLS מופעל על שתי הטבלאות החדשות בלבד
alter table public.shiur_students enable row level security;
alter table public.shiur_absences enable row level security;

-- 4) מדיניות פומבית מלאה (קריאה/כתיבה/עריכה/מחיקה) — ללא התחברות
drop policy if exists "shiur_students_public_all" on public.shiur_students;
create policy "shiur_students_public_all"
    on public.shiur_students for all to public using (true) with check (true);

drop policy if exists "shiur_absences_public_all" on public.shiur_absences;
create policy "shiur_absences_public_all"
    on public.shiur_absences for all to public using (true) with check (true);

-- 4b) פריבילגות בסיסיות (GRANT) ל-anon/authenticated.
--     חובה: מדיניות RLS מסננת שורות אך אינה מעניקה פריבילגות; בפרויקט זה
--     ברירות המחדל אינן מעניקות CRUD ל-anon, ולכן נדרש GRANT מפורש.
grant select, insert, update, delete on public.shiur_students to anon, authenticated;
grant select, insert, update, delete on public.shiur_absences to anon, authenticated;

-- 5) Realtime: הוספת הטבלאות החדשות לפרסום supabase_realtime
--    (פעולה אדיטיבית בלבד — לא משפיעה על טבלאות אחרות)
do $$
begin
    alter publication supabase_realtime add table public.shiur_students;
exception
    when duplicate_object then null;
end $$;

do $$
begin
    alter publication supabase_realtime add table public.shiur_absences;
exception
    when duplicate_object then null;
end $$;

-- 6) רשימת התלמידים ההתחלתית (44 תלמידים) — נטענת רק אם הטבלה ריקה
do $$
begin
    if not exists (select 1 from public.shiur_students limit 1) then
        insert into public.shiur_students (name) values
            ('אביעד פלקסין'), ('אביתר צדוק'), ('אברהם יגל'), ('אברהם מנור'),
            ('אהרון פרלמן'), ('איל ביתן'), ('אילון גולדברג'), ('איתי סולטן'),
            ('אלון רייז'), ('אלחיראי מאיר'), ('אליה זיטניצקי'), ('אליה יצחק לוי'),
            ('אלישע דוד קורץ'), ('אלעד מרינבך'), ('אלקנה הולצמן'), ('אריאל גדות'),
            ('בעז גודש'), ('בצר לומפ'), ('גלעד מוריה'), ('דניאל שווימר'),
            ('הוד'), ('הראל בירנבוים'), ('חיים פוסט'), ('טל אבני'),
            ('יאיר חגיגי'), ('יהודה נבו'), ('יהונתן בטאט'), ('יובל וידיסלבסקי'),
            ('יוסי שולדנפריי'), ('ינון דהן'), ('יצחק מנשה'), ('מאיר יוסף גניזי'),
            ('משה כהן'), ('מתניה פרנק'), ('נדב צרנו'), ('נתנאל יאיר הילו'),
            ('עידו נוה'), ('עמוס עובדיה'), ('עמיחי הלוי'), ('עמישב גוטמן'),
            ('עמנואל גלקופ'), ('רועי מרקוביץ'), ('שילה מושקוביץ'), ('שמואל גאנץ');
    end if;
end $$;
