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
  { id: 'u-amos', name: 'עמוס עובדיה' },
  { id: 'u-1', name: 'אביעד פלקסין' },
  { id: 'u-2', name: 'דניאל שווימר' },
];

let failures = 0;
function check(label, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + label + (extra ? ' → ' + extra : ''));
  if (!cond) failures++;
}

function visibleScreens(doc) {
  return SCREENS.filter((id) => !doc.getElementById(id).classList.contains('hidden'));
}

/* ---------- Supabase מדומה (chainable, thenable) ---------- */
function makeStubSupabase({ students, failStudents = false } = {}) {
  const rows = { shiur_students: students, shiur_absences: [] };
  const ok = (data) => Promise.resolve({ data, error: null });
  function builder(table) {
    const b = {};
    for (const m of ['select', 'eq', 'order', 'gte', 'lte']) b[m] = () => b;
    b.insert = () => ok([]);
    b.update = () => ok([]);
    b.delete = () => ok([]);
    b.then = (res, rej) =>
      (failStudents && table === 'shiur_students'
        ? Promise.resolve({ data: null, error: { message: 'network down (simulated)' } })
        : ok(rows[table] || [])
      ).then(res, rej);
    return b;
  }
  return {
    from: (t) => builder(t),
    rpc: () => Promise.resolve({ data: [], error: null }),
    channel: () => {
      const c = {
        on() { return c; },
        subscribe(cb) { if (cb) setTimeout(() => cb('SUBSCRIBED'), 0); return c; },
      };
      return c;
    },
  };
}

/* ---------- הרצת תרחיש ---------- */
async function boot({ students = STUDENTS, failStudents = false, session = null } = {}) {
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
  w.Element.prototype.scrollIntoView = function () {};
  w.open = () => null; // חלונות פופ-אפ לא נפתחים ב-jsdom
  w.supabase = { createClient: () => makeStubSupabase({ students, failStudents }) };
  if (session) w.localStorage.setItem(SESSION_KEY, JSON.stringify(session));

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
    const { dom, w, doc, errors } = await boot();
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

    doc.getElementById('admin-password-input').value = '215589';
    doc.getElementById('admin-login-form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 150));
    const vis = visibleScreens(doc);
    check('S3: correct password → exactly one screen', vis.length === 1, vis.join(','));
    check('S3: admin screen visible', vis[0] === 'screen-admin');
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

  console.log(failures === 0 ? '\n🎉 ALL DOM TESTS PASSED' : `\n💥 ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('💥 harness crashed:', e); process.exit(1); });
