// Background service worker. Single writer of chrome.storage.local; the popup
// only reads storage and asks for changes by message. Every handler runs through
// one queue so read-modify-write sequences never interleave.

// --- Constants ---------------------------------------------------------------
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const RETENTION_MS = 365 * DAY;
const LATE_MS = 2 * MIN; // finished this long ago or more: the user was away, do not auto-continue
const ALARM_END = 'timer_end';
const ALARM_WARN = 'pre_end_warning';
const NOTIFICATION_ID = 'pmd-segment-end';

const LIMITS = { work: [1, 240, 25], short: [1, 120, 5], long: [1, 120, 15], preEndDelta: [1, 60, 1] }; // [min, max, default]
const MODES = ['work', 'short_break', 'long_break'];
const MODE_TYPES = ['normal', 'focused'];
const STATUSES = ['completed', 'skipped', 'interrupted'];
const SETTING_OF_MODE = { work: 'work', short_break: 'short', long_break: 'long' };
const NOTICE_FOR_NEXT = {
    short_break: 'Work session complete. Short break started.',
    long_break: 'Work session complete. Long break started.',
    work: 'Break over. Work session started.'
};

// --- Pure helpers ------------------------------------------------------------
// Missing, empty or non-numeric values fall back to `base` (the current settings
// when saving, so a cleared field keeps its value) and then to the default.
function sanitizeSettings(raw, base = null) {
    const out = {};
    for (const [key, [min, max, fallback]] of Object.entries(LIMITS)) {
        const v = raw?.[key];
        const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
        out[key] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : (base?.[key] ?? fallback);
    }
    return out;
}

function durationFor(mode, settings) {
    return settings[SETTING_OF_MODE[mode]] * MIN;
}

function readyTimer(modeType, settings) {
    return {
        mode: 'work',
        mode_type: modeType,
        pomodoro_count: 0,
        running: false,
        startTime: null,
        targetTime: null,
        duration: modeType === 'normal' ? durationFor('work', settings) : 0
    };
}

function nextSegment({ mode, pomodoro_count }) {
    if (mode !== 'work') return { mode: 'work', count: pomodoro_count };
    const count = pomodoro_count + 1;
    return count >= 4 ? { mode: 'long_break', count: 0 } : { mode: 'short_break', count };
}

const isRunningNormal = (t) => t.running && t.mode_type === 'normal';
const hasPassed = (t, now) => Number.isFinite(t.targetTime) && now >= t.targetTime;

// Returns a clean history entry (only the six known fields) or null if invalid.
// The duration is derived from start/end (exports always agree), so a hand-edited
// file cannot inject absurd totals; entries ending more than a day ahead are rejected.
function validateEntry(e, now) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
    const { start, end, type, status } = e;
    const modeType = e.mode_type === undefined ? 'normal' : e.mode_type;
    if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(end) || end < start || end > now + DAY) return null;
    if (!MODES.includes(type) || !STATUSES.includes(status) || !MODE_TYPES.includes(modeType)) return null;
    return { start, end, duration: Math.floor((end - start) / 1000), type, mode_type: modeType, status };
}

// --- Storage -----------------------------------------------------------------
// Loads defensively. `dirty` lists extra keys to write on commit; the timer is
// written only when it differs from what was stored.
async function load() {
    const raw = await chrome.storage.local.get(['settings', 'timer']);
    const settings = sanitizeSettings(raw.settings);
    const t = raw.timer;
    const valid = t && typeof t === 'object' && MODES.includes(t.mode) && MODE_TYPES.includes(t.mode_type);
    const countOk = valid && Number.isInteger(t.pomodoro_count) && t.pomodoro_count >= 0;
    return {
        raw,
        now: Date.now(),
        settings,
        timer: valid ? (countOk ? t : { ...t, pomodoro_count: 0 }) : readyTimer('normal', settings),
        history: null, // see loadHistory()
        timerJson: JSON.stringify(raw.timer),
        dirty: new Set()
    };
}

// History holds up to a year of sessions, so only the paths that record or
// rewrite it read it; alarms, start and the popup's sync usually never do.
async function loadHistory(s) {
    if (s.history) return;
    const { history } = await chrome.storage.local.get('history');
    s.historyMissing = !Array.isArray(history);
    s.history = s.historyMissing ? [] : history;
}

async function commit(s) {
    const out = {};
    if (JSON.stringify(s.timer) !== s.timerJson) out.timer = s.timer;
    for (const key of s.dirty) out[key] = s[key];
    if (!Object.keys(out).length) return;
    await chrome.storage.local.set(out);
    s.timerJson = JSON.stringify(s.timer);
    s.dirty.clear();
}

function record(s, status, end) {
    const { timer } = s;
    const duration = Math.floor((end - timer.startTime) / 1000);
    if (!(duration >= 1)) return; // also rejects a missing startTime (NaN)
    s.history.push({ start: timer.startTime, end, duration, type: timer.mode, mode_type: timer.mode_type, status });
    s.dirty.add('history');
}

// Records the segment the user is ending by hand (stop, mode switch).
async function recordInterrupted(s) {
    const { timer, now } = s;
    if (!timer.running) return;
    await loadHistory(s);
    if (isRunningNormal(timer) && hasPassed(timer, now)) record(s, 'completed', timer.targetTime);
    else record(s, 'interrupted', now);
}

function prune(s) {
    const cutoff = s.now - RETENTION_MS;
    const kept = s.history.filter((h) => h && h.start > cutoff);
    if (kept.length === s.history.length) return;
    s.history = kept;
    s.dirty.add('history');
}

// --- Serial queue ------------------------------------------------------------
let queue = Promise.resolve();

function enqueue(task) {
    const run = queue.then(task);
    queue = run.catch(() => { });
    return run;
}

const runEvent = (task) => enqueue(task).catch((e) => console.error(e));

// --- Alarms ------------------------------------------------------------------
function clearAlarms() {
    return Promise.all([chrome.alarms.clear(ALARM_END), chrome.alarms.clear(ALARM_WARN)]);
}

async function scheduleAlarms(s) {
    const { targetTime } = s.timer;
    await chrome.alarms.create(ALARM_END, { when: targetTime });
    const warnAt = targetTime - s.settings.preEndDelta * MIN;
    if (warnAt > s.now) await chrome.alarms.create(ALARM_WARN, { when: warnAt });
    else await chrome.alarms.clear(ALARM_WARN);
}

// --- Audio (offscreen document exists only while a sound plays) --------------
let creating = null;

function ensureOffscreen() {
    creating ??= (async () => {
        if (await chrome.offscreen.hasDocument()) return;
        await chrome.offscreen.createDocument({
            url: 'offscreen.html',
            reasons: ['AUDIO_PLAYBACK'],
            justification: 'Play timer sounds'
        });
    })().finally(() => { creating = null; });
    return creating;
}

// Fire and forget: a failed sound must never break a state change.
async function sound(action) {
    try {
        if (action === 'stop_clock') {
            if (creating) await creating;
            if (!(await chrome.offscreen.hasDocument())) return; // nothing is playing
        } else {
            await ensureOffscreen();
        }
        await chrome.runtime.sendMessage({ target: 'offscreen', action });
    } catch { /* no receiver or creation failed */ }
}

// --- State transitions -------------------------------------------------------
// Moves a normal timer to the following segment, running from `s.now` or idle.
function advance(s, status, end, run) {
    record(s, status, end);
    const next = nextSegment(s.timer);
    const duration = durationFor(next.mode, s.settings);
    s.timer = {
        mode: next.mode,
        mode_type: 'normal',
        pomodoro_count: next.count,
        running: run,
        startTime: run ? s.now : null,
        targetTime: run ? s.now + duration : null,
        duration
    };
}

async function complete(s) {
    const onTime = s.now - s.timer.targetTime <= LATE_MS;
    await loadHistory(s);
    advance(s, 'completed', s.timer.targetTime, onTime);
    await commit(s);
    if (!onTime) {
        await clearAlarms();
        sound('stop_clock');
        return;
    }
    await scheduleAlarms(s);
    sound('play_chime');
    sound('stop_clock');
    // Not awaited: the state change is done, and a stuck notification must not hold the queue.
    chrome.notifications.create(NOTIFICATION_ID, {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: 'Po-My-Doro',
        message: NOTICE_FOR_NEXT[s.timer.mode],
        silent: true
    }).catch(console.error);
}

async function start(s) {
    const { timer, now } = s;
    if (timer.running) return;
    const normal = timer.mode_type === 'normal';
    const duration = normal ? durationFor(timer.mode, s.settings) : 0;
    s.timer = { ...timer, running: true, startTime: now, targetTime: normal ? now + duration : null, duration };
    await commit(s);
    if (normal) await scheduleAlarms(s);
    if (timer.mode === 'work' && timer.pomodoro_count === 0) sound('play_clock');
}

async function stop(s) {
    await recordInterrupted(s);
    s.timer = readyTimer(s.timer.mode_type, s.settings);
    await commit(s);
    await clearAlarms();
    sound('stop_clock');
}

async function skip(s) {
    const { timer, now } = s;
    if (!isRunningNormal(timer)) return;
    const passed = hasPassed(timer, now);
    await loadHistory(s);
    advance(s, passed ? 'completed' : 'skipped', passed ? timer.targetTime : now, true);
    await commit(s);
    await scheduleAlarms(s);
}

// Focused mode: work and break are the same toggle, `from` is the segment being left.
function focusedSwitch(from) {
    return async (s) => {
        const { timer, now } = s;
        if (!(timer.running && timer.mode_type === 'focused' && (timer.mode === 'work') === (from === 'work'))) return;
        await loadHistory(s);
        record(s, 'completed', now);
        s.timer = { ...timer, mode: from === 'work' ? 'short_break' : 'work', startTime: now };
        await commit(s);
    };
}

async function setModeType(s, type) {
    if (!MODE_TYPES.includes(type) || type === s.timer.mode_type) return;
    await recordInterrupted(s);
    s.timer = readyTimer(type, s.settings);
    await commit(s);
    await clearAlarms();
    sound('stop_clock');
}

async function saveSettings(s, payload) {
    s.settings = sanitizeSettings(payload, s.settings);
    s.dirty.add('settings');
    const { timer } = s;
    if (!timer.running && timer.mode_type === 'normal') {
        s.timer = { ...timer, duration: durationFor(timer.mode, s.settings) };
    }
    await commit(s);
    return { settings: s.settings, appliesNext: timer.running };
}

async function importHistory(s, payload) {
    if (!Array.isArray(payload)) throw new Error('The file has no history list.');
    await loadHistory(s);
    const cutoff = s.now - RETENTION_MS;
    const seen = new Set(s.history.map((h) => h.start));
    const result = { added: 0, duplicates: 0, invalid: 0, tooOld: 0 };
    const fresh = [];
    for (const raw of payload) {
        const entry = validateEntry(raw, s.now);
        if (!entry) result.invalid++;
        else if (entry.start <= cutoff) result.tooOld++;
        else if (seen.has(entry.start)) result.duplicates++;
        else {
            seen.add(entry.start);
            fresh.push(entry);
        }
    }
    result.added = fresh.length;
    if (fresh.length) {
        s.history = [...s.history, ...fresh].sort((a, b) => a.start - b.start);
        s.dirty.add('history');
        await commit(s);
    }
    return result;
}

async function resetHistory(s) {
    await loadHistory(s);
    if (!s.history.length) return;
    s.history = [];
    s.dirty.add('history');
    await commit(s);
}

// Brings alarms and a stale timer in line with the clock. Chrome may drop alarms
// on extension update or browser restart, so this keeps a running timer alive.
async function reconcile(s) {
    if (!isRunningNormal(s.timer)) return void await clearAlarms();
    const { timer } = s;
    if (!Number.isFinite(timer.targetTime)) {
        if (Number.isFinite(timer.startTime) && Number.isFinite(timer.duration)) {
            s.timer = { ...timer, targetTime: timer.startTime + timer.duration };
        } else {
            s.timer = readyTimer('normal', s.settings);
            await commit(s);
            return void await clearAlarms();
        }
    }
    if (hasPassed(s.timer, s.now)) return complete(s);
    await commit(s);
    // Recreate only a missing or clearly wrong alarm: Chrome may push an alarm due
    // within 30 s back a little, and recreating it then would delay the end again.
    const alarm = await chrome.alarms.get(ALARM_END);
    if (!alarm || Math.abs(alarm.scheduledTime - s.timer.targetTime) > MIN) await scheduleAlarms(s);
}

// --- Event handlers ----------------------------------------------------------
async function onInstalled() {
    const s = await load();
    if (JSON.stringify(s.settings) !== JSON.stringify(s.raw.settings)) s.dirty.add('settings');
    await loadHistory(s);
    if (s.historyMissing) s.dirty.add('history');
    prune(s);
    await commit(s);
    await reconcile(s);
}

async function onStartup() {
    const s = await load();
    await loadHistory(s);
    prune(s);
    await commit(s);
    await reconcile(s);
}

async function onAlarm(alarm) {
    const s = await load();
    if (!isRunningNormal(s.timer) || !Number.isFinite(s.timer.targetTime)) return; // stale alarm
    if (alarm.name === ALARM_END) {
        if (hasPassed(s.timer, s.now)) await complete(s);
        else await chrome.alarms.create(ALARM_END, { when: s.timer.targetTime }); // fired early
    } else if (alarm.name === ALARM_WARN && !hasPassed(s.timer, s.now)) {
        sound('play_pre_end');
    }
}

const ACTIONS = {
    start_timer: start,
    stop_timer: stop,
    skip_timer: skip,
    pause_timer: focusedSwitch('work'),
    resume_timer: focusedSwitch('break'),
    set_mode_type: setModeType,
    save_settings: saveSettings,
    import_history: importHistory,
    reset_history: resetHistory,
    sync: reconcile
};

// --- Listeners ---------------------------------------------------------------
chrome.runtime.onInstalled.addListener(() => runEvent(onInstalled));
chrome.runtime.onStartup.addListener(() => runEvent(onStartup));
chrome.alarms.onAlarm.addListener((alarm) => runEvent(() => onAlarm(alarm)));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !Object.hasOwn(ACTIONS, msg.action)) return false;
    enqueue(async () => ACTIONS[msg.action](await load(), msg.payload)).then(
        (extra) => sendResponse({ ok: true, ...extra }),
        (e) => {
            console.error(e);
            sendResponse({ ok: false, error: String(e?.message ?? e) });
        }
    );
    return true;
});
