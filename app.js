/* ============================================================
   Shiur Tracker v2 — מעקב נוכחות שיעור הישיבה
   הפרדת הרשאות: ממשק תלמיד (פרטיות מלאה, ללא שמות אחרים)
   וממשק מנהל (מערכת מלאה + מוקד חריגות).
   סנכרון Supabase realtime + polling; ווטסאפ למנהל בעת חריגה.
   ============================================================ */
'use strict';

/* ---------- מסד נתונים ---------- */
// אם ספריית ה-Supabase לא נטענה (CDN נחסם/נפל) — לא קורסים:
// שאר האפליקציה ממשיכה לעבוד ומסך הזיהוי נשאר גלוי עם הודעת שגיאה.
let db = null;
try {
  db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
} catch (e) {
  console.error('Supabase client init failed:', e);
}

/* ---------- קבועים ---------- */
const MAX_MISSING = 5;                 // חוק ברזל: עד 5 חסרים בכל רגע
const DAY_START_MIN = 8 * 60 + 30;     // 08:30
const DAY_END_MIN = 18 * 60;           // 18:00
const SLOT_MIN = 30;                   // משבצת חצי שעה (ציר זמן)
const TRACKING_DAYS = [0, 1, 2, 3, 4]; // ראשון–חמישי (getDay)

const ADMIN_NAME = 'עמוס עובדיה';
const ADMIN_WHATSAPP_NUMBER = '972502102284';
/* סיסמת המנהל אינה שמורה בקוד בפליינטקסט — נבדקת מול SHA-256 של מלח+סיסמה */
const ADMIN_PW_SALT = 'shiur-tracker::admin::v1::';
const ADMIN_PW_HASH = '03c521fecfd0e12336d259cd49e6f9fb97f0df406ecbb6930c96e95995214ae4';
const SESSION_KEY = 'shiur_session_v1';

/* ---------- מצב אפליקציה ---------- */
const state = {
  students: [],
  studentById: new Map(),
  selectedDate: todayStr(),
  dayAbsences: new Map(),     // dateStr -> absence[] (מנהל)
  futureAbsences: [],         // מהיום והלאה (מוקד חריגות למנהל)
  myAbsences: [],             // ההיעדרויות שלי (תלמיד)
  intervalCache: new Map(),   // dateStr -> intervals[] (תלמיד, ללא שמות)
  editingId: null,
  selectedStudentId: null,
  session: null,              // {studentId, name, isAdmin}
  realtimeOn: false,
  loadError: false,
};

/* ---------- עזרים כלליים ---------- */
const $ = (sel) => document.querySelector(sel);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function dateToStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function todayStr() { return dateToStr(new Date()); }
function strToDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function addDaysStr(s, n) {
  const d = strToDate(s);
  d.setDate(d.getDate() + n);
  return dateToStr(d);
}
function isTrackingDay(dateStr) {
  return TRACKING_DAYS.includes(strToDate(dateStr).getDay());
}
function toMin(t) {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + m;
}
function minToHHMM(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
function fmtHeDate(dateStr, opts) {
  return new Intl.DateTimeFormat('he-IL', opts || {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(strToDate(dateStr));
}
function dateLabel(dateStr) {
  const t = todayStr();
  if (dateStr === t) return 'היום';
  if (dateStr === addDaysStr(t, 1)) return 'מחר';
  if (dateStr === addDaysStr(t, -1)) return 'אתמול';
  return '';
}

/* ---------- מועד רישום (created_at) ---------- */
/* created_at מגיע מהשרת כ-timestamptz. מציגים אותו תמיד ב-Asia/Jerusalem. */
function jerusalemParts(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('he-IL', {
    timeZone: 'Asia/Jerusalem',
    weekday: 'long',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
  return {
    weekday: get('weekday'), day: get('day'), month: get('month'),
    year: get('year'), hour: get('hour'), minute: get('minute'),
  };
}
function fmtRegisteredAt(iso) {
  const p = jerusalemParts(iso);
  if (!p) return '';
  return `נרשם ביום ${p.weekday}, ${p.day}/${p.month}/${p.year} בשעה ${p.hour}:${p.minute}`;
}
function fmtRegisteredShort(iso) {
  const p = jerusalemParts(iso);
  if (!p) return '';
  return `${p.day}/${p.month} ${p.hour}:${p.minute}`;
}
function createdByLabel(v) {
  if (v === 'student') return 'התלמיד עצמו';
  if (v === 'admin') return 'המנהל';
  return 'לא ידוע';
}

/* מיון לפי זמן רישום: created_at חסר = נרשם לפני העדכון → בתחילת הרשימה */
function createdAtMs(a) {
  if (!a || !a.created_at) return null;
  const t = Date.parse(a.created_at);
  return Number.isFinite(t) ? t : null;
}
function compareByCreatedAt(a, b) {
  const ta = createdAtMs(a), tb = createdAtMs(b);
  if (ta === null && tb === null) return 0;
  if (ta === null) return -1;
  if (tb === null) return 1;
  return ta - tb;
}
function sortAbsencesByCreatedAt(arr) {
  return arr
    .map((a, i) => ({ a, i }))
    .sort((x, y) => compareByCreatedAt(x.a, y.a) || x.i - y.i)
    .map((x) => x.a);
}

/* סימון מי ש"חצה את המכסה": לפי סדר הרישום, מקום 6 ומעלה.
   מקבל מערך שכבר ממוין created_at עולה (NULL ראשון). */
function markOverQuota(sortedAbsences) {
  const seen = new Set();
  let place = 0;
  return sortedAbsences.map((a) => {
    let counted = false;
    if (!seen.has(a.student_id)) {
      seen.add(a.student_id);
      place++;
      counted = true;
    }
    return { absence: a, place: counted ? place : null, over: counted && place > MAX_MISSING };
  });
}

/* חריגה עשויה להתמזג על כמה טווחי זמן עם הרכבים שונים.
   לכן מחשבים לכל סגמנט נקודתי [a,b) מי נכח, ממיינים את הנוכחים לפי
   created_at ומסמנים את מקום 6+ כ"חצה את המכסה". מי שמסומן באחד
   הסגמנטים יסומן גם בתצוגה המאוחדת; סדר התצוגה הוא לפי created_at. */
function analyzeViolationMembers(violation, dayAbs) {
  const pts = new Set([violation.from, violation.to]);
  for (const a of dayAbs) {
    const s = Math.max(violation.from, toMin(a.start_time));
    const e = Math.min(violation.to, toMin(a.end_time));
    if (s < e) { pts.add(s); pts.add(e); }
  }
  const sorted = [...pts].sort((x, y) => x - y);
  const overIds = new Set();
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i], b = sorted[i + 1];
    const present = dayAbs.filter(
      (x) => toMin(x.start_time) < b && toMin(x.end_time) > a
    );
    for (const m of markOverQuota(sortAbsencesByCreatedAt(present))) {
      if (m.over) overIds.add(m.absence.id);
    }
  }
  return sortAbsencesByCreatedAt(violation.members).map((a) => ({
    absence: a,
    over: overIds.has(a.id),
  }));
}

/* סטטוס לפי מספר חסרים: ירוק 0–4, כתום 5, אדום 6+ */
function countStatus(n) {
  if (n <= 4) return 'ok';
  if (n === 5) return 'full';
  return 'over';
}
const STATUS_BOX = {
  ok: 'bg-emerald-50 border-emerald-400 text-emerald-700',
  full: 'bg-amber-50 border-amber-400 text-amber-700',
  over: 'bg-rose-50 border-rose-400 text-rose-700',
};
const STATUS_SLOT = {
  ok: 'border-emerald-200 bg-emerald-50/60',
  full: 'border-amber-300 bg-amber-50/70',
  over: 'border-rose-300 bg-rose-50/70',
};
const STATUS_BADGE = { ok: 'bg-emerald-500', full: 'bg-amber-500', over: 'bg-rose-500' };
const STATUS_CHIP = {
  ok: 'bg-emerald-100 border-emerald-300 text-emerald-700',
  full: 'bg-amber-100 border-amber-300 text-amber-700',
  over: 'bg-rose-100 border-rose-300 text-rose-700',
};
const STATUS_LABEL = { ok: 'תקין', full: 'מכסה מלאה', over: 'חריגה!' };

function nameOf(absence) {
  return state.studentById.get(absence.student_id)?.name || 'תלמיד';
}
function sortHe(arr, key) {
  return arr.slice().sort((a, b) =>
    String(a[key] ?? '').localeCompare(String(b[key] ?? ''), 'he'));
}

/* ---------- קריפטוגרפיה (אימות מנהל) ---------- */
async function sha256Hex(s) {
  if (window.crypto && crypto.subtle && typeof TextEncoder !== 'undefined') {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256HexFallback(s);
}

/* מימוש SHA-256 עצמאי לגיבוי (דפדפנים/הקשרים ללא Web Crypto) */
function sha256HexFallback(s) {
  function rr(x, n) { return (x >>> n) | (x << (32 - n)); }
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const bytes = unescape(encodeURIComponent(s));
  const bitLen = bytes.length * 8;
  const data = [];
  for (let i = 0; i < bytes.length; i++) data.push(bytes.charCodeAt(i));
  data.push(0x80);
  while (data.length % 64 !== 56) data.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  data.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
  data.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
  let H0 = 0x6a09e667, H1 = 0xbb67ae85, H2 = 0x3c6ef372, H3 = 0xa54ff53a;
  let H4 = 0x510e527f, H5 = 0x9b05688c, H6 = 0x1f83d9ab, H7 = 0x5be0cd19;
  for (let off = 0; off < data.length; off += 64) {
    const w = new Array(64);
    for (let i = 0; i < 16; i++) {
      w[i] = (data[off + i * 4] << 24) | (data[off + i * 4 + 1] << 16) |
        (data[off + i * 4 + 2] << 8) | data[off + i * 4 + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rr(w[i - 15], 7) ^ rr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rr(w[i - 2], 17) ^ rr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = H0, b = H1, c = H2, d = H3, e = H4, f = H5, g = H6, h = H7;
    for (let i = 0; i < 64; i++) {
      const S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
      const S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H0 = (H0 + a) | 0; H1 = (H1 + b) | 0; H2 = (H2 + c) | 0; H3 = (H3 + d) | 0;
    H4 = (H4 + e) | 0; H5 = (H5 + f) | 0; H6 = (H6 + g) | 0; H7 = (H7 + h) | 0;
  }
  return [H0, H1, H2, H3, H4, H5, H6, H7]
    .map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}

/* ---------- ווטסאפ ---------- */
function waLink(text) {
  return `https://wa.me/${ADMIN_WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
}
function buildWhatsAppText({ name, dateStr, startMin, endMin, reason, maxCount, ranges }) {
  const dateTxt = fmtHeDate(dateStr);
  const rangesTxt = ranges.map((r) => `${minToHHMM(r.from)}–${minToHHMM(r.to)}`).join(', ');
  return `היי עמוס, כאן ${name}. רשמתי היעדרות בתאריך ${dateTxt} בין השעות ${minToHHMM(startMin)}–${minToHHMM(endMin)} (סיבה: ${reason || 'לא צוינה'}). שים לב שנוצרה חריגה במכסה (${maxCount}/${MAX_MISSING}) בשעות: ${rangesTxt}.`;
}

/* ============================================================
   לוגיקה טהורה: היטל חריגות
   ============================================================ */
/**
 * היטל מדויק של טווח שעות: מספר האנשים הייחודיים (כולל התלמיד הנבחר)
 * בכל נקודת זמן + פרקי החריגה (>5) עם הרשימה של מי שרשום בהם.
 */
function projectRange({ studentId, startMin, endMin, existing, excludeId }) {
  const dayAbs = existing.filter((a) => a.id !== excludeId);
  const points = new Set([startMin, endMin]);
  for (const a of dayAbs) {
    const s = Math.max(startMin, toMin(a.start_time));
    const e = Math.min(endMin, toMin(a.end_time));
    if (s < e) { points.add(s); points.add(e); }
  }
  const pts = [...points].sort((x, y) => x - y);
  let maxTotal = 0;
  const violations = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const overlapping = dayAbs.filter(
      (x) => toMin(x.start_time) < b && toMin(x.end_time) > a
    );
    const ids = new Set(overlapping.map((x) => x.student_id));
    ids.add(studentId);
    maxTotal = Math.max(maxTotal, ids.size);
    if (ids.size > MAX_MISSING) {
      const others = overlapping.filter((x) => x.student_id !== studentId);
      const last = violations[violations.length - 1];
      if (last && last.to === a) {
        last.to = b;
        last.maxCount = Math.max(last.maxCount, ids.size);
        for (const o of others) {
          if (!last.others.some((v) => v.id === o.id)) last.others.push(o);
        }
      } else {
        violations.push({ from: a, to: b, maxCount: ids.size, others });
      }
    }
  }
  for (const v of violations) {
    v.others.sort((x, y) => nameOf(x).localeCompare(nameOf(y), 'he'));
  }
  return { maxTotal, violations };
}

function computeQuotaIssues({ studentId, startMin, endMin, existing, excludeId }) {
  const dayAbs = existing.filter((a) => a.id !== excludeId);
  const sameStudent = dayAbs.filter(
    (a) => a.student_id === studentId &&
      toMin(a.start_time) < endMin && toMin(a.end_time) > startMin
  );
  const { maxTotal, violations } = projectRange({ studentId, startMin, endMin, existing, excludeId });
  return { violations, sameStudent, maxTotal };
}

/**
 * סריקת יום שלם (מנהל): כל פרקי הזמן שבהם יש מעל 5 חסרים ייחודיים,
 * כולל רשימת החברים בכל חריגה.
 */
function scanDayViolations(dayAbs) {
  const points = new Set();
  for (const a of dayAbs) {
    points.add(toMin(a.start_time));
    points.add(toMin(a.end_time));
  }
  const pts = [...points].sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const overlapping = dayAbs.filter(
      (x) => toMin(x.start_time) < b && toMin(x.end_time) > a
    );
    const ids = new Set(overlapping.map((x) => x.student_id));
    if (ids.size > MAX_MISSING) {
      const last = out[out.length - 1];
      if (last && last.to === a) {
        last.to = b;
        last.maxCount = Math.max(last.maxCount, ids.size);
        for (const o of overlapping) {
          if (!last.members.some((m) => m.id === o.id)) last.members.push(o);
        }
      } else {
        out.push({ from: a, to: b, maxCount: ids.size, members: [...overlapping] });
      }
    }
  }
  for (const v of out) {
    v.members.sort((x, y) => nameOf(x).localeCompare(nameOf(y), 'he'));
  }
  return out;
}

/**
 * תלמיד: היטל חריגות מתוך מרווחי ה-RPC (ללא שמות).
 * intervals: [{iv_start, iv_end, others}] — others לא כולל את התלמיד.
 * total = others + 1 (כולל התלמיד לאחר השמירה).
 */
function studentViolationsFromIntervals(intervals, startMin, endMin) {
  const segs = intervals
    .map((iv) => ({ from: toMin(iv.iv_start), to: toMin(iv.iv_end), others: Number(iv.others) || 0 }))
    .filter((iv) => iv.to > startMin && iv.from < endMin)
    .map((iv) => ({ from: Math.max(iv.from, startMin), to: Math.min(iv.to, endMin), total: iv.others + 1 }))
    .sort((a, b) => a.from - b.from);
  const out = [];
  for (const s of segs) {
    if (s.total <= MAX_MISSING) continue;
    const last = out[out.length - 1];
    if (last && last.to === s.from) {
      last.to = s.to;
      last.max = Math.max(last.max, s.total);
    } else {
      out.push({ from: s.from, to: s.to, max: s.total });
    }
  }
  return out;
}

/* ============================================================
   זהות וסשן
   ============================================================ */
function saveSession() { localStorage.setItem(SESSION_KEY, JSON.stringify(state.session)); }
function loadSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY));
    if (s && typeof s === 'object' &&
        typeof s.name === 'string' && s.name.trim() &&
        typeof s.isAdmin === 'boolean' &&
        (s.isAdmin || typeof s.studentId === 'string')) {
      return s;
    }
  } catch (_) { /* ignore */ }
  return null;
}
function clearSession() { localStorage.removeItem(SESSION_KEY); }

function setSession(s) {
  state.session = s;
  saveSession();
  applySession();
  refreshData();
}

function logout() {
  state.session = null;
  state.editingId = null;
  state.myAbsences = [];
  state.futureAbsences = [];
  state.intervalCache.clear();
  clearSession();
  applySession();
  refreshData();
}

function setHidden(sel, hidden) {
  const el = $(sel);
  if (el) el.classList.toggle('hidden', hidden);
}

/* לעולם לא להשאיר מסך לבן: אם משום סיבה לא נשאר אף מסך גלוי —
   מציגים את מסך הזיהוי. */
function ensureVisibleScreen() {
  const ids = ['screen-login', 'screen-student', 'screen-admin'];
  const anyVisible = ids.some((id) => {
    const el = document.getElementById(id);
    return el && !el.classList.contains('hidden');
  });
  if (anyVisible) return;
  const login = document.getElementById('screen-login');
  if (login) login.classList.remove('hidden');
}

function applySession() {
  const s = state.session;
  setHidden('#screen-login', !!s);
  setHidden('#screen-student', !(s && !s.isAdmin));
  setHidden('#screen-admin', !(s && s.isAdmin));
  setHidden('#btn-manage', !(s && s.isAdmin));
  setHidden('#btn-logout', !s);
  setHidden('#user-chip', !s);
  if (s) {
    const nameEl = $('#user-chip-name');
    const roleEl = $('#user-chip-role');
    if (nameEl) nameEl.textContent = s.name;
    if (roleEl) roleEl.textContent = s.isAdmin ? 'מנהל' : 'תלמיד';
  }
  if (s && !s.isAdmin) {
    const greet = $('#student-greet-name');
    if (greet) greet.textContent = s.name;
    resetStudentForm();
  }
  ensureVisibleScreen();
}

/* מסך התחברות */
function renderLoginList() {
  const listEl = $('#login-list');
  if (!listEl) return;
  if (state.loadError && state.students.length === 0) {
    $('#login-count').textContent = '';
    listEl.innerHTML = `<div class="px-3.5 py-4 text-sm text-rose-600 font-bold">⚠️ שגיאת חיבור — מנסה שוב אוטומטית…</div>`;
    return;
  }
  const q = $('#login-search').value.trim();
  const matches = state.students.filter((s) => !q || s.name.includes(q));
  $('#login-count').textContent = `${state.students.length} תלמידים ברשימה`;
  listEl.innerHTML = matches.map((s) => `
    <button type="button" class="login-option w-full text-right px-3.5 py-2.5 text-sm font-semibold hover:bg-indigo-50 transition"
      data-id="${s.id}" data-name="${esc(s.name)}">${esc(s.name)}</button>`).join('')
    || `<div class="px-3.5 py-3 text-sm text-slate-400">לא נמצאו תלמידים${q ? ` ל"${esc(q)}"` : ''}</div>`;
}

function onLoginPick(name, id) {
  if (name === ADMIN_NAME) {
    $('#login-pick-panel').classList.add('hidden');
    $('#admin-login-panel').classList.remove('hidden');
    const input = $('#admin-password-input');
    input.value = '';
    $('#admin-login-error').classList.add('hidden');
    input.focus();
  } else {
    setSession({ studentId: id, name, isAdmin: false });
  }
}

async function onAdminLoginSubmit(e) {
  e.preventDefault();
  const pw = $('#admin-password-input').value;
  let h = '';
  try { h = await sha256Hex(ADMIN_PW_SALT + pw); } catch (err) { console.error('hash failed', err); }
  if (h === ADMIN_PW_HASH) {
    const amos = state.students.find((s) => s.name === ADMIN_NAME);
    setSession({ studentId: amos ? amos.id : null, name: ADMIN_NAME, isAdmin: true });
  } else {
    $('#admin-login-error').classList.remove('hidden');
    const panel = $('#admin-login-panel').querySelector('.rounded-xl');
    panel.classList.remove('animate-shake');
    void panel.offsetWidth; // restart animation
    panel.classList.add('animate-shake');
  }
}

function onAdminLoginCancel() {
  $('#admin-login-panel').classList.add('hidden');
  $('#login-pick-panel').classList.remove('hidden');
}

function restoreSession() {
  // תמיד מבטיח לפחות מסך גלוי אחד — לעולם לא מסך לבן
  applySession();
  let s = null;
  try { s = loadSession(); } catch (_) { s = null; }
  if (!s) {
    // סשן פגום/במבנה ישן — מנקה כדי שלא יישאר תקוע לדורות
    try { if (localStorage.getItem(SESSION_KEY)) clearSession(); } catch (_) { /* ignore */ }
    ensureVisibleScreen();
    return;
  }
  if (s.isAdmin) {
    state.session = s;
    applySession();
    refreshData();
    return;
  }
  const studentsLoaded = !state.loadError || state.students.length > 0;
  if (s.studentId && studentsLoaded && state.students.some((x) => x.id === s.studentId)) {
    state.session = s;
    applySession();
    refreshData();
  } else if (s.studentId && !studentsLoaded) {
    // כשל רשת זמני בטעינת התלמידים — שומרים על הסשן ולא מתנתקים בטעות
    state.session = s;
    applySession();
  } else {
    clearSession(); // התלמיד נמחק מהרשימה — מתנתקים
    state.session = null;
    applySession();
  }
}

/* ============================================================
   טעינת נתונים
   ============================================================ */
async function fetchStudents() {
  const { data, error } = await db.from('shiur_students').select('*');
  if (error) throw error;
  state.students = sortHe(data || [], 'name');
  state.studentById = new Map(state.students.map((s) => [s.id, s]));
}

async function fetchAbsences(dateStr) {
  const { data, error } = await db.from('shiur_absences')
    .select('*').eq('absence_date', dateStr).order('start_time');
  if (error) throw error;
  state.dayAbsences.set(dateStr, data || []);
  return data || [];
}

async function fetchFutureAbsences() {
  const { data, error } = await db.from('shiur_absences')
    .select('*').gte('absence_date', todayStr())
    .order('absence_date').order('start_time');
  if (error) throw error;
  state.futureAbsences = data || [];
}

async function fetchMyAbsences() {
  const { data, error } = await db.from('shiur_absences')
    .select('*').eq('student_id', state.session.studentId)
    .order('absence_date').order('start_time');
  if (error) throw error;
  state.myAbsences = data || [];
}

/* RPC: מרווחי מכסה ללא שמות (פרטיות תלמידים) */
async function getIntervals(dateStr) {
  if (!state.session || state.session.isAdmin) return [];
  if (state.intervalCache.has(dateStr)) return state.intervalCache.get(dateStr);
  const { data, error } = await db.rpc('shiur_quota_intervals', {
    p_date: dateStr,
    p_start: '08:30:00',
    p_end: '18:00:00',
    p_student: state.session.studentId,
  });
  if (error) throw error;
  const rows = data || [];
  state.intervalCache.set(dateStr, rows);
  return rows;
}

async function refreshData() {
  if (!db) {
    state.loadError = true;
    renderByRole();
    return;
  }
  try {
    if (!state.session) {
      await fetchStudents();
      state.loadError = false;
    } else if (state.session.isAdmin) {
      await fetchStudents();
      const dates = new Set([todayStr(), state.selectedDate, $('#absence-date').value].filter(Boolean));
      await Promise.all([...dates].map(fetchAbsences));
      await fetchFutureAbsences();
      state.loadError = false;
    } else {
      await fetchMyAbsences();
      state.intervalCache.clear();
      const dates = new Set([$('#s-date').value, ...state.myAbsences.map((a) => a.absence_date)].filter(Boolean));
      await Promise.all([...dates].map(getIntervals));
      state.loadError = false;
    }
  } catch (e) {
    console.error(e);
    state.loadError = true;
  }
  renderByRole();
}

let refreshTimer = null;
function scheduleRefresh(delay = 250) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refreshData, delay);
}

/* ============================================================
   Realtime + polling
   ============================================================ */
function initRealtime() {
  db.channel('shiur-tracker-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'shiur_students' }, () => scheduleRefresh())
    .on('postgres_changes', { event: '*', schema: 'public', table: 'shiur_absences' }, () => scheduleRefresh())
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') state.realtimeOn = true;
      else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        state.realtimeOn = false;
      }
      renderConnStatus();
    });
  setInterval(refreshData, 30000); // גיבוי: סנכרון תקופתי
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshData();
  });
}

/* ============================================================
   רינדור לפי תפקיד
   ============================================================ */
function renderByRole() {
  renderConnStatus();
  const s = state.session;
  if (!s) { renderLoginList(); return; }
  if (s.isAdmin) { renderAdminAll(); return; }
  renderStudentAll();
}

function renderAdminAll() {
  renderDashboard();
  renderHub();
  renderTimeline();
  renderDayList();
  renderAdminFormPreview();
  renderStudentSearchState();
  if (isModalOpen('#modal-manage')) renderStudentsList();
}

function renderStudentAll() {
  renderMyAbsences();
  updateStudentQuotaCard();
}

function renderConnStatus() {
  const errBox = $('#load-error');
  if (errBox) errBox.classList.toggle('hidden', !state.loadError);
  const dot = $('#conn-dot'), txt = $('#conn-text');
  if (!dot) return;
  if (state.loadError) {
    dot.className = 'w-2 h-2 rounded-full bg-rose-400';
    txt.textContent = 'בעיית חיבור';
  } else if (state.realtimeOn) {
    dot.className = 'w-2 h-2 rounded-full bg-emerald-400 animate-pulse';
    txt.textContent = 'סנכרון בזמן אמת';
  } else {
    dot.className = 'w-2 h-2 rounded-full bg-amber-400';
    txt.textContent = 'מתחבר…';
  }
}

/* שעון + לוח בקרה (מנהל) */
let lastMinute = -1;
function renderClock() {
  const now = new Date();
  const tEl = $('#now-time');
  if (!tEl) return;
  tEl.textContent = new Intl.DateTimeFormat('he-IL', {
    hour: '2-digit', minute: '2-digit',
  }).format(now);
  $('#now-date').textContent = fmtHeDate(dateToStr(now));
  if (now.getMinutes() !== lastMinute) {
    lastMinute = now.getMinutes();
    if (state.session && state.session.isAdmin) renderDashboard();
  }
}

function renderDashboard() {
  const today = todayStr();
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const inWindow = isTrackingDay(today) &&
    nowMin >= DAY_START_MIN && nowMin < DAY_END_MIN;

  const todayAbs = state.dayAbsences.get(today) || [];
  const missing = inWindow
    ? todayAbs.filter((a) => toMin(a.start_time) <= nowMin && toMin(a.end_time) > nowMin)
    : [];
  const n = missing.length;
  const st = countStatus(n);

  const box = $('#status-box');
  box.className = 'rounded-2xl border-2 p-4 min-w-[170px] flex flex-col items-center justify-center text-center transition-colors '
    + (inWindow ? STATUS_BOX[st] : 'bg-slate-50 border-slate-300 text-slate-500');
  $('#status-count').textContent = inWindow ? `${n} / ${MAX_MISSING}` : '—';
  $('#status-label').textContent = inWindow
    ? 'כרגע חסרים'
    : 'מחוץ לשעות המעקב';
  $('#status-sub').textContent =
    inWindow && st === 'over' ? `⚠️ ${STATUS_LABEL.over}` : 'מתוך 5 מותרים';

  const wrap = $('#missing-now');
  if (!inWindow) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 text-slate-500 text-sm font-semibold">
        ⏰ אין מעקב פעיל כרגע. ימי המעקב: ראשון–חמישי, 08:30–18:00.
      </div>`;
  } else if (n === 0) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-emerald-700 text-sm font-bold">
        ✅ אין חסרים כרגע
      </div>`;
  } else {
    const chips = missing.map((a) => {
      const reason = a.reason ? `<span class="text-indigo-600 font-bold">· ${esc(a.reason)}</span>` : '';
      return `
        <span class="chip bg-white border-slate-300 text-slate-700 shadow-sm py-1">
          <b>${esc(nameOf(a))}</b>
          <span class="text-slate-500 font-normal">עד&nbsp;<span dir="ltr">${minToHHMM(toMin(a.end_time))}</span></span>
          ${reason}
        </span>`;
    }).join('');
    wrap.innerHTML = `
      <div class="space-y-1.5">
        <div class="text-xs font-bold text-slate-500">חסרים כרגע (${n}):</div>
        <div class="flex flex-wrap gap-1.5">${chips}</div>
      </div>`;
  }
}

/* ---------- מוקד חריגות (מנהל) ---------- */
function renderHub() {
  const wrap = $('#violations-hub');
  if (!wrap) return;
  const byDate = new Map();
  for (const a of state.futureAbsences) {
    if (!byDate.has(a.absence_date)) byDate.set(a.absence_date, []);
    byDate.get(a.absence_date).push(a);
  }
  const entries = [...byDate.entries()]
    .sort((x, y) => (x[0] < y[0] ? -1 : 1))
    .map(([d, abs]) => ({ date: d, vols: scanDayViolations(abs) }))
    .filter((e) => e.vols.length > 0);

  if (!entries.length) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-emerald-700 text-sm font-bold">
        ✅ מוקד חריגות: אין חריגות מתוכננות מהיום והלאה
      </div>`;
    return;
  }
  wrap.innerHTML = `
    <div class="rounded-xl bg-rose-50 border-2 border-rose-400 p-4">
      <div class="font-extrabold text-rose-700 text-sm mb-2">
        🚨 מוקד חריגות — מהיום והלאה (${entries.length} ${entries.length === 1 ? 'יום עם חריגות' : 'ימים עם חריגות'})
      </div>
      <div class="space-y-2">
        ${entries.map((e) => `
          <div class="rounded-lg bg-white border border-rose-200 p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="font-bold text-sm">
                ${dateLabel(e.date) ? `<span class="chip bg-rose-100 border-rose-300 text-rose-700 mr-1">${dateLabel(e.date)}</span> ` : ''}${esc(fmtHeDate(e.date, { weekday: 'long', day: 'numeric', month: 'long' }))}
              </div>
              <button class="btn-outline text-xs" data-jump-date="${e.date}">📅 טפל בציר הזמן</button>
            </div>
            ${e.vols.map((v) => `
              <div class="mt-2 text-sm">
                <span dir="ltr" class="font-extrabold text-rose-700">${minToHHMM(v.from)}–${minToHHMM(v.to)}</span>
                <span class="font-bold text-rose-600">${v.maxCount}/${MAX_MISSING} חסרים</span>
                <span class="flex flex-wrap gap-1 mt-1">
                  ${analyzeViolationMembers(v, byDate.get(e.date) || []).map(({ absence, over }) => `
                    <button type="button" data-detail-id="${absence.id}"
                      class="chip ${over ? 'bg-rose-600 border-rose-700 text-white' : 'bg-rose-50 border-rose-200 text-slate-700'} hover:brightness-95 transition"
                      title="${over ? 'חצה את המכסה · ' : ''}${esc(fmtRegisteredAt(absence.created_at) || 'נרשם לפני עדכון זה')}">
                      ${over ? '⚠️ ' : ''}${esc(nameOf(absence))}
                      <span class="text-[10px] font-semibold ${over ? 'text-rose-100' : 'text-slate-400'}" dir="ltr">${absence.created_at ? esc(fmtRegisteredShort(absence.created_at)) : 'לפני עדכון'}</span>
                      ${over ? '<span class="text-[10px] font-extrabold">· חצה את המכסה</span>' : ''}
                    </button>`).join('')}
                </span>
              </div>`).join('')}
          </div>`).join('')}
      </div>
    </div>`;
}

/* ---------- ציר זמן ורשימת יום (מנהל) ---------- */
function renderTimeline() {
  const dateStr = state.selectedDate;
  $('#timeline-date').value = dateStr;
  $('#timeline-heb-date').textContent = fmtHeDate(dateStr);

  const t = todayStr();
  $('#btn-yesterday').classList.toggle('active', dateStr === addDaysStr(t, -1));
  $('#btn-today').classList.toggle('active', dateStr === t);
  $('#btn-tomorrow').classList.toggle('active', dateStr === addDaysStr(t, 1));

  const abs = state.dayAbsences.get(dateStr) || [];
  const slotsWrap = $('#timeline-slots');
  const summaryWrap = $('#timeline-summary');

  if (!isTrackingDay(dateStr)) {
    summaryWrap.innerHTML = '';
    slotsWrap.innerHTML = `
      <div class="rounded-xl bg-slate-50 border border-dashed border-slate-300 px-4 py-7 text-center text-slate-500 font-semibold text-sm">
        🏖️ אין מעקב ביום זה (שישי/שבת)
        <div class="text-xs font-normal mt-1">ימי המעקב הם ראשון–חמישי, 08:30–18:00</div>
      </div>`;
  } else {
    let peak = 0;
    let html = '';
    for (let m = DAY_START_MIN; m < DAY_END_MIN; m += SLOT_MIN) {
      const e = Math.min(m + SLOT_MIN, DAY_END_MIN);
      const inSlot = abs.filter(
        (a) => toMin(a.start_time) < e && toMin(a.end_time) > m
      );
      const st = countStatus(inSlot.length);
      peak = Math.max(peak, inSlot.length);
      const names = inSlot.length
        ? inSlot.map((a) => {
            const tip = `עד ${minToHHMM(toMin(a.end_time))}${a.reason ? ' · ' + a.reason : ''}`;
            return `<button type="button" data-detail-id="${a.id}"
              class="chip bg-white border-slate-200 text-slate-700 hover:bg-indigo-50 hover:border-indigo-300 transition"
              title="${esc(tip)} · ${esc(fmtRegisteredAt(a.created_at) || 'נרשם לפני עדכון זה')}">${esc(nameOf(a))}</button>`;
          }).join('')
        : '<span class="text-xs text-slate-400">—</span>';
      html += `
        <div class="flex items-center gap-2.5 rounded-xl border px-3 py-1.5 ${STATUS_SLOT[st]}" title="${inSlot.length} חסרים · ${STATUS_LABEL[st]}">
          <span dir="ltr" class="text-xs font-bold text-slate-500 w-[88px] shrink-0 text-center">${minToHHMM(m)}–${minToHHMM(e)}</span>
          <span class="flex items-center justify-center min-w-[30px] h-7 px-1.5 rounded-lg text-white text-sm font-extrabold ${STATUS_BADGE[st]}">${inSlot.length}</span>
          <span class="flex-1 flex flex-wrap gap-1 min-w-0 py-0.5">${names}</span>
        </div>`;
    }
    slotsWrap.innerHTML = html;

    const distinct = new Set(abs.map((a) => a.student_id)).size;
    const peakSt = countStatus(peak);
    summaryWrap.innerHTML = `
      <span class="chip bg-slate-100 border-slate-200 text-slate-600">סה״כ היעדרויות: <b>${abs.length}</b></span>
      <span class="chip ${STATUS_CHIP[peakSt]}">שיא חסרים במקביל: <b>${peak}</b> · ${STATUS_LABEL[peakSt]}</span>
      <span class="chip bg-slate-100 border-slate-200 text-slate-600">תלמידים חסרים ביום זה: <b>${distinct}</b></span>`;
  }
}

function renderDayList() {
  const dateStr = state.selectedDate;
  $('#day-list-title').textContent = `היעדרויות — ${fmtHeDate(dateStr, { weekday: 'long', day: 'numeric', month: 'long' })}`;
  const wrap = $('#day-list');
  const abs = (state.dayAbsences.get(dateStr) || []).slice()
    .sort((a, b) =>
      toMin(a.start_time) - toMin(b.start_time) ||
      nameOf(a).localeCompare(nameOf(b), 'he'));
  const byCreation = [...abs].sort((a, b) =>
    compareByCreatedAt(a, b) ||
    toMin(a.start_time) - toMin(b.start_time) ||
    nameOf(a).localeCompare(nameOf(b), 'he'));

  if (abs.length === 0) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-slate-50 border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 font-semibold">
        🎉 אין היעדרויות רשומות ליום זה
      </div>`;
    return;
  }
  const rowHtml = (a) => {
    const reason = a.reason
      ? `<div class="mt-1"><span class="chip bg-indigo-50 border-indigo-200 text-indigo-700">📌 ${esc(a.reason)}</span></div>`
      : '';
    const reg = a.created_at
      ? `נרשם ${esc(fmtRegisteredShort(a.created_at))}`
      : 'נרשם לפני עדכון זה';
    return `
      <div class="flex items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 cursor-pointer hover:border-indigo-300 hover:bg-indigo-50/40 transition" data-absence-id="${a.id}" role="button" tabindex="0">
        <div class="flex-1 min-w-0">
          <div class="font-bold text-sm">${esc(nameOf(a))}</div>
          <div class="text-xs text-slate-500 mt-0.5" dir="ltr">${minToHHMM(toMin(a.start_time))} – ${minToHHMM(toMin(a.end_time))}</div>
          <div class="text-[11px] text-slate-400 font-semibold mt-0.5">🕒 ${reg}</div>
          ${reason}
        </div>
        <div class="flex gap-1.5 shrink-0">
          <button class="btn-outline px-2.5 py-1.5 text-xs" data-act="edit-absence" data-id="${a.id}">✏️ ערוך</button>
          <button class="btn-outline px-2.5 py-1.5 text-xs !text-rose-600 !border-rose-200 hover:!bg-rose-50" data-act="del-absence" data-id="${a.id}">🗑️ מחק</button>
        </div>
      </div>`;
  };
  wrap.innerHTML = byCreation.map(rowHtml).join('');
}

/* ============================================================
   טופס הוספת/עריכת היעדרות (מנהל)
   ============================================================ */
function buildTimeOptions() {
  for (const selId of ['#start-time', '#end-time', '#s-start-time', '#s-end-time']) {
    const sel = $(selId);
    for (let m = DAY_START_MIN; m <= DAY_END_MIN; m += 15) {
      const t = minToHHMM(m);
      sel.add(new Option(t, t));
    }
  }
}

function defaultTimes() {
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  let start = DAY_START_MIN;
  if (isTrackingDay(todayStr()) && nowMin >= DAY_START_MIN && nowMin < DAY_END_MIN) {
    start = Math.min(Math.ceil(nowMin / 15) * 15, DAY_END_MIN - 15);
  }
  const end = Math.min(start + 60, DAY_END_MIN);
  return { start, end };
}

function resetForm() {
  state.editingId = null;
  state.selectedStudentId = null;
  $('#absence-form').reset();
  const { start, end } = defaultTimes();
  $('#start-time').value = minToHHMM(start);
  $('#end-time').value = minToHHMM(end);
  $('#absence-date').value = todayStr();
  $('#form-title').textContent = '➕ הוספת היעדרות';
  $('#submit-btn').textContent = 'הוסף היעדרות';
  $('#cancel-edit').classList.add('hidden');
  $('#form-card').classList.remove('editing');
  renderStudentSearchState();
  renderAdminFormPreview();
}

function renderStudentSearchState() {
  const input = $('#student-search');
  if (state.selectedStudentId && !state.studentById.has(state.selectedStudentId)) {
    state.selectedStudentId = null;
    input.value = '';
  }
  input.classList.toggle('has-value', !!state.selectedStudentId);
}

function renderStudentDropdown() {
  const q = $('#student-search').value.trim();
  const matches = state.students.filter((s) => !q || s.name.includes(q));
  let html = matches.slice(0, 300).map((s) => `
    <button type="button" class="student-option w-full text-right px-3.5 py-2.5 text-sm hover:bg-indigo-50 transition
      ${s.id === state.selectedStudentId ? 'bg-indigo-50 font-bold' : ''}"
      data-id="${s.id}" data-name="${esc(s.name)}">${esc(s.name)}</button>`).join('');
  if (matches.length === 0) {
    html += `<div class="px-3.5 py-3 text-sm text-slate-400">לא נמצאו תלמידים${q ? ` ל"${esc(q)}"` : ''}</div>`;
  }
  if (q) {
    html += `
      <button type="button" id="dd-add-new"
        class="w-full text-right px-3.5 py-2.5 text-sm font-bold text-indigo-600 border-t border-slate-100 hover:bg-indigo-50 transition">
        ➕ הוסף תלמיד חדש: "${esc(q)}"
      </button>`;
  }
  const dd = $('#student-dropdown');
  dd.innerHTML = html;
  dd.classList.remove('hidden');
}

/* חיווי חי בטופס המנהל */
function renderAdminFormPreview() {
  const wrap = $('#admin-form-preview');
  if (!wrap) return;
  const dateStr = $('#absence-date').value;
  const sV = $('#start-time').value, eV = $('#end-time').value;
  if (!dateStr || !sV || !eV) { wrap.innerHTML = ''; return; }
  if (!isTrackingDay(dateStr)) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 text-sm text-slate-500 font-semibold">
        🏖️ אין מעקב ביום זה (שישי/שבת)
      </div>`;
    return;
  }
  const startMin = toMin(sV), endMin = toMin(eV);
  if (endMin <= startMin) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2.5 text-sm text-amber-700 font-semibold">
        שעת הסיום חייבת להיות אחרי שעת ההתחלה
      </div>`;
    return;
  }
  const existing = state.dayAbsences.get(dateStr) || [];
  if (!state.selectedStudentId) {
    const ids = new Set(existing
      .filter((a) => toMin(a.start_time) < endMin && toMin(a.end_time) > startMin)
      .map((a) => a.student_id));
    const st = countStatus(ids.size);
    wrap.innerHTML = `
      <div class="rounded-xl border-2 px-3 py-2.5 text-sm font-bold ${STATUS_BOX[st]}">
        כרגע רשומים בשעות הנבחרות: ${ids.size} תלמידים${ids.size > MAX_MISSING ? ' — כבר עכשיו חריגה!' : ''}${ids.size === MAX_MISSING ? ' — מכסה מלאה' : ''}
        <div class="text-[11px] font-semibold opacity-70 mt-0.5">בחר תלמיד לחיווי כולל אותו</div>
      </div>`;
    return;
  }
  const proj = projectRange({
    studentId: state.selectedStudentId,
    startMin, endMin, existing, excludeId: state.editingId,
  });
  const stName = nameOf({ student_id: state.selectedStudentId });
  const st = countStatus(proj.maxTotal);
  if (proj.violations.length) {
    wrap.innerHTML = `
      <div class="rounded-xl border-2 border-rose-400 bg-rose-50 text-rose-700 px-3 py-2.5">
        <div class="text-sm font-extrabold">🔴 ${proj.maxTotal} / ${MAX_MISSING} — השמירה תיצור חריגה!</div>
        ${proj.violations.map((v) => `
          <div class="text-xs font-bold mt-1">
            <span dir="ltr">${minToHHMM(v.from)}–${minToHHMM(v.to)}</span>: ${v.maxCount}/${MAX_MISSING} חסרים
            <span class="flex flex-wrap gap-1 mt-1">
              ${v.others.map((o) => `<span class="chip bg-white border-rose-200 text-slate-700">${esc(nameOf(o))}</span>`).join('')}
            </span>
          </div>`).join('')}
        <div class="text-[11px] font-semibold opacity-70 mt-1">ניתן לשמור בכל זאת — יופיע אישור מפורט.</div>
      </div>`;
  } else {
    wrap.innerHTML = `
      <div class="rounded-xl border-2 px-3 py-2.5 text-sm font-bold ${STATUS_BOX[st]}">
        ${st === 'ok' ? '🟢' : '🟠'} ${proj.maxTotal} / ${MAX_MISSING} בשיא (כולל ${esc(stName)}) — ${STATUS_LABEL[st]}
      </div>`;
  }
}

function startEdit(id) {
  const a = [...state.dayAbsences.values()].flat().find((x) => x.id === id);
  if (!a) return;
  state.editingId = id;
  state.selectedStudentId = a.student_id;
  const st = state.studentById.get(a.student_id);
  $('#student-search').value = st ? st.name : '';
  $('#absence-date').value = a.absence_date;
  $('#start-time').value = a.start_time.slice(0, 5);
  $('#end-time').value = a.end_time.slice(0, 5);
  $('#reason').value = a.reason || '';
  $('#form-title').textContent = '✏️ עריכת היעדרות';
  $('#submit-btn').textContent = 'שמור שינויים';
  $('#cancel-edit').classList.remove('hidden');
  $('#form-card').classList.add('editing');
  renderStudentSearchState();
  renderAdminFormPreview();
  $('#form-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function readFormPayload() {
  const studentId = state.selectedStudentId;
  const dateStr = $('#absence-date').value;
  const startVal = $('#start-time').value;
  const endVal = $('#end-time').value;
  const reason = $('#reason').value.trim();
  if (!studentId) return { error: 'בחר תלמיד מהרשימה' };
  if (!dateStr) return { error: 'בחר תאריך' };
  if (!startVal || !endVal) return { error: 'בחר שעות' };
  const startMin = toMin(startVal);
  const endMin = toMin(endVal);
  if (endMin <= startMin) return { error: 'שעת הסיום חייבת להיות אחרי שעת ההתחלה' };
  if (startMin < DAY_START_MIN || endMin > DAY_END_MIN) {
    return { error: 'השעות חייבות להיות בטווח 08:30–18:00' };
  }
  return { payload: { studentId, dateStr, startMin, endMin, reason } };
}

async function onSubmitAbsence(e) {
  e.preventDefault();
  const { error, payload } = readFormPayload();
  if (error) { toast(error, 'error'); return; }
  if (!isTrackingDay(payload.dateStr)) {
    toast('ימי המעקב הם ראשון–חמישי בלבד', 'error');
    return;
  }
  if (!state.dayAbsences.has(payload.dateStr)) {
    await fetchAbsences(payload.dateStr);
  }
  const existing = state.dayAbsences.get(payload.dateStr) || [];
  const studentName = nameOf({ student_id: payload.studentId });
  const issues = computeQuotaIssues({
    studentId: payload.studentId,
    startMin: payload.startMin,
    endMin: payload.endMin,
    existing,
    excludeId: state.editingId,
  });
  if (issues.violations.length || issues.sameStudent.length) {
    askConfirmQuota(issues, payload, studentName);
    return;
  }
  await saveAbsence(payload);
}

function askConfirmQuota(issues, payload, studentName) {
  let html = '';
  if (issues.violations.length) {
    html += `
      <div class="rounded-xl bg-rose-50 border border-rose-200 p-3.5">
        <div class="font-bold text-rose-700 mb-2">
          חוק ברזל: מותרים עד ${MAX_MISSING} חסרים בכל רגע. אם תאשר, תיווצר חריגה בפרקי הזמן הבאים ביום ${fmtHeDate(payload.dateStr, { day: 'numeric', month: 'long' })}:
        </div>
        <ul class="space-y-2.5">
          ${issues.violations.map((v) => `
            <li class="text-sm">
              <div>
                <span dir="ltr" class="font-extrabold text-rose-700">${minToHHMM(v.from)}–${minToHHMM(v.to)}</span>
                <span class="font-bold text-rose-700"> — יהיו ${v.maxCount} חסרים (חריגה!)</span>
              </div>
              ${v.others.length ? `
                <div class="mt-1.5 text-xs text-slate-600">
                  כבר רשומים בשעות אלו:
                  <span class="flex flex-wrap gap-1 mt-1">
                    ${v.others.map((o) => `
                      <span class="chip bg-white border-rose-200 text-slate-700">
                        ${esc(nameOf(o))}
                        <span dir="ltr" class="text-slate-400 font-normal">(${minToHHMM(toMin(o.start_time))}–${minToHHMM(toMin(o.end_time))})</span>
                      </span>`).join('')}
                  </span>
                </div>` : ''}
            </li>`).join('')}
        </ul>
      </div>`;
  }
  if (issues.sameStudent.length) {
    html += `
      <div class="rounded-xl bg-amber-50 border border-amber-200 p-3.5 text-amber-800 text-sm">
        שים לב: לתלמיד <b>${esc(studentName)}</b> כבר קיימת היעדרות חופפת ביום זה:
        ${issues.sameStudent.map((a) => `<span dir="ltr" class="font-bold whitespace-nowrap">${minToHHMM(toMin(a.start_time))}–${minToHHMM(toMin(a.end_time))}</span>`).join(', ')}
      </div>`;
  }
  html += `<div class="font-bold text-slate-700">האם לאשר את השמירה בכל זאת?</div>`;
  openConfirm({
    title: '⚠️ חריגה ממכסת החסרים',
    bodyHtml: html,
    okText: 'אשר בכל זאת',
    onOk: () => saveAbsence(payload),
  });
}

async function saveAbsence(payload) {
  try {
    const isEdit = !!state.editingId;
    // created_at לעולם לא נשלח — הוא נקבע בשרת בלבד (DEFAULT now()).
    // בעריכה לא נוגעים ב-created_at/created_by; הטריגר בשרת מעדכן updated_at.
    const row = {
      student_id: payload.studentId,
      absence_date: payload.dateStr,
      start_time: minToHHMM(payload.startMin),
      end_time: minToHHMM(payload.endMin),
      reason: payload.reason || null,
    };
    let error;
    if (isEdit) {
      ({ error } = await db.from('shiur_absences').update(row).eq('id', state.editingId));
    } else {
      row.created_by = payload.createdBy || (state.session && state.session.isAdmin ? 'admin' : 'student');
      ({ error } = await db.from('shiur_absences').insert(row));
    }
    if (error) throw error;
    toast(state.editingId ? 'ההיעדרות עודכנה בהצלחה' : 'ההיעדרות נשמרה בהצלחה', 'success');
    const wasEditing = state.editingId;
    resetForm();
    await refreshData();
    if (wasEditing) {
      state.selectedDate = payload.dateStr;
      renderTimeline(); renderDayList();
    }
  } catch (e) {
    console.error(e);
    toast('השמירה נכשלה: ' + e.message, 'error');
  }
}

/* ============================================================
   עדכון 1: פתיחת ווטסאפ אוטומטית בעת חריגה (ממשק תלמיד)
   ============================================================ */
let waAutoTimer = null;
let waFocusHandler = null;

function buildOverQuotaWhatsApp(payload, vols) {
  const max = Math.max(...vols.map((v) => v.max));
  return buildWhatsAppText({
    name: state.session.name,
    dateStr: payload.dateStr,
    startMin: payload.startMin,
    endMin: payload.endMin,
    reason: payload.reason,
    maxCount: max,
    ranges: vols,
  });
}

/* נסיון פתיחה סינכרוני בתוך אירוע הלחיצה — לפני ה-await של השמירה.
   זה מה שמונע חסימת פופ-אפ בדפדפני מובייל (ה-window נפתח ב-user gesture). */
function preopenWhatsAppWindow(shouldOpen) {
  if (!shouldOpen) return null;
  let w = null;
  try { w = window.open('', '_blank'); } catch (_) { w = null; }
  return w || null;
}

/* הצגת הודעת מעבר קצרה ושמירת מצב למקרה של ניווט באותו טאב.
   שומרים את המצב כדי שהמסך יישאר הגיוני גם אחרי חזרה מהווטסאפ. */
function showWhatsAppRedirectNotice() {
  let el = document.getElementById('wa-redirect-notice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'wa-redirect-notice';
    el.className = 'fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/70 p-4';
    el.innerHTML = `
      <div class="card p-5 max-w-sm text-center">
        <div class="text-3xl">💬</div>
        <div class="font-extrabold text-emerald-700 mt-2">ההיעדרות נשמרה!</div>
        <div class="text-sm text-slate-600 font-semibold mt-1">פותח ווטסאפ לעדכון עמוס…</div>
      </div>`;
    document.body.appendChild(el);
  }
  el.classList.remove('hidden');
  setTimeout(() => { try { el.remove(); } catch (_) { /* ignore */ } }, 2500);
}

function hideWhatsAppRedirectNotice() {
  const el = document.getElementById('wa-redirect-notice');
  if (el) { try { el.remove(); } catch (_) { /* ignore */ } }
}

/* אחרי שהשמירה הצליחה ויש חריגה: מפנים את החלון שפתחנו מראש ל-wa.me.
   אם הוא נחסם (null) — נווטים באותו טאב. במקביל מציגים את המודאל
   רק כשהתלמיד חוזר לטאב (focus/visibilitychange), כגיבוי לשליחה ידנית. */
function autoOpenWhatsApp(msg, preOpenedWindow) {
  const url = waLink(msg);
  showWhatsAppRedirectNotice();
  let opened = false;
  if (preOpenedWindow && !preOpenedWindow.closed) {
    try {
      preOpenedWindow.location.href = url;
      opened = true;
    } catch (_) { opened = false; }
  }
  if (opened) {
    // הפתיחה אוטומטית הצליחה. המודאל הוא גיבוי בלבד ויוצג רק כשתחזור לטאב.
    armWhatsAppReturnFallback(msg);
  } else {
    // חוסם פופ-אפים / לא ניתן היה לפתוח: ניווט ישיר באותו טאב.
    // ההיעדרות כבר שמורה — התלמיד יחזור עם כפתור "חזרה".
    try { window.location.href = url; } catch (_) { /* ignore */ }
    // אם מסיבה כלשהי הניווט לא יצא לפועל, נציג את המודאל כגיבוי.
    setTimeout(() => {
      if (!document.hidden) {
        hideWhatsAppRedirectNotice();
        if (!isModalOpen('#modal-whatsapp')) openWhatsAppModal(msg);
      }
    }, 1500);
    armWhatsAppReturnFallback(msg);
  }
}

/* המודאל נשאר פתוח כגיבוי, אבל אם הוא נסגר בטעות — נציג אותו שוב
   בפעם הראשונה שהתלמיד חוזר לטאב, כדי שלא ישכח לעדכן את עמוס. */
function armWhatsAppReturnFallback(msg) {
  clearWhatsAppReturnFallback();
  const handler = () => {
    if (!document.hidden) {
      clearWhatsAppReturnFallback();
      if (!isModalOpen('#modal-whatsapp')) openWhatsAppModal(msg);
    }
  };
  waFocusHandler = handler;
  document.addEventListener('visibilitychange', handler);
  window.addEventListener('focus', handler);
  clearTimeout(waAutoTimer);
  waAutoTimer = setTimeout(clearWhatsAppReturnFallback, 10 * 60 * 1000);
}
function clearWhatsAppReturnFallback() {
  clearTimeout(waAutoTimer);
  waAutoTimer = null;
  if (waFocusHandler) {
    document.removeEventListener('visibilitychange', waFocusHandler);
    window.removeEventListener('focus', waFocusHandler);
    waFocusHandler = null;
  }
}

function onDeleteAbsence(id) {
  const a = [...state.dayAbsences.values()].flat().find((x) => x.id === id);
  if (!a) return;
  openConfirm({
    title: '🗑️ מחיקת היעדרות',
    bodyHtml: `למחוק את ההיעדרות של <b>${esc(nameOf(a))}</b> ביום ${fmtHeDate(a.absence_date, { weekday: 'long', day: 'numeric', month: 'long' })}, <span dir="ltr" class="font-bold whitespace-nowrap">${minToHHMM(toMin(a.start_time))}–${minToHHMM(toMin(a.end_time))}</span>?`,
    okText: 'מחק',
    onOk: async () => {
      try {
        const { error } = await db.from('shiur_absences').delete().eq('id', id);
        if (error) throw error;
        toast('ההיעדרות נמחקה', 'success');
        await refreshData();
      } catch (e) {
        toast('המחיקה נכשלה: ' + e.message, 'error');
      }
    },
  });
}

async function selectDate(dateStr) {
  state.selectedDate = dateStr || todayStr();
  if (!state.dayAbsences.has(state.selectedDate)) {
    try { await fetchAbsences(state.selectedDate); } catch (e) { state.loadError = true; }
  }
  renderTimeline();
  renderDayList();
  if (isModalOpen('#modal-manage')) renderStudentsList();
}

/* ============================================================
   ממשק תלמיד
   ============================================================ */
function resetStudentForm() {
  state.editingId = null;
  $('#student-absence-form').reset();
  const { start, end } = defaultTimes();
  $('#s-start-time').value = minToHHMM(start);
  $('#s-end-time').value = minToHHMM(end);
  $('#s-date').value = todayStr();
  $('#s-submit').textContent = 'שמור היעדרות';
  $('#s-cancel-edit').classList.add('hidden');
  updateStudentQuotaCard();
}

function readStudentPayload() {
  const dateStr = $('#s-date').value;
  const sV = $('#s-start-time').value, eV = $('#s-end-time').value;
  const reason = $('#s-reason').value.trim();
  if (!dateStr) return { error: 'בחר תאריך' };
  if (!sV || !eV) return { error: 'בחר שעות' };
  const startMin = toMin(sV), endMin = toMin(eV);
  if (endMin <= startMin) return { error: 'שעת הסיום חייבת להיות אחרי שעת ההתחלה' };
  if (startMin < DAY_START_MIN || endMin > DAY_END_MIN) {
    return { error: 'השעות חייבות להיות בטווח 08:30–18:00' };
  }
  return { payload: { dateStr, startMin, endMin, reason } };
}

/* כרטיס מכסה חי לשעות שנבחרו — מספרים בלבד, בלי שמות */
let quotaCardToken = 0;
async function updateStudentQuotaCard() {
  const wrap = $('#student-quota-card');
  if (!wrap) return;
  if (!state.session || state.session.isAdmin) { wrap.innerHTML = ''; return; }
  const dateStr = $('#s-date').value;
  const sV = $('#s-start-time').value, eV = $('#s-end-time').value;
  if (!dateStr || !sV || !eV) { wrap.innerHTML = ''; return; }
  if (!isTrackingDay(dateStr)) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 text-sm text-slate-500 font-semibold">
        🏖️ אין מעקב ביום זה (שישי/שבת). ימי המעקב: ראשון–חמישי.
      </div>`;
    return;
  }
  const startMin = toMin(sV), endMin = toMin(eV);
  if (endMin <= startMin) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2.5 text-sm text-amber-700 font-semibold">
        שעת הסיום חייבת להיות אחרי שעת ההתחלה
      </div>`;
    return;
  }
  const token = ++quotaCardToken;
  let intervals = [];
  try { intervals = await getIntervals(dateStr); } catch (e) { intervals = []; }
  if (token !== quotaCardToken) return; // בקשה חדשה יותר הקדימה
  const inRange = intervals.filter(
    (iv) => toMin(iv.iv_start) < endMin && toMin(iv.iv_end) > startMin
  );
  const maxOthers = inRange.reduce((m, iv) => Math.max(m, Number(iv.others) || 0), 0);
  const maxTotal = maxOthers + 1;
  const st = countStatus(maxTotal);
  const vols = studentViolationsFromIntervals(intervals, startMin, endMin);
  wrap.innerHTML = `
    <div class="rounded-xl border-2 p-4 ${STATUS_BOX[st]}">
      <div class="text-xs font-bold opacity-80">סטטוס המכסה לשעות שבחרת (בשיא)</div>
      <div class="text-3xl font-extrabold mt-0.5">${maxTotal} / ${MAX_MISSING}</div>
      <div class="text-xs font-semibold opacity-80">כולל אותך · מתעדכן בזמן אמת</div>
      ${vols.length ? `
        <div class="mt-2 space-y-1">
          ${vols.map((v) => `
            <div class="text-sm font-extrabold">
              ⚠️ חריגה בשעות <span dir="ltr">${minToHHMM(v.from)}–${minToHHMM(v.to)}</span>: ${v.max}/${MAX_MISSING} חסרים
            </div>`).join('')}
        </div>` : `
        <div class="mt-1 text-xs font-bold">✅ הרישום שלך בתוך המכסה</div>`}
      <div class="mt-2 text-[11px] opacity-70 font-semibold">מתוך פרטיות התלמידים — לא מוצגים שמות אחרים.</div>
    </div>`;
}

async function onSubmitStudentAbsence(e) {
  e.preventDefault();
  if (!state.session || state.session.isAdmin) return;
  const { error, payload } = readStudentPayload();
  if (error) { toast(error, 'error'); return; }
  if (!isTrackingDay(payload.dateStr)) {
    toast('ימי המעקב הם ראשון–חמישי בלבד', 'error');
    return;
  }
  if (!state.editingId) {
    const overlap = state.myAbsences.some((a) =>
      a.absence_date === payload.dateStr &&
      toMin(a.start_time) < payload.endMin && toMin(a.end_time) > payload.startMin);
    if (overlap) toast('הערה: קיימת כבר היעדרות חופפת לך ביום זה', 'info');
  }
  // האם לפי הנתונים שכבר נטענו לכרטיס המכסה צפויה חריגה?
  // (בדיקה סינכרונית בלבד — לא מאבדים את ה-user gesture עם await)
  const preIntervals = state.intervalCache.get(payload.dateStr) || null;
  const willViolate = preIntervals
    ? studentViolationsFromIntervals(preIntervals, payload.startMin, payload.endMin).length > 0
    : false;
  // פתיחה סינכרונית בתוך אירוע הלחיצה, לפני await — כדי לעקוף חוסמי פופ-אפ.
  const preOpened = preopenWhatsAppWindow(willViolate);

  const isEdit = !!state.editingId;
  // created_at מגיע מהשרת בלבד. ביצירה שולחים created_by; בעריכה לא נוגעים בו.
  const row = {
    student_id: state.session.studentId,
    absence_date: payload.dateStr,
    start_time: minToHHMM(payload.startMin),
    end_time: minToHHMM(payload.endMin),
    reason: payload.reason || null,
  };
  if (!isEdit) row.created_by = 'student';
  try {
    let err;
    if (isEdit) {
      ({ error: err } = await db.from('shiur_absences').update(row).eq('id', state.editingId));
    } else {
      ({ error: err } = await db.from('shiur_absences').insert(row));
    }
    if (err) throw err;
  } catch (e2) {
    if (preOpened && !preOpened.closed) { try { preOpened.close(); } catch (_) { /* ignore */ } }
    toast('השמירה נכשלה: ' + e2.message, 'error');
    return;
  }
  const wasEditing = isEdit;
  resetStudentForm();
  state.intervalCache.delete(payload.dateStr);
  await refreshData();
  // בדיקת חריגה מול הנתונים העדכניים לאחר השמירה
  let post = [];
  try { post = await getIntervals(payload.dateStr); } catch (_) { post = []; }
  const vols = studentViolationsFromIntervals(post, payload.startMin, payload.endMin);
  if (vols.length) {
    const msg = buildOverQuotaWhatsApp(payload, vols);
    autoOpenWhatsApp(msg, preOpened);
  } else {
    // לא התגלתה חריגה בפועל (או שבוטלה בינתיים) — סוגרים חלון שפתחנו, בלי ווטסאפ.
    if (preOpened && !preOpened.closed) { try { preOpened.close(); } catch (_) { /* ignore */ } }
    hideWhatsAppRedirectNotice();
    toast(wasEditing ? 'ההיעדרות עודכנה בהצלחה' : 'ההיעדרות נשמרה בהצלחה', 'success');
  }
}

function renderMyAbsences() {
  const wrap = $('#my-absences-list');
  if (!wrap) return;
  $('#my-absences-count').textContent = `${state.myAbsences.length} היעדרויות רשומות`;
  if (!state.myAbsences.length) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-slate-50 border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 font-semibold">
        עדיין לא רשמת היעדרויות
      </div>`;
    return;
  }
  const rows = state.myAbsences.slice().sort((a, b) =>
    b.absence_date.localeCompare(a.absence_date) ||
    toMin(a.start_time) - toMin(b.start_time));
  wrap.innerHTML = rows.map((a) => {
    const intervals = state.intervalCache.get(a.absence_date) || [];
    const vols = studentViolationsFromIntervals(intervals, toMin(a.start_time), toMin(a.end_time));
    const dl = dateLabel(a.absence_date);
    const tags = vols.length ? `
      <div class="mt-1.5 flex flex-wrap gap-1 items-center">
        ${vols.map((v) => `
          <span class="chip bg-rose-100 border-rose-300 text-rose-700 font-bold">
            ⚠️ <span dir="ltr">${minToHHMM(v.from)}–${minToHHMM(v.to)}</span> · ${v.max}/${MAX_MISSING}
          </span>`).join('')}
        <button class="btn-outline text-xs !bg-emerald-50 !border-emerald-300 !text-emerald-700"
          data-act="wa-absence" data-id="${a.id}">💬 עדכן את עמוס בווטסאפ</button>
      </div>` : '';
    return `
      <div class="flex items-center gap-3 rounded-xl border ${vols.length ? 'border-rose-300 bg-rose-50/60' : 'border-slate-200 bg-slate-50'} px-3 py-2.5" data-absence-id="${a.id}">
        <div class="flex-1 min-w-0">
          <div class="font-bold text-sm">
            ${dl ? `<span class="chip bg-slate-200 border-slate-300 text-slate-600 mr-1">${dl}</span> ` : ''}${esc(fmtHeDate(a.absence_date, { weekday: 'long', day: 'numeric', month: 'long' }))}
          </div>
          <div class="text-xs text-slate-500 mt-0.5" dir="ltr">${minToHHMM(toMin(a.start_time))} – ${minToHHMM(toMin(a.end_time))}</div>
          ${a.reason ? `<div class="mt-1"><span class="chip bg-indigo-50 border-indigo-200 text-indigo-700">📌 ${esc(a.reason)}</span></div>` : ''}
          <div class="text-[11px] text-slate-400 font-semibold mt-0.5">🕒 ${a.created_at ? `נרשם ${esc(fmtRegisteredShort(a.created_at))}` : 'נרשם לפני עדכון זה'}</div>
          ${tags}
        </div>
        <div class="flex gap-1.5 shrink-0">
          <button class="btn-outline px-2.5 py-1.5 text-xs" data-act="edit-my" data-id="${a.id}">✏️ ערוך</button>
          <button class="btn-outline px-2.5 py-1.5 text-xs !text-rose-600 !border-rose-200 hover:!bg-rose-50" data-act="del-my" data-id="${a.id}">🗑️ מחק</button>
        </div>
      </div>`;
  }).join('');
}

function editMyAbsence(id) {
  const a = state.myAbsences.find((x) => x.id === id);
  if (!a) return;
  state.editingId = id;
  $('#s-date').value = a.absence_date;
  $('#s-start-time').value = a.start_time.slice(0, 5);
  $('#s-end-time').value = a.end_time.slice(0, 5);
  $('#s-reason').value = a.reason || '';
  $('#s-submit').textContent = 'שמור שינויים';
  $('#s-cancel-edit').classList.remove('hidden');
  updateStudentQuotaCard();
  $('#student-absence-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function onDeleteMyAbsence(id) {
  const a = state.myAbsences.find((x) => x.id === id);
  if (!a) return;
  openConfirm({
    title: '🗑️ מחיקת היעדרות',
    bodyHtml: `למחוק את ההיעדרות שלך ביום ${fmtHeDate(a.absence_date, { weekday: 'long', day: 'numeric', month: 'long' })}, <span dir="ltr" class="font-bold whitespace-nowrap">${minToHHMM(toMin(a.start_time))}–${minToHHMM(toMin(a.end_time))}</span>?`,
    okText: 'מחק',
    onOk: async () => {
      try {
        const { error } = await db.from('shiur_absences').delete().eq('id', id);
        if (error) throw error;
        toast('ההיעדרות נמחקה', 'success');
        await refreshData();
      } catch (e) {
        toast('המחיקה נכשלה: ' + e.message, 'error');
      }
    },
  });
}

function sendAbsenceWhatsApp(id) {
  const a = state.myAbsences.find((x) => x.id === id);
  if (!a) return;
  const intervals = state.intervalCache.get(a.absence_date) || [];
  const vols = studentViolationsFromIntervals(intervals, toMin(a.start_time), toMin(a.end_time));
  if (!vols.length) { toast('אין חריגה בשעות אלו כרגע', 'info'); return; }
  const max = Math.max(...vols.map((v) => v.max));
  const msg = buildWhatsAppText({
    name: state.session.name,
    dateStr: a.absence_date,
    startMin: toMin(a.start_time),
    endMin: toMin(a.end_time),
    reason: a.reason,
    maxCount: max,
    ranges: vols,
  });
  window.open(waLink(msg), '_blank', 'noopener');
}

function openWhatsAppModal(msg) {
  $('#wa-message-preview').textContent = msg;
  $('#wa-send-btn').href = waLink(msg);
  openModal('#modal-whatsapp');
}

/* ============================================================
   עדכון 2: כרטיס פרטי היעדרות (מנהל)
   ============================================================ */
let detailAbsenceId = null;

function allAbsencesFlat() {
  return [...state.dayAbsences.values()].flat();
}

function findAbsenceById(id) {
  return allAbsencesFlat().find((x) => x.id === id) ||
    state.futureAbsences.find((x) => x.id === id) ||
    null;
}

function openAbsenceDetails(id) {
  const a = findAbsenceById(id);
  if (!a) return;
  detailAbsenceId = id;
  const updated = a.updated_at ? fmtRegisteredAt(a.updated_at).replace('נרשם', 'עודכן') : '';
  $('#detail-body').innerHTML = `
    <div class="font-extrabold text-base">${esc(nameOf(a))}</div>
    <div class="text-slate-600 font-semibold">
      ${esc(fmtHeDate(a.absence_date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }))}
    </div>
    <div class="text-slate-700 font-bold" dir="ltr">${minToHHMM(toMin(a.start_time))} – ${minToHHMM(toMin(a.end_time))}</div>
    <div>${a.reason ? `<span class="chip bg-indigo-50 border-indigo-200 text-indigo-700">📌 ${esc(a.reason)}</span>` : '<span class="text-slate-400">ללא סיבה</span>'}</div>
    <div class="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-1.5 mt-2">
      <div class="font-semibold text-slate-700">🕒 ${a.created_at ? esc(fmtRegisteredAt(a.created_at)) : 'לא ידוע (נרשם לפני עדכון זה)'}</div>
      <div class="text-xs text-slate-500 font-semibold">נרשם על ידי: ${esc(createdByLabel(a.created_by))}</div>
      ${updated ? `<div class="text-xs text-slate-500 font-semibold">${esc(updated)}</div>` : ''}
    </div>`;
  openModal('#modal-detail');
}

function closeAbsenceDetails() {
  detailAbsenceId = null;
  closeModal('#modal-detail');
}

/* ============================================================
   ניהול תלמידים (מנהל)
   ============================================================ */
function isModalOpen(sel) {
  return !$(sel).classList.contains('hidden');
}

function renderStudentsList() {
  const counts = new Map();
  for (const a of state.dayAbsences.get(state.selectedDate) || []) {
    counts.set(a.student_id, (counts.get(a.student_id) || 0) + 1);
  }
  $('#students-count').textContent =
    `${state.students.length} תלמידים · המספר לצד כל שם = היעדרויות ביום הנבחר`;
  $('#students-list').innerHTML = state.students.map((s) => {
    const c = counts.get(s.id);
    return `
      <div class="flex items-center gap-2 py-2.5" data-row-id="${s.id}">
        <span class="flex-1 font-semibold text-sm truncate">${esc(s.name)}</span>
        ${c ? `<span class="chip bg-amber-50 border-amber-200 text-amber-700" title="היעדרויות ביום הנבחר">${c} ביום זה</span>` : ''}
        <button class="btn-outline px-2.5 py-1 text-xs" data-act="edit-student" data-id="${s.id}">✏️ ערוך</button>
        <button class="btn-outline px-2.5 py-1 text-xs !text-rose-600 !border-rose-200 hover:!bg-rose-50" data-act="del-student" data-id="${s.id}">🗑️ מחק</button>
      </div>`;
  }).join('');
}

function openManageModal() {
  renderStudentsList();
  openModal('#modal-manage');
}

async function addStudent(nameRaw) {
  const name = (nameRaw || '').trim();
  if (!name) { toast('הזן שם תלמיד', 'error'); return false; }
  if (state.students.some((s) => s.name === name)) {
    toast('תלמיד בשם זה כבר קיים', 'error');
    return false;
  }
  try {
    const { error } = await db.from('shiur_students').insert({ name });
    if (error) throw error;
    toast('התלמיד נוסף בהצלחה', 'success');
    $('#new-student-name').value = '';
    await refreshData();
    return true;
  } catch (e) {
    toast('ההוספה נכשלה: ' + e.message, 'error');
    return false;
  }
}

function startStudentEdit(id, btn) {
  const row = btn.closest('[data-row-id]');
  const st = state.studentById.get(id);
  if (!row || !st) return;
  row.innerHTML = `
    <form class="flex items-center gap-2 py-1.5 flex-1">
      <input class="input flex-1" value="${esc(st.name)}" maxlength="60" dir="auto" />
      <button type="submit" class="btn-primary px-3 py-1.5">שמור</button>
      <button type="button" class="btn-ghost px-3 py-1.5" data-cancel-edit>ביטל</button>
    </form>`;
  const form = row.querySelector('form');
  const input = row.querySelector('input');
  input.focus();
  input.select();
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const newName = input.value.trim();
    if (!newName) { toast('הזן שם', 'error'); return; }
    if (state.students.some((s) => s.id !== id && s.name === newName)) {
      toast('קיים כבר תלמיד בשם זה', 'error');
      return;
    }
    try {
      const { error } = await db.from('shiur_students').update({ name: newName }).eq('id', id);
      if (error) throw error;
      toast('השם עודכן בהצלחה', 'success');
      if (state.selectedStudentId === id) $('#student-search').value = newName;
      await refreshData();
    } catch (e) {
      toast('העדכון נכשל: ' + e.message, 'error');
    }
  });
  row.querySelector('[data-cancel-edit]').addEventListener('click', renderStudentsList);
}

function onDeleteStudent(id) {
  const st = state.studentById.get(id);
  if (!st) return;
  openConfirm({
    title: '🗑️ מחיקת תלמיד',
    bodyHtml: `למחוק את <b>${esc(st.name)}</b> מהרשימה?<br>
      <span class="text-rose-600 font-semibold">המחיקה תמחק גם את כל ההיעדרויות הרשומות של תלמיד זה.</span>`,
    okText: 'מחק תלמיד',
    onOk: async () => {
      try {
        const { error } = await db.from('shiur_students').delete().eq('id', id);
        if (error) throw error;
        toast('התלמיד נמחק', 'success');
        await refreshData();
      } catch (e) {
        toast('המחיקה נכשלה: ' + e.message, 'error');
      }
    },
  });
}

/* ============================================================
   מודאלים והתראות
   ============================================================ */
function openModal(sel) {
  $(sel).classList.remove('hidden');
  document.body.classList.add('overflow-hidden');
}
function closeModal(sel) {
  $(sel).classList.add('hidden');
  document.body.classList.remove('overflow-hidden');
}

let confirmAction = null;
function openConfirm({ title, bodyHtml, okText, onOk }) {
  $('#confirm-title').textContent = title;
  $('#confirm-body').innerHTML = bodyHtml;
  $('#confirm-ok').textContent = okText || 'אישור';
  confirmAction = onOk;
  openModal('#modal-confirm');
}

function toast(msg, type = 'info') {
  const colors = { success: 'bg-emerald-600', error: 'bg-rose-600', info: 'bg-slate-800' };
  const div = document.createElement('div');
  div.className = `toast-in ${colors[type] || colors.info} text-white rounded-xl px-4 py-3 text-sm font-bold shadow-lg text-center`;
  div.textContent = msg;
  $('#toasts').appendChild(div);
  setTimeout(() => {
    div.style.transition = 'opacity .3s';
    div.style.opacity = '0';
    setTimeout(() => div.remove(), 320);
  }, 3500);
}

/* ============================================================
   קישור אירועים
   ============================================================ */
function bindEvents() {
  /* --- התחברות --- */
  $('#login-search').addEventListener('input', renderLoginList);
  $('#login-list').addEventListener('click', (e) => {
    const opt = e.target.closest('.login-option');
    if (opt) onLoginPick(opt.dataset.name, opt.dataset.id);
  });
  $('#admin-login-form').addEventListener('submit', onAdminLoginSubmit);
  $('#admin-login-cancel').addEventListener('click', onAdminLoginCancel);
  $('#btn-logout').addEventListener('click', logout);

  /* --- ממשק תלמיד --- */
  $('#student-switch').addEventListener('click', logout);
  $('#student-absence-form').addEventListener('submit', onSubmitStudentAbsence);
  $('#s-all-day').addEventListener('click', () => {
    $('#s-start-time').value = minToHHMM(DAY_START_MIN);
    $('#s-end-time').value = minToHHMM(DAY_END_MIN);
    updateStudentQuotaCard();
  });
  $('#s-cancel-edit').addEventListener('click', resetStudentForm);
  for (const id of ['#s-date', '#s-start-time', '#s-end-time']) {
    $(id).addEventListener('change', updateStudentQuotaCard);
  }
  $('#my-absences-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'edit-my') editMyAbsence(btn.dataset.id);
    if (btn.dataset.act === 'del-my') onDeleteMyAbsence(btn.dataset.id);
    if (btn.dataset.act === 'wa-absence') sendAbsenceWhatsApp(btn.dataset.id);
  });

  /* --- טופס מנהל --- */
  $('#absence-form').addEventListener('submit', onSubmitAbsence);
  $('#btn-all-day').addEventListener('click', () => {
    $('#start-time').value = minToHHMM(DAY_START_MIN);
    $('#end-time').value = minToHHMM(DAY_END_MIN);
    renderAdminFormPreview();
  });
  $('#cancel-edit').addEventListener('click', resetForm);
  $('#absence-date').addEventListener('change', async (e) => {
    const d = e.target.value;
    if (d && !state.dayAbsences.has(d)) {
      try { await fetchAbsences(d); } catch (_) { state.loadError = true; }
    }
    renderAdminFormPreview();
  });
  for (const id of ['#start-time', '#end-time']) {
    $(id).addEventListener('change', renderAdminFormPreview);
  }

  /* --- חיפוש תלמיד (מנהל) --- */
  const search = $('#student-search');
  search.addEventListener('focus', renderStudentDropdown);
  search.addEventListener('input', renderStudentDropdown);
  search.addEventListener('blur', () => {
    setTimeout(() => $('#student-dropdown').classList.add('hidden'), 180);
  });
  $('#student-dropdown').addEventListener('pointerdown', (e) => {
    const addNew = e.target.closest('#dd-add-new');
    const opt = e.target.closest('.student-option');
    if (!addNew && !opt) return; // אזור לא לחיץ — אפשר גלילה רגילה (מובייל)
    e.preventDefault();
    if (addNew) {
      $('#student-dropdown').classList.add('hidden');
      state.selectedStudentId = null;
      $('#new-student-name').value = search.value.trim();
      openManageModal();
      $('#new-student-name').focus();
      return;
    }
    state.selectedStudentId = opt.dataset.id;
    search.value = opt.dataset.name;
    $('#student-dropdown').classList.add('hidden');
    renderStudentSearchState();
    renderAdminFormPreview();
  });

  /* --- ניווט תאריכים (מנהל) --- */
  $('#btn-yesterday').addEventListener('click', () => selectDate(addDaysStr(state.selectedDate, -1)));
  $('#btn-tomorrow').addEventListener('click', () => selectDate(addDaysStr(state.selectedDate, 1)));
  $('#btn-today').addEventListener('click', () => selectDate(todayStr()));
  $('#timeline-date').addEventListener('change', (e) => selectDate(e.target.value));

  /* --- רשימת היעדרויות (מנהל) ---
     לחיצה על כפתורי ערוך/מחק לא תפתח את כרטיס הפרטים (stopPropagation),
     ולחיצה בכל מקום אחר בשורה תפתח אותו. */
  $('#day-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (btn) {
      e.stopPropagation();
      if (btn.dataset.act === 'edit-absence') startEdit(btn.dataset.id);
      if (btn.dataset.act === 'del-absence') onDeleteAbsence(btn.dataset.id);
      return;
    }
    const row = e.target.closest('[data-absence-id]');
    if (row) openAbsenceDetails(row.dataset.absenceId);
  });
  $('#day-list').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button[data-act]')) return;
    const row = e.target.closest('[data-absence-id]');
    if (row) { e.preventDefault(); openAbsenceDetails(row.dataset.absenceId); }
  });

  /* --- ציר זמן: לחיצה על שם פותחת פרטים --- */
  $('#timeline-slots').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-detail-id]');
    if (chip) openAbsenceDetails(chip.dataset.detailId);
  });

  /* --- מוקד חריגות: שם → פרטים, כפתור → קפיצה לציר הזמן --- */
  $('#violations-hub').addEventListener('click', async (e) => {
    const detail = e.target.closest('[data-detail-id]');
    if (detail) {
      openAbsenceDetails(detail.dataset.detailId);
      return;
    }
    const btn = e.target.closest('button[data-jump-date]');
    if (!btn) return;
    await selectDate(btn.dataset.jumpDate);
    $('#timeline-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  /* --- מודאל פרטי היעדרות --- */
  $('#detail-close').addEventListener('click', closeAbsenceDetails);
  $('#modal-detail').addEventListener('pointerdown', (e) => {
    if (e.target === e.currentTarget) closeAbsenceDetails();
  });
  $('#detail-edit').addEventListener('click', () => {
    const id = detailAbsenceId;
    closeAbsenceDetails();
    if (id) startEdit(id);
  });
  $('#detail-delete').addEventListener('click', () => {
    const id = detailAbsenceId;
    closeAbsenceDetails();
    if (id) onDeleteAbsence(id);
  });

  /* --- מודאל ניהול תלמידים --- */
  $('#btn-manage').addEventListener('click', openManageModal);
  $('#manage-close').addEventListener('click', () => closeModal('#modal-manage'));
  $('#add-student-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = await addStudent($('#new-student-name').value);
    if (ok) $('#new-student-name').focus();
  });
  $('#students-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'edit-student') startStudentEdit(btn.dataset.id, btn);
    if (btn.dataset.act === 'del-student') onDeleteStudent(btn.dataset.id);
  });
  $('#modal-manage').addEventListener('pointerdown', (e) => {
    if (e.target === e.currentTarget) closeModal('#modal-manage');
  });

  /* --- מודאל אישור --- */
  $('#confirm-ok').addEventListener('click', async () => {
    const fn = confirmAction;
    confirmAction = null;
    closeModal('#modal-confirm');
    if (fn) await fn();
  });
  $('#confirm-cancel').addEventListener('click', () => {
    confirmAction = null;
    closeModal('#modal-confirm');
  });
  $('#modal-confirm').addEventListener('pointerdown', (e) => {
    if (e.target === e.currentTarget) {
      confirmAction = null;
      closeModal('#modal-confirm');
    }
  });

  /* --- מודאל ווטסאפ --- */
  $('#wa-close').addEventListener('click', () => closeModal('#modal-whatsapp'));
  $('#modal-whatsapp').addEventListener('pointerdown', (e) => {
    if (e.target === e.currentTarget) closeModal('#modal-whatsapp');
  });

  /* --- Esc סוגר מודאלים --- */
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      confirmAction = null;
      closeModal('#modal-manage');
      closeModal('#modal-confirm');
      closeModal('#modal-whatsapp');
      closeAbsenceDetails();
    }
  });
}

/* ============================================================
   אתחול
   ============================================================ */
/* כל שלב באתחול נעטף בנפרד: כשל בשלב אחד (למשל שגיאת JS/DOM/רשת)
   לעולם לא ישאיר את המסך ריק — תמיד נשאר מסך גלוי אחד. */
function safeStep(label, fn) {
  try { fn(); } catch (e) { console.error('init step failed [' + label + ']:', e); }
}

async function init() {
  // ראשית מכול: להבטיח מסך גלוי (מסך הזיהוי) — גם אם כל דבר אחר נכשל
  safeStep('applySession', applySession);
  safeStep('buildTimeOptions', buildTimeOptions);
  safeStep('resetForm', resetForm);
  safeStep('resetStudentForm', resetStudentForm);
  safeStep('timeline-date', () => { $('#timeline-date').value = state.selectedDate; });
  safeStep('bindEvents', bindEvents);
  safeStep('renderClock', renderClock);
  setInterval(() => safeStep('renderClock', renderClock), 1000);
  try {
    await refreshData();   // טעינת רשימת התלמידים למסך הזיהוי
  } catch (e) {
    console.error('refreshData during init failed:', e);
  }
  safeStep('restoreSession', restoreSession); // סשן שמור? מעבר למסך המתאים
  safeStep('initRealtime', initRealtime);
  ensureVisibleScreen();
}

document.addEventListener('DOMContentLoaded', init);
window.addEventListener('error', ensureVisibleScreen);
window.addEventListener('unhandledrejection', ensureVisibleScreen);
