// Popup: reads storage and listens to storage.onChanged; every change is requested from background.js by message.

const CIRCUMFERENCE = 2 * Math.PI * 120;
const DAY_MS = 86400000;
const DEFAULT_SETTINGS = { work: 25, short: 5, long: 15, preEndDelta: 1 };
const MODE_LABEL = { work: 'Work', short_break: 'Short Break', long_break: 'Long Break' };
const TAG_TEXT = { normal: 'Normal', focused: 'Focused' };
const STATUS_TEXT = { completed: 'Completed', skipped: 'SKIPPED', interrupted: 'INTERRUPTED', running: 'ACTIVE', paused: 'Paused' };
const SAVED_STATUSES = new Set(['completed', 'skipped', 'interrupted']);
const NAV_TODAY = { day: 'Today', week: 'This Week', month: 'This Month' };
const MARKERS = '<div class="mark q1"></div><div class="mark q2"></div><div class="mark q3"></div>';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const els = {
    ring: $('.progress-ring'),
    timerText: $('.timer-text'),
    modeText: $('.mode-text'),
    modeToggle: $('#mode-toggle'),
    modeLabel: $('#mode-label'),
    btn: { start: $('#btn-start'), pause: $('#btn-pause'), resume: $('#btn-resume'), stop: $('#btn-stop'), skip: $('#btn-skip') },
    inputs: { work: $('#sets-work'), short: $('#sets-short'), long: $('#sets-long'), preEndDelta: $('#sets-pre-end') },
    durations: $('#settings-durations'),
    saveStatus: $('#save-status'),
    dataStatus: $('#data-status'),
    fileImport: $('#file-import')
};

const state = { settings: { ...DEFAULT_SETTINGS }, timer: null, history: null };
state.timer = normTimer(null);
const offsets = { day: 0, week: 0, month: 0 };
let activeTab = 'timer';
let tickId = 0;
let syncedFor = 0;

// ---- Messaging ----

async function send(action, payload) {
    try {
        return (await chrome.runtime.sendMessage({ action, payload })) || { ok: false, error: 'No response from the background.' };
    } catch (err) {
        return { ok: false, error: err.message };
    }
}

// ---- State normalisation (storage is untrusted: coerce numbers, map strings through lookups) ----

function normSettings(s) {
    const out = {};
    for (const key in DEFAULT_SETTINGS) out[key] = Number(s?.[key]) || DEFAULT_SETTINGS[key];
    return out;
}

function normTimer(t) {
    const o = t && typeof t === 'object' ? t : {};
    return {
        mode: MODE_LABEL[o.mode] ? o.mode : 'work',
        mode_type: o.mode_type === 'focused' ? 'focused' : 'normal',
        pomodoro_count: Number(o.pomodoro_count) || 0,
        running: o.running === true,
        startTime: Number(o.startTime) || 0,
        targetTime: Number(o.targetTime) || 0,
        duration: o.duration === undefined ? state.settings.work * 60000 : Number(o.duration) || 0
    };
}

function normHistory(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const h of list) {
        if (!h || typeof h !== 'object' || !MODE_LABEL[h.type]) continue;
        const start = Number(h.start);
        if (!Number.isFinite(start) || start <= 0) continue;
        out.push({
            start,
            end: Number(h.end) || start,
            duration: Math.max(0, Math.floor(Number(h.duration) || 0)),
            type: h.type,
            mode_type: h.mode_type === 'focused' ? 'focused' : 'normal',
            status: SAVED_STATUSES.has(h.status) ? h.status : 'completed'
        });
    }
    return out.sort((a, b) => a.start - b.start);
}

// ---- Timer tab ----

function renderClock() {
    const t = state.timer;
    const focused = t.mode_type === 'focused';
    let ms;
    if (focused) ms = t.running && t.startTime ? Math.max(0, Date.now() - t.startTime) : 0;
    else ms = t.running && t.targetTime ? Math.max(0, t.targetTime - Date.now()) : t.duration;

    const ready = !t.running && t.mode === 'work' && (focused || t.pomodoro_count === 0);
    const secs = Math.floor(ms / 1000);
    els.timerText.textContent = ready ? 'Ready' : fmtMS(secs);

    const fraction = focused || !t.duration ? 1 : Math.min(1, ms / t.duration);
    els.ring.style.strokeDashoffset = CIRCUMFERENCE * (1 - fraction);
}

function renderTimer() {
    const t = state.timer;
    const focused = t.mode_type === 'focused';
    els.modeToggle.checked = focused;
    els.modeLabel.textContent = focused ? 'Focused Mode' : 'Normal Mode';
    els.modeText.textContent = focused && t.mode === 'short_break' ? 'Break (Paused)' : MODE_LABEL[t.mode];
    els.ring.dataset.mode = t.mode;

    const visible = {
        start: !t.running,
        pause: t.running && focused && t.mode === 'work',
        resume: t.running && focused && t.mode !== 'work',
        stop: t.running,
        skip: t.running && !focused
    };
    for (const name in visible) els.btn[name].classList.toggle('hidden', !visible[name]);

    els.durations.classList.toggle('hidden', focused);
    renderClock();
}

// Tick only while a session runs and the popup is visible; no polling of storage.
function tick() {
    renderClock();
    const t = state.timer;
    if (t.mode_type === 'normal' && t.targetTime && Date.now() >= t.targetTime && syncedFor !== t.targetTime) {
        syncedFor = t.targetTime;
        send('sync');
    }
}

function syncTicker() {
    const wanted = state.timer.running && !document.hidden;
    if (wanted && !tickId) tickId = setInterval(tick, 1000);
    else if (!wanted && tickId) {
        clearInterval(tickId);
        tickId = 0;
    }
}

for (const [name, action] of [['start', 'start_timer'], ['stop', 'stop_timer'], ['skip', 'skip_timer'], ['pause', 'pause_timer'], ['resume', 'resume_timer']]) {
    els.btn[name].addEventListener('click', () => send(action));
}

els.modeToggle.addEventListener('change', async () => {
    const focused = els.modeToggle.checked;
    if (state.timer.running && !confirm('Switching modes will stop the current session. Continue?')) {
        renderTimer();
        return;
    }
    const res = await send('set_mode_type', focused ? 'focused' : 'normal');
    if (!res.ok) renderTimer();
});

$('#btn-info').addEventListener('click', () => chrome.runtime.openOptionsPage());

// ---- Formatting and aggregation helpers ----

const pad = (n) => String(n).padStart(2, '0');
const fmtMS = (secs) => `${pad(Math.floor(secs / 60))}:${pad(secs % 60)}`;
const fmtHMS = (secs) => `${pad(Math.floor(secs / 3600))}:${fmtMS(secs % 3600)}`;
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const fmtMonthDay = (d) => d.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
const dayStart = (d, n = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const secOfDay = (ts) => {
    const d = new Date(ts);
    return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
};
const mondayIndex = (d) => (d.getDay() + 6) % 7;

// History in [from, to) plus the running work session, sorted by start.
function sessionsBetween(from, to) {
    const list = state.history.filter((h) => h.start >= from && h.start < to);
    const t = state.timer;
    if (t.running && t.mode === 'work' && t.startTime >= from && t.startTime < to) {
        const end = Math.min(Date.now(), t.targetTime || Infinity);
        list.push({
            start: t.startTime,
            end,
            duration: Math.max(0, Math.floor((end - t.startTime) / 1000)),
            type: 'work',
            mode_type: t.mode_type,
            status: 'running'
        });
    }
    return list.sort((a, b) => a.start - b.start);
}

function workStats(list) {
    const work = list.filter((h) => h.type === 'work');
    return { count: work.length, secs: work.reduce((sum, h) => sum + h.duration, 0) };
}

// Bar position uses local time of day and is clipped at the end of the track.
function barHtml(h, cls) {
    const left = secOfDay(h.start) / 864;
    const width = Math.min(Math.max(h.duration / 864, 0.5), 100 - left);
    return `<div class="bar ${cls}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%"></div>`;
}

function navHtml(view, label, sub = '') {
    const today = offsets[view] ? `<button class="nav-today" data-nav="today">${NAV_TODAY[view]}</button>` : '';
    return `<div class="nav">${today}
        <div class="nav-row">
            <button class="nav-arrow" data-nav="prev">&lt;</button>
            <div class="nav-label nav-${view}">${label}</div>
            <button class="nav-arrow" data-nav="next">&gt;</button>
        </div>
        ${sub ? `<div class="nav-sub">${sub}</div>` : ''}</div>`;
}

function summaryHtml(count, secs, tone) {
    const total = `${pad(Math.floor(secs / 3600))}:${pad(Math.floor((secs % 3600) / 60))}<small>:${pad(secs % 60)}</small>`;
    return `<div class="summary">
        <div class="summary-ring ${tone}"><div class="summary-count">${count}</div></div>
        <div class="summary-total">${total}</div></div>`;
}

// ---- Recap views (each returns the inner HTML of its container) ----

function recapItemHtml(h) {
    const status = h.status === 'completed' && h.mode_type === 'focused' ? 'paused' : h.status;
    return `<div class="rec-item">
        <div class="rec-dot"></div>
        <div class="rec-top">
            <div class="rec-time">${fmtTime(h.start)} - ${fmtTime(h.end)}</div>
            <div><span class="tag tag-${h.mode_type}">${TAG_TEXT[h.mode_type]}</span></div>
        </div>
        <div class="rec-dur">${fmtMS(h.duration)}</div>
        <div class="rec-status st-${status}">${STATUS_TEXT[status]}</div></div>`;
}

function renderDay() {
    const date = dayStart(new Date(), offsets.day);
    const work = sessionsBetween(date.getTime(), dayStart(date, 1).getTime()).filter((h) => h.type === 'work');
    const { count, secs } = workStats(work);
    const now = offsets.day === 0 ? `<div class="mark now" style="left:${(secOfDay(Date.now()) / 864).toFixed(3)}%"></div>` : '';
    const label = date.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const items = work.map(recapItemHtml).join('') || '<div class="rec-empty">No work sessions today.</div>';

    return `${navHtml('day', label)}
        ${summaryHtml(count, secs, 'blue')}
        <div class="overview">
            <div class="section-title mb-5">Day overview</div>
            <div class="moons"><span>🌙</span><span>☀️</span><span>🌙</span></div>
            <div class="track track-day">${MARKERS}${work.map((h) => barHtml(h, 'bar-day')).join('')}${now}</div>
        </div>
        <div class="section-title mb-15">Pomodoro recap</div>
        <div class="rec-list">${items}</div>`;
}

function renderWeek() {
    const today = new Date();
    const days = Array.from({ length: 7 }, (_, i) =>
        new Date(today.getFullYear(), today.getMonth(), today.getDate() + offsets.week * 7 - mondayIndex(today) + i));
    const list = sessionsBetween(days[0].getTime(), dayStart(days[6], 1).getTime());
    const { count, secs } = workStats(list);

    // ISO week number and week-year come from the Thursday of the week.
    const thursday = Date.UTC(days[0].getFullYear(), days[0].getMonth(), days[0].getDate() + 3);
    const isoYear = new Date(thursday).getUTCFullYear();
    const weekNo = Math.ceil(((thursday - Date.UTC(isoYear, 0, 1)) / DAY_MS + 1) / 7);
    const label = `Week ${weekNo} <span class="nav-year">${isoYear}</span>`;

    const rows = days.map((d) => {
        const from = d.getTime();
        const mine = list.filter((h) => h.start >= from && h.start < dayStart(d, 1).getTime());
        const daySecs = workStats(mine).secs;
        const bars = mine.map((h) => barHtml(h, h.type === 'work' ? 'bar-work' : 'bar-break')).join('');
        return `<div class="week-row">
            <div class="week-num">${d.getDate()}</div>
            <div class="track track-week">${MARKERS}${bars}</div>
            <div class="week-dur">${daySecs ? fmtHMS(daySecs) : ''}</div></div>`;
    }).join('');

    return `${navHtml('week', label, `${fmtMonthDay(days[0])} - ${fmtMonthDay(days[6])}`)}
        ${summaryHtml(count, secs, 'lime')}
        <div class="week-moons"><span>🌙</span><span>☀️</span><span>🌙</span></div>
        <div class="week-days">${rows}</div>`;
}

function renderMonth() {
    const now = new Date();
    const first = new Date(now.getFullYear(), now.getMonth() + offsets.month, 1);
    const next = new Date(first.getFullYear(), first.getMonth() + 1, 1);
    const last = dayStart(next, -1);
    const list = sessionsBetween(first.getTime(), next.getTime());
    const { count, secs } = workStats(list);

    let rows = '';
    for (let weekStart = dayStart(first, -mondayIndex(first)); weekStart <= last; weekStart = dayStart(weekStart, 7)) {
        const weekEnd = dayStart(weekStart, 6);
        // Clip the row to the days that belong to this month.
        const from = weekStart < first ? first : weekStart;
        const to = weekEnd > last ? last : weekEnd;
        const weekSecs = workStats(list.filter((h) => h.start >= from.getTime() && h.start < dayStart(to, 1).getTime())).secs;
        const left = (mondayIndex(from) / 7) * 100;
        const width = ((mondayIndex(to) - mondayIndex(from) + 1) / 7) * 100;
        rows += `<div class="wk">
            <div class="wk-bar" style="left:${left}%;width:${width}%">
                ${weekSecs ? '<div class="wk-hl"></div>' : ''}
                ${from === weekStart ? `<span class="wk-date wk-start">${from.getDate()}</span>` : ''}
                ${to === weekEnd ? `<span class="wk-date wk-end">${to.getDate()}</span>` : ''}
            </div>
            <div class="wk-dur"><span>${weekSecs ? fmtHMS(weekSecs) : ''}</span></div></div>`;
    }

    return `${navHtml('month', first.toLocaleString('default', { month: 'long', year: 'numeric' }))}
        ${summaryHtml(count, secs, 'lime')}
        <div class="section-title mb-10">Month overview</div>
        <div class="dow-row">${[...'MTWTFSS'].map((c) => `<span>${c}</span>`).join('')}</div>
        <div class="month-rows">${rows}</div>`;
}

const VIEWS = {
    day: { el: $('#day-timeline'), render: renderDay },
    week: { el: $('#week-chart'), render: renderWeek },
    month: { el: $('#month-chart'), render: renderMonth }
};

// History is read from storage once, then kept current by storage.onChanged.
async function refreshRecap() {
    const name = activeTab;
    const view = VIEWS[name];
    if (!view) return;
    if (!state.history) {
        const list = normHistory((await chrome.storage.local.get('history')).history);
        state.history ??= list; // keep a newer list that storage.onChanged set meanwhile
    }
    if (activeTab !== name) return;
    view.el.innerHTML = `<div class="view">${view.render()}</div>`;
}

for (const [name, view] of Object.entries(VIEWS)) {
    view.el.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-nav]');
        if (!btn) return;
        const step = { prev: -1, next: 1 }[btn.dataset.nav];
        offsets[name] = step ? offsets[name] + step : 0;
        refreshRecap();
    });
}

// ---- Settings tab ----

function setStatus(el, text, isError = false) {
    el.textContent = text;
    el.classList.toggle('error', isError);
}

function fillSettings(settings) {
    for (const key in els.inputs) els.inputs[key].value = settings[key];
}

$('#btn-save').addEventListener('click', async () => {
    const payload = {};
    for (const key in els.inputs) payload[key] = els.inputs[key].value;
    const res = await send('save_settings', payload);
    if (!res.ok) return setStatus(els.saveStatus, `Could not save settings: ${res.error}`, true);
    state.settings = normSettings(res.settings);
    fillSettings(state.settings);
    setStatus(els.saveStatus, res.appliesNext ? 'Settings saved. New durations apply from the next session.' : 'Settings saved.');
});

$('#btn-export').addEventListener('click', async () => {
    const data = await chrome.storage.local.get(null);
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `pomodoro-history-${new Date().toISOString().split('T')[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
});

$('#btn-import-trigger').addEventListener('click', () => els.fileImport.click());

els.fileImport.addEventListener('change', async () => {
    const file = els.fileImport.files[0];
    els.fileImport.value = '';
    if (!file) return;

    let history;
    try {
        history = JSON.parse(await file.text())?.history;
    } catch {
        return setStatus(els.dataStatus, 'Could not read the file: it is not valid JSON.', true);
    }
    if (!Array.isArray(history)) return setStatus(els.dataStatus, 'Invalid file format: No history found.', true);

    const res = await send('import_history', history);
    if (!res.ok) return setStatus(els.dataStatus, `Import failed: ${res.error}`, true);
    const skipped = [[res.duplicates, 'duplicate'], [res.invalid, 'invalid'], [res.tooOld, 'too old']]
        .filter(([n]) => n > 0)
        .map(([n, what]) => `${n} ${what}`);
    const plural = res.added === 1 ? '' : 's';
    setStatus(els.dataStatus, `Imported ${res.added} new session${plural}.${skipped.length ? ` Skipped: ${skipped.join(', ')}.` : ''}`);
});

$('#btn-reset-history').addEventListener('click', async () => {
    if (!confirm('Are you sure you want to delete ALL history? This cannot be undone.')) return;
    const res = await send('reset_history');
    if (!res.ok) return setStatus(els.dataStatus, `Could not clear history: ${res.error}`, true);
    setStatus(els.dataStatus, 'History cleared.');
});

// ---- Tabs ----

function showTab(name) {
    activeTab = name;
    $$('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $$('.tab-content').forEach((c) => c.classList.toggle('active', c.id === `tab-${name}`));
    if (name === 'settings') {
        fillSettings(state.settings);
        setStatus(els.saveStatus, '');
        setStatus(els.dataStatus, '');
    }
    refreshRecap();
}

$$('.tab-btn').forEach((btn) => btn.addEventListener('click', () => showTab(btn.dataset.tab)));

// ---- Live updates and startup ----

chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.settings) state.settings = normSettings(changes.settings.newValue);
    if (changes.timer) {
        state.timer = normTimer(changes.timer.newValue);
        renderTimer();
        syncTicker();
    }
    if (changes.history) state.history = normHistory(changes.history.newValue);
    if (changes.history || changes.timer) refreshRecap();
});

document.addEventListener('visibilitychange', () => {
    syncTicker();
    if (!document.hidden) renderClock();
});

(async () => {
    const data = await chrome.storage.local.get(['timer', 'settings']);
    state.settings = normSettings(data.settings);
    state.timer = normTimer(data.timer);
    renderTimer();
    syncTicker();
    send('sync');
})();
