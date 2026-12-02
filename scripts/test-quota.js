// בדיקות אימות ללוגיקה הטהורה של Shiur Tracker (עותקים מתוך app.js)
'use strict';
const MAX_MISSING = 5;
const ADMIN_WHATSAPP_NUMBER = '972502102284';

function toMin(t) { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; }
function minToHHMM(min) { return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; }
const nameOf = (a) => a.name || 'תלמיד';
function fmtHeDate(dateStr, opts) {
  return new Intl.DateTimeFormat('he-IL', opts || {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(...dateStr.split('-').map((v, i) => i === 1 ? v - 1 : +v)));
}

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
    const overlapping = dayAbs.filter((x) => toMin(x.start_time) < b && toMin(x.end_time) > a);
    const ids = new Set(overlapping.map((x) => x.student_id));
    ids.add(studentId);
    maxTotal = Math.max(maxTotal, ids.size);
    if (ids.size > MAX_MISSING) {
      const others = overlapping.filter((x) => x.student_id !== studentId);
      const last = violations[violations.length - 1];
      if (last && last.to === a) {
        last.to = b;
        last.maxCount = Math.max(last.maxCount, ids.size);
        for (const o of others) if (!last.others.some((v) => v.id === o.id)) last.others.push(o);
      } else {
        violations.push({ from: a, to: b, maxCount: ids.size, others });
      }
    }
  }
  for (const v of violations) v.others.sort((x, y) => nameOf(x).localeCompare(nameOf(y), 'he'));
  return { maxTotal, violations };
}

function computeQuotaIssues({ studentId, startMin, endMin, existing, excludeId }) {
  const dayAbs = existing.filter((a) => a.id !== excludeId);
  const sameStudent = dayAbs.filter(
    (a) => a.student_id === studentId && toMin(a.start_time) < endMin && toMin(a.end_time) > startMin
  );
  const { maxTotal, violations } = projectRange({ studentId, startMin, endMin, existing, excludeId });
  return { violations, sameStudent, maxTotal };
}

function scanDayViolations(dayAbs) {
  const points = new Set();
  for (const a of dayAbs) { points.add(toMin(a.start_time)); points.add(toMin(a.end_time)); }
  const pts = [...points].sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const overlapping = dayAbs.filter((x) => toMin(x.start_time) < b && toMin(x.end_time) > a);
    const ids = new Set(overlapping.map((x) => x.student_id));
    if (ids.size > MAX_MISSING) {
      const last = out[out.length - 1];
      if (last && last.to === a) {
        last.to = b;
        last.maxCount = Math.max(last.maxCount, ids.size);
        for (const o of overlapping) if (!last.members.some((m) => m.id === o.id)) last.members.push(o);
      } else {
        out.push({ from: a, to: b, maxCount: ids.size, members: [...overlapping] });
      }
    }
  }
  for (const v of out) v.members.sort((x, y) => nameOf(x).localeCompare(nameOf(y), 'he'));
  return out;
}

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
    if (last && last.to === s.from) { last.to = s.to; last.max = Math.max(last.max, s.total); }
    else out.push({ from: s.from, to: s.to, max: s.total });
  }
  return out;
}

function buildWhatsAppText({ name, dateStr, startMin, endMin, reason, maxCount, ranges }) {
  const dateTxt = fmtHeDate(dateStr);
  const rangesTxt = ranges.map((r) => `${minToHHMM(r.from)}–${minToHHMM(r.to)}`).join(', ');
  return `היי עמוס, כאן ${name}. רשמתי היעדרות בתאריך ${dateTxt} בין השעות ${minToHHMM(startMin)}–${minToHHMM(endMin)} (סיבה: ${reason || 'לא צוינה'}). שים לב שנוצרה חריגה במכסה (${maxCount}/${MAX_MISSING}) בשעות: ${rangesTxt}.`;
}
function waLink(text) {
  return `https://wa.me/${ADMIN_WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
}

let failures = 0;
function check(label, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + label + (extra ? ' → ' + extra : ''));
  if (!cond) failures++;
}

let n = 0;
function abs(id, name, start, end) {
  return { id: id || ('a' + ++n), student_id: id || ('s' + n), name, start_time: start, end_time: end };
}

/* ---------- בדיקות מקוריות (מנהל) ---------- */

// 1) חריגה בסיסית
{
  const existing = ['א','ב','ג','ד','ה'].map((x) => abs(null, x, '10:00', '11:00'));
  const r = computeQuotaIssues({ studentId: 'new', startMin: toMin('10:30'), endMin: toMin('11:30'), existing });
  check('case1 violation detected', r.violations.length === 1, JSON.stringify(r.violations.map(v => `${minToHHMM(v.from)}–${minToHHMM(v.to)} max=${v.maxCount}`)));
  check('case1 range 10:30-11:00', r.violations[0] && r.violations[0].from === 630 && r.violations[0].to === 660);
  check('case1 maxCount=6', r.violations[0] && r.violations[0].maxCount === 6);
  check('case1 others=5', r.violations[0] && r.violations[0].others.length === 5);
  check('case1 maxTotal=6', r.maxTotal === 6);
}

// 2) גבול מקביל — אין חפיפה בגבול
{
  const existing = ['א','ב','ג','ד','ה'].map((x) => abs(null, x, '08:30', '12:00'));
  const r = computeQuotaIssues({ studentId: 'new', startMin: toMin('12:00'), endMin: toMin('13:00'), existing });
  check('case2 no violation at boundary', r.violations.length === 0, JSON.stringify(r.violations));
}

// 3) בתוך המכסה
{
  const existing = ['א','ב','ג','ד'].map((x) => abs(null, x, '09:00', '10:00'));
  const r = computeQuotaIssues({ studentId: 'new', startMin: toMin('09:30'), endMin: toMin('10:30'), existing });
  check('case3 within quota', r.violations.length === 0);
  check('case3 maxTotal=5', r.maxTotal === 5);
}

// 4) מיזוג חריגות צמודות
{
  const existing = [
    ...['א1','ב1','ג1','ד1','ה1'].map((x) => abs(null, x, '09:00', '10:30')),
    ...['א2','ב2','ג2','ד2','ה2'].map((x) => abs(null, x, '10:00', '11:30')),
  ];
  const r = computeQuotaIssues({ studentId: 'new', startMin: toMin('10:00'), endMin: toMin('11:00'), existing });
  check('case4 merged into one violation', r.violations.length === 1, JSON.stringify(r.violations.map(v => `${minToHHMM(v.from)}–${minToHHMM(v.to)} max=${v.maxCount} others=${v.others.length}`)));
  check('case4 range 10:00-11:00', r.violations[0] && r.violations[0].from === 600 && r.violations[0].to === 660);
  check('case4 maxCount=11', r.violations[0] && r.violations[0].maxCount === 11);
}

// 5) תלמיד כפול (אנשים ייחודיים)
{
  const existing = [
    abs('A', 'א', '10:00', '11:00'),
    { ...abs(null, 'א', '10:30', '11:30'), student_id: 'A' },
    ...['ב','ג','ד'].map((x) => abs(null, x, '10:00', '11:00')),
  ];
  const r = computeQuotaIssues({ studentId: 'new', startMin: toMin('10:45'), endMin: toMin('11:15'), existing });
  check('case5 no violation (distinct=5)', r.violations.length === 0, JSON.stringify(r.violations));
  const r2 = computeQuotaIssues({ studentId: 'A', startMin: toMin('10:45'), endMin: toMin('11:15'), existing });
  check('case5 sameStudent detected for A', r2.sameStudent.length === 2, 'sameStudent=' + r2.sameStudent.length);
}

// 6) עריכה (excludeId)
{
  const existing = [
    { ...abs('SELF', 'א', '10:00', '11:00'), student_id: 'new' },
    ...['ב','ג','ד','ה','ו'].map((x) => abs(null, x, '10:00', '11:00')),
  ];
  const rYes = computeQuotaIssues({ studentId: 'new', startMin: toMin('10:00'), endMin: toMin('11:00'), existing, excludeId: 'SELF' });
  check('case6 violation detected (6 people)', rYes.violations.length === 1);
  check('case6 edited row excluded from "others"',
    rYes.violations[0].others.length === 5 && !rYes.violations[0].others.some((o) => o.id === 'SELF'),
    'others=' + rYes.violations[0].others.length);
  const rNo = computeQuotaIssues({ studentId: 'new', startMin: toMin('10:00'), endMin: toMin('11:00'), existing });
  check('case6 without exclude → SELF row still counted as other-student record',
    rNo.violations.length === 1, 'violations=' + rNo.violations.length);

  // 6b) עריכה שמחליפה תלמיד
  {
    const ex2 = [
      { ...abs('OLD', 'איש', '10:00', '11:00'), student_id: 'X' },
      ...['ב','ג','ד','ה'].map((x) => abs(null, x, '10:00', '11:00')),
    ];
    const withEx = computeQuotaIssues({ studentId: 'Y', startMin: toMin('10:00'), endMin: toMin('11:00'), existing: ex2, excludeId: 'OLD' });
    check('case6b with exclude → 5 distinct, no violation', withEx.violations.length === 0, JSON.stringify(withEx.violations.map(v=>v.maxCount)));
    const noEx = computeQuotaIssues({ studentId: 'Y', startMin: toMin('10:00'), endMin: toMin('11:00'), existing: ex2 });
    check('case6b without exclude → 6 distinct, violation', noEx.violations.length === 1 && noEx.violations[0].maxCount === 6);
  }
}

// 7) פורמט שעות
check('fmt 08:30', minToHHMM(510) === '08:30');
check('fmt 18:00', minToHHMM(1080) === '18:00');
check('parse 17:45', toMin('17:45') === 1065);

/* ---------- בדיקות חדשות v2 ---------- */

// 8) סריקת יום שלם (מוקד חריגות למנהל)
{
  const day = [
    ...['א','ב','ג','ד','ה'].map((x) => abs(null, x, '10:00', '11:00')),
    abs(null, 'ו', '10:30', '12:00'),
  ];
  const v = scanDayViolations(day);
  check('case8 one violation 10:30-11:00', v.length === 1 && v[0].from === 630 && v[0].to === 660 && v[0].maxCount === 6,
    JSON.stringify(v.map(x => `${minToHHMM(x.from)}–${minToHHMM(x.to)} max=${x.maxCount}`)));
  check('case8 members = 6 distinct', v[0].members.length === 6);
}
{
  // שני ימים לא קשורים — אין חריגות
  const day = ['א','ב','ג','ד','ה'].map((x) => abs(null, x, '09:00', '10:00'));
  check('case8b exactly 5 → no violation', scanDayViolations(day).length === 0);
}
{
  // חריגה עם פער באמצע → שתי חריגות נפרדות
  const day = [
    ...['א','ב','ג','ד','ה','ו'].map((x) => abs(null, x, '09:00', '09:30')),
    ...['ז','ח','ט','י','כ','ל'].map((x) => abs(null, x, '13:00', '13:30')),
  ];
  const v = scanDayViolations(day);
  check('case8c two separate violations', v.length === 2 && v[0].from === 540 && v[0].to === 570 && v[0].maxCount === 6 && v[1].from === 780 && v[1].to === 810,
    JSON.stringify(v.map(x => `${minToHHMM(x.from)}–${minToHHMM(x.to)}`)));
}

// 9) תלמיד: היטל חריגות מתוך מרווחי RPC (ללא שמות)
{
  const intervals = [
    { iv_start: '09:00:00', iv_end: '10:00:00', others: 4 },
    { iv_start: '10:00:00', iv_end: '11:00:00', others: 5 },
    { iv_start: '11:00:00', iv_end: '11:30:00', others: 2 },
  ];
  const v = studentViolationsFromIntervals(intervals, toMin('10:00'), toMin('11:00'));
  check('case9 single 10-11 6/5', v.length === 1 && v[0].from === 600 && v[0].to === 660 && v[0].max === 6,
    JSON.stringify(v));
  const v2 = studentViolationsFromIntervals(intervals, toMin('09:30'), toMin('11:30'));
  check('case9b partial range → only 10:00-11:00', v2.length === 1 && v2[0].from === 600 && v2[0].to === 660, JSON.stringify(v2));
  const v3 = studentViolationsFromIntervals(intervals, toMin('09:00'), toMin('10:00'));
  check('case9c 4 others + me = 5 → no violation', v3.length === 0);
}
{
  // מרווחים צמודים עם חריגה רציפה מתמזגים
  const intervals = [
    { iv_start: '10:00:00', iv_end: '10:30:00', others: 5 },
    { iv_start: '10:30:00', iv_end: '11:30:00', others: 6 },
  ];
  const v = studentViolationsFromIntervals(intervals, toMin('10:00'), toMin('11:30'));
  check('case9d merged 10:00-11:30 max 7', v.length === 1 && v[0].from === 600 && v[0].to === 690 && v[0].max === 7, JSON.stringify(v));
}

// 10) הודעת ווטסאפ
{
  const msg = buildWhatsAppText({
    name: 'נתנאל', dateStr: '2026-12-03', startMin: 600, endMin: 690,
    reason: 'רופא', maxCount: 6, ranges: [{ from: 600, to: 660 }, { from: 660, to: 690 }],
  });
  check('case10 contains name', msg.includes('נתנאל'), msg);
  check('case10 contains (6/5)', msg.includes('(6/5)'));
  check('case10 contains exact ranges', msg.includes('10:00–11:00, 11:00–11:30'));
  check('case10 contains reason', msg.includes('רופא'));
  check('case10 starts with greeting', msg.startsWith('היי עמוס, כאן נתנאל'));
}
{
  const msg = buildWhatsAppText({ name: 'אביעד', dateStr: '2026-12-03', startMin: 510, endMin: 1080, reason: '', maxCount: 7, ranges: [{ from: 510, to: 1080 }] });
  check('case10b empty reason → לא צוינה', msg.includes('(סיבה: לא צוינה)'));
  check('case10b 7/5', msg.includes('(7/5)'));
}
{
  const link = waLink('שלום עמוס');
  check('case11 wa.me link format', link.startsWith('https://wa.me/972502102284?text='));
  check('case11 encoded', decodeURIComponent(link.split('text=')[1]) === 'שלום עמוס');
}

/* ---------- בדיקות עדכון 2: מיון ומועד רישום ---------- */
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
    const present = dayAbs.filter((x) => toMin(x.start_time) < b && toMin(x.end_time) > a);
    for (const m of markOverQuota(sortAbsencesByCreatedAt(present))) {
      if (m.over) overIds.add(m.absence.id);
    }
  }
  return sortAbsencesByCreatedAt(violation.members).map((a) => ({ absence: a, over: overIds.has(a.id) }));
}

// 12) מיון לפי created_at: NULL ראשון, אח"כ כרונולוגי, יציב לשוויון
{
  const rows = [
    { id: 'late', created_at: '2026-12-03T12:00:00Z' },
    { id: 'old-null', created_at: null },
    { id: 'early', created_at: '2026-12-03T08:00:00Z' },
    { id: 'old-undef' },
  ];
  const sorted = sortAbsencesByCreatedAt(rows).map((r) => r.id);
  check('case12 null/undefined first (legacy rows)', sorted[0] === 'old-null' && sorted[1] === 'old-undef', sorted.join(','));
  check('case12 then chronological', sorted[2] === 'early' && sorted[3] === 'late', sorted.join(','));
}

// 13) מי חוצה את המכסה: מקומות 6 ו-7 בלבד
{
  const rows = ['a','b','c','d','e','f','g'].map((id, i) => ({
    id, student_id: id, created_at: `2026-12-03T${String(8 + i).padStart(2, '0')}:00:00Z`,
  }));
  const marked = markOverQuota(sortAbsencesByCreatedAt(rows));
  const over = marked.filter((m) => m.over).map((m) => m.absence.id);
  check('case13 places 6+7 marked', over.join(',') === 'f,g', over.join(','));
  check('case13 place 5 not marked', marked[4].place === 5 && marked[4].over === false);
  check('case13 order is registration order', marked.map((m) => m.absence.id).join('') === 'abcdefg');
}

// 14) כפילויות של אותו תלמיד לא מקדמות מקום בתור
{
  const rows = [
    { id: 'a1', student_id: 'A', created_at: '2026-12-03T08:00:00Z' },
    { id: 'a2', student_id: 'A', created_at: '2026-12-03T09:00:00Z' },
    { id: 'b', student_id: 'B', created_at: '2026-12-03T10:00:00Z' },
  ];
  const marked = markOverQuota(sortAbsencesByCreatedAt(rows));
  check('case14 duplicate student counted once', marked[1].place === null && marked[2].place === 2);
}

// 15) ניתוח חריגה מרובת-טווחים: מי שחוצה מכסה בטווח אחד מסומן גם בתצוגה המאוחדת
{
  const mk = (id, sid, start, end, createdAt) => ({
    id, student_id: sid, start_time: start, end_time: end, created_at: createdAt, name: sid,
  });
  const dayAbs = [
    mk('a', 'A', '09:00', '10:00', '2026-12-03T07:00:00Z'),
    mk('b', 'B', '09:00', '10:00', '2026-12-03T07:01:00Z'),
    mk('c', 'C', '09:00', '10:00', '2026-12-03T07:02:00Z'),
    mk('d', 'D', '09:00', '10:00', '2026-12-03T07:03:00Z'),
    mk('e', 'E', '09:00', '10:00', '2026-12-03T07:04:00Z'),
    mk('f', 'F', '09:30', '11:00', '2026-12-03T07:05:00Z'),
    mk('g', 'G', '10:00', '11:00', '2026-12-03T07:06:00Z'),
  ];
  const vols = scanDayViolations(dayAbs);
  check('case15 one merged violation', vols.length === 1, JSON.stringify(vols.map(v => `${v.from}-${v.to}`)));
  const members = analyzeViolationMembers(vols[0], dayAbs);
  const overIds = members.filter((m) => m.over).map((m) => m.absence.id).join(',');
  // בטווח 09:30-10:00 יש A-F (6) → F חוצה; בטווח 10:00-11:00 יש F,G (2) → איש לא חוצה.
  check('case15 only F marked as over-quota', overIds === 'f', overIds);
  check('case15 sorted by registration order', members.map((m) => m.absence.id).join(',') === 'a,b,c,d,e,f');
}

// 16) פורמט מועד רישום בעברית/Asia-Jerusalem
{
  // 2026-03-12T11:37:00Z = 13:37 בישראל (UTC+2 בחורף)
  const txt = fmtRegisteredAt('2026-03-12T11:37:00Z');
  check('case16 full Hebrew registration format', /נרשם ביום .*12\/03\/2026 בשעה 13:37/.test(txt), txt);
  check('case16 short format', fmtRegisteredShort('2026-03-12T11:37:00Z') === '12/03 13:37', fmtRegisteredShort('2026-03-12T11:37:00Z'));
  check('case16 invalid date → empty', fmtRegisteredAt('not-a-date') === '');
  check('case16 created_by labels', createdByLabel('student') === 'התלמיד עצמו' && createdByLabel('admin') === 'המנהל' && createdByLabel(null) === 'לא ידוע');
}

console.log(failures === 0 ? '\n🎉 ALL TESTS PASSED' : `\n💥 ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
