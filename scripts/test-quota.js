// בדיקת אימות ללוגיקת הוולידציה של מכסת החסרים (עותק של computeQuotaIssues מתוך app.js)
'use strict';
const MAX_MISSING = 5;

function toMin(t) { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; }
function minToHHMM(min) { return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; }
const nameOf = (a) => a.name || 'תלמיד';

function computeQuotaIssues({ studentId, startMin, endMin, existing, excludeId }) {
  const dayAbs = existing.filter((a) => a.id !== excludeId);
  const sameStudent = dayAbs.filter(
    (a) => a.student_id === studentId && toMin(a.start_time) < endMin && toMin(a.end_time) > startMin
  );
  const points = new Set([startMin, endMin]);
  for (const a of dayAbs) {
    const s = Math.max(startMin, toMin(a.start_time));
    const e = Math.min(endMin, toMin(a.end_time));
    if (s < e) { points.add(s); points.add(e); }
  }
  const pts = [...points].sort((x, y) => x - y);
  const violations = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const overlapping = dayAbs.filter((x) => toMin(x.start_time) < b && toMin(x.end_time) > a);
    const ids = new Set(overlapping.map((x) => x.student_id));
    ids.add(studentId);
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
  return { violations, sameStudent };
}

let failures = 0;
function check(label, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + label + (extra ? ' → ' + extra : ''));
  if (!cond) failures++;
}

// בונה היעדרות
let n = 0;
function abs(id, name, start, end) {
  return { id: id || ('a' + ++n), student_id: id || ('s' + n), name, start_time: start, end_time: end };
}

// 1) חריגה בסיסית: 5 חסרים 10:00-11:00, חדש 10:30-11:30 → חריגה 10:30-11:00
{
  const existing = ['א','ב','ג','ד','ה'].map((x) => abs(null, x, '10:00', '11:00'));
  const r = computeQuotaIssues({ studentId: 'new', startMin: toMin('10:30'), endMin: toMin('11:30'), existing });
  check('case1 violation detected', r.violations.length === 1, JSON.stringify(r.violations.map(v => `${minToHHMM(v.from)}–${minToHHMM(v.to)} max=${v.maxCount}`)));
  check('case1 range 10:30-11:00', r.violations[0] && r.violations[0].from === 630 && r.violations[0].to === 660);
  check('case1 maxCount=6', r.violations[0] && r.violations[0].maxCount === 6);
  check('case1 others=5', r.violations[0] && r.violations[0].others.length === 5);
}

// 2) גבול מקביל: 5 חסרים 08:30-12:00, חדש 12:00-13:00 → אין חריגה (חפיפה לא כוללת גבול)
{
  const existing = ['א','ב','ג','ד','ה'].map((x) => abs(null, x, '08:30', '12:00'));
  const r = computeQuotaIssues({ studentId: 'new', startMin: toMin('12:00'), endMin: toMin('13:00'), existing });
  check('case2 no violation at boundary', r.violations.length === 0, JSON.stringify(r.violations));
}

// 3) בתוך המכסה: 4 חסרים + חדש → אין חריגה
{
  const existing = ['א','ב','ג','ד'].map((x) => abs(null, x, '09:00', '10:00'));
  const r = computeQuotaIssues({ studentId: 'new', startMin: toMin('09:30'), endMin: toMin('10:30'), existing });
  check('case3 within quota', r.violations.length === 0);
}

// 4) מיזוג חריגות צמודות: 5 חסרים 09:00-10:30 + 5 אחרים 10:00-11:30 (חפיפה 10:00-10:30=10) → הוספה 10:00-11:00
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

// 5) תלמיד כפול: אותו תלמיד רשום פעמיים — לא נספר פעמיים במכסה, אבל מדווח sameStudent
{
  const existing = [
    abs('A', 'א', '10:00', '11:00'),
    { ...abs(null, 'א', '10:30', '11:30'), student_id: 'A' },
    ...['ב','ג','ד'].map((x) => abs(null, x, '10:00', '11:00')),
  ]; // 4 אנשים ייחודיים חופפים (A פעמיים) → +חדש = 5 → בתוך המכסה
  const r = computeQuotaIssues({ studentId: 'new', startMin: toMin('10:45'), endMin: toMin('11:15'), existing });
  check('case5 no violation (distinct=5)', r.violations.length === 0, JSON.stringify(r.violations));
  const r2 = computeQuotaIssues({ studentId: 'A', startMin: toMin('10:45'), endMin: toMin('11:15'), existing });
  check('case5 sameStudent detected for A', r2.sameStudent.length === 2, 'sameStudent=' + r2.sameStudent.length);
}

// 6) עריכה (excludeId): הרשומה הנערכת לא נספרת נגד עצמה ולא מופיעה ב"כבר רשומים"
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

  // 6b) עריכה שמחליפה תלמיד: השורה הישנה של תלמיד X לא נספרת כשמחליפים ל-Y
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

console.log(failures === 0 ? '\n🎉 ALL TESTS PASSED' : `\n💥 ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
