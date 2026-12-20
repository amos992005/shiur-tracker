/* ============================================================
   בדיקת DOM אמיתית (jsdom): טוענת את index.html ומריצה את
   config.js + app.js בתוך DOM אמיתי, עם Supabase מדומה.
   מוודאת: אחרי טעינת הדף תמיד בדיוק מסך אחד גלוי, מסך בחירת
   השם מופיע מיד גם בלי סשן, ואין שום חריגה בקונסול.
   ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const nodeCrypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const configJs = fs.readFileSync(path.join(ROOT, 'config.js'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const SESSION_KEY = 'shiur_session_v1';

const SCREENS = ['screen-login', 'screen-student', 'screen-admin'];
const STUDENTS = [
  { id: 'u-amos', name: 'עמוס עובדיה', is_admin: true },
  { id: 'u-1', name: 'אביעד פלקסין', is_admin: false },
  { id: 'u-2', name: 'דניאל שווימר', is_admin: false },
];
const ADMIN_TEST_PASSWORD = ' test-admin-pw-123! ';
const ADMIN_TEST_TOKEN = 'test-token';

let failures = 0;
function check(label, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + label + (extra ? ' → ' + extra : ''));
  if (!cond) failures++;
}

function visibleScreens(doc) {
  return SCREENS.filter((id) => !doc.getElementById(id).classList.contains('hidden'));
}

/* ---------- Supabase מדומה: RPC בלבד עם אכיפת הרשאות ---------- */
function makeStubSupabase({ students, failStudents = false, dbState }) {
  const st = dbState || {
    rows: { shiur_students: students, shiur_absences: [] },
    intervals: [],
    inserts: [], updates: [], deletes: [],
    createdSeq: 0,
  };
  if (st.adminPassword === undefined) st.adminPassword = ADMIN_TEST_PASSWORD;
  if (st.adminToken === undefined) st.adminToken = null;
  st.rows.shiur_students = st.rows.shiur_students || students;
  st.rows.shiur_absences = st.rows.shiur_absences || [];
  st.inserts = st.inserts || [];
  st.updates = st.updates || [];
  st.deletes = st.deletes || [];
  st.createParams = st.createParams || [];
  st.rpcCalls = st.rpcCalls || [];

  const ok = (data) => Promise.resolve({ data, error: null });
  const fail = (message) => Promise.resolve({ data: null, error: { message } });
  const hasValidAdmin = (p) => p && p.p_token && st.adminToken && p.p_token === st.adminToken;
  const byId = (id) => st.rows.shiur_absences.find((a) => a.id === id);

  async function rpc(name, p = {}) {
    st.rpcCalls.push({ name, params: { ...p } });
    if (failStudents && (name === 'shiur_list_students')) {
      return { data: null, error: { message: 'network down (simulated)' } };
    }
    switch (name) {
      case 'shiur_list_students':
        return ok(st.rows.shiur_students.map((s) => ({
          id: s.id, name: s.name, is_admin: !!s.is_admin,
        })));
      case 'shiur_admin_login': {
        if (st.locked) return ok({ ok: false, error: 'locked', message: 'יותר מדי ניסיונות כושלים. נסה מאוחר יותר' });
        if (p.p_password === st.adminPassword) {
          st.adminToken = 'tok-' + Math.random().toString(36).slice(2);
          return ok({ ok: true, token: st.adminToken });
        }
        return ok({ ok: false, error: 'bad_password', message: 'סיסמה שגויה' });
      }
      case 'shiur_admin_logout':
        st.adminToken = null;
        return ok(null);
      case 'shiur_admin_list_absences': {
        if (!hasValidAdmin(p)) return fail('טוקן מנהל לא תקף');
        const inRange = st.rows.shiur_absences.filter(
          (a) => a.absence_date >= p.p_from && a.absence_date <= p.p_to);
        return ok(inRange.map((a) => ({
          ...a,
          student_name: (st.rows.shiur_students.find((s) => s.id === a.student_id) || {}).name || 'תלמיד',
        })));
      }
      case 'shiur_admin_create_absence': {
        if (!hasValidAdmin(p)) return fail('טוקן מנהל לא תקף');
        if (st.rejectNext) { st.rejectNext = false; return fail('ולידציית שרת: נדחה'); }
        st.createParams.push({ ...p });
        const stored = {
          id: 'new-' + (++st.createdSeq), student_id: p.p_student_id,
          absence_date: p.p_date, start_time: p.p_start, end_time: p.p_end,
          reason: p.p_reason, created_by: 'admin',
          created_at: st.createdNow || '2026-12-02T10:00:00.000Z', updated_at: null,
        };
        st.inserts.push(stored);
        st.rows.shiur_absences.push(stored);
        return ok(stored.id);
      }
      case 'shiur_admin_update_absence': {
        if (!hasValidAdmin(p)) return fail('טוקן מנהל לא תקף');
        const a = byId(p.p_id);
        if (!a) return fail('היעדרות לא נמצאה');
        st.updates.push({ ...p });
        Object.assign(a, {
          student_id: p.p_student_id, absence_date: p.p_date,
          start_time: p.p_start, end_time: p.p_end, reason: p.p_reason,
          updated_at: '2026-12-02T11:00:00.000Z',
        });
        return ok(null);
      }
      case 'shiur_admin_delete_absence': {
        if (!hasValidAdmin(p)) return fail('טוקן מנהל לא תקף');
        const i = st.rows.shiur_absences.findIndex((a) => a.id === p.p_id);
        if (i < 0) return fail('היעדרות לא נמצאה');
        st.deletes.push(p.p_id);
        st.rows.shiur_absences.splice(i, 1);
        return ok(null);
      }
      case 'shiur_admin_add_student': {
        if (!hasValidAdmin(p)) return fail('טוקן מנהל לא תקף');
        const name = String(p.p_name || '').trim();
        if (!name) return fail('שם תלמיד לא תקין');
        if (st.rows.shiur_students.some((s) => s.name === name)) return fail('תלמיד בשם זה כבר קיים');
        const s = { id: 'stu-' + (++st.createdSeq), name, is_admin: false };
        st.rows.shiur_students.push(s);
        return ok(s.id);
      }
      case 'shiur_admin_rename_student': {
        if (!hasValidAdmin(p)) return fail('טוקן מנהל לא תקף');
        const s = st.rows.shiur_students.find((x) => x.id === p.p_id);
        if (!s) return fail('תלמיד לא נמצא');
        s.name = p.p_name;
        return ok(null);
      }
      case 'shiur_admin_delete_student': {
        if (!hasValidAdmin(p)) return fail('טוקן מנהל לא תקף');
        const s = st.rows.shiur_students.find((x) => x.id === p.p_id);
        if (!s) return fail('תלמיד לא נמצא');
        if (s.is_admin) return fail('לא ניתן למחוק תלמיד מנהל');
        st.rows.shiur_students = st.rows.shiur_students.filter((x) => x.id !== p.p_id);
        st.rows.shiur_absences = st.rows.shiur_absences.filter((a) => a.student_id !== p.p_id);
        return ok(null);
      }
      case 'shiur_student_absences': {
        const stu = st.rows.shiur_students.find((x) => x.id === p.p_student_id);
        if (!stu) return fail('תלמיד לא נמצא');
        if (stu.is_admin) return fail('תלמיד מנהל פועל רק דרך ממשק המנהל');
        return ok(st.rows.shiur_absences
          .filter((a) => a.student_id === p.p_student_id)
          .map((a) => ({ ...a })));
      }
      case 'shiur_student_create_absence': {
        const stu = st.rows.shiur_students.find((x) => x.id === p.p_student_id);
        if (!stu) return fail('תלמיד לא נמצא');
        if (stu.is_admin) return fail('תלמיד מנהל פועל רק דרך ממשק המנהל');
        if (st.rejectNext) { st.rejectNext = false; return fail('ולידציית שרת: נדחה'); }
        st.createParams.push({ ...p });
        const stored = {
          id: 'new-' + (++st.createdSeq), student_id: p.p_student_id,
          absence_date: p.p_date, start_time: p.p_start, end_time: p.p_end,
          reason: p.p_reason, created_by: 'student',
          created_at: st.createdNow || '2026-12-02T10:00:00.000Z', updated_at: null,
        };
        st.inserts.push(stored);
        st.rows.shiur_absences.push(stored);
        return ok(stored.id);
      }
      case 'shiur_student_update_absence': {
        const a = byId(p.p_id);
        if (!a || a.student_id !== p.p_student_id) return fail('ההיעדרות לא נמצאה או שאינה שלך');
        st.updates.push({ ...p });
        Object.assign(a, {
          absence_date: p.p_date, start_time: p.p_start,
          end_time: p.p_end, reason: p.p_reason,
          updated_at: '2026-12-02T11:00:00.000Z',
        });
        return ok(null);
      }
      case 'shiur_student_delete_absence': {
        if (st.failStudentDelete) return fail('מחיקה נדחתה בבדיקת שגיאה');
        const a = byId(p.p_id);
        if (!a || a.student_id !== p.p_student_id) return fail('ההיעדרות לא נמצאה או שאינה שלך');
        st.deletes.push(p.p_id);
        st.rows.shiur_absences = st.rows.shiur_absences.filter((x) => x.id !== p.p_id);
        return ok(null);
      }
      case 'shiur_quota_intervals':
        return ok(st.intervals || []);
      default:
        return fail('פונקציה לא מוכרת: ' + name);
    }
  }

  return {
    rpc: (name, params) => rpc(name, params),
    from: () => ({ select: () => Promise.resolve({ data: null, error: { message: 'direct table access blocked' } }) }),
    channel: () => {
      const c = { on() { return c; }, subscribe() { return c; } };
      return c;
    },
  };
}

/* ---------- הרצת תרחיש ---------- */
async function boot({ students = STUDENTS, failStudents = false, session = null, rawSession, noSupabase = false, noCryptoSubtle = false, dbState, openImpl, adminSession = false } = {}) {
  const uncaught = [];   // חריגות בלתי-נתפסות (מה שבאמת חוזרים עליו)
  const consoleErrs = []; // לוגי console.error מכוונים (כולל שגיאות שטופלו)
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => uncaught.push('jsdomError: ' + (e && e.message)));
  vc.on('error', (...a) => consoleErrs.push('console.error: ' + a.join(' ')));

  const dom = new JSDOM(html, {
    url: 'https://amos992005.github.io/shiur-tracker/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc,
  });
  const w = dom.window;
  if (!w.crypto || !w.crypto.subtle) {
    try { Object.defineProperty(w, 'crypto', { value: nodeCrypto.webcrypto, configurable: true }); } catch (_) { /* best effort */ }
  }
  if (noCryptoSubtle) {
    try { Object.defineProperty(w.crypto, 'subtle', { value: undefined, configurable: true }); } catch (_) { /* best effort */ }
  }
  w.Element.prototype.scrollIntoView = function () {};
  w.open = openImpl || (() => null); // חלונות פופ-אפ לא נפתחים ב-jsdom כברירת מחדל
  if (!noSupabase) w.supabase = { createClient: () => makeStubSupabase({ students, failStudents, dbState }) };
  if (rawSession !== undefined) w.localStorage.setItem(SESSION_KEY, rawSession);
  if (session) w.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  if (adminSession) {
    const st = dbState || {};
    st.adminToken = ADMIN_TEST_TOKEN;
    w.localStorage.setItem('shiur_admin_token_v1', ADMIN_TEST_TOKEN);
  }

  // eval משולב: config + app באותו סקופ (consts של config זמינים ל-app)
  w.eval(configJs + '\n;\n' + appJs);
  // מפעילים ידנית את DOMContentLoaded (jsdom כביר כבש) — בדיוק כמו טעינת דף אמתית
  w.document.dispatchEvent(new w.Event('DOMContentLoaded', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 150)); // המתנה להשלמת אתחול אסינכרוני
  return { dom, w, doc: w.document, errors: uncaught, consoleErrs };
}

async function main() {
  /* ---------- בדיקות סטטיות של index.html ---------- */
  const raw = new JSDOM(html).window.document;
  check('static: login screen visible by default in HTML',
    !raw.getElementById('screen-login').classList.contains('hidden'));
  check('static: student screen hidden by default',
    raw.getElementById('screen-student').classList.contains('hidden'));
  check('static: admin screen hidden by default',
    raw.getElementById('screen-admin').classList.contains('hidden'));
  const passwordInput = raw.getElementById('admin-password-input');
  check('static: admin password keyboard supports text and secure autofill',
    passwordInput.type === 'password' && passwordInput.getAttribute('inputmode') === 'text' &&
    passwordInput.autocomplete === 'current-password' && passwordInput.getAttribute('autocapitalize') === 'off' &&
    passwordInput.getAttribute('autocorrect') === 'off' && passwordInput.getAttribute('spellcheck') === 'false' &&
    passwordInput.dir === 'ltr' && !passwordInput.hasAttribute('maxlength') &&
    !passwordInput.hasAttribute('pattern'));
  const vs = ['styles.css?v=', 'config.js?v=', 'app.js?v='].map((p) =>
    (html.match(new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([0-9A-Za-z_.-]+)')) || [])[1]);
  check('static: cache-busting version on styles.css', !!vs[0]);
  check('static: cache-busting version on config.js', !!vs[1]);
  check('static: cache-busting version on app.js', !!vs[2]);
  check('static: all three versions identical', vs[0] && vs[0] === vs[1] && vs[1] === vs[2], vs.join(', '));

  /* ---------- תרחיש 1: בלי סשן — מסך הזיהוי גלוי מיד ---------- */
  {
    const { dom, doc, errors } = await boot();
    const vis = visibleScreens(doc);
    check('S1: exactly one screen visible after load', vis.length === 1, vis.join(','));
    check('S1: login screen is the visible one', vis[0] === 'screen-login');
    const options = doc.querySelectorAll('.login-option');
    check('S1: student list rendered with names', options.length === STUDENTS.length, options.length + ' options');
    check('S1: admin name present in list',
      [...options].some((o) => o.dataset.name === 'עמוס עובדיה'));
    check('S1: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- תרחיש 2: בחירת תלמיד → מסך תלמיד ---------- */
  {
    const { dom, w, doc, errors } = await boot();
    doc.querySelector('.login-option[data-name="אביעד פלקסין"]')
      .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));
    const vis = visibleScreens(doc);
    check('S2: exactly one screen after student login', vis.length === 1, vis.join(','));
    check('S2: student screen visible', vis[0] === 'screen-student');
    check('S2: greeting shows chosen name',
      doc.getElementById('student-greet-name').textContent === 'אביעד פלקסין');
    check('S2: quota card rendered', /1\s*\/\s*5/.test(doc.getElementById('student-quota-card').textContent),
      doc.getElementById('student-quota-card').textContent.trim().slice(0, 60));
    check('S2: no other students\u2019 names anywhere in student DOM',
      !['עמוס עובדיה', 'דניאל שווימר'].some((n) => doc.getElementById('screen-student').textContent.includes(n)));
    check('S2: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- תרחיש 3: מנהל — סיסמה שגויה ואז נכונה ---------- */
  {
    const dbState = { rows: { shiur_students: STUDENTS, shiur_absences: [] }, rpcCalls: [] };
    const { dom, w, doc, errors } = await boot({ dbState });
    doc.querySelector('.login-option[data-name="עמוס עובדיה"]')
      .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    check('S3: admin password panel shown after picking admin',
      !doc.getElementById('admin-login-panel').classList.contains('hidden'));
    check('S3: login screen still visible for admin', visibleScreens(doc).join(',') === 'screen-login');

    doc.getElementById('admin-password-input').value = '000000';
    doc.getElementById('admin-login-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 120));
    check('S3: wrong password → error visible',
      !doc.getElementById('admin-login-error').classList.contains('hidden'));
    check('S3: wrong password → not entered as admin', visibleScreens(doc).join(',') === 'screen-login');

    doc.getElementById('admin-password-input').value = ADMIN_TEST_PASSWORD;
    doc.getElementById('admin-login-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 150));
    const vis = visibleScreens(doc);
    check('S3: correct password → exactly one screen', vis.length === 1, vis.join(','));
    check('S3: admin screen visible', vis[0] === 'screen-admin');
    check('S3: password reaches RPC unchanged (including spaces and punctuation)',
      dbState.rpcCalls.some((c) => c.name === 'shiur_admin_login' && c.params.p_password === ADMIN_TEST_PASSWORD));
    check('S3: violations hub rendered (green state)',
      doc.getElementById('violations-hub').textContent.includes('אין חריגות'));
    check('S3: timeline rendered with 19 slots',
      doc.querySelectorAll('#timeline-slots > div').length === 19,
      doc.querySelectorAll('#timeline-slots > div').length + ' slots');
    check('S3: manage button visible for admin',
      !doc.getElementById('btn-manage').classList.contains('hidden'));
    check('S3: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- תרחיש 4: סשן שמור של תלמיד → כניסה ישירה ---------- */
  {
    const { dom, doc, errors } = await boot({
      session: { studentId: 'u-2', name: 'דניאל שווימר', isAdmin: false },
    });
    const vis = visibleScreens(doc);
    check('S4: saved student session → direct entry', vis.length === 1 && vis[0] === 'screen-student', vis.join(','));
    check('S4: greeting restored',
      doc.getElementById('student-greet-name').textContent === 'דניאל שווימר');
    check('S4: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- תרחיש 5: סשן של תלמיד שנמחק → התנתקות למסך זיהוי ---------- */
  {
    const { dom, doc, errors } = await boot({
      session: { studentId: 'u-ghost', name: 'נמחק', isAdmin: false },
    });
    const vis = visibleScreens(doc);
    check('S5: deleted-student session → back to login', vis.length === 1 && vis[0] === 'screen-login', vis.join(','));
    check('S5: stale session removed from localStorage',
      dom.window.localStorage.getItem(SESSION_KEY) === null);
    check('S5: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- תרחיש 6: כשל רשת בטעינת תלמידים — אין מסך לבן ---------- */
  {
    const { dom, doc, errors, consoleErrs } = await boot({ failStudents: true });
    const vis = visibleScreens(doc);
    check('S6: students fetch failed → login screen still visible', vis.length === 1 && vis[0] === 'screen-login', vis.join(','));
    check('S6: connection-error banner shown',
      !doc.getElementById('load-error').classList.contains('hidden'));
    check('S6: no UNCAUGHT exceptions (network error was handled gracefully)',
      errors.length === 0, errors.join(' | '));
    check('S6: handled error was logged deliberately', consoleErrs.length === 2);
    dom.window.close();
  }

  /* ---------- תרחיש 7: סשן JSON פגום ב-localStorage → מסך זיהוי ---------- */
  {
    const { dom, doc, errors } = await boot({ rawSession: '{not valid json!!' });
    const vis = visibleScreens(doc);
    check('S7: corrupt session JSON → login screen', vis.length === 1 && vis[0] === 'screen-login', vis.join(','));
    check('S7: corrupt session removed from localStorage',
      dom.window.localStorage.getItem(SESSION_KEY) === null);
    check('S7: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- תרחיש 8: סשן במבנה ישן/חסר שדות → מסך זיהוי ---------- */
  {
    const { dom, doc, errors } = await boot({ rawSession: JSON.stringify({ foo: 'bar', name: 123, isAdmin: 'yes' }) });
    const vis = visibleScreens(doc);
    check('S8: malformed session shape → login screen', vis.length === 1 && vis[0] === 'screen-login', vis.join(','));
    check('S8: stale session removed from localStorage',
      dom.window.localStorage.getItem(SESSION_KEY) === null);
    check('S8: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- תרחיש 9: CDN של Supabase לא נטען → עדיין מסך זיהוי ---------- */
  {
    const { dom, doc, errors } = await boot({ noSupabase: true });
    const vis = visibleScreens(doc);
    check('S9: no supabase lib → login screen still visible', vis.length === 1 && vis[0] === 'screen-login', vis.join(','));
    check('S9: connection-error banner shown',
      !doc.getElementById('load-error').classList.contains('hidden'));
    check('S9: no UNCAUGHT exceptions (supabase init failed gracefully)',
      errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- תרחיש 10: אין שום סוד/hash/קריפטו בקוד הקליינט ---------- */
  {
    check('S10: app.js contains no password hash or salt',
      !appJs.includes('ADMIN_PW_HASH') && !appJs.includes('ADMIN_PW_SALT') &&
      !appJs.includes('03c521fecfd0e12336d259cd49e6f9fb97f0df406ecbb6930c96e95995214ae4') &&
      !appJs.includes('sha256Hex'));
    check('S10: app.js has no direct table access (.from)',
      !/\.from\(['"]shiur_/.test(appJs));
    check('S10: app.js uses RPC only', appJs.includes("rpc('shiur_admin_login'") &&
      appJs.includes("rpc('shiur_list_students'") && appJs.includes("rpc('shiur_student_absences'"));
    check('S10: app.js has no realtime channel', !appJs.includes('postgres_changes'));
    const { dom, doc, errors } = await boot({ noCryptoSubtle: true });
    const vis = visibleScreens(doc);
    check('S10: no crypto.subtle → login screen still works', vis.length === 1 && vis[0] === 'screen-login', vis.join(','));
    check('S10: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- תרחיש 11: app.js נכשל לחלוטין — רשת הביטחון ה-inline מציגה מסך ---------- */
  {
    const vc = new VirtualConsole();
    const dom = new JSDOM(html, { url: 'https://amos992005.github.io/shiur-tracker/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
    const w = dom.window;
    // מדמים מצב שבור (cache ישן/קריסת JS): כל המסכים hidden, ואז נזרקת שגיאה.
    SCREENS.forEach((id) => w.document.getElementById(id).classList.add('hidden'));
    const safety = w.document.getElementById('safety-net');
    check('S11: inline safety-net script present in HTML', !!safety);
    if (safety) {
      w.eval(safety.textContent);
      w.dispatchEvent(new w.Event('error'));
      await new Promise((r) => setTimeout(r, 20));
      const vis = SCREENS.filter((id) => !w.document.getElementById(id).classList.contains('hidden'));
      check('S11: safety net restores login screen after total JS failure', vis.length === 1 && vis[0] === 'screen-login', vis.join(','));
    }
    dom.window.close();
  }

/* ---------- תרחיש 12: עדכון 2 — לחיצה על "מחק" לא פותחת כרטיס פרטים ---------- */
  {
    const absences = [{
      id: 'abs-1', student_id: 'u-1', absence_date: new Date().toISOString().slice(0, 10),
      start_time: '09:00:00', end_time: '10:00:00', reason: 'רופא',
      created_at: '2026-12-02T08:37:00Z', updated_at: null, created_by: 'student',
    }];
    const dbState = {
      rows: { shiur_students: STUDENTS, shiur_absences: absences },
      intervals: [], inserts: [], updates: [], deletes: [], createdSeq: 0,
    };
    const { dom, w, doc, errors } = await boot({ dbState });
    doc.querySelector('.login-option[data-name="עמוס עובדיה"]')
      .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    doc.getElementById('admin-password-input').value = ADMIN_TEST_PASSWORD;
    doc.getElementById('admin-login-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 150));

    const row = doc.querySelector('#day-list [data-absence-id]');
    check('S12: day-list row has helper registration time',
      !!row && row.textContent.includes('נרשם'));
    const del = doc.querySelector('#day-list button[data-act="del-absence"]');
    del.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    check('S12: delete button does NOT open details modal',
      doc.getElementById('modal-detail').classList.contains('hidden'));
    check('S12: delete button opens confirm modal instead',
      !doc.getElementById('modal-confirm').classList.contains('hidden'));
    doc.getElementById('confirm-cancel').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));

    row.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    const detail = doc.getElementById('modal-detail');
    check('S12: clicking the row opens details modal',
      !detail.classList.contains('hidden'));
    const txt = doc.getElementById('detail-body').textContent;
    check('S12: details show student name', txt.includes('אביעד פלקסין'));
    check('S12: details show registration timestamp',
      /נרשם ביום .*12\/2026|נרשם ביום/.test(txt) && txt.includes('10:37'));
    check('S12: details show created_by', txt.includes('התלמיד עצמו'));
    check('S12: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

/* ---------- תרחיש 13: עדכון 2 — created_by נשלח ביצירה ולא נשלח בעריכה ---------- */
  {
    const dbState = {
      rows: { shiur_students: STUDENTS, shiur_absences: [] },
      intervals: [], inserts: [], updates: [], deletes: [], createdSeq: 0,
    };
    const { dom, w, doc, errors } = await boot({ dbState });
    doc.querySelector('.login-option[data-name="עמוס עובדיה"]')
      .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    doc.getElementById('admin-password-input').value = ADMIN_TEST_PASSWORD;
    doc.getElementById('admin-login-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 150));

    // בוחרים תלמיד בטופס המנהל
    const search = doc.getElementById('student-search');
    search.value = 'אביעד';
    search.dispatchEvent(new w.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    const opt = doc.querySelector('#student-dropdown .student-option');
    opt.dispatchEvent(new w.Event('pointerdown', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    doc.getElementById('start-time').value = '09:00';
    doc.getElementById('end-time').value = '10:00';
    doc.getElementById('absence-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 150));

    const ins = dbState.inserts[dbState.inserts.length - 1];
    const createParams = dbState.createParams[dbState.createParams.length - 1];
    check('S13: admin create RPC sets created_by on server', !!ins && ins.created_by === 'admin', JSON.stringify(ins));
    check('S13: client create params do NOT include created_at', !!createParams && !('created_at' in createParams), JSON.stringify(createParams));
    check('S13: client create params do NOT include created_by', !!createParams && !('created_by' in createParams));

    // עריכה: created_at ו-created_by לא נשלחים ב-update
    // מכניסים היעדרות קיימת לטבלה המדומה ומרעננים את ציר הזמן/רשימת היום
    const existing = {
      id: 'abs-edit', student_id: 'u-1', absence_date: doc.getElementById('absence-date').value,
      start_time: '09:00', end_time: '10:00', reason: 'ישן', created_at: '2026-12-01T08:00:00Z', created_by: 'student',
    };
    dbState.rows.shiur_absences.push(existing);
    doc.getElementById('btn-today').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));
    const editBtn = doc.querySelector('#day-list button[data-act="edit-absence"]');
    check('S13: edit button rendered for existing row', !!editBtn);
    editBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    doc.getElementById('absence-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 100));
    // אישור חריגה/כפילות עשוי לקפוץ — מאשר אם צריך
    const okBtn = doc.getElementById('confirm-ok');
    if (!doc.getElementById('modal-confirm').classList.contains('hidden')) {
      okBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 120));
    }
    const upd = dbState.updates[dbState.updates.length - 1];
    check('S13: update payload has no created_at', !!upd && !('created_at' in upd), JSON.stringify(upd));
    check('S13: update payload has no created_by', !!upd && !('created_by' in upd));
    check('S13: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

/* ---------- תרחיש 14: עדכון 1 (מתוקן) — מודאל חריגה, ווטסאפ רק בלחיצה ---------- */
  {
    const opens = [];
    const linkClicks = [];
    const dbState = {
      rows: { shiur_students: STUDENTS, shiur_absences: [] },
      intervals: [
        { iv_start: '09:00:00', iv_end: '10:00:00', others: 5 }, // כולל אותי = 6/5
      ],
      inserts: [], updates: [], deletes: [], createdSeq: 0,
    };
    const { dom, w, doc, errors } = await boot({
      dbState,
      openImpl: (url) => { opens.push({ type: 'open', url }); return null; },
    });
    // לכידת ניווט מקישור דינמי (הדרך שבה הכפתור פותח ווטסאפ) ללא ניווט אמיתי ב-jsdom
    w.HTMLAnchorElement.prototype.click = function () {
      linkClicks.push(this.href);
    };
    doc.querySelector('.login-option[data-name="אביעד פלקסין"]')
      .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));

    const today = doc.getElementById('s-date').value;
    doc.getElementById('s-start-time').value = '09:00';
    doc.getElementById('s-end-time').value = '10:00';
    doc.getElementById('s-start-time').dispatchEvent(new w.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 80));

    doc.getElementById('student-absence-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 250));

    check('S14: student insert sent created_by=student',
      dbState.inserts.length === 1 && dbState.inserts[0].created_by === 'student', JSON.stringify(dbState.inserts));
    check('S14: NO window.open before clicking the button',
      opens.length === 0, JSON.stringify(opens));
    check('S14: NO link navigation before clicking the button',
      linkClicks.length === 0, JSON.stringify(linkClicks));
    check('S14: modal visible right after save',
      !doc.getElementById('modal-whatsapp').classList.contains('hidden'));
    check('S14: modal title is the new red warning',
      doc.getElementById('wa-modal-title').textContent === '⚠️ ההיעדרות נשמרה, אך נוצרה חריגה במכסה');
    const details = doc.getElementById('wa-modal-details').textContent;
    check('S14: details show date and 6/5 range',
      details.includes('09:00–10:00') && details.includes('6/5'), details);
    check('S14: instruction text shown',
      doc.getElementById('wa-modal-instruction').textContent.includes('חובה לעדכן את עמוס'));
    check('S14: close button hidden before first send',
      doc.getElementById('wa-close').classList.contains('hidden'));

    // אין הצגה מחדש בעקבות focus/visibilitychange
    w.dispatchEvent(new w.Event('focus'));
    doc.dispatchEvent(new w.Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 50));
    check('S14: focus/visibilitychange did not change modal state',
      !doc.getElementById('modal-whatsapp').classList.contains('hidden'));

    // לחיצה על הכפתור — רק עכשיו נפתח ווטסאפ
    doc.getElementById('wa-send-btn').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 40));
    check('S14: clicking button opens wa.me/972502102284',
      linkClicks.length === 1 && linkClicks[0].startsWith('https://wa.me/972502102284?text='), linkClicks.join('|'));
    const decoded = decodeURIComponent((linkClicks[0] || '').split('text=')[1] || '');
    check('S14: message includes student name', decoded.includes('אביעד פלקסין'));
    check('S14: message includes 6/5 and exact range', decoded.includes('(6/5)') && decoded.includes('09:00–10:00'));
    check('S14: date used is the selected date', decoded.includes(today.split('-').reverse().join('/')) || decoded.includes('בדצמבר'));
    check('S14: button changes to "שלח שוב" after click',
      doc.getElementById('wa-send-btn').textContent.includes('שלח שוב'));
    check('S14: close button appears after click',
      !doc.getElementById('wa-close').classList.contains('hidden'));
    check('S14: modal stays open after click',
      !doc.getElementById('modal-whatsapp').classList.contains('hidden'));

    // לחיצה על הרקע לא סוגרת את המודאל
    doc.getElementById('modal-whatsapp')
      .dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true }));
    check('S14: backdrop click does not close modal',
      !doc.getElementById('modal-whatsapp').classList.contains('hidden'));
    doc.getElementById('wa-close').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));
    check('S14: close button closes modal',
      doc.getElementById('modal-whatsapp').classList.contains('hidden'));
    check('S14: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

/* ---------- תרחיש 15: עדכון 1 (מתוקן) — שמירה ללא חריגה: אין מודאל ואין ווטסאפ ---------- */
  {
    const opens = [];
    const linkClicks = [];
    const dbState = {
      rows: { shiur_students: STUDENTS, shiur_absences: [] },
      intervals: [{ iv_start: '09:00:00', iv_end: '10:00:00', others: 2 }], // 3/5
      inserts: [], updates: [], deletes: [], createdSeq: 0,
    };
    const { dom, w, doc, errors } = await boot({
      dbState,
      openImpl: (url) => { opens.push({ type: 'open', url }); return null; },
    });
    w.HTMLAnchorElement.prototype.click = function () { linkClicks.push(this.href); };
    doc.querySelector('.login-option[data-name="אביעד פלקסין"]')
      .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));
    doc.getElementById('s-start-time').value = '09:00';
    doc.getElementById('s-end-time').value = '10:00';
    doc.getElementById('s-start-time').dispatchEvent(new w.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 80));
    doc.getElementById('student-absence-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 250));

    check('S15: no window.open at all', opens.length === 0, JSON.stringify(opens));
    check('S15: no whatsapp navigation at all', linkClicks.length === 0, JSON.stringify(linkClicks));
    check('S15: whatsapp modal stays hidden',
      doc.getElementById('modal-whatsapp').classList.contains('hidden'));
    check('S15: success toast shown instead',
      doc.getElementById('toasts').textContent.includes('נשמרה'));
    check('S15: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

/* ---------- תרחיש 16: אבטחה — דריסת פונקציות בצד לקוח לא מעניקה נתוני מנהל ---------- */
  {
    const dbState = {
      rows: { shiur_students: STUDENTS, shiur_absences: [{
        id: 'secret-1', student_id: 'u-1', absence_date: new Date().toISOString().slice(0, 10),
        start_time: '09:00:00', end_time: '10:00:00', reason: 'סודי',
        created_at: '2026-12-02T08:00:00Z', updated_at: null, created_by: 'student',
      }] },
      intervals: [], inserts: [], updates: [], deletes: [], createdSeq: 0,
      adminToken: null,
    };
    // תוקף מזייף סשן מנהל ב-localStorage (isAdmin=true) בלי טוקן שרת
    const { dom, w, doc, errors } = await boot({
      dbState,
      session: { studentId: 'u-amos', name: 'עמוס עובדיה', isAdmin: true },
    });
    const vis = visibleScreens(doc);
    check('S16: forged admin session has no server token',
      w.localStorage.getItem('shiur_admin_token_v1') === null);
    check('S16: forged session does not expose admin data',
      !doc.getElementById('day-list').textContent.includes('סודי'));
    check('S16: dashboard does not show secret reason',
      !doc.getElementById('missing-now').textContent.includes('סודי'));
    check('S16: login screen restored after missing token',
      visibleScreens(doc).join(',') === 'screen-login', vis.join(','));
    check('S16: forged session cleared from localStorage',
      w.localStorage.getItem(SESSION_KEY) === null);
    check('S16: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

/* ---------- תרחיש 17: נעילת התחברות זמנית מוצגת למשתמש ---------- */
  {
    const dbState = {
      rows: { shiur_students: STUDENTS, shiur_absences: [] },
      intervals: [], inserts: [], updates: [], deletes: [], createdSeq: 0,
      locked: true,
    };
    const { dom, w, doc, errors } = await boot({ dbState });
    doc.querySelector('.login-option[data-name="עמוס עובדיה"]')
      .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    doc.getElementById('admin-password-input').value = ADMIN_TEST_PASSWORD;
    doc.getElementById('admin-login-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 120));
    const err = doc.getElementById('admin-login-error').textContent;
    check('S17: lock message shown', err.includes('נסה מאוחר יותר'), err);
    check('S17: still on login screen', visibleScreens(doc).join(',') === 'screen-login');
    check('S17: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- S18: תלמיד מוחק היעדרות שלו דרך RPC תלמיד ---------- */
  {
    const absence = {
      id: 'own-absence', student_id: 'u-1', absence_date: '2026-12-02',
      start_time: '09:00:00', end_time: '10:00:00', reason: null,
      created_at: '2026-12-01T10:00:00.000Z', updated_at: null, created_by: 'student',
    };
    const dbState = {
      rows: { shiur_students: STUDENTS, shiur_absences: [absence] },
      intervals: [], inserts: [], updates: [], deletes: [], createdSeq: 0,
    };
    const { dom, w, doc, errors } = await boot({
      dbState, session: { studentId: 'u-1', name: 'אביעד פלקסין', isAdmin: false },
    });
    doc.querySelector('#my-absences-list [data-act="del-my"]')
      .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    doc.getElementById('confirm-ok').click();
    await new Promise((r) => setTimeout(r, 150));
    const call = dbState.rpcCalls.find((c) => c.name === 'shiur_student_delete_absence');
    check('S18: student deletion succeeds', dbState.rows.shiur_absences.length === 0);
    check('S18: uses student RPC with own id and no admin token',
      !!call && call.params.p_student_id === 'u-1' && call.params.p_id === 'own-absence' &&
      !Object.prototype.hasOwnProperty.call(call.params, 'p_token') &&
      !dbState.rpcCalls.some((c) => c.name === 'shiur_admin_delete_absence'));
    check('S18: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---------- S19: שגיאת מחיקה לתלמיד אינה מוצגת כשגיאת מנהל ---------- */
  {
    const dbState = {
      rows: { shiur_students: STUDENTS, shiur_absences: [{
        id: 'own-fail', student_id: 'u-1', absence_date: '2026-12-02',
        start_time: '09:00:00', end_time: '10:00:00', created_by: 'student',
      }] },
      intervals: [], inserts: [], updates: [], deletes: [], createdSeq: 0,
      failStudentDelete: true,
    };
    const { dom, w, doc, errors } = await boot({
      dbState, session: { studentId: 'u-1', name: 'אביעד פלקסין', isAdmin: false },
    });
    doc.querySelector('#my-absences-list [data-act="del-my"]')
      .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    doc.getElementById('confirm-ok').click();
    await new Promise((r) => setTimeout(r, 80));
    check('S19: student RPC error does not show admin-expired message',
      !doc.body.textContent.includes('פג תוקף ההתחברות למנהל'));
    check('S19: student session remains intact',
      JSON.parse(w.localStorage.getItem(SESSION_KEY)).studentId === 'u-1');
    check('S19: helpful student-specific failure is displayed',
      doc.body.textContent.includes('מחיקת ההיעדרות נכשלה'));
    check('S19: no console exceptions', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  console.log(failures === 0 ? '\n🎉 ALL DOM TESTS PASSED' : `\n💥 ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('💥 harness crashed:', e); process.exit(1); });
