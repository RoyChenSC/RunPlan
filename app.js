'use strict';
// 跑步計畫：一年馬拉松課表（固定規則產生）＋ Garmin CSV 匯入 ＋ 每週 AI 審視調整下週課表
// 資料只存在 localStorage（key：runplan-v1），不上傳任何地方

const VERSION = '1.13.2';
const KEY = 'runplan-v1';
const DAYN = ['一', '二', '三', '四', '五', '六', '日'];
const TYPES = {
  rest: '休息', easy: '輕鬆跑', fartlek: '變速跑', z3: 'Zone 3 穩定跑', tempo: '節奏跑', interval: '間歇跑',
  mp: '馬拉松配速跑', lsd: 'LSD 長距離', test: '半馬檢驗', race: '比賽日',
};
const SHORT = { rest: '', easy: '輕鬆', fartlek: '變速', z3: 'Z3', tempo: '節奏', interval: '間歇', mp: '配速', lsd: 'LSD', test: '檢驗', race: '比賽' };   // 週格子用的短名稱
const PHASES = { recov: '賽後恢復期', base: '有氧基礎期', build: '強化期', spec: '專項期', peak: '巔峰期', taper: '減量期' };
const PHASE_ORDER = ['recov', 'base', 'build', 'spec', 'peak', 'taper'];
const MAX_RUN_KM = 45;

// ---------- 日期工具（一律用本地時間的 YYYY-MM-DD） ----------
const pad = (n) => String(n).padStart(2, '0');
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const todayKey = () => keyOf(new Date());
const addDays = (k, n) => { const d = parseKey(k); d.setDate(d.getDate() + n); return keyOf(d); };
const dayIdx = (k) => (parseKey(k).getDay() + 6) % 7;            // 週一 = 0
const mondayOf = (k) => addDays(k, -dayIdx(k));
const diffDays = (a, b) => Math.round((parseKey(b) - parseKey(a)) / 864e5);
const md = (k) => { const d = parseKey(k); return `${d.getMonth() + 1}/${d.getDate()}`; };
const isKey = (k) => /^\d{4}-\d{2}-\d{2}$/.test(k || '');

// ---------- 時間／配速 ----------
function parseTime(s) {            // "4:00:00"、"45:12"、"1:02:03.5" → 秒；無法解析回傳 null
  const m = String(s || '').trim().match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?(?:[.,]\d+)?$/);
  if (!m) return null;
  return m[3] != null ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
}
function fmtTime(sec) {
  sec = Math.round(sec); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
const fmtPace = (secPerKm) => { const s = Math.round(secPerKm); return `${Math.floor(s / 60)}:${pad(s % 60)}`; };
const r1 = (x) => Math.round(x * 10) / 10;

// ---------- 資料 ----------
function blank() {
  return {
    ver: 3,
    set: {
      start: '2026-12-09', race: '2027-12-01', goal: '4:00:00', startKm: 25, recovWeeks: 2,
      recentDist: 42.195, recentTime: '', recentDate: '',
      age: '', height: '', weight: '', hr: '', z2Lo: '', z2Hi: '', z3Lo: '', z3Hi: '', limits: '',
    },
    acts: [],        // Garmin 匯入的跑步：{ id, date, km, sec, hr, maxHr, title, kind }
    over: {},        // AI 調整後的週課表：{ 週一日期: { days: [7], note, at } }
    edit: {},        // 使用者自行改的單日課表：{ 日期: { type, km, min…, user: 1 } }，蓋在原課表／AI 課表之上
    reviews: [],     // 審視紀錄：{ week, at, note }
    feel: {},        // 每週感受：{ 週一日期: 文字 }
    tags: {},        // 每週感受標籤：{ 週一日期: ['腿痠', …] }
    gone: [],        // 使用者刪除的 Garmin 紀錄 id（再次匯入 CSV 時不會加回來）
    body: {},        // 每週身體狀況：{ 週一日期: 0 正常／1 有點痠痛／2 疼痛 }
    rule: {},        // 每週規則檢查的處理：{ 被檢查週的週一: 'applied' | 'skipped' }
    miss: {},        // 使用者按「沒跑」的日子：{ 日期: true }（列入上週檢查）
    sync: { pass: '', at: '', checked: 0 },   // Garmin 自動同步：解密密碼（只存在這支手機）、資料產生時間、上次檢查時間
    aiSkip: {},      // 週一 17:00「AI 分析時間」卡片按了「這週不用」：{ 被審視週的週一: true }
    rhr: {},         // Garmin 同步的每日靜止心率：{ 日期: 次/分 }
    sleep: {},       // Garmin 同步的每晚睡眠：{ 醒來日期: { s 總睡眠秒, d 深睡秒, r REM 秒 } }
    zones: null,     // Garmin 手錶的心率區間：{ method, max, lthr, rest, floors[5], at }；同步時自動改寫設定的 Zone 2、Zone 3
    ivPace: null,    // 間歇配速對照卡用 ± 微調後的快段配速（秒/km）；null＝用課表建議值
  };
}
function load() {
  try {
    const d = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (!d || typeof d !== 'object') return blank();
    const b = blank();
    const set = { ...b.set, ...(d.set || {}) };
    // v1.1.0：使用者決定 12/09 開始並先做 2 週賽後恢復；舊版預設的開始日 12/14 一併改掉
    if ((d.ver || 1) < 2) { if (set.start === '2026-12-14') set.start = b.set.start; if (d.set && d.set.recovWeeks == null) set.recovWeeks = b.set.recovWeeks; }
    return {
      ...b, ...d, ver: 3, set,
      acts: Array.isArray(d.acts) ? d.acts.filter((a) => !a.plan) : [], /* v1.8.0：取消「完成課表」，舊的照課表紀錄移除，以 Garmin 為主 */ over: d.over || {}, edit: d.edit || {}, reviews: Array.isArray(d.reviews) ? d.reviews : [], feel: d.feel || {}, tags: d.tags || {}, gone: Array.isArray(d.gone) ? d.gone : [], body: d.body || {}, rule: d.rule || {}, miss: d.miss || {}, aiSkip: d.aiSkip || {}, rhr: (d.ver || 1) < 3 ? {} : d.rhr || {}, /* v1.9.2：舊的靜止心率沒過濾戴錶時數，清掉 */ sleep: d.sleep || {}, zones: d.zones || null, sync: { ...b.sync, ...(d.sync || {}) },
    };
  } catch (e) { return blank(); }
}
let data = load();
const save = () => localStorage.setItem(KEY, JSON.stringify(data));

// ---------- 配速：從目前實力逐步過渡到目標 ----------
function predictMarathon(dist, sec) {
  if (!dist || !sec) return null;
  if (Math.abs(dist - 42.195) < .01) return sec;
  return sec * Math.pow(42.195 / dist, 1.08);   // Riegel 1.06 推全馬偏樂觀，改用 1.08
}
function hrCap() {
  const s = data.set;
  if (+s.z2Hi) return +s.z2Hi;
  if (+s.hr) return +s.hr;
  if (+s.age) return 180 - +s.age;
  return 140;
}
// 輕鬆跑的心率說明：有填手錶的 Zone 2 就用區間，沒填用上限
function zoneTxt() {
  const lo = +data.set.z2Lo, hi = +data.set.z2Hi;
  if (lo && hi) return `Zone 2（心率 ${lo}–${hi}）`;
  return `Zone 2（心率 ${hrCap()} 以下）`;
}
// Zone 3：有填手錶的 Zone 3 就用，沒填用 Zone 2 上限 +1～+15 推算
function z3Range() {
  const lo = +data.set.z3Lo, hi = +data.set.z3Hi;
  if (lo && hi && lo < hi) return [lo, hi];
  const b = hrCap();
  return [b + 1, b + 15];
}
const z3Txt = () => { const [lo, hi] = z3Range(); return `Zone 3（心率 ${lo}–${hi}${+data.set.z3Lo && +data.set.z3Hi ? '' : '，推算值'}）`; };
// 顯示份量：以時間計的課表顯示分鐘，其他顯示公里
const amt = (d) => (d.min ? `${d.min} 分` : `${r1(d.km)} km`);
const amtLong = (d) => (d.min ? `${d.min} 分鐘（約 ${r1(d.km)} km）` : `${r1(d.km)} km`);

function paces(dateKey) {
  const s = data.set;
  const goalMP = (parseTime(s.goal) || 4 * 3600) / 42.195;
  const pred = predictMarathon(+s.recentDist, parseTime(s.recentTime));
  const curMP = pred ? pred / 42.195 : goalMP + 90;
  let mp = goalMP;
  if (curMP > goalMP) {
    const from = isKey(s.recentDate) ? s.recentDate : s.start;
    const total = Math.max(1, diffDays(from, s.race));
    const t = Math.min(1, Math.max(0, diffDays(from, dateKey) / total));
    mp = curMP + (goalMP - curMP) * t;             // 線性逼近目標，不會比目標快
  }
  return { mp, tempo: mp - 20, interval: mp - 50, goalMP, curMP, pred };
}

// ---------- 年度課表產生 ----------
function phaseAlloc(n, recov) {
  const a = { taper: Math.min(3, n) };
  let rem = n - a.taper;
  a.recov = Math.max(0, Math.min(recov, rem - 4));
  const want = [['peak', 6], ['spec', 15], ['build', 13]];
  const need = want.reduce((x, w) => x + w[1], 0);
  const k = rem - 4 < need ? Math.max(0, rem - 4) / need : 1;   // 時間不夠時等比縮短，基礎期至少保留 4 週
  rem -= a.recov;
  for (const [id, len] of want) { a[id] = Math.min(rem, Math.round(len * k)); rem -= a[id]; }
  a.base = rem;
  return a;
}

function buildPlan() {
  const s = data.set;
  if (!isKey(s.start) || !isKey(s.race)) return [];
  const w0 = mondayOf(s.start), wr = mondayOf(s.race);
  const n = diffDays(w0, wr) / 7 + 1;
  if (n < 1 || n > 120) return [];
  const alloc = phaseAlloc(n, Math.min(4, Math.max(0, Math.round(+s.recovWeeks || 0))));
  const startKm = Math.min(80, Math.max(10, +s.startKm || 25));
  const targets = { base: [startKm, Math.max(startKm, 40)], build: [40, 50], spec: [50, 60], peak: [60, 64] };
  const share = { base: .46, build: .46, spec: .48, peak: .5, taper: .42 };
  const weeks = [];
  let i = 0, prevKm = startKm, peakKm = 0;
  for (const ph of PHASE_ORDER) {
    for (let j = 0; j < alloc[ph]; j++, i++) {
      const start = addDays(w0, i * 7);
      const len = alloc[ph];
      let km, recovery = false;
      if (ph === 'recov') {
        km = 0;                                          // 以分鐘排，週跑量最後由每天加總
        prevKm = RECOV_MIN[Math.min(j, RECOV_MIN.length - 1)].reduce((x, m) => x + m, 0) / 8;   // 基礎期從恢復週的跑量起算、每週約 +10%（2026-12-14 修正：原本直接跳到起始週跑量）
      } else if (ph === 'taper') {
        km = (peakKm || 60) * [.75, .6, .45][j + (3 - len)];
      } else {
        const [a, b] = targets[ph];
        km = len > 1 ? a + (b - a) * j / (len - 1) : b;
        km = Math.min(km, prevKm * 1.1 + 1);           // 週增幅約 10% 內
        if ((i - alloc.recov) % 4 === 3) { recovery = true; }   // 從基礎期起算，每 4 週一次恢復週
      }
      if (!recovery && ph !== 'taper' && ph !== 'recov') prevKm = km;
      if (ph === 'peak' && !recovery) peakKm = Math.max(peakKm, km);
      if (recovery) km *= .75;
      weeks.push({ n: i + 1, start, phase: ph, pj: j, plen: len, km, recovery });
    }
  }
  // 每週的 7 天
  let lsdHist = [], prevAct = 0;
  for (const w of weeks) {
    w.days = weekDays(w, weeks, lsdHist, share[w.phase]);
    // 實際排出來的週跑量不超過上一個一般週的 +10%（+1 km）：各課有最低距離，加總常比目標多（2026-12-14 修正）
    if (prevAct && !['recov', 'taper'].includes(w.phase)) capWeek(w.days, w.recovery ? prevAct * .8 : prevAct * 1.1 + 1);   // 恢復週不超過上一般週的 80%
    if (!w.recovery && w.phase !== 'taper') prevAct = kmOfDays(w.days);
    const lsd = Math.max(0, ...w.days.filter((d) => d.type === 'lsd' || d.type === 'test').map((d) => d.km));
    lsdHist.push(lsd);
  }
  raceWeekFix(weeks);
  // 開始日之前的日子一律休息
  if (weeks[0]) for (let d = 0; d < dayIdx(s.start); d++) weeks[0].days[d] = { type: 'rest', km: 0 };
  for (const w of weeks) w.planKm = w.days.reduce((x, d) => x + (d.km || 0), 0);
  return weeks;
}

// 超過上限時依序：輕鬆跑減到 4 km → 拿掉週六輕鬆跑 → LSD 減到 8 km；強度課不動
function capWeek(days, cap) {
  const over = () => kmOfDays(days) - cap;
  const easy = [5, 4, 2, 0].filter((i) => days[i].type === 'easy');
  for (const i of easy) if (over() > 0) days[i] = { ...days[i], km: Math.max(4, Math.round(days[i].km - over())) };
  if (over() > 0 && days[5].type === 'easy') days[5] = { type: 'rest', km: 0 };
  const l = days[6];
  if (over() > 0 && l.type === 'lsd') days[6] = { ...l, km: Math.max(8, Math.round(l.km - over())) };
}

// 賽前 6 天依「比賽日」往回排（比賽不一定在週日，前一週的 LSD 也要改掉）
const RACE_EVE = { 1: { type: 'rest', km: 0 }, 2: { type: 'easy', km: 4 }, 3: { type: 'mp', km: 6, mpKm: 2 }, 4: { type: 'rest', km: 0 }, 5: { type: 'easy', km: 6 }, 6: { type: 'easy', km: 8 } };
function raceWeekFix(weeks) {
  const race = data.set.race;
  const put = (k, d) => { const w = weeks.find((x) => x.start === mondayOf(k)); if (w) w.days[dayIdx(k)] = { ...d }; };
  for (let i = 1; i <= 6; i++) put(addDays(race, -i), RACE_EVE[i]);
  put(race, { type: 'race', km: 42.2 });
}

// 賽後恢復：Zone 2 短跑、以分鐘計，隔天跑；第一週從開始日起算，之前的日子休息
const RECOV_MIN = [[20, 25, 30], [30, 35, 40], [35, 40, 35, 45], [40, 45, 40, 50]];
function recovDays(w, days) {
  const s = data.set;
  const si = w.pj === 0 ? Math.max(0, diffDays(w.start, s.start)) : 0;
  const runDays = w.pj === 0 ? [si, si + 2, si + 4].filter((d) => d <= 6) : w.pj === 1 ? [1, 3, 6] : [1, 3, 5, 6];
  const mins = RECOV_MIN[Math.min(w.pj, RECOV_MIN.length - 1)];
  runDays.forEach((d, k) => { const min = mins[Math.min(k, mins.length - 1)]; days[d] = { type: 'easy', km: r1(min / 8), min, recov: true }; });
  return days;
}

function weekDays(w, weeks, lsdHist, shr) {
  const days = Array.from({ length: 7 }, () => ({ type: 'rest', km: 0 }));
  if (w.n === weeks.length) return days;                // 比賽週：由 raceWeekFix() 排
  if (w.phase === 'recov') return recovDays(w, days);
  const runs = w.phase === 'base' && w.pj < 4 ? [1, 3, 6] : [1, 3, 5, 6];   // 二、四、(六)、日（晚上跑）
  const prevMax = Math.max(8, ...lsdHist.slice(-4));   // 2026-12-14：基礎期改從恢復週跑量起算，下限由 10 改 8
  let lsd = Math.min(32, Math.round(w.km * shr));
  lsd = Math.min(lsd, Math.round(prevMax * 1.1));        // 單次最長不超過近期最長 110%
  if (w.recovery) lsd = Math.min(lsd, Math.round(prevMax * .75));
  // 強度課：週二「間歇或變速」（輪替）、週四「Zone 3」（專項、巔峰期由馬拉松配速跑擔任），其餘輕鬆跑
  const t = w.pj / Math.max(1, w.plen - 1);
  const k = weeks.filter((x) => x.phase === w.phase && x.pj < w.pj && !x.recovery).length;   // 本階段第幾個非恢復週
  const light = { type: 'fartlek', km: 0, reps: 5, on: 1 };
  const hadRecov = weeks.some((x) => x.phase === 'recov');   // 有賽後恢復期時，基礎期前 2 週當作回歸期
  let q = { type: 'easy', km: 0 }, q2 = null;
  if (w.recovery) q = light;                                  // 恢復週只留 1 次輕量變速
  else if (w.phase === 'base' && w.pj === 0 && hadRecov) q = { type: 'easy', km: 0, strides: true };   // 賽後回歸：第 1 週只跑輕鬆跑＋加速跑
  else if (w.phase === 'base' && w.pj === 1 && hadRecov) q = light;                                     // 第 2 週加 1 次輕量變速，Zone 3 第 3 週起
  else if (w.phase === 'base' && w.pj < 4) { q = { type: 'fartlek', km: 0, reps: 5 + w.pj, on: 1 }; q2 = { type: 'z3', km: 0, tMin: [10, 12, 15][w.pj] || 15 }; }
  else if (w.phase === 'base') {
    q = k % 2 === 0 ? { type: 'fartlek', km: 0, reps: Math.round(6 + 2 * t), on: 2 } : { type: 'interval', km: 0, reps: Math.round(6 + 2 * t), rep: 400 };
    q2 = { type: 'z3', km: 0, tMin: Math.round(15 + 10 * t) };
  } else if (w.phase === 'build') {
    q = k % 2 === 0 ? { type: 'interval', km: 0, reps: Math.round(6 + 2 * t) } : { type: 'fartlek', km: 0, reps: Math.round(5 + t), on: 3 };
    q2 = { type: 'z3', km: 0, tMin: Math.round(25 + 10 * t) };
  } else if (w.phase === 'spec' || w.phase === 'peak') {
    q = k % 2 === 0 ? { type: 'interval', km: 0, reps: w.phase === 'peak' ? 8 : Math.round(6 + 2 * t) } : { type: 'fartlek', km: 0, reps: 6, on: 3 };
    q2 = { type: 'mp', km: 0, mpKm: w.phase === 'peak' ? 12 : Math.round(6 + 6 * t) };
  } else if (w.phase === 'taper') q = { type: 'mp', km: 0, mpKm: w.pj === 0 ? 8 : 6 };
  const qKm = (x) => {
    if (x.type === 'fartlek') return Math.round(4 + x.reps * x.on * 2 / 6.5);
    if (x.type === 'z3') return Math.round(4 + x.tMin / 6.5);
    if (x.type === 'interval') return Math.round(4 + x.reps * (x.rep === 400 ? .6 : 1.1));
    if (x.type === 'tempo') return Math.round(4 + x.tMin / 6);
    if (x.type === 'mp') return x.mpKm + 4;
    return 0;
  };
  q.km = qKm(q);
  if (q2) q2.km = qKm(q2);
  // 半馬檢驗：強化期最後一週、專項期倒數第 4 週的週日
  const isTest = !w.recovery && ((w.phase === 'build' && w.pj === w.plen - 1) || (w.phase === 'spec' && w.pj === w.plen - 4));
  if (isTest) q2 = null;
  const others = runs.filter((d) => d !== 1 && d !== 6 && !(q2 && d === 3));
  const rest = w.km - lsd - (q.km || 0) - (q2 ? q2.km : 0);
  if (!q.km) q.km = Math.max(4, Math.round(rest / (others.length + 1)));
  const left = Math.max(0, w.km - lsd - q.km - (q2 ? q2.km : 0));
  days[1] = q;
  if (q2) days[3] = q2;
  others.forEach((d, i) => {
    const part = others.length === 1 ? left : left * (i === 0 ? .55 : .45);
    days[d] = { type: 'easy', km: Math.max(4, Math.round(part)) };
  });
  days[6] = isTest ? { type: 'test', km: 21.1 } : { type: 'lsd', km: Math.max(8, lsd) };
  if (isTest) days[1] = { type: 'easy', km: 6 };                // 檢驗週：週二、週四輕鬆跑，保留體力
  return days;
}

let PLAN = [];
const refreshPlan = () => { PLAN = buildPlan(); };
const weekOf = (k) => PLAN.find((w) => w.start === mondayOf(k));
// 某週實際使用的 7 天（AI 調整過就用調整後的）
function baseDays(w) { const o = data.over[w.start]; return o && Array.isArray(o.days) && o.days.length === 7 ? o.days : w.days; }
function daysOf(w) { return baseDays(w).map((d, i) => data.edit[addDays(w.start, i)] || d); }   // 使用者自行改的那天優先
const baseDay = (k) => baseDays(weekOf(k))[dayIdx(k)];
const clearEdits = (wk) => { for (let i = 0; i < 7; i++) delete data.edit[addDays(wk, i)]; };
// 本週頁大卡片「改成」按鈕：換課型，份量用建議值（使用者 2026-12-14 要求，例如週四改跑社團間歇）
const EDIT = ['rest', 'easy', 'interval', 'fartlek', 'z3', 'tempo', 'mp', 'lsd'];
function editDay(type, k) {
  const o = baseDay(k);
  const x = { rest: { km: 0 }, interval: { km: 9, reps: 8, rep: 400 }, fartlek: { km: 6, reps: 6, on: 1 }, z3: { km: 7, tMin: 20 }, tempo: { km: 7, tMin: 20 }, mp: { km: 10, mpKm: 6 },
    lsd: { km: o.type === 'lsd' ? o.km : 10 }, easy: o.type !== 'rest' && +o.km ? (o.min ? { min: o.min, km: o.km } : { km: o.km }) : { min: 30, km: 3.8 } }[type];
  return { type, ...x, user: 1 };
}
const kmOfDays = (days) => days.reduce((x, d) => x + (+d.km || 0), 0);

function describe(d, dateKey) {
  const P = paces(dateKey);
  const z = zoneTxt();
  if (d.desc) return d.desc;
  if (d.user && d.type === 'interval') return `社團或自訂間歇：暖身 2 km → 快段約 ${fmtPace(P.interval)}/km${data.zones ? `、心率不超過 ${data.zones.floors[4] - 1}（Zone 4 上限）` : ''}，每趟間慢跑恢復 → 緩和 2 km。趟數先做到社團排的一半到三分之二，不舒服就停。前一天不練腿。`;
  if (d.recov) return `${z} 慢跑 ${d.min} 分鐘。腿還會痛就改成快走，刺痛或腫脹就停下來休息。`;
  switch (d.type) {
    case 'rest': return '完全休息或伸展、滾筒放鬆。白天若重訓，避免練腿到力竭。';
    case 'easy': return `${z}，能完整說話的速度；心率超過就放慢或改走${d.strides ? '。結束後加 4–6 趟 100 m 加速跑' : ''}。`;
    case 'tempo': return `暖身 2 km → 節奏跑 ${d.tMin || 20} 分（約 ${fmtPace(P.tempo)}/km，有點喘但能說短句）→ 緩和 2 km。前一天不練腿。`;
    case 'fartlek': return `暖身 2 km（${z}）→ ${d.reps || 6} 趟「${d.on || 1} 分鐘稍快（約 ${fmtPace(P.tempo)}/km，有點喘）＋ ${d.on || 1} 分鐘慢跑」→ 緩和 2 km。快段憑感覺，不必追配速。`;
    case 'z3': return `暖身 2 km → ${z3Txt()} 穩定跑 ${d.tMin || 20} 分（比輕鬆跑快、還能說短句）→ 緩和 2 km。心率超過上限就放慢。`;
    case 'interval': if (d.rep === 400) return `暖身 2 km → ${d.reps || 6} × 400 m（約 ${fmtPace(P.interval)}/km，跑得順、不衝刺），每趟間慢跑 90 秒 → 緩和 2 km。前一天不練腿。`;
      return `暖身 2 km → ${d.reps || 6} × 800 m（約 ${fmtPace(P.interval)}/km），每趟間慢跑 2 分 → 緩和 2 km。前一天不練腿。`;
    case 'mp': return `暖身 2 km → 馬拉松配速 ${d.mpKm || 6} km（${fmtPace(P.mp)}/km）→ 緩和 2 km。照比賽日練習補給。`;
    case 'lsd': return `${z} 慢慢跑，${d.km >= 20 ? '每 5–6 km 補一次能量膠與水，' : ''}前一天不練腿。`;
    case 'test': return `半馬全力檢驗：前 5 km 保守，之後穩定。成績填到「設定 → 目前實力」，課表配速會自動更新。`;
    case 'race': return `前 5 km 用 ${fmtPace(P.goalMP + 10)}/km 起跑，不要衝；每 5–6 km 補給一次。加油！`;
    default: return '';
  }
}

// ---------- 實際跑步（Garmin） ----------
const actsOn = (k) => data.acts.filter((a) => a.date === k);
const actsIn = (start, n = 7) => { const end = addDays(start, n); return data.acts.filter((a) => a.date >= start && a.date < end); };
const sumKm = (arr) => arr.reduce((x, a) => x + (+a.km || 0), 0);

// ---------- CSV ----------
function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); f = ''; if (row.some((x) => x.trim() !== '')) rows.push(row); row = [];
    } else f += c;
  }
  row.push(f); if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}
// Garmin 匯出欄位名稱會因語言、版本不同而變動，這裡列出常見名稱（先比對完全相同，再比對包含）
const COLS = {
  type: ['activity type', '活動類型', '活動類別', '類型', 'type'],
  date: ['date', '日期', 'start time', '開始時間'],
  title: ['title', '標題', '名稱', 'name'],
  dist: ['distance', '距離'],
  time: ['time', '時間', 'elapsed time', '經過時間', '總時間', 'moving time', '移動時間'],
  hr: ['avg hr', '平均心率', 'average heart rate', 'avg heart rate'],
  maxHr: ['max hr', '最大心率', '最高心率', 'maximum heart rate'],
};
function mapHeader(header) {
  const h = header.map((x) => x.replace(/^﻿/, '').trim().toLowerCase());
  const map = {};
  for (const [k, names] of Object.entries(COLS)) {
    let idx = -1;
    for (const n of names) { idx = h.indexOf(n); if (idx >= 0) break; }
    if (idx < 0 && k !== 'time') for (const n of names) { idx = h.findIndex((x) => x.includes(n)); if (idx >= 0) break; }
    if (idx >= 0) map[k] = idx;
  }
  return map;
}
function num(s) {
  s = String(s || '').trim();
  if (!s || s === '--') return null;
  if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');     // 小數點用逗號的地區
  else s = s.replace(/,/g, '');
  const v = parseFloat(s);
  return Number.isFinite(v) ? v : null;
}
function parseDate(s) {
  const m = String(s || '').match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T]+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  return { date: `${m[1]}-${pad(m[2])}-${pad(m[3])}`, hm: m[4] != null ? `${pad(m[4])}:${m[5]}` : '' };
}
const isRun = (t) => /run|跑/i.test(t || '');

function importCSV(text) {
  const rows = parseCSV(text.replace(/^﻿/, ''));
  if (rows.length < 2) return { error: '檔案裡沒有資料列，請確認是從 Garmin Connect「活動」頁匯出的 CSV。' };
  const map = mapHeader(rows[0]);
  const miss = ['date', 'dist'].filter((k) => map[k] == null);
  if (miss.length) return { error: `找不到「${miss.map((k) => (k === 'date' ? '日期' : '距離')).join('、')}」欄位。檔案的欄位是：${rows[0].slice(0, 12).join('、')}${rows[0].length > 12 ? '…' : ''}` };
  let add = 0, dup = 0, skip = 0, rep = 0;
  const seen = new Set([...data.acts.map((a) => a.id), ...data.gone]);
  for (const r of rows.slice(1)) {
    const type = map.type != null ? r[map.type] : '';
    if (map.type != null && !isRun(type)) { skip++; continue; }
    const dt = parseDate(r[map.date]);
    const km = num(r[map.dist]);
    if (!dt || km == null || km <= 0 || km > 300) { skip++; continue; }
    const sec = map.time != null ? parseTime(r[map.time]) : null;
    const id = `${dt.date} ${dt.hm}|${r1(km)}`;
    if (seen.has(id) || data.acts.some((a) => a.garmin && a.date === dt.date && Math.abs(a.km - km) <= .15)) { dup++; continue; }
    seen.add(id);
    // 同一天、距離相差 0.5 km 內的手動紀錄，用 Garmin 的資料取代（避免重複計算）
    const mi = data.acts.findIndex((a) => a.manual && a.date === dt.date && Math.abs(a.km - km) <= .5);
    if (mi >= 0) { data.acts.splice(mi, 1); rep++; }
    data.acts.push({
      id, date: dt.date, km: Math.round(km * 100) / 100, sec: sec || null,
      hr: map.hr != null ? num(r[map.hr]) : null, maxHr: map.maxHr != null ? num(r[map.maxHr]) : null,
      title: map.title != null ? String(r[map.title] || '').slice(0, 60) : '', kind: String(type || '跑步').slice(0, 30),
    });
    add++;
  }
  data.acts.sort((a, b) => (a.id < b.id ? -1 : 1));
  save();
  return { add, dup, skip, rep, noType: map.type == null };
}
// 讀檔：先用 UTF-8，失敗再試 Big5；都失敗明確提示
function decodeFile(buf) {
  for (const enc of ['utf-8', 'big5']) {
    try { return new TextDecoder(enc, { fatal: true }).decode(buf); } catch (e) { /* 換下一種編碼 */ }
  }
  return null;
}

// 手動新增：日期、距離必填；時間（例 52:30 或 1:05:00）、平均心率選填
function addManual(date, kmTxt, timeTxt, hrTxt) {
  if (!isKey(date)) return { error: '請選日期' };
  if (date > todayKey()) return { error: '不能新增未來的日期' };
  const km = num(kmTxt);
  if (km == null || km <= 0 || km > 100) return { error: '距離請填 0.1–100 km' };
  let sec = null;
  if (String(timeTxt || '').trim()) {
    sec = parseTime(timeTxt);
    if (!sec) return { error: '時間格式例如 52:30 或 1:05:00' };
    const pace = sec / km;
    if (pace < 150 || pace > 1200) return { error: `配速 ${fmtPace(pace)}/km 不合理，請確認距離與時間` };
  }
  let hr = null;
  if (String(hrTxt || '').trim()) {
    hr = num(hrTxt);
    if (hr == null || hr < 60 || hr > 220) return { error: '平均心率請填 60–220' };
    hr = Math.round(hr);
  }
  data.acts.push({ id: `${date} manual-${Date.now()}`, date, km: Math.round(km * 100) / 100, sec, hr, maxHr: null, title: '', kind: '手動', manual: true });
  data.acts.sort((a, b) => (a.id < b.id ? -1 : 1));
  save();
  return { date };
}

// 今天（或已過的日子）照課表完成：依當天課表距離記一筆；按「沒跑」記為未完成
function markDay(k, done) {
  const w = weekOf(mondayOf(k));
  if (!w || k > todayKey()) return false;
  const d = daysOf(w)[dayIdx(k)];
  if (d.type === 'rest' || !(+d.km > 0)) return false;
  delete data.miss[k];
  if (done) data.acts.push({ id: `${k} plan-${Date.now()}`, date: k, km: +d.km, sec: null, hr: null, maxHr: null, title: '', kind: '照課表', manual: true, plan: true });
  else data.miss[k] = true;
  data.acts.sort((a, b) => (a.id < b.id ? -1 : 1));
  save();
  return true;
}
// 已過的跑步日（不含今天）卻沒有紀錄、也沒按「沒跑」的日子
function unrecorded(from, to) {
  const out = [], y = addDays(todayKey(), -1);
  for (let k = from; k <= to && k <= y; k = addDays(k, 1)) {
    const w = weekOf(k);
    if (!w || k < data.set.start) continue;
    const d = daysOf(w)[dayIdx(k)];
    if (d.type !== 'rest' && +d.km > 0 && !actsOn(k).length && !data.miss[k]) out.push(k);
  }
  return out;
}
const missIn = (start) => Array.from({ length: 7 }, (_, i) => addDays(start, i)).filter((k) => data.miss[k] && !actsOn(k).length);

// ---------- Garmin 自動同步（GitHub Actions 每天抓 Garmin、加密後放 garmin-data 分支；見 sync/garmin_sync.py） ----------
const SYNC_URL = 'https://raw.githubusercontent.com/RoyChenSC/RunPlan/garmin-data/runs.enc.json';
const b64bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function decryptRuns(env, pass) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64bytes(env.salt), iterations: env.iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64bytes(env.iv) }, key, b64bytes(env.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
// 合併規則同 CSV 匯入：已有（含 CSV 匯入的同一筆）或使用者刪過的略過；同一天距離相差 0.5 km 內的手動紀錄改用 Garmin 數據
function mergeRuns(runs) {
  let add = 0, rep = 0;
  const seen = new Set([...data.acts.map((a) => a.id), ...data.gone]);
  for (const r of runs) {
    if (!r || !isKey(r.date) || !(+r.km > 0) || seen.has(r.id)) continue;
    if (data.acts.some((a) => !a.manual && a.date === r.date && Math.abs(a.km - r.km) <= .15)) continue;
    seen.add(r.id);
    const mi = data.acts.findIndex((a) => a.manual && a.date === r.date && Math.abs(a.km - r.km) <= .5);
    if (mi >= 0) { data.acts.splice(mi, 1); rep++; }
    data.acts.push({ id: r.id, date: r.date, km: +r.km, sec: r.sec || null, hr: r.hr || null, maxHr: r.maxHr || null, title: String(r.title || '').slice(0, 60), kind: String(r.kind || '跑步').slice(0, 30), garmin: true });
    delete data.miss[r.date];
    add++;
  }
  data.acts.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { add, rep };
}
// 每日靜止心率：同一天以最新同步為準，回傳有變動的天數。
// win = [起, 迄]：這次雲端檢查過的日期範圍，範圍內雲端沒給的日子（沒戴錶睡）從手機刪除
function mergeRhr(list, win) {
  let n = 0;
  if (!Array.isArray(win) || !isKey(win[0]) || !isKey(win[1])) return 0;   // 舊版雲端資料沒有過濾戴錶時數，不採用
  {
    const keep = new Set(list.map((x) => x && x.date));
    for (const k of Object.keys(data.rhr)) if (k >= win[0] && k <= win[1] && !keep.has(k)) { delete data.rhr[k]; n++; }
  }
  for (const x of list) {
    const v = Math.round(+(x && x.rhr));
    if (!x || !isKey(x.date) || !(v >= 25 && v <= 150) || data.rhr[x.date] === v) continue;
    data.rhr[x.date] = v; n++;
  }
  return n;
}
// 手錶心率區間：以 Garmin 為準（使用者 2026-12-14 決定），同步時自動改寫 Zone 2、Zone 3；回傳 1 表示有變動
function mergeZones(z) {
  const f = z && Array.isArray(z.floors) ? z.floors.map((x) => Math.round(+x)) : [];
  const mx = Math.round(+(z && z.max));
  if (f.length !== 5 || !(mx >= 100 && mx <= 230) || ![...f, mx + 1].every((x, i, a) => x >= 60 && (i === 0 || x > a[i - 1]))) return 0;
  const s = data.set, nv = { z2Lo: f[1], z2Hi: f[2] - 1, z3Lo: f[2], z3Hi: f[3] - 1 };
  const changed = Object.keys(nv).some((k) => +s[k] !== nv[k]) || !data.zones || data.zones.max !== mx || data.zones.floors.join() !== f.join();
  Object.assign(s, nv);
  data.zones = { method: String(z.method || ''), max: mx, lthr: +z.lthr || null, rest: +z.rest || null, floors: f, at: todayKey() };
  return changed ? 1 : 0;
}
const ZMETHOD = { HR_MAX: '最大心率 %', HRR: '儲備心率 %', LACTATE_THRESHOLD: '臨界心率 %' };
// Garmin 個人資料：年齡、身高、體重以 Garmin 為準（使用者 2026-12-14 要求自動化）；回傳 1 表示有變動
function mergeProfile(p) {
  if (!p || typeof p !== 'object') return 0;
  const s = data.set, nv = {};
  if (isKey(p.birth)) { const t = todayKey(); let a = +t.slice(0, 4) - +p.birth.slice(0, 4); if (t.slice(5) < p.birth.slice(5)) a--; if (a >= 10 && a <= 90) nv.age = a; }
  if (+p.height >= 100 && +p.height <= 230) nv.height = Math.round(+p.height);
  if (+p.weight >= 30 && +p.weight <= 200) nv.weight = Math.round(+p.weight * 10) / 10;
  if (!Object.keys(nv).length) return 0;
  const changed = Object.keys(nv).some((k) => +s[k] !== nv[k]);
  Object.assign(s, nv);
  data.profileAt = todayKey();
  return changed ? 1 : 0;
}
// 目前實力自動更新：Garmin 跑出全馬／半馬／10K 距離，且是課表的檢驗／比賽日，或平均心率達 Zone 4（接近全力）時，採用最新一筆成績
const RACE_D = [[42.195, 41.6, 43.6], [21.0975, 20.8, 21.9], [10, 9.85, 10.4]];
function autoRecent() {
  const s = data.set, z4 = data.zones ? data.zones.floors[3] : 0;
  const hard = (a) => { const w = weekOf(a.date), d = w && daysOf(w)[dayIdx(a.date)]; return (d && ['test', 'race'].includes(d.type)) || (z4 && +a.hr >= z4); };
  const cand = data.acts.filter((a) => a.garmin && +a.sec > 0 && (!isKey(s.recentDate) || a.date > s.recentDate) && hard(a))
    .map((a) => ({ a, d: RACE_D.find(([, lo, hi]) => a.km >= lo && a.km <= hi) })).filter((x) => x.d)
    .sort((x, y) => (x.a.date < y.a.date ? 1 : -1))[0];
  if (!cand) return 0;
  Object.assign(s, { recentDist: cand.d[0], recentTime: fmtTime(cand.a.sec), recentDate: cand.a.date, recentAuto: 1 });
  return 1;
}
// 「這週的感受」點選標籤（不用打字）
const FEEL = ['狀況很好', '腿痠', '小腿緊', '膝蓋不適', '腳踝／足底不適', '睡不好', '工作累', '感冒'];
// 每晚睡眠：同一晚以最新同步為準，回傳有變動的晚數
function mergeSleep(list) {
  let n = 0;
  const sec = (v) => (v == null || !(+v >= 0) ? null : Math.round(+v));
  for (const x of list) {
    const s = sec(x && x.sec);
    if (!x || !isKey(x.date) || !(s >= 3600 && s <= 16 * 3600)) continue;
    const v = { s, d: sec(x.deep), r: sec(x.rem) }, o = data.sleep[x.date];
    if (o && o.s === v.s && o.d === v.d && o.r === v.r) continue;
    data.sleep[x.date] = v; n++;
  }
  return n;
}
let syncing = false;
async function syncGarmin(manual = false) {
  if (!data.sync.pass || syncing) return manual ? { error: '請先輸入同步密碼' } : null;
  if (!manual && Date.now() - (data.sync.checked || 0) < 30 * 60000) return null;   // 自動同步每 30 分鐘最多一次
  syncing = true;
  try {
    const res = await fetch(`${SYNC_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (res.status === 404) return { error: '雲端還沒有同步資料（GitHub Actions 尚未成功執行過）' };
    if (!res.ok) return { error: `下載失敗（HTTP ${res.status}）` };
    const env = await res.json();
    let obj;
    try { obj = await decryptRuns(env, data.sync.pass); } catch (e) { return { error: '解密失敗：密碼和 GitHub 上設定的 RUNPLAN_PASSPHRASE 不一樣' }; }
    const r = mergeRuns(Array.isArray(obj.runs) ? obj.runs : []);
    r.rhr = mergeRhr(Array.isArray(obj.rhr) ? obj.rhr : [], obj.rhrWin) + mergeSleep(Array.isArray(obj.sleep) ? obj.sleep : []) + mergeZones(obj.zones) + mergeProfile(obj.profile);
    r.recent = autoRecent(); r.rhr += r.recent;
    data.sync.at = obj.at || env.at || ''; data.sync.checked = Date.now();
    save();
    return r;
  } catch (e) {
    return { error: '無法連線，稍後再試' };
  } finally { syncing = false; }
}
const syncStale = () => !!data.sync.pass && (!data.sync.at || Date.now() - new Date(data.sync.at).getTime() > 3 * 86400000);
async function autoSync() {
  const r = await syncGarmin();
  if (r && !r.error && (r.add || r.rep)) { renderAll(); toast(`Garmin 自動同步：新增 ${r.add} 筆${r.rep ? `（${r.rep} 筆照課表紀錄換成實際數據）` : ''}${r.recent ? '，已更新目前實力' : ''}`); }
  else if (r && !r.error && r.rhr) renderAll();
  else if (r) renderSet();
}

// ---------- AI 審視 ----------
// 調整的週是「本週」（週一～週四審視上週時）還是「下週」
const tgtName = (k) => (k === mondayOf(todayKey()) ? '本週' : '下週');
function reviewWeeks() {
  // 週五～週日審視「本週」，週一～週四審視「上週」；調整的是下一週
  const t = todayKey();
  const cur = mondayOf(t);
  const rv = dayIdx(t) >= 4 ? cur : addDays(cur, -7);
  return { rv, next: addDays(rv, 7) };
}
function dayLine(d, k) {
  const base = `${d.user ? '【使用者自行改成】' : ''}${TYPES[d.type] || d.type}${d.km ? ` ${amtLong(d)}` : ''}`;
  return d.type === 'rest' ? base : `${base}（${describe(d, k).replace(/。$/, '')}）`;
}
// 恢復指標（Garmin 同步）：某週（週一起 7 天）的靜止心率平均、睡眠（只算有資料的晚上）
const weekKeys = (s) => Array.from({ length: 7 }, (_, i) => addDays(s, i));
function rhrAvg(s) { const v = weekKeys(s).map((k) => data.rhr[k]).filter(Boolean); return v.length ? Math.round(v.reduce((x, y) => x + y, 0) / v.length) : 0; }
function sleepStats(s) {
  const nights = weekKeys(s).filter((k) => data.sleep[k]).map((k) => ({ k, ...data.sleep[k] }));
  const dr = nights.filter((n) => n.d != null || n.r != null);
  return { nights, avg: nights.length ? nights.reduce((x, n) => x + n.s, 0) / nights.length : 0, dr: dr.length ? dr.reduce((x, n) => x + (n.d || 0) + (n.r || 0), 0) / dr.length : 0, hasDr: dr.length > 0 };
}
const hmTxt = (sec) => { const m = Math.round(sec / 60); return `${Math.floor(m / 60)} 小時 ${m % 60} 分`; };
function recoveryLines(rv) {
  const r = rhrAvg(rv), rp = rhrAvg(addDays(rv, -7)), sl = sleepStats(rv), out = [];
  if (r) out.push(`- 靜止心率：本週平均 ${r}${rp ? `（前一週 ${rp}，${r > rp ? '↑' : r < rp ? '↓' : '＝'}${r !== rp ? Math.abs(r - rp) : ''}）` : ''}；每日：${weekKeys(rv).filter((k) => data.rhr[k]).map((k) => `${md(k)} ${data.rhr[k]}`).join('、')}`);
  if (sl.nights.length) out.push(`- 睡眠：本週平均 ${hmTxt(sl.avg)}（${sl.nights.length}／7 晚有戴錶）${sl.hasDr ? `，深睡＋REM 平均 ${hmTxt(sl.dr)}` : ''}；每晚（醒來日期）：${sl.nights.map((n) => `${md(n.k)} ${hmTxt(n.s)}`).join('、')}`);
  return out;
}
function buildPrompt(rv, next, feel) {
  const s = data.set, P = paces(next);
  const w = weekOf(rv), wn = weekOf(next);
  const lines = [];
  lines.push('你是我的馬拉松教練。請審視我這週的訓練，決定下週課表要不要調整。以「不受傷、循序漸進」為最優先。', '');
  lines.push('## 基本資料');
  const prof = [s.age && `${s.age} 歲`, s.height && `${s.height} cm`, s.weight && `${s.weight} kg`].filter(Boolean).join('、');
  if (prof) lines.push(`- ${prof}`);
  lines.push(`- 目標：${s.race} 的全程馬拉松，挑戰 ${s.goal}（${fmtPace(P.goalMP)}/km）`);
  if (P.pred) lines.push(`- 最近成績：${s.recentDate} ${({ '42.195': '全馬', '21.0975': '半馬', '10': '10K' })[String(+s.recentDist)] || s.recentDist + ' km'} ${s.recentTime}（估計全馬實力 ${fmtTime(P.pred)}）`);
  lines.push(`- 輕鬆跑與 LSD 用 ${zoneTxt()}${+s.z2Lo && +s.z2Hi ? '，數字來自 Garmin 手錶設定' : ''}；Zone 3 穩定跑用 ${z3Txt()}`);
  if (s.limits) lines.push(`- 限制：${s.limits}`);
  lines.push('');
  if (w) lines.push('## 目前階段', `第 ${w.n} 週／共 ${PLAN.length} 週，${PHASES[w.phase]}${w.recovery ? '（恢復週）' : ''}，距比賽 ${diffDays(rv, s.race)} 天`, '');
  lines.push('## 近 4 週：計畫 vs 實際', '| 週（週一） | 計畫 km | 實際 km | 次數 | 最長 km | 平均心率 |', '|---|---|---|---|---|---|');
  for (let i = 3; i >= 0; i--) {
    const k = addDays(rv, -7 * i), pw = weekOf(k), a = actsIn(k);
    const hrs = a.filter((x) => x.hr); const avgHr = hrs.length ? Math.round(hrs.reduce((x, y) => x + y.hr, 0) / hrs.length) : '-';
    lines.push(`| ${k} | ${pw ? r1(kmOfDays(daysOf(pw))) : '-'} | ${r1(sumKm(a))} | ${a.length} | ${a.length ? r1(Math.max(...a.map((x) => x.km))) : '-'} | ${avgHr} |`);
  }
  const long30 = Math.max(0, ...data.acts.filter((a) => a.date > addDays(next, -30) && a.date < next).map((a) => a.km));
  lines.push('', `近 30 天最長一次：${r1(long30)} km`, '');
  lines.push('## 本週每次跑步（Garmin）', '| 日期 | 距離 km | 時間 | 配速 | 平均心率 | 最大心率 |', '|---|---|---|---|---|---|');
  const acts = actsIn(rv);
  if (!acts.length) lines.push('| （本週沒有匯入的跑步紀錄） | | | | | |');
  acts.forEach((a) => lines.push(`| ${a.date}（${DAYN[dayIdx(a.date)]}）${a.manual ? '手動' : ''} | ${r1(a.km)} | ${a.sec ? fmtTime(a.sec) : '-'} | ${a.sec ? fmtPace(a.sec / a.km) : '-'} | ${a.hr || '-'} | ${a.maxHr || '-'} |`));
  const un = unrecorded(rv, addDays(rv, 6));
  if (un.length) lines.push('', `未記錄（不確定有沒有跑）：${un.map((k) => `${k}（${DAYN[dayIdx(k)]}）`).join('、')}`);
  const ms = missIn(rv);
  if (ms.length) lines.push('', `標記沒跑：${ms.map((k) => `${k}（${DAYN[dayIdx(k)]}）`).join('、')}`);
  const rec = recoveryLines(rv);
  if (rec.length) lines.push('', '## 恢復指標（Garmin 自動同步；沒戴錶的日子沒有資料，不代表數值差）', ...rec);
  // 已被 AI 或規則調整過的週要標明，並附原始計畫，避免 AI 把調整後的版本當成原始計畫而重複減量
  const adj = (k) => { const o = data.over[k]; return o ? (o.src === 'rule' ? '規則檢查' : 'AI 審視') : ''; };
  const origLine = (pw) => `原始計畫（合計 ${r1(kmOfDays(pw.days))} km）：${pw.days.map((d, i) => `週${DAYN[i]} ${d.type === 'rest' ? '休' : `${SHORT[d.type] || d.type} ${amt(d)}`}`).join('、')}`;
  if (w) {
    lines.push('', adj(rv) ? `## 本週課表（已依${adj(rv)}調整過，合計 ${r1(kmOfDays(daysOf(w)))} km）` : '## 本週原本的課表');
    daysOf(w).forEach((d, i) => lines.push(`- 週${DAYN[i]}：${dayLine(d, addDays(rv, i))}`));
    if (adj(rv)) lines.push(origLine(w));
  }
  lines.push('', '## 我這週的感受', `身體狀況：${BODY[+(data.body[rv] || 0)]}`, ...((data.tags[rv] || []).length ? [`感受：${data.tags[rv].join('、')}`] : []), feel && feel.trim() ? feel.trim() : '（未填其他感受）', '');
  if (wn) {
    const head = `${next} 起，第 ${wn.n} 週，${PHASES[wn.phase]}${wn.recovery ? '，恢復週' : ''}`;
    lines.push(adj(next)
      ? `## 目前下週課表（${head}，已依${adj(next)}調整過，合計 ${r1(kmOfDays(daysOf(wn)))} km）`
      : `## 原訂下週課表（${head}，合計 ${r1(kmOfDays(daysOf(wn)))} km）`);
    daysOf(wn).forEach((d, i) => lines.push(`- 週${DAYN[i]}：${dayLine(d, addDays(next, i))}`));
    if (adj(next)) lines.push(origLine(wn), '這週已經調整過一次：請以上面「目前」的課表為基準重新評估，不要在已減量的版本上重複減量；若維持目前課表就原樣回傳。');
  }
  lines.push('', '## 請這樣回覆',
    '1. 簡短評估這週（3–5 點，用繁體中文）。',
    '2. 下週課表，放在 ```json 區塊，格式如下；days 依序是週一到週日共 7 天：',
    '```json',
    `{"week":"${next}","days":[{"type":"rest","km":0},{"type":"easy","km":8,"desc":"心率 ${hrCap()} 以下"},{"type":"rest","km":0},{"type":"easy","km":8},{"type":"rest","km":0},{"type":"easy","km":6},{"type":"lsd","km":16}],"note":"給我的一句提醒"}`,
    '```',
    `type 只能用：${Object.keys(TYPES).join(' ')}。desc 可省略（App 會自動產生說明）。以時間計的課可加 "min"（分鐘），km 填估計距離。`,
    '規則：週跑量比本週實際增加不超過 10%；單次最長不超過近 30 天最長一次的 110%；若有疼痛、睡眠差或心率偏高，優先減量；不需調整就照原訂課表回傳。');
  return lines.join('\n');
}

function parseReply(text) {
  const blocks = [...String(text || '').matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  const cands = blocks.length ? blocks : [String(text || '').slice(String(text || '').indexOf('{'))];
  let obj = null;
  for (const c of cands.reverse()) {
    const s = c.slice(c.indexOf('{'), c.lastIndexOf('}') + 1);
    try { const o = JSON.parse(s); if (o && Array.isArray(o.days)) { obj = o; break; } } catch (e) { /* 試下一段 */ }
  }
  if (!obj) return { error: '找不到課表 JSON。請確認貼上的回覆裡有 ```json 區塊，且包含 "days"。' };
  if (obj.days.length !== 7) return { error: `days 需要 7 天（週一到週日），回覆裡是 ${obj.days.length} 天。` };
  const days = [];
  for (const [i, d] of obj.days.entries()) {
    const type = String(d && d.type || '').trim();
    if (!TYPES[type]) return { error: `週${DAYN[i]}的 type「${type}」不認得，只能用：${Object.keys(TYPES).join(' ')}` };
    const km = type === 'rest' ? 0 : +d.km;
    if (!Number.isFinite(km) || km < 0 || km > MAX_RUN_KM) return { error: `週${DAYN[i]}的距離「${d.km}」不合理（0–${MAX_RUN_KM} km）。` };
    const o = { type, km: r1(km) };
    if (d.min != null && type !== 'rest') {
      const min = Math.round(+d.min);
      if (!Number.isFinite(min) || min < 5 || min > 300) return { error: `週${DAYN[i]}的時間「${d.min}」不合理（5–300 分）。` };
      o.min = min;
    }
    if (d.desc) o.desc = String(d.desc).slice(0, 200);
    days.push(o);
  }
  return { week: isKey(obj.week) ? obj.week : null, days, note: String(obj.note || '').slice(0, 300) };
}

function checkPlan(days, rv, next) {
  const warn = [];
  const actual = sumKm(actsIn(rv));
  const total = kmOfDays(days);
  if (actual > 0 && total > actual * 1.1 + 1) warn.push(`下週 ${r1(total)} km 比本週實際 ${r1(actual)} km 多了 ${Math.round((total / actual - 1) * 100)}%（建議 10% 內）。`);
  const long30 = Math.max(0, ...data.acts.filter((a) => a.date > addDays(next, -30) && a.date < next).map((a) => a.km));
  const longest = Math.max(0, ...days.filter((d) => d.type !== 'race').map((d) => d.km));
  if (long30 > 0 && longest > long30 * 1.1 + .5) warn.push(`最長一次 ${r1(longest)} km 超過近 30 天最長 ${r1(long30)} km 的 110%。`);
  return warn;
}


// ---------- 每週規則檢查（不用 AI，週一自動比對上週並建議本週課表） ----------
// 門檻是本 App 的保守設計（研究沒有經驗證的量化公式），與課表本身的 10%／110% 原則一致。
const BODY = ['正常', '有點痠痛', '疼痛'];
const QUALITY = ['fartlek', 'z3', 'tempo', 'interval', 'mp', 'test'];
const ruleWeeks = () => { const cur = mondayOf(todayKey()); return { rv: addDays(cur, -7), next: cur }; };
function ruleCheck(rv, next) {
  const w = weekOf(rv), wn = weekOf(next);
  if (!w || !wn) return null;
  const o = data.over[next];
  if (o && o.src !== 'rule') return { ai: true };
  const plan = daysOf(w), old = wn.days;                    // 本週以原始課表為準（避免重複套用）
  const P = kmOfDays(plan), acts = actsIn(rv), A = sumKm(acts);
  const body = +(data.body[rv] || 0);
  const c = P ? A / P : 1;
  const hi = +data.set.z2Hi || hrCap();
  const easyHr = acts.filter((a) => a.hr && ['easy', 'lsd'].includes((plan[dayIdx(a.date)] || {}).type)).map((a) => a.hr);
  const avgHr = easyHr.length ? Math.round(easyHr.reduce((x, y) => x + y, 0) / easyHr.length) : 0;
  const reasons = [];
  let cap = Infinity, noQ = false, deep = false;
  const miss = missIn(rv);
  if (P > 0 && !acts.length && !miss.length) reasons.push('上週沒有跑步紀錄。若有跑，請先到設定頁按「立即同步」或手動新增。');
  if (miss.length) reasons.push(`上週有 ${miss.length} 天沒跑（${miss.map((k) => `週${DAYN[dayIdx(k)]}`).join('、')}）：已列入完成率計算。`);
  if (body === 2) {
    cap = Math.min(cap, 0.7 * (A > 0 ? Math.min(A, P) : P)); noQ = true; deep = true;
    reasons.push('有疼痛：本週跑量減 30%、取消品質課。疼痛持續或加劇請先就醫，不要忍痛跑。');
  }
  if (P > 0 && c < 0.5) {
    cap = Math.min(cap, 0.7 * P); noQ = true; deep = true;
    reasons.push(`上週只完成 ${Math.round(c * 100)}%：本週先降到上週計畫的 70%、只跑輕鬆跑，慢慢接回。`);
  } else if (P > 0 && c < 0.8) {
    cap = Math.min(cap, P);
    reasons.push(`上週完成 ${Math.round(c * 100)}%：本週不加量（不超過上週計畫 ${r1(P)} km）。`);
  }
  if (body === 1) { cap = Math.min(cap, P || Infinity); reasons.push('有點痠痛：本週不加量，跑前充分暖身。'); }
  if (avgHr && avgHr > hi + 3) {
    cap = Math.min(cap, P || Infinity); deep = true;
    reasons.push(`輕鬆跑平均心率 ${avgHr} 高於 Zone 2 上限 ${hi}：本週不加量，輕鬆跑放慢到心率區間內（可走跑交替）。`);
  }
  const long30 = Math.max(0, ...data.acts.filter((a) => a.date > addDays(next, -30) && a.date < next).map((a) => a.km));
  const hasRace = old.some((d) => d.type === 'race');
  const t = todayKey();
  let days = old.map((d) => ({ ...d }));
  if (!hasRace) {
    const fut = (i) => addDays(next, i) >= t;
    if (noQ) days = days.map((d, i) => (fut(i) && QUALITY.includes(d.type) ? { type: 'easy', km: d.km } : d));
    const fixedKm = kmOfDays(days.filter((d, i) => !fut(i))), futKm = kmOfDays(days.filter((d, i) => fut(i)));
    const f = cap === Infinity || futKm <= 0 ? 1 : Math.min(1, Math.max(0, cap - fixedKm) / futKm);
    if (f < 1) {
      days = days.map((d, i) => {
        if (!fut(i) || d.type === 'rest') return d;
        if (d.min) { const min = Math.round(d.min * f / 5) * 5; return min < 15 ? { type: 'rest', km: 0 } : { ...d, min, km: r1(min / 8) }; }
        const km = Math.floor(d.km * f * 2) / 2;   // 無條件捨去，調整後不超過上限
        return km < 3 ? { type: 'rest', km: 0 } : { ...d, km };
      });
    }
    if (long30 > 0) {
      const lim = Math.floor(long30 * 1.1 * 2) / 2;
      let hit = false;
      days = days.map((d, i) => { if (fut(i) && !d.min && d.km > lim + 0.5) { hit = true; return { ...d, km: lim }; } return d; });
      if (hit) reasons.push(`單次距離不超過近 30 天最長 ${r1(long30)} km 的 110%（${lim} km）。`);
    }
  } else if (reasons.length) reasons.push('本週有比賽，不自動改課表；請用「AI 深入審視」或自行判斷。');
  const fmt = (d) => `${d.type}|${d.km}|${d.min || 0}`;
  const changed = days.some((d, i) => fmt(d) !== fmt(old[i]));
  return { rv, next, P, A, c, body, avgHr, miss, reasons, old, days, changed, deep };
}
function ruleNote(r) { return r.reasons.map((x) => x.split('：')[0]).join('；') || '依上週狀況調整'; }

// ---------- 畫面 ----------
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
let viewWeek = mondayOf(todayKey());
let selDay = todayKey();

const fmtDay = (d) => `${TYPES[d.type]}${d.type === 'rest' ? '' : ` ${d.min ? `${d.min} 分` : r1(d.km)}`}`;
function cmpHtml(old, days) {
  return `<table class="cmp">${days.map((d, i) => `<tr><td>${DAYN[i]}</td><td>${fmtDay(old[i])}</td><td class="${fmtDay(old[i]) !== fmtDay(d) ? 'chg' : ''}">→ ${fmtDay(d)}</td></tr>`).join('')}
      <tr><td></td><td>${r1(kmOfDays(old))} km</td><td class="chg">→ ${r1(kmOfDays(days))} km</td></tr></table>`;
}

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => { t.hidden = true; }, 3200);
}

// 週標題下方：所看那週的「前一週」Garmin 同步紀錄摘要（沒有就不顯示）
function renderGarminLast() {
  const from = addDays(viewWeek, -7);
  const g = actsIn(from).filter((a) => a.garmin);
  const rhr = rhrAvg(from), rPrev = rhrAvg(addDays(from, -7)), dRhr = rhr && rPrev ? rhr - rPrev : null;
  // 睡眠：只算有戴錶睡的晚上（日期為醒來那天），沒資料的晚上不算 0
  const { nights, avg: slp, dr: drAvg, hasDr } = sleepStats(from);
  const hm = (s) => { const m = Math.round(s / 60); return `${Math.floor(m / 60)}<small>小時</small>${m % 60}<small>分</small>`; };
  const box = $('#garminCard');
  box.hidden = !g.length && !rhr && !nights.length;
  if (box.hidden) return;
  const km = sumKm(g);
  const ts = g.filter((a) => a.sec), sec = ts.reduce((x, a) => x + a.sec, 0), tkm = sumKm(ts);
  const hs = g.filter((a) => a.hr), hw = hs.reduce((x, a) => x + (a.sec || 0), 0);
  const hr = !hs.length ? 0 : Math.round(hw ? hs.reduce((x, a) => x + a.hr * (a.sec || 0), 0) / hw : hs.reduce((x, a) => x + a.hr, 0) / hs.length);
  const mx = Math.max(0, ...g.map((a) => a.maxHr || 0));
  const cell = (v, label, cls = '') => `<div><b class="${cls}">${v}</b><i>${label}</i></div>`;
  box.innerHTML = `<div class="g-head"><svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="3"/><path d="M9 6l1-3h4l1 3M9 18l1 3h4l1-3M12 9.5V12l1.5 1.5"/></svg>上週 Garmin<span>${md(from)}–${md(addDays(from, 6))}</span></div>
    <div class="g-grid">
      ${cell(`${g.length}<small>次</small>`, '跑步')}
      ${cell(`${r1(km)}<small>km</small>`, '總距離')}
      ${cell(sec ? fmtTime(sec) : '—', '總時間')}
      ${cell(sec && tkm ? `${fmtPace(sec / tkm)}<small>/km</small>` : '—', '平均配速')}
      ${cell(hr ? `♥ ${hr}` : '—', '平均心率', 'hr')}
      ${cell(mx ? `♥ ${mx}` : '—', '最高心率', 'hr')}
      ${rhr ? `<div class="g-line g-rhr"><span><i>靜止心率</i><small>上週平均</small></span><b>${rhr}<small>bpm</small></b>${dRhr == null ? '' : `<em class="${dRhr > 0 ? 'up' : dRhr < 0 ? 'down' : ''}">${dRhr > 0 ? '↑' : dRhr < 0 ? '↓' : '＝'}${dRhr ? Math.abs(dRhr) : ''}<small>比前一週</small></em>`}</div>` : ''}
      ${nights.length ? `<div class="g-line g-sleep"><span><i>睡眠</i><small>上週平均（${nights.length}／7 晚）</small></span><b>${hm(slp)}</b>${hasDr ? `<em>${hm(drAvg)}<small class="lbl">深睡＋REM</small></em>` : ''}</div>` : ''}
    </div>`;
}

function renderWeek() {
  const w = weekOf(viewWeek);
  const s = data.set;
  $('#weekLabel').textContent = w ? `第 ${w.n} 週 · ${PHASES[w.phase]}` : (viewWeek < mondayOf(s.start) ? '計畫尚未開始' : '計畫已結束');
  const left = diffDays(todayKey(), s.race);
  $('#weekSub').textContent = `${md(viewWeek)}–${md(addDays(viewWeek, 6))}${w && w.recovery ? ' · 恢復週' : ''}${left >= 0 ? ` · 距比賽 ${left} 天` : ''}`;
  renderGarminLast();
  $('#prevWeek').disabled = !PLAN.length || viewWeek <= PLAN[0].start;
  $('#nextWeek').disabled = !PLAN.length || viewWeek >= PLAN[PLAN.length - 1].start;
  const days = w ? daysOf(w) : Array.from({ length: 7 }, () => ({ type: 'rest', km: 0 }));
  const acts = actsIn(viewWeek);
  const plan = kmOfDays(days), done = sumKm(acts);
  $('#kmText').textContent = `${r1(done)} / ${r1(plan)} km`;
  $('#kmBar').style.width = `${plan ? Math.min(100, done / plan * 100) : 0}%`;
  const t = todayKey();
  if (mondayOf(selDay) !== viewWeek) selDay = mondayOf(t) === viewWeek ? t : viewWeek;
  $('#days').innerHTML = days.map((d, i) => {
    const k = addDays(viewWeek, i);
    const a = actsOn(k);
    const cls = ['day', a.length ? 'done' : (k < t && d.type !== 'rest' ? 'miss' : ''), k === selDay ? 'sel' : '', k === t ? 'today-d' : ''].join(' ');
    return `<button class="${cls}" data-k="${k}"><div class="dn">${DAYN[i]}</div><div class="dk t-${d.type}">${d.type === 'rest' ? '休' : d.min ? `${d.min}′` : r1(d.km)}</div><div class="dt">${SHORT[d.type]}</div><i class="dot"></i>${data.edit[k] ? '<i class="ed">改</i>' : ''}</button>`;
  }).join('');
  const o = w && data.over[w.start];
  $('#weekNote').hidden = !o;
  if (o) $('#weekNote').innerHTML = `<span class="badge ai">${o.src === 'rule' ? '規則調整' : 'AI 調整'}</span> ${esc(o.note || '本週課表已依審視調整')}`;
  renderRule();
  renderAi();
  renderFill();
  renderDay(days[dayIdx(selDay)], selDay);
}

// 本週頁最上方「補記」卡片：近 7 天已過的跑步日還沒記錄時列出，可按沒跑（有跑以 Garmin 同步為主）
function renderFill() {
  const box = $('#fillCard'), t = todayKey();
  const ks = viewWeek === mondayOf(t) ? unrecorded(addDays(t, -7), addDays(t, -1)) : [];
  box.hidden = !ks.length;
  if (!ks.length) return;
  box.innerHTML = `<div class="card-title">還沒記錄的跑步（${ks.length} 天）</div>
    ${syncStale() ? '<p class="warn">⚠ Garmin 自動同步超過 3 天沒更新（見設定頁）。</p>' : ''}
    <p class="hint">有戴錶跑的，Garmin 同步後會自動補上；沒戴錶跑可用下方「手動新增跑步」，沒跑按「沒跑」。週一的上週檢查與 AI 分析會用到。</p>
    ${ks.map((k) => { const d = daysOf(weekOf(k))[dayIdx(k)]; return `<div class="fill-row"><span>週${DAYN[dayIdx(k)]} ${md(k)} · ${TYPES[d.type]} ${amt(d)}</span>
      <button class="text-btn muted" data-fill="miss" data-k="${k}">沒跑</button></div>`; }).join('')}`;
}

// 本週頁的「AI 分析時間」卡片：每週一 17:00 起到週四顯示，審視上週、調整本週；套用 AI 回覆或按「這週不用」後隱藏
function aiDue(now = new Date()) {
  const t = todayKey(), cur = mondayOf(t), i = dayIdx(t);
  if (i > 3 || (i === 0 && now.getHours() < 17)) return null;
  const rv = addDays(cur, -7);
  if (!weekOf(cur) || data.aiSkip[rv] || data.reviews.some((r) => r.week === rv)) return null;
  return { rv, next: cur };
}
function renderAi() {
  const box = $('#aiCard'), r = viewWeek === mondayOf(todayKey()) ? aiDue() : null;
  box.hidden = !r;
  if (!r) return;
  const un = unrecorded(r.rv, addDays(r.rv, 6));
  box.innerHTML = `<div class="card-title">AI 分析時間（${md(r.rv)}–${md(addDays(r.rv, 6))}）</div>
    ${un.length ? `<p class="warn">⚠ 上週還有 ${un.length} 天沒記錄，請先在上方補記，分析才準確。</p>` : ''}
    <p class="hint">1. 分享給 Claude → 2. 在 Claude 複製回覆 → 3. 回來按「貼上回覆」，確認後套用到本週。</p>
    <div class="btn-row"><button class="big-btn primary" data-ai="share">${navigator.share ? '分享給 Claude 分析' : '複製給 Claude 分析'}</button></div>
    <div class="btn-row"><button class="big-btn" data-ai="paste">貼上 Claude 的回覆</button></div>
    <div class="btn-row end"><button class="text-btn muted" data-ai="skip">這週不用</button></div>`;
}

// 本週頁的「上週檢查」卡片（只在看本週時顯示）
function renderRule() {
  const box = $('#ruleCard');
  const { rv, next } = ruleWeeks();
  const r = viewWeek === next ? ruleCheck(rv, next) : null;
  if (!r) { box.hidden = true; return; }
  box.hidden = false;
  const st = data.rule[rv];
  const head = `<div class="card-title">上週檢查（${md(rv)}–${md(addDays(rv, 6))}）</div>`;
  if (r.ai) { box.innerHTML = `${head}<p class="hint">本週已由 AI 審視調整，不再套用規則。</p>`; return; }
  const un = unrecorded(rv, addDays(rv, 6));
  const fill = un.length ? `<p class="warn">⚠ 上週還有 ${un.length} 天沒記錄（${un.map((k) => `週${DAYN[dayIdx(k)]}`).join('、')}），請先在上方補記，建議才準確。</p>` : '';
  const seg = `<div class="seg" role="group" aria-label="上週身體狀況"><span>身體狀況</span>${BODY.map((b, i) => `<button class="${r.body === i ? 'on' : ''}" data-body="${i}">${b}</button>`).join('')}</div>`;
  const sum = `<p class="rule-sum">完成 ${r1(r.A)} / ${r1(r.P)} km${r.P ? `（${Math.round(r.c * 100)}%）` : ''}${r.avgHr ? ` · 輕鬆跑平均心率 ${r.avgHr}` : ''}</p>`;
  let body;
  if (st === 'applied') body = '<p class="hint ok">✓ 已套用規則調整（全年頁可還原）。</p>';
  else if (!r.changed) body = `<p class="hint ok">✓ ${r.reasons.length ? '課表不需更動' : '上週狀況良好，照原計畫進行'}。</p>${r.reasons.map((x) => `<p class="warn">${esc(x)}</p>`).join('')}`;
  else if (st === 'skipped') body = '<p class="hint">已略過規則建議，照原計畫進行。<button class="text-btn" data-rule="reset">重新顯示</button></p>';
  else body = `${r.reasons.map((x) => `<p class="warn">⚠ ${esc(x)}</p>`).join('')}${cmpHtml(r.old, r.days)}
    <div class="btn-row end"><button class="text-btn muted" data-rule="skip">略過</button><button class="text-btn" data-rule="apply">套用到本週</button></div>`;
  const deep = r.deep && st !== 'applied' ? '<p class="hint">建議這週再用下方「AI 深入審視」請 Claude 看一次。</p>' : '';
  box.innerHTML = head + fill + sum + seg + body + deep;
}

function renderDay(d, k) {
  const t = todayKey();
  const when = k === t ? '今天' : k === addDays(t, 1) ? '明天' : k === addDays(t, -1) ? '昨天' : `週${DAYN[dayIdx(k)]}`;
  const a = actsOn(k);
  const canMark = !a.length && k <= t && d.type !== 'rest' && +d.km > 0 && !!weekOf(mondayOf(k));
  const markTxt = !canMark ? '' : data.miss[k]
    ? '<div class="d-done">已記錄：沒跑（會列入上週檢查）<button class="text-btn undo" data-mark="undo">取消</button></div>'
    : '<div class="d-mark"><button data-mark="miss">沒跑</button></div>';
  const card = $('#dayCard');
  card.className = `today${d.type === 'rest' ? ' rest' : ''}`;
  const doneTxt = a.length ? `<div class="d-done">已完成：${a.map((x) => `<div class="act">${x.manual ? `<span class="tag">${x.plan ? '照課表' : '手動'}</span>` : ''}${r1(x.km)} km${x.sec ? ` · ${fmtTime(x.sec)} · ${fmtPace(x.sec / x.km)}/km` : ''}${x.hr ? ` · 心率 ${x.hr}` : ''}<button class="del" data-del="${esc(x.id)}" aria-label="刪除這筆紀錄">×</button></div>`).join('')}</div>` : '';
  card.innerHTML = `<div class="d-when">${when} · ${md(k)}</div>
    <div class="d-title">${TYPES[d.type] || d.type}${d.type === 'rest' ? '' : ` ${amt(d)}`}</div>
    <div class="d-desc">${esc(describe(d, k))}</div>${doneTxt}${markTxt}${editBar(d, k)}`;
  renderIv(d, k);
}

// 間歇配速對照卡（使用者 2026-12-18 要求，複雜版面）：間歇跑那天顯示 400／800 m 時間，可 ± 微調，時間可直接輸入 Garmin 時間型間歇
const IV_ROWS = [270, 285, 300, 315, 330, 345, 360];   // 4:30–6:00/km，每 15 秒一列
function ivSuggest(k) { return Math.round(paces(k).interval / 5) * 5; }
function renderIv(d, k) {
  const box = $('#ivCard');
  if (d.type !== 'interval') { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = ivHtml(k);
}
// 底部「配速」分頁（使用者 2026-12-18 要求，方便隨時查詢）：同一張卡，建議值以今天為準
function renderIvTab() { $('#ivTab').innerHTML = ivHtml(todayKey()); $('#zoneGuide').innerHTML = zoneGuideHtml(); }
// 心率區間與配速的算法說明（使用者 2026-12-18 要求）：數字取自目前設定，和課表用的一致
const ZONE_USE = [
  ['恢復', '很輕鬆、呼吸平穩', '暖身、緩和、恢復期走跑', ''],
  ['有氧基礎', '能完整說話', '輕鬆跑、LSD（課表大部分在這區）', '練心肺與微血管、讓身體更會用脂肪，是全馬的地基；受傷風險低，可以累積跑量。'],
  ['有氧耐力', '只能說短句', 'Zone 3 穩定跑，接近馬拉松配速', '提高有氧能力，讓身體習慣比賽的強度。'],
  ['乳酸閾值', '有點難受、呼吸用力', '節奏跑、間歇快段的上限', '提高閾值與速度；很累，一週最多 1–2 次。'],
  ['最大強度', '衝刺、撐不久', '本計畫不刻意練', '間歇時心率別衝進這區，跑太快反而容易受傷。'],
];
function zoneGuideHtml() {
  const z = data.zones, s = data.set, P = paces(todayKey());
  let ranges;   // 每區 [下限, 上限]
  if (z) ranges = z.floors.map((f, i) => [f, i < 4 ? z.floors[i + 1] - 1 : z.max]);
  else { const [l3, h3] = z3Range(); ranges = [null, [+s.z2Lo || null, hrCap()], [l3, h3], null, null]; }
  const pct = (x) => (z && x ? `${Math.round((x / z.max) * 100)}%` : '');
  const rows = ZONE_USE.map((u, i) => {
    const r = ranges[i];
    const hr = r ? `${r[0] || ''}${r[0] ? '–' : '≤'}${r[1]}` : '—';
    return `<tr${i === 1 ? ' class="on"' : ''}><td>Z${i + 1}<small>${u[0]}</small></td><td>${hr}${z ? `<small>${pct(r[0])}–${pct(r[1])}</small>` : ''}</td><td>${u[2]}<small>${u[1]}</small></td></tr>`;
  }).join('');
  const src = z ? `來自 Garmin 手錶的跑步心率區間（${ZMETHOD[z.method] || '最大心率 %'}，最大心率 ${z.max}），每次同步自動更新。`
    : '還沒同步到 Garmin 區間，先用設定頁填的 Zone 2／Zone 3（沒填則用推算值）。';
  return `<div class="card-title">心率區間怎麼算、用來做什麼</div>
    <p class="hint">${src}Garmin 預設算法：Z1 50–60%、Z2 60–70%、Z3 70–80%、Z4 80–90%、Z5 90–100% 最大心率。</p>
    <table class="iv-table zg-table"><thead><tr><th>區間</th><th>心率</th><th>課表用在</th></tr></thead><tbody>${rows}</tbody></table>
    <ul class="zg-list">${ZONE_USE.map((u, i) => (u[3] ? `<li><b>Z${i + 1} ${u[0]}：</b>${u[3]}</li>` : '')).join('')}</ul>
    <div class="card-title">配速怎麼算</div>
    <ul class="zg-list">
      <li><b>馬拉松配速：</b>用最近成績推估全馬（Riegel 公式，指數用 1.08，因為研究發現常用的 1.06 對一般跑者推全馬太樂觀），再從目前實力逐週直線過渡到目標，比賽日剛好到目標。現在 ${fmtPace(P.mp)}/km → 目標 ${fmtPace(P.goalMP)}/km。</li>
      <li><b>節奏跑：</b>馬拉松配速快 20 秒＝${fmtPace(P.tempo)}/km。</li>
      <li><b>間歇快段：</b>馬拉松配速快 50 秒＝${fmtPace(P.interval)}/km（上方對照卡四捨五入到 5 秒）。</li>
      <li><b>輕鬆跑、LSD 不看配速只看心率：</b>天氣熱、沒睡好時同樣配速心率會變高，看心率才不會練過頭；有氧變好後，同樣心率會越跑越快。</li>
    </ul>
    <p class="hint">參考：<a href="https://www8.garmin.com/manuals/webhelp/GUID-3B607AEB-9EB5-4BF3-A38D-1F9926BB9F65/EN-US/GUID-A8716C0B-B267-4C42-B45F-B9C7928BCA19.html" target="_blank" rel="noopener">Garmin 心率區間說明</a>、<a href="https://link.springer.com/article/10.1186/s13102-016-0052-y" target="_blank" rel="noopener">Vickers & Vertosick 2016（全馬成績預測）</a>。各區用途為一般訓練原則，非醫療建議。</p>`;
}
function ivHtml(k) {
  const sug = ivSuggest(k), p = data.ivPace || sug;
  const list = IV_ROWS.includes(p) ? IV_ROWS : [...IV_ROWS, p].sort((a, b) => a - b);   // 不在表上的配速自己插一列
  const rows = list.map((s) => `<tr class="${s === p ? 'on' : ''}"><td>${fmtPace(s)}${s === p ? ' ★' : ''}</td><td>${fmtPace(s * 0.4)}</td><td>${fmtPace(s * 0.8)}</td><td>${fmtPace(s)}</td></tr>`).join('');
  return `<div class="card-title">間歇配速對照</div>
    <div class="iv-pace"><span>快段配速<small>${data.ivPace ? `已微調（建議 ${fmtPace(sug)}）` : '課表建議'}</small></span>
      <button data-iv="-5" aria-label="快 5 秒">－</button><b>${fmtPace(p)}<small>/km</small></b><button data-iv="5" aria-label="慢 5 秒">＋</button></div>
    <div class="iv-big"><div><i>400 m</i><b>${fmtPace(p * 0.4)}</b></div><div><i>800 m</i><b>${fmtPace(p * 0.8)}</b></div></div>
    <table class="iv-table"><thead><tr><th>配速</th><th>400 m</th><th>800 m</th><th>1000 m</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="hint">以上時間可直接輸入 Garmin Forerunner 265 的時間型間歇訓練設定。${data.ivPace ? '<button class="text-btn" data-iv="reset">回到建議</button>' : ''}</p>`;
}

function renderTags(rv) {
  const on = new Set(data.tags[rv] || []);
  $('#rvTags').innerHTML = FEEL.map((x) => `<button class="chip${on.has(x) ? ' on' : ''}" data-tag="${x}" aria-pressed="${on.has(x)}">${x}</button>`).join('');
}

function editBar(d, k) {
  const w = weekOf(k);
  if (!w) return '';
  const b = baseDay(k), ed = data.edit[k];
  const warn = ed && w.phase === 'recov' && !['rest', 'easy'].includes(d.type) ? '<p class="d-warn">⚠ 賽後恢復期還不建議練強度，建議改回輕鬆跑。</p>' : '';
  return `<div class="d-edit" role="group" aria-label="改這天的課表"><span>改成</span>${EDIT.map((x) => `<button class="${d.type === x ? 'on' : ''}" data-edit="${x}" aria-pressed="${d.type === x}">${x === 'rest' ? '休息' : SHORT[x]}</button>`).join('')}</div>${warn}
    ${ed ? `<div class="d-edited">已自行改過（原本：${TYPES[b.type] || b.type}${b.type === 'rest' ? '' : ` ${amt(b)}`}）<button class="text-btn undo" data-edit="undo">還原</button></div>` : ''}`;
}

function renderYear() {
  const t = todayKey(), cur = mondayOf(t);
  if (!PLAN.length) { $('#yearSummary').innerHTML = '<p class="hint">請到「設定」確認計畫開始日與比賽日期。</p>'; $('#yearList').innerHTML = ''; return; }
  const P = paces(t);
  const curW = weekOf(t);
  $('#yearSummary').innerHTML = `<div class="row-between"><span class="card-title">共 ${PLAN.length} 週 · ${md(PLAN[0].start)} 起</span><span class="kmtxt">${data.set.race}</span></div>
    <div class="phase-bar">${PLAN.map((w) => `<i style="flex:1" class="${w.start === cur ? 'on' : w.start < cur ? 'past' : ''}"></i>`).join('')}</div>
    <p class="hint">目標 ${esc(data.set.goal)}（${fmtPace(P.goalMP)}/km）· 目前估計全馬 ${P.pred ? fmtTime(P.pred) : '—'} · 本週配速跑 ${fmtPace(P.mp)}/km${curW ? ` · 目前在第 ${curW.n} 週` : ''}</p>`;
  let html = '', last = '';
  for (const w of PLAN) {
    if (w.phase !== last) {
      const ws = PLAN.filter((x) => x.phase === w.phase);
      html += `<div class="phase-h"><span>${PHASES[w.phase]}</span><span>${md(ws[0].start)}–${md(addDays(ws[ws.length - 1].start, 6))}</span></div>`;
      last = w.phase;
    }
    const days = daysOf(w), done = sumKm(actsIn(w.start));
    const tags = [w.recovery && '<span class="badge rec">恢復</span>', days.some((d) => d.type === 'test') && '<span class="badge test">檢驗</span>',
      data.over[w.start] && `<span class="badge ai">${data.over[w.start].src === 'rule' ? '規則' : 'AI'}</span>`, days.some((d) => d.type === 'race') && '<span class="badge test">比賽</span>'].filter(Boolean).join('');
    html += `<div class="wk${w.start === cur ? ' cur' : ''}" id="wk-${w.start}"><button class="wk-row" data-w="${w.start}">
      <span class="wk-n">第${w.n}週</span><span class="wk-d">${md(w.start)}–${md(addDays(w.start, 6))}${tags}</span>
      <span class="wk-km">${w.start <= cur && done ? `${r1(done)}<small> / </small>` : ''}${r1(kmOfDays(days))}<small> km</small></span></button>
      <div class="wk-days" hidden>${days.map((d, i) => `<div><span class="w">${DAYN[i]}</span><span class="t-${d.type}">${TYPES[d.type]}${d.type === 'rest' ? '' : ` ${amt(d)}`}</span></div>`).join('')}
      ${data.over[w.start] ? `<p class="hint">${data.over[w.start].src === 'rule' ? '規則' : 'AI'}：${esc(data.over[w.start].note || '')} <button class="text-btn" data-undo="${w.start}">還原原課表</button></p>` : ''}</div></div>`;
  }
  $('#yearList').innerHTML = html;
}

function renderSet() {
  const s = data.set;
  $('#sRace').value = s.race; $('#sGoal').value = s.goal; $('#sStart').value = s.start; $('#sStartKm').value = s.startKm;
  $('#sRecentDist').value = String(+s.recentDist); $('#sRecentTime').value = s.recentTime; $('#sRecentDate').value = s.recentDate;
  $('#sAge').value = s.age; $('#sHeight').value = s.height; $('#sWeight').value = s.weight; $('#sZ2Lo').value = s.z2Lo; $('#sZ2Hi').value = s.z2Hi; $('#sZ3Lo').value = s.z3Lo; $('#sZ3Hi').value = s.z3Hi; $('#sLimits').value = s.limits;
  $('#sRecov').value = String(s.recovWeeks);
  const P = paces(todayKey());
  $('#paceInfo').textContent = `估計全馬 ${P.pred ? fmtTime(P.pred) : '—'}（${fmtPace(P.curMP)}/km）→ 目標 ${fmtPace(P.goalMP)}/km。配速跑會從目前實力逐週過渡到目標；檢驗後更新成績即可。輕鬆跑與 LSD：${zoneTxt()}${+s.z2Lo && +s.z2Hi ? '' : '（請填手錶的 Zone 2 數字）'}`;
  $('#recentInfo').hidden = !s.recentAuto;
  $('#profileInfo').hidden = !data.profileAt;
  const dn = ({ '42.195': '全馬', '21.0975': '半馬', '10': '10K' })[String(+s.recentDist)] || '';
  $('#advSum').textContent = [`比賽 ${s.race}`, `目標 ${s.goal}`, s.recentTime && `實力 ${dn} ${s.recentTime}`, +s.z2Lo && +s.z2Hi && `Zone 2 ${s.z2Lo}–${s.z2Hi}`, +s.weight && `${s.weight} kg`].filter(Boolean).join(' · ');
  const z = data.zones;
  $('#zoneInfo').hidden = !z;
  if (z) $('#zoneInfo').textContent = `✓ 已依 Garmin 手錶自動更新（${md(z.at)}）：最大心率 ${z.max}${z.lthr ? `、臨界心率 ${z.lthr}` : ''}${z.rest ? `、靜止心率 ${z.rest}` : ''}，區間依${ZMETHOD[z.method] || z.method || '手錶設定'}。之後每次同步都以 Garmin 為準，在這裡手動改的數字會被覆蓋；要改請到手錶或 Garmin Connect 的心率區間設定。`;
  $('#syncPass').value = data.sync.pass;
  const st = !data.sync.pass ? '尚未設定。' : data.sync.at ? `雲端資料時間：${data.sync.at.slice(0, 16).replace('T', ' ')}${syncStale() ? '（⚠ 超過 3 天沒更新，請到 GitHub Actions 看是否失敗或 Garmin API key 過期）' : ''}` : '已設定密碼，尚未成功同步。';
  $('#syncInfo').textContent = st;
  $('#dataInfo').textContent = `已匯入 ${data.acts.length} 筆跑步，${Object.keys(data.over).length} 週經 AI 或規則調整。`;
  $('#verLine').textContent = `跑步計畫 v${VERSION}`;
}

function renderAll() { refreshPlan(); renderWeek(); renderYear(); renderSet(); renderIvTab(); }

// ---------- 事件 ----------
function bind() {
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${b.dataset.tab}`));
    if (b.dataset.tab === 'year') { renderYear(); const el = document.getElementById(`wk-${mondayOf(todayKey())}`); if (el) el.scrollIntoView({ block: 'center' }); }
    else window.scrollTo(0, 0);
  }));
  $('#prevWeek').addEventListener('click', () => { viewWeek = addDays(viewWeek, -7); renderWeek(); });
  $('#nextWeek').addEventListener('click', () => { viewWeek = addDays(viewWeek, 7); renderWeek(); });
  $('#days').addEventListener('click', (e) => { const b = e.target.closest('.day'); if (b) { selDay = b.dataset.k; renderWeek(); } });

  // 上週檢查：身體狀況、套用、略過
  $('#ruleCard').addEventListener('click', (e) => {
    const { rv, next } = ruleWeeks();
    const b = e.target.closest('[data-body]');
    if (b) {
      data.body[rv] = +b.dataset.body;
      if (data.rule[rv] === 'applied' && data.over[next] && data.over[next].src === 'rule') delete data.over[next];
      delete data.rule[rv]; save(); renderAll(); return;
    }
    const a = e.target.closest('[data-rule]');
    if (!a) return;
    if (a.dataset.rule === 'reset') delete data.rule[rv];
    if (a.dataset.rule === 'skip') data.rule[rv] = 'skipped';
    if (a.dataset.rule === 'apply') {
      const r = ruleCheck(rv, next);
      if (!r || !r.changed) return;
      data.over[next] = { days: r.days, note: ruleNote(r), at: todayKey(), src: 'rule' }; clearEdits(next);
      data.rule[rv] = 'applied';
      toast('本週課表已依規則調整');
    }
    save(); renderAll();
  });

  $('#btnImport').addEventListener('click', () => $('#csvFile').click());

  // 手動新增跑步（沒有電腦、CSV 匯不出來時的備案）
  $('#btnManual').addEventListener('click', () => {
    const f = $('#manualForm');
    f.hidden = !f.hidden;
    if (!f.hidden) {
      $('#mDate').value = selDay <= todayKey() ? selDay : todayKey();
      $('#mKm').value = ''; $('#mTime').value = ''; $('#mHr').value = ''; $('#mErr').textContent = '';
      $('#mKm').focus();
    }
  });
  $('#mCancel').addEventListener('click', () => { $('#manualForm').hidden = true; });
  $('#mSave').addEventListener('click', () => {
    const r = addManual($('#mDate').value, $('#mKm').value, $('#mTime').value, $('#mHr').value);
    if (r.error) { $('#mErr').textContent = r.error; return; }
    $('#manualForm').hidden = true;
    viewWeek = mondayOf(r.date); selDay = r.date; renderAll(); toast('已新增跑步紀錄');
  });
  ['#ivCard', '#ivTab'].forEach((id) => $(id).addEventListener('click', (e) => {
    const b = e.target.closest('[data-iv]');
    if (!b) return;
    const v = b.dataset.iv, k = id === '#ivTab' ? todayKey() : selDay;
    if (v === 'reset') data.ivPace = null;
    else { const p = Math.min(420, Math.max(210, (data.ivPace || ivSuggest(k)) + +v)); data.ivPace = p === ivSuggest(k) ? null : p; }
    save(); renderAll();
  }));
  $('#dayCard').addEventListener('click', (e) => {
    const ed = e.target.closest('[data-edit]');
    if (ed) {
      const v = ed.dataset.edit;
      if (v === 'undo' || v === baseDay(selDay).type) delete data.edit[selDay];
      else data.edit[selDay] = editDay(v, selDay);
      save(); renderAll(); toast(data.edit[selDay] ? `已改成${TYPES[v]}（AI 審視會標明）` : '已還原原課表');
      return;
    }
    const m = e.target.closest('[data-mark]');
    if (m) {
      const v = m.dataset.mark;
      if (v === 'undo') { delete data.miss[selDay]; save(); }
      else if (!markDay(selDay, v === 'done')) return;
      renderAll(); toast(v === 'done' ? '已記錄完成，匯入 Garmin 後會換成實際數據' : v === 'miss' ? '已記錄沒跑，週一的上週檢查會納入' : '已取消');
      return;
    }
    const b = e.target.closest('[data-del]');
    if (!b || !confirm('刪除這筆跑步紀錄？')) return;
    const a = data.acts.find((x) => x.id === b.dataset.del);
    if (!a) return;
    data.acts = data.acts.filter((x) => x !== a);
    if (!a.manual) data.gone.push(a.id);
    save(); renderAll(); toast('已刪除');
  });
  $('#csvFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    const text = decodeFile(await f.arrayBuffer());
    if (text == null) { $('#importInfo').textContent = '讀取失敗：檔案不是 UTF-8 或 Big5 編碼。請從 Garmin Connect 網頁重新匯出 CSV。'; return; }
    const r = importCSV(text);
    if (r.error) { $('#importInfo').textContent = `匯入失敗：${r.error}`; return; }
    $('#importInfo').textContent = `新增 ${r.add} 筆跑步${r.rep ? `（其中 ${r.rep} 筆取代手動紀錄）` : ''}，略過重複 ${r.dup} 筆、非跑步或無效 ${r.skip} 筆。${r.noType ? '（檔案沒有活動類型欄位，全部當成跑步）' : ''}`;
    toast(`匯入完成：新增 ${r.add} 筆`);
    renderAll();
  });

  // AI 審視
  let rv, next;
  $('#btnReview').addEventListener('click', () => {
    ({ rv, next } = reviewWeeks());
    $('#rvRange').textContent = `審視：${md(rv)}–${md(addDays(rv, 6))}　→　調整${tgtName(next)}：${md(next)}–${md(addDays(next, 6))}`;
    $('#rvFeel').value = data.feel[rv] || '';
    renderTags(rv);
    $('#rvReply').value = ''; $('#rvPreview').innerHTML = '';
    $('#rvPrompt').textContent = buildPrompt(rv, next, $('#rvFeel').value);
    $('#reviewSheet').hidden = false; document.body.style.overflow = 'hidden';
  });
  $('#rvClose').addEventListener('click', () => { $('#reviewSheet').hidden = true; document.body.style.overflow = ''; });
  $('#rvTags').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tag]');
    if (!b) return;
    const tg = new Set(data.tags[rv] || []), v = b.dataset.tag;
    if (tg.has(v)) tg.delete(v); else { tg.add(v); if (v === '狀況很好') FEEL.forEach((x) => x !== v && tg.delete(x)); else tg.delete('狀況很好'); }
    data.tags[rv] = FEEL.filter((x) => tg.has(x)); save(); renderTags(rv);
    $('#rvPrompt').textContent = buildPrompt(rv, next, $('#rvFeel').value);
  });
  $('#rvFeel').addEventListener('input', () => { data.feel[rv] = $('#rvFeel').value; save(); $('#rvPrompt').textContent = buildPrompt(rv, next, $('#rvFeel').value); });
  $('#rvCopy').addEventListener('click', async () => {
    const txt = buildPrompt(rv, next, $('#rvFeel').value);
    try { await navigator.clipboard.writeText(txt); toast('已複製，貼到 Claude 新對話'); } catch (e) {
      const ta = document.createElement('textarea'); ta.value = txt; document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove(); toast(ok ? '已複製，貼到 Claude 新對話' : '無法自動複製，請展開「預覽內容」手動複製');
    }
  });
  // 分享到 Claude（iPhone 分享選單）；不支援時退回複製
  if (navigator.share) $('#rvShare').hidden = false;
  $('#rvShare').addEventListener('click', async () => {
    try { await navigator.share({ text: buildPrompt(rv, next, $('#rvFeel').value) }); } catch (e) {
      if (e && e.name !== 'AbortError') toast('無法分享，請改用「複製審視內容」');
    }
  });
  // 讀取剪貼簿並直接檢查（iPhone 會跳出「貼上」小按鈕，點一下即可）
  $('#rvPaste').addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (!txt.trim()) { toast('剪貼簿是空的，請先在 Claude 複製回覆'); return; }
      $('#rvReply').value = txt; doParse();
    } catch (e) { toast('無法讀取剪貼簿，請長按下方輸入框貼上'); }
  });
  let parsed = null;
  $('#rvParse').addEventListener('click', () => doParse());
  function doParse() {
    const r = parseReply($('#rvReply').value);
    const box = $('#rvPreview');
    if (r.error) { parsed = null; box.innerHTML = `<p class="err">${esc(r.error)}</p>`; return; }
    parsed = r;
    const wn = weekOf(next);
    const old = wn ? daysOf(wn) : Array.from({ length: 7 }, () => ({ type: 'rest', km: 0 }));
    const warn = checkPlan(r.days, rv, next);
    box.innerHTML = `${r.week && r.week !== next ? `<p class="warn">回覆的週次是 ${esc(r.week)}，將套用到 ${next} 這週。</p>` : ''}
      ${cmpHtml(old, r.days)}
      ${r.note ? `<p class="hint">AI：${esc(r.note)}</p>` : ''}${warn.map((x) => `<p class="warn">⚠ ${esc(x)}</p>`).join('')}
      <button class="big-btn primary" id="rvApply">套用到${tgtName(next)}</button>`;
    $('#rvApply').addEventListener('click', () => {
      if (!parsed) return;
      data.over[next] = { days: parsed.days, note: parsed.note, at: todayKey() }; clearEdits(next);
      data.reviews.push({ week: rv, at: todayKey(), note: parsed.note });
      save(); $('#reviewSheet').hidden = true; document.body.style.overflow = '';
      const t = todayKey();
      viewWeek = next; selDay = mondayOf(t) === next ? t : next; renderAll(); toast(`${tgtName(next)}課表已更新`);
    });
  }

  $('#fillCard').addEventListener('click', (e) => {
    const b = e.target.closest('[data-fill]');
    if (!b || !markDay(b.dataset.k, b.dataset.fill === 'done')) return;
    renderAll(); toast(b.dataset.fill === 'done' ? `已記錄 ${md(b.dataset.k)} 完成` : `已記錄 ${md(b.dataset.k)} 沒跑`);
  });

  // 週一 17:00「AI 分析時間」卡片：分享／複製摘要、貼上回覆（沿用 AI 深入審視視窗檢查與套用）
  $('#aiCard').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ai]');
    const r = b && aiDue();
    if (!r) return;
    const v = b.dataset.ai;
    if (v === 'skip') { data.aiSkip[r.rv] = true; save(); renderAll(); toast('這週略過 AI 分析'); return; }
    if (v === 'paste') { $('#btnReview').click(); $('#rvPaste').click(); return; }
    const txt = buildPrompt(r.rv, r.next, data.feel[r.rv] || '');
    if (navigator.share) {
      try { await navigator.share({ text: txt }); } catch (err) { if (err && err.name !== 'AbortError') toast('無法分享，請改用「AI 深入審視」的複製'); }
      return;
    }
    try { await navigator.clipboard.writeText(txt); toast('已複製，貼到 Claude 新對話'); } catch (err) { toast('無法複製，請改用「AI 深入審視」'); }
  });

  // 全年：展開週、還原
  $('#yearList').addEventListener('click', (e) => {
    const u = e.target.closest('[data-undo]');
    if (u) { if (confirm('還原這週為原本的課表？')) { const wk = u.dataset.undo; if ((data.over[wk] || {}).src === 'rule') data.rule[addDays(wk, -7)] = 'skipped'; delete data.over[wk]; clearEdits(wk); save(); renderAll(); } return; }
    const b = e.target.closest('.wk-row');
    if (b) { const d = b.nextElementSibling; d.hidden = !d.hidden; }
  });

  // 設定
  const fields = { sRace: 'race', sGoal: 'goal', sStart: 'start', sStartKm: 'startKm', sRecentDist: 'recentDist', sRecentTime: 'recentTime', sRecentDate: 'recentDate', sAge: 'age', sHeight: 'height', sWeight: 'weight', sZ2Lo: 'z2Lo', sZ2Hi: 'z2Hi', sZ3Lo: 'z3Lo', sZ3Hi: 'z3Hi', sRecov: 'recovWeeks', sLimits: 'limits' };
  for (const [id, k] of Object.entries(fields)) {
    $(`#${id}`).addEventListener('change', (e) => {
      const v = e.target.value.trim();
      if ((k === 'goal' || k === 'recentTime') && v && !parseTime(v)) { toast('時間格式例如 4:00:00'); renderSet(); return; }
      if ((k === 'race' || k === 'start' || k === 'recentDate') && v && !isKey(v)) { renderSet(); return; }
      if (/^z[23]/.test(k) && v && !(+v >= 80 && +v <= 200)) { toast('心率請填 80–200'); renderSet(); return; }
      data.set[k] = k === 'recentDist' || k === 'recovWeeks' ? +v : v;
      if (k.startsWith('recent')) delete data.set.recentAuto;
      if (k === 'z2Lo' || k === 'z2Hi') {
        const lo = +data.set.z2Lo, hi = +data.set.z2Hi;
        if (lo && hi && lo >= hi) toast('Zone 2 下限要小於上限');
      }
      if (k === 'z3Lo' || k === 'z3Hi') {
        const lo = +data.set.z3Lo, hi = +data.set.z3Hi;
        if (lo && hi && lo >= hi) toast('Zone 3 下限要小於上限');
      }
      save(); renderAll(); toast('已儲存');
    });
  }
  $('#syncPass').addEventListener('change', (e) => { data.sync.pass = e.target.value; data.sync.checked = 0; save(); renderSet(); });
  $('#btnSync').addEventListener('click', async () => {
    data.sync.pass = $('#syncPass').value; save();
    $('#syncInfo').textContent = '同步中…';
    const r = await syncGarmin(true);
    renderAll();
    toast(r.error || `同步完成：新增 ${r.add} 筆${r.rep ? `，${r.rep} 筆照課表紀錄換成實際數據` : ''}`);
  });
  $('#btnExport').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify({ ...data, sync: { ...data.sync, pass: '' } }, null, 1)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `跑步計畫備份_${todayKey()}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });
  $('#btnRestore').addEventListener('click', () => $('#jsonFile').click());
  $('#jsonFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try {
      const d = JSON.parse(decodeFile(await f.arrayBuffer()) || '');
      if (!d || !d.set) throw new Error('不是跑步計畫的備份檔');
      if (!confirm('匯入備份會取代目前所有資料，確定嗎？')) return;
      localStorage.setItem(KEY, JSON.stringify(d)); data = load(); renderAll(); toast('已匯入備份');
    } catch (err) { toast(`匯入失敗：${err.message}`); }
  });
  $('#btnClear').addEventListener('click', () => {
    if (!confirm('清除所有資料（匯入的跑步、AI 調整、設定）？此動作無法復原，建議先匯出備份。')) return;
    data = blank(); save(); renderAll(); toast('已清除');
  });
}

bind();
renderAll();
// App 一直開著或從背景切回來時，重新判斷「AI 分析時間」卡片（例如週一過了 17:00）
document.addEventListener('visibilitychange', () => { if (!document.hidden) { renderAll(); autoSync(); } });
autoSync();
setInterval(() => { if (!document.hidden) renderAi(); }, 60000);
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
