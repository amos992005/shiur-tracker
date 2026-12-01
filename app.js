/* ============================================================
   Shiur Tracker — מעקב נוכחות שיעור הישיבה
   Frontend logic: Supabase sync (realtime + polling), dashboard,
   add/edit/delete absences with smart quota validation (max 5),
   daily timeline (08:30–18:00, 30-min slots), students management.
   ============================================================ */
'use strict';

/* ---------- מסד נתונים ---------- */
const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

/* ---------- קבועים ---------- */
const MAX_MISSING = 5;                 // חוק ברזל: עד 5 חסרים בכל רגע
const DAY_START_MIN = 8 * 60 + 30;     // 08:30
const DAY_END_MIN = 18 * 60;           // 18:00
const SLOT_MIN = 30;                   // משבצת חצי שעה
const TRACKING_DAYS = [0, 1, 2, 3, 4]; // ראשון–חמישי (getDay)

/* ---------- מצב אפליקציה ---------- */
const state = {
  students: [],
  studentById: new Map(),
  selectedDate: todayStr(),
  dayAbsences: new Map(),   // dateStr -> absence[]
  editingId: null,
  selectedStudentId: null,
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
const STATUS_BADGE = {
  ok: 'bg-emerald-500', full: 'bg-amber-500', over: 'bg-rose-500',
};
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

async function refreshData() {
  try {
    await fetchStudents();
    const today = todayStr();
    const dates = new Set([today, state.selectedDate]);
    await Promise.all([...dates].map(fetchAbsences));
    state.loadError = false;
  } catch (e) {
    console.error(e);
    state.loadError = true;
  }
  renderAll();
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
   עיבוד לוגיקה טהורה: בדיקת חריגות מכסה
   ============================================================ */
/**
 * בודק האם הוספת/עריכת היעדרות תיצור חריגה (מעל 5 חסרים ברגע כלשהו).
 * מחזיר פירוט מדויק של הפרקי זמן הבעייתיים ומי כבר רשום בהם.
 */
function computeQuotaIssues({ studentId, startMin, endMin, existing, excludeId }) {
  const dayAbs = existing.filter((a) => a.id !== excludeId);

  // חפיפות של אותו תלמיד (רשומה כפולה)
  const sameStudent = dayAbs.filter(
    (a) => a.student_id === studentId &&
      toMin(a.start_time) < endMin && toMin(a.end_time) > startMin
  );

  // סריקה לפי נקודות גבול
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
    const overlapping = dayAbs.filter(
      (x) => toMin(x.start_time) < b && toMin(x.end_time) > a
    );
    const ids = new Set(overlapping.map((x) => x.student_id));
    ids.add(studentId);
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
    v.others.sort((x, y) =>
      nameOf(x).localeCompare(nameOf(y), 'he'));
  }
  return { violations, sameStudent };
}

/* ============================================================
   רינדור
   ============================================================ */
function renderAll() {
  renderConnStatus();
  renderDashboard();
  renderTimeline();
  renderDayList();
  renderStudentSearchState();
  if (isModalOpen('#modal-manage')) renderStudentsList();
}

function renderConnStatus() {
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

/* שעון + לוח בקרה */
let lastMinute = -1;
function renderClock() {
  const now = new Date();
  $('#now-time').textContent = new Intl.DateTimeFormat('he-IL', {
    hour: '2-digit', minute: '2-digit',
  }).format(now);
  $('#now-date').textContent = fmtHeDate(dateToStr(now));
  if (now.getMinutes() !== lastMinute) {
    lastMinute = now.getMinutes();
    renderDashboard();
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
            return `<span class="chip bg-white border-slate-200 text-slate-700" title="${esc(tip)}">${esc(nameOf(a))}</span>`;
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

  if (abs.length === 0) {
    wrap.innerHTML = `
      <div class="rounded-xl bg-slate-50 border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 font-semibold">
        🎉 אין היעדרויות רשומות ליום זה
      </div>`;
    return;
  }
  wrap.innerHTML = abs.map((a) => {
    const reason = a.reason
      ? `<div class="mt-1"><span class="chip bg-indigo-50 border-indigo-200 text-indigo-700">📌 ${esc(a.reason)}</span></div>`
      : '';
    return `
      <div class="flex items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5" data-absence-id="${a.id}">
        <div class="flex-1 min-w-0">
          <div class="font-bold text-sm">${esc(nameOf(a))}</div>
          <div class="text-xs text-slate-500 mt-0.5" dir="ltr">${minToHHMM(toMin(a.start_time))} – ${minToHHMM(toMin(a.end_time))}</div>
          ${reason}
        </div>
        <div class="flex gap-1.5 shrink-0">
          <button class="btn-outline px-2.5 py-1.5 text-xs" data-act="edit-absence" data-id="${a.id}">✏️ ערוך</button>
          <button class="btn-outline px-2.5 py-1.5 text-xs !text-rose-600 !border-rose-200 hover:!bg-rose-50" data-act="del-absence" data-id="${a.id}">🗑️ מחק</button>
        </div>
      </div>`;
  }).join('');
}

/* ============================================================
   טופס הוספת/עריכת היעדרות
   ============================================================ */
function buildTimeOptions() {
  const startSel = $('#start-time'), endSel = $('#end-time');
  for (let m = DAY_START_MIN; m <= DAY_END_MIN; m += 15) {
    const t = minToHHMM(m);
    startSel.add(new Option(t, t));
    endSel.add(new Option(t, t));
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
}

function renderStudentSearchState() {
  const input = $('#student-search');
  // אם התלמיד הנבחר נמחק מהרשימה — נקה בחירה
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
    const row = {
      student_id: payload.studentId,
      absence_date: payload.dateStr,
      start_time: minToHHMM(payload.startMin),
      end_time: minToHHMM(payload.endMin),
      reason: payload.reason || null,
    };
    let error;
    if (state.editingId) {
      ({ error } = await db.from('shiur_absences').update(row).eq('id', state.editingId));
    } else {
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

/* ============================================================
   ניהול תלמידים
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
  // טופס היעדרות
  $('#absence-form').addEventListener('submit', onSubmitAbsence);
  $('#btn-all-day').addEventListener('click', () => {
    $('#start-time').value = minToHHMM(DAY_START_MIN);
    $('#end-time').value = minToHHMM(DAY_END_MIN);
  });
  $('#cancel-edit').addEventListener('click', resetForm);

  // חיפוש תלמיד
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
  });

  // ניווט תאריכים
  async function selectDate(dateStr) {
    state.selectedDate = dateStr || todayStr();
    if (!state.dayAbsences.has(state.selectedDate)) {
      try { await fetchAbsences(state.selectedDate); } catch (e) { state.loadError = true; }
    }
    renderTimeline();
    renderDayList();
    if (isModalOpen('#modal-manage')) renderStudentsList();
  }
  $('#btn-yesterday').addEventListener('click', () => selectDate(addDaysStr(state.selectedDate, -1)));
  $('#btn-tomorrow').addEventListener('click', () => selectDate(addDaysStr(state.selectedDate, 1)));
  $('#btn-today').addEventListener('click', () => selectDate(todayStr()));
  $('#timeline-date').addEventListener('change', (e) => selectDate(e.target.value));

  // רשימת היעדרויות (delegation)
  $('#day-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'edit-absence') startEdit(btn.dataset.id);
    if (btn.dataset.act === 'del-absence') onDeleteAbsence(btn.dataset.id);
  });

  // מודאל ניהול תלמידים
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

  // מודאל אישור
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

  // Esc סוגר מודאלים
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      confirmAction = null;
      closeModal('#modal-manage');
      closeModal('#modal-confirm');
    }
  });
}

/* ============================================================
   אתחול
   ============================================================ */
async function init() {
  buildTimeOptions();
  resetForm();
  $('#timeline-date').value = state.selectedDate;
  bindEvents();
  renderClock();
  setInterval(renderClock, 1000);
  await refreshData();
  initRealtime();
}

document.addEventListener('DOMContentLoaded', init);
