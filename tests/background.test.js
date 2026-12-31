'use strict';
// Drives background.js only through the listeners it registers on a fake chrome.
// Run with: node --test   (Node 22+ rejects a bare directory argument; the *.test.js pattern finds this file)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const MIN = 60000;
const T0 = Date.UTC(2026, 5, 1, 9, 0, 0);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(e));

function createEnv(initial = {}) {
    const env = {
        now: T0, data: clone(initial), writes: [], reads: [], sent: [], notifications: [], errors: [],
        created: 0, hasDoc: false, creatingDoc: false, failSend: false, failCreate: false, hangNotifications: false
    };
    const listeners = { installed: [], startup: [], message: [], alarm: [], changed: [] };
    const alarms = new Map();

    const pick = (keys) => {
        if (keys == null) return clone(env.data);
        const list = typeof keys === 'string' ? [keys] : keys;
        const out = {};
        for (const k of list) if (k in env.data) out[k] = clone(env.data[k]);
        return out;
    };
    const chrome = {
        storage: {
            local: {
                get: async (keys) => {
                    env.reads.push(keys == null ? null : [].concat(keys));
                    return pick(keys);
                },
                set: async (obj) => {
                    const changes = {}; // like Chrome: onChanged only lists keys whose value changed
                    for (const [k, v] of Object.entries(obj)) {
                        if (JSON.stringify(env.data[k]) !== JSON.stringify(v)) changes[k] = { oldValue: clone(env.data[k]), newValue: clone(v) };
                        env.data[k] = clone(v);
                    }
                    env.writes.push(Object.keys(obj));
                    if (Object.keys(changes).length) listeners.changed.forEach((fn) => fn(changes, 'local'));
                },
                remove: async (keys) => { for (const k of [].concat(keys)) delete env.data[k]; }
            },
            onChanged: { addListener: (fn) => listeners.changed.push(fn) }
        },
        alarms: {
            create: async (name, info) => { alarms.set(name, { name, scheduledTime: info.when }); },
            get: async (name) => clone(alarms.get(name)),
            getAll: async () => clone([...alarms.values()]),
            clear: async (name) => alarms.delete(name),
            clearAll: async () => { alarms.clear(); return true; },
            onAlarm: { addListener: (fn) => listeners.alarm.push(fn) }
        },
        notifications: {
            create: (id, opts) => {
                env.notifications.push({ id, ...clone(opts) });
                return env.hangNotifications ? new Promise(() => { }) : Promise.resolve(id);
            }
        },
        offscreen: {
            hasDocument: async () => env.hasDoc,
            // Like Chrome: only one document may exist or be in creation at a time.
            createDocument: async () => {
                if (env.failCreate) throw new Error('createDocument failed');
                if (env.hasDoc || env.creatingDoc) throw new Error('Only a single offscreen document may be created.');
                env.creatingDoc = true;
                await new Promise((r) => setImmediate(r));
                env.creatingDoc = false;
                env.hasDoc = true;
                env.created++;
            }
        },
        runtime: {
            onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
            onStartup: { addListener: (fn) => listeners.startup.push(fn) },
            onMessage: { addListener: (fn) => listeners.message.push(fn) },
            sendMessage: async (msg) => {
                if (env.failSend) throw new Error('Could not establish connection. Receiving end does not exist.');
                env.sent.push(clone(msg));
            },
            getURL: (p) => `chrome-extension://test/${p}`
        }
    };

    class FakeDate extends Date {
        constructor(...args) { if (args.length) super(...args); else super(env.now); }
        static now() { return env.now; }
    }
    const fakeConsole = { ...console, error: (...args) => env.errors.push(args.map(String).join(' ')) };
    const ctx = vm.createContext({ chrome, console: fakeConsole, Date: FakeDate });
    new vm.Script(SOURCE, { filename: 'background.js' }).runInContext(ctx);

    env.alarms = alarms;
    env.settled = flush;
    env.at = (t) => { env.now = t; };
    env.advance = (ms) => { env.now += ms; };
    env.send = (action, payload) => new Promise((resolve) => {
        let handled = false;
        for (const fn of listeners.message) {
            const ret = fn({ action, payload }, {}, (res) => resolve(clone(res)));
            handled = handled || ret === true;
        }
        if (!handled) resolve(undefined);
    }).then(async (res) => { await flush(); return res; });
    env.sendUnknown = () => listeners.message.map((fn) => fn({ action: 'nope' }, {}, () => { throw new Error('responded'); }));
    env.fire = async (name) => {
        await Promise.all(listeners.alarm.map((fn) => fn({ name })));
        await flush();
    };
    env.install = async (reason = 'install') => { await Promise.all(listeners.installed.map((fn) => fn({ reason }))); await flush(); };
    env.startup = async () => { await Promise.all(listeners.startup.map((fn) => fn())); await flush(); };
    env.actions = () => env.sent.map((m) => m.action);
    env.clearLog = () => { env.writes.length = 0; env.sent.length = 0; env.notifications.length = 0; };
    return env;
}

const SETTINGS = { work: 25, short: 5, long: 15, preEndDelta: 1 };
const ready = (type = 'normal', work = 25) => ({
    mode: 'work', mode_type: type, pomodoro_count: 0, running: false,
    startTime: null, targetTime: null, duration: type === 'normal' ? work * MIN : 0
});
const seeded = (extra = {}) => ({ settings: SETTINGS, timer: ready(), history: [], ...extra });

// --- install / startup -------------------------------------------------------
test('onInstalled writes defaults on empty storage', async () => {
    const env = createEnv();
    await env.install();
    assert.deepEqual(env.data.settings, SETTINGS);
    assert.deepEqual(env.data.timer, ready());
    assert.deepEqual(env.data.history, []);
});

test('onInstalled prunes history older than 365 days and writes only when it pruned', async () => {
    const day = 24 * 60 * MIN;
    const old = { start: T0 - 366 * day, end: T0 - 366 * day + 1000, duration: 1, type: 'work', mode_type: 'normal', status: 'completed' };
    const fresh = { ...old, start: T0 - 364 * day, end: T0 - 364 * day + 1000 };
    const env = createEnv(seeded({ history: [old, fresh] }));
    await env.install('update');
    assert.deepEqual(env.data.history, [fresh]);
    env.clearLog();
    await env.install('update');
    assert.equal(env.writes.length, 0);
});

test('onStartup prunes old history', async () => {
    const old = { start: 1000, end: 5000, duration: 4, type: 'work', mode_type: 'normal', status: 'completed' };
    const env = createEnv(seeded({ history: [old] }));
    await env.startup();
    assert.deepEqual(env.data.history, []);
});

test('onInstalled sanitizes bad stored settings', async () => {
    const env = createEnv(seeded({ settings: { work: -5, short: 'abc', long: 9999, preEndDelta: 2.6 } }));
    await env.install('update');
    assert.deepEqual(env.data.settings, { work: 1, short: 5, long: 120, preEndDelta: 3 });
});

// --- normal mode -------------------------------------------------------------
test('start_timer sets target, alarms and plays the clock; double start does not restart', async () => {
    const env = createEnv(seeded());
    const res = await env.send('start_timer');
    assert.deepEqual(res, { ok: true });
    const t = env.data.timer;
    assert.equal(t.running, true);
    assert.equal(t.startTime, T0);
    assert.equal(t.targetTime, T0 + 25 * MIN);
    assert.equal(t.duration, 25 * MIN);
    assert.equal(env.alarms.get('timer_end').scheduledTime, T0 + 25 * MIN);
    assert.equal(env.alarms.get('pre_end_warning').scheduledTime, T0 + 24 * MIN);
    assert.deepEqual(env.actions(), ['play_clock']);
    assert.equal(env.sent[0].target, 'offscreen');
    env.clearLog();
    env.advance(5 * MIN);
    await env.send('start_timer');
    assert.equal(env.data.timer.startTime, T0);
    assert.equal(env.writes.length, 0);
});

test('concurrent start_timer messages start only once', async () => {
    const env = createEnv(seeded());
    const [a, b] = await Promise.all([env.send('start_timer'), env.send('start_timer')]);
    assert.deepEqual([a.ok, b.ok], [true, true]);
    assert.equal(env.writes.length, 1);
    assert.equal(env.created, 1);
});

test('start works with missing storage (defaults)', async () => {
    const env = createEnv();
    await env.send('start_timer');
    assert.equal(env.data.timer.targetTime, T0 + 25 * MIN);
});

test('start skips pre_end_warning when its time is not in the future', async () => {
    const env = createEnv(seeded({ settings: { ...SETTINGS, work: 1, preEndDelta: 1 }, timer: ready('normal', 1) }));
    await env.send('start_timer');
    assert.ok(env.alarms.has('timer_end'));
    assert.ok(!env.alarms.has('pre_end_warning'));
});

test('stop_timer records an interrupted session and resets to Ready', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.advance(10 * MIN);
    env.clearLog();
    await env.send('stop_timer');
    assert.deepEqual(env.data.history, [{ start: T0, end: T0 + 10 * MIN, duration: 600, type: 'work', mode_type: 'normal', status: 'interrupted' }]);
    assert.deepEqual(env.data.timer, ready());
    assert.equal(env.alarms.size, 0);
    assert.deepEqual(env.actions(), ['stop_clock']);
});

test('stop_timer when idle records nothing and creates no offscreen document', async () => {
    const env = createEnv(seeded());
    const res = await env.send('stop_timer');
    assert.equal(res.ok, true);
    assert.deepEqual(env.data.history, []);
    assert.equal(env.created, 0);
    assert.deepEqual(env.sent, []);
});

test('stop_timer after the target passed records completed at targetTime', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.advance(40 * MIN);
    await env.send('stop_timer');
    const [h] = env.data.history;
    assert.equal(h.status, 'completed');
    assert.equal(h.end, T0 + 25 * MIN);
    assert.equal(h.duration, 1500);
});

test('entries shorter than one second are not recorded', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.advance(999);
    await env.send('stop_timer');
    assert.deepEqual(env.data.history, []);
    await env.send('start_timer');
    env.advance(500);
    await env.send('skip_timer');
    assert.deepEqual(env.data.history, []);
    assert.equal(env.data.timer.mode, 'short_break');
});

test('skip_timer records skipped, auto-starts the next segment without chime or notification', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.advance(3 * MIN);
    env.clearLog();
    await env.send('skip_timer');
    assert.deepEqual(env.data.history.map((h) => [h.status, h.duration, h.end]), [['skipped', 180, T0 + 3 * MIN]]);
    const t = env.data.timer;
    assert.deepEqual([t.mode, t.pomodoro_count, t.running, t.startTime, t.targetTime, t.duration],
        ['short_break', 1, true, T0 + 3 * MIN, T0 + 8 * MIN, 5 * MIN]);
    assert.equal(env.alarms.get('timer_end').scheduledTime, T0 + 8 * MIN);
    assert.ok(!env.alarms.has('pre_end_warning') || env.alarms.get('pre_end_warning').scheduledTime === T0 + 7 * MIN);
    assert.deepEqual(env.sent, []);
    assert.deepEqual(env.notifications, []);
});

test('skip_timer is a no-op when not running', async () => {
    const env = createEnv(seeded());
    await env.send('skip_timer');
    assert.equal(env.writes.length, 0);
});

test('skip_timer clears a stale pre_end_warning left by the skipped segment', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.advance(MIN);
    await env.send('skip_timer'); // short break: 5 min, warning at 4 min from now
    assert.equal(env.alarms.get('pre_end_warning').scheduledTime, T0 + 5 * MIN);
    env.advance(MIN);
    await env.send('skip_timer'); // work again: 25 min
    assert.equal(env.alarms.get('pre_end_warning').scheduledTime, T0 + 2 * MIN + 24 * MIN);
});

test('four work sessions lead to a long break and back to work', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    const seen = [];
    for (let i = 0; i < 8; i++) {
        env.at(env.data.timer.targetTime + 1000);
        await env.fire('timer_end');
        const t = env.data.timer;
        seen.push([t.mode, t.pomodoro_count, t.running]);
    }
    assert.deepEqual(seen, [
        ['short_break', 1, true], ['work', 1, true],
        ['short_break', 2, true], ['work', 2, true],
        ['short_break', 3, true], ['work', 3, true],
        ['long_break', 0, true], ['work', 0, true]
    ]);
    assert.equal(env.data.history.length, 8);
    assert.ok(env.data.history.every((h) => h.status === 'completed'));
});

test('on-time completion records at targetTime, auto-starts next, chimes and notifies', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    const target = T0 + 25 * MIN;
    env.at(target + 5000);
    env.clearLog();
    await env.fire('timer_end');
    assert.deepEqual(env.data.history, [{ start: T0, end: target, duration: 1500, type: 'work', mode_type: 'normal', status: 'completed' }]);
    const t = env.data.timer;
    assert.deepEqual([t.mode, t.pomodoro_count, t.running, t.startTime, t.targetTime, t.duration],
        ['short_break', 1, true, target + 5000, target + 5000 + 5 * MIN, 5 * MIN]);
    assert.equal(env.alarms.get('timer_end').scheduledTime, target + 5000 + 5 * MIN);
    assert.deepEqual(env.actions(), ['play_chime', 'stop_clock']);
    assert.deepEqual(env.notifications, [{
        id: 'pmd-segment-end', type: 'basic', iconUrl: 'icons/icon128.png', title: 'Po-My-Doro',
        message: 'Work session complete. Short break started.', silent: true
    }]);
});

test('notification messages cover long break and break over', async () => {
    const env = createEnv(seeded({ timer: { ...ready(), pomodoro_count: 3 } }));
    await env.send('start_timer');
    env.at(env.data.timer.targetTime);
    await env.fire('timer_end');
    assert.equal(env.notifications.at(-1).message, 'Work session complete. Long break started.');
    assert.equal(env.data.timer.mode, 'long_break');
    env.at(env.data.timer.targetTime);
    await env.fire('timer_end');
    assert.equal(env.notifications.at(-1).message, 'Break over. Work session started.');
});

test('late completion after sleep caps the end, sets the next segment idle and stays silent', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    const target = T0 + 25 * MIN;
    env.at(target + 3 * 60 * MIN);
    env.clearLog();
    await env.fire('timer_end');
    assert.deepEqual(env.data.history, [{ start: T0, end: target, duration: 1500, type: 'work', mode_type: 'normal', status: 'completed' }]);
    assert.deepEqual(env.data.timer, {
        mode: 'short_break', mode_type: 'normal', pomodoro_count: 1, running: false,
        startTime: null, targetTime: null, duration: 5 * MIN
    });
    assert.equal(env.alarms.size, 0);
    assert.deepEqual(env.notifications, []);
    assert.ok(!env.actions().includes('play_chime'));
    assert.deepEqual(env.actions(), ['stop_clock']);
});

test('completion exactly at the 2 minute boundary is still on time', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.at(T0 + 25 * MIN + 2 * MIN);
    await env.fire('timer_end');
    assert.equal(env.data.timer.running, true);
});

test('alarms wiped by an extension update are recreated by onInstalled', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    await env.alarms.clear('timer_end');
    await env.alarms.clear('pre_end_warning');
    env.advance(10 * MIN);
    env.clearLog();
    await env.install('update');
    assert.equal(env.alarms.get('timer_end').scheduledTime, T0 + 25 * MIN);
    assert.equal(env.alarms.get('pre_end_warning').scheduledTime, T0 + 24 * MIN);
    assert.equal(env.writes.length, 0);
});

test('pre_end_warning is not recreated once its time has passed', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.alarms.clear('timer_end');
    env.alarms.clear('pre_end_warning');
    env.advance(24.5 * MIN);
    await env.install('update');
    assert.ok(env.alarms.has('timer_end'));
    assert.ok(!env.alarms.has('pre_end_warning'));
});

test('alarm at a different time is corrected by reconcile', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.alarms.set('timer_end', { name: 'timer_end', scheduledTime: T0 + 99 * MIN });
    await env.send('sync');
    assert.equal(env.alarms.get('timer_end').scheduledTime, T0 + 25 * MIN);
});

test('browser restart after the target passed records at targetTime and leaves the next segment idle', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.alarms.clear('timer_end');
    env.at(T0 + 25 * MIN + 60 * MIN);
    env.clearLog();
    await env.startup();
    assert.deepEqual(env.data.history.map((h) => [h.end, h.status]), [[T0 + 25 * MIN, 'completed']]);
    assert.equal(env.data.timer.running, false);
    assert.equal(env.data.timer.mode, 'short_break');
    assert.deepEqual(env.notifications, []);
    assert.equal(env.alarms.size, 0);
});

test('reconcile completing on time chimes and notifies', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.at(T0 + 25 * MIN + 30000);
    env.clearLog();
    await env.send('sync');
    assert.equal(env.data.timer.running, true);
    assert.equal(env.data.timer.mode, 'short_break');
    assert.equal(env.notifications.length, 1);
});

test('reconcile derives a missing targetTime from startTime and duration', async () => {
    const timer = { ...ready(), running: true, startTime: T0, duration: 25 * MIN };
    const env = createEnv(seeded({ timer }));
    env.advance(MIN);
    await env.send('sync');
    assert.equal(env.data.timer.targetTime, T0 + 25 * MIN);
    assert.equal(env.alarms.get('timer_end').scheduledTime, T0 + 25 * MIN);
});

test('reconcile resets a running timer that has no usable times', async () => {
    const timer = { ...ready(), running: true, startTime: null, duration: null };
    const env = createEnv(seeded({ timer }));
    await env.send('sync');
    assert.deepEqual(env.data.timer, ready());
});

test('reconcile with nothing to do performs no storage writes', async () => {
    const env = createEnv(seeded());
    await env.send('sync');
    assert.equal(env.writes.length, 0);
    await env.send('start_timer');
    env.clearLog();
    env.advance(MIN);
    await env.send('sync');
    assert.equal(env.writes.length, 0);
    assert.equal(env.created, 1);
});

test('reconcile clears leftover alarms when the timer is idle', async () => {
    const env = createEnv(seeded());
    env.alarms.set('timer_end', { name: 'timer_end', scheduledTime: T0 + MIN });
    env.alarms.set('pre_end_warning', { name: 'pre_end_warning', scheduledTime: T0 + MIN });
    await env.send('sync');
    assert.equal(env.alarms.size, 0);
});

test('stale timer_end alarm is ignored when idle or in focused mode', async () => {
    const env = createEnv(seeded());
    env.at(T0 + 60 * MIN);
    await env.fire('timer_end');
    assert.equal(env.writes.length, 0);
    assert.deepEqual(env.data.history, []);
    const focused = createEnv(seeded({ timer: { ...ready('focused'), running: true, startTime: T0 } }));
    focused.advance(60 * MIN);
    await focused.fire('timer_end');
    assert.equal(focused.writes.length, 0);
});

test('timer_end fired before the target reschedules instead of completing', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    await env.alarms.clear('timer_end');
    env.advance(20 * MIN);
    env.clearLog();
    await env.fire('timer_end');
    assert.equal(env.alarms.get('timer_end').scheduledTime, T0 + 25 * MIN);
    assert.deepEqual(env.data.history, []);
    assert.equal(env.writes.length, 0);
});

test('pre_end_warning plays only while running and before the target', async () => {
    const env = createEnv(seeded());
    await env.fire('pre_end_warning');
    assert.deepEqual(env.sent, []);
    await env.send('start_timer');
    env.clearLog();
    env.at(T0 + 24 * MIN);
    await env.fire('pre_end_warning');
    assert.deepEqual(env.actions(), ['play_pre_end']);
    env.clearLog();
    env.at(T0 + 26 * MIN);
    await env.fire('pre_end_warning');
    assert.deepEqual(env.sent, []);
});

// --- focused mode ------------------------------------------------------------
test('focused start, pause, resume and stop record sessions and never notify', async () => {
    const env = createEnv(seeded({ timer: ready('focused') }));
    await env.send('start_timer');
    assert.deepEqual(env.data.timer, { ...ready('focused'), running: true, startTime: T0 });
    assert.equal(env.alarms.size, 0);
    assert.deepEqual(env.actions(), ['play_clock']);

    env.advance(30 * MIN);
    await env.send('pause_timer');
    assert.deepEqual(env.data.timer, { ...ready('focused'), mode: 'short_break', running: true, startTime: T0 + 30 * MIN });
    env.advance(5 * MIN);
    await env.send('resume_timer');
    assert.deepEqual(env.data.timer, { ...ready('focused'), running: true, startTime: T0 + 35 * MIN });
    env.advance(10 * MIN);
    await env.send('stop_timer');
    assert.deepEqual(env.data.timer, ready('focused'));
    assert.deepEqual(env.data.history.map((h) => [h.type, h.status, h.duration, h.mode_type]), [
        ['work', 'completed', 1800, 'focused'],
        ['short_break', 'completed', 300, 'focused'],
        ['work', 'interrupted', 600, 'focused']
    ]);
    assert.deepEqual(env.notifications, []);
    assert.equal(env.alarms.size, 0);
});

test('pause and resume are no-ops in the wrong state or mode', async () => {
    const env = createEnv(seeded({ timer: ready('focused') }));
    await env.send('pause_timer');
    await env.send('resume_timer');
    assert.equal(env.writes.length, 0);
    await env.send('start_timer');
    env.clearLog();
    env.advance(MIN);
    await env.send('resume_timer'); // running work, not a break
    assert.equal(env.writes.length, 0);
    const normal = createEnv(seeded());
    await normal.send('start_timer');
    normal.clearLog();
    await normal.send('pause_timer');
    assert.equal(normal.writes.length, 0);
});

// --- mode type ---------------------------------------------------------------
test('set_mode_type while running records the session and resets', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.advance(7 * MIN);
    env.clearLog();
    await env.send('set_mode_type', 'focused');
    assert.deepEqual(env.data.history.map((h) => [h.status, h.duration, h.mode_type]), [['interrupted', 420, 'normal']]);
    assert.deepEqual(env.data.timer, ready('focused'));
    assert.equal(env.alarms.size, 0);
    assert.deepEqual(env.actions(), ['stop_clock']);
});

test('set_mode_type ignores invalid or unchanged types', async () => {
    const env = createEnv(seeded());
    assert.equal((await env.send('set_mode_type', 'weird')).ok, true);
    assert.equal((await env.send('set_mode_type', 'normal')).ok, true);
    assert.equal((await env.send('set_mode_type', undefined)).ok, true);
    assert.equal(env.writes.length, 0);
    await env.send('set_mode_type', 'focused');
    assert.deepEqual(env.data.timer, ready('focused'));
});

// --- settings ----------------------------------------------------------------
test('save_settings while idle updates the timer duration and adds no history', async () => {
    const env = createEnv(seeded());
    const res = await env.send('save_settings', { work: 30, short: 6, long: 20, preEndDelta: 2 });
    assert.deepEqual(res, { ok: true, settings: { work: 30, short: 6, long: 20, preEndDelta: 2 }, appliesNext: false });
    assert.deepEqual(env.data.settings, res.settings);
    assert.equal(env.data.timer.duration, 30 * MIN);
    assert.deepEqual(env.data.history, []);
});

test('save_settings follows the current idle segment mode', async () => {
    const env = createEnv(seeded({ timer: { ...ready(), mode: 'short_break', pomodoro_count: 1, duration: 5 * MIN } }));
    await env.send('save_settings', { work: 25, short: 9, long: 15, preEndDelta: 1 });
    assert.equal(env.data.timer.duration, 9 * MIN);
});

test('save_settings while running leaves the session untouched', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    const before = clone(env.data.timer);
    env.advance(MIN);
    const res = await env.send('save_settings', { work: 50, short: 10, long: 30, preEndDelta: 5 });
    assert.equal(res.appliesNext, true);
    assert.deepEqual(env.data.timer, before);
    assert.deepEqual(env.data.history, []);
    assert.equal(env.data.settings.work, 50);
});

test('save_settings clamps bad values and keeps the current value for empty fields', async () => {
    const env = createEnv(seeded({ settings: { work: 40, short: 7, long: 20, preEndDelta: 3 } }));
    const res = await env.send('save_settings', { work: -5, short: 9999, long: 'abc', preEndDelta: 7.6 });
    assert.deepEqual(res.settings, { work: 1, short: 120, long: 20, preEndDelta: 8 });
    assert.equal(env.data.timer.duration, MIN);
    const res2 = await env.send('save_settings', { work: 9999, short: 0, long: 1.4, preEndDelta: 'x' });
    assert.deepEqual(res2.settings, { work: 240, short: 1, long: 1, preEndDelta: 8 });
    const res3 = await env.send('save_settings', { work: '', short: '  ', long: null, preEndDelta: '5' });
    assert.deepEqual(res3.settings, { work: 240, short: 1, long: 1, preEndDelta: 5 });
});

test('save_settings does not touch a focused idle timer', async () => {
    const env = createEnv(seeded({ timer: ready('focused') }));
    await env.send('save_settings', { work: 30, short: 5, long: 15, preEndDelta: 1 });
    assert.deepEqual(env.data.timer, ready('focused'));
});

// --- history -----------------------------------------------------------------
test('import_history validates entries and reports counts', async () => {
    const day = 24 * 60 * MIN;
    const good = (start, extra = {}) => ({ start, end: start + 60000, duration: 60, type: 'work', mode_type: 'normal', status: 'completed', ...extra });
    const existing = good(T0 - 5 * day);
    const env = createEnv(seeded({ history: [existing] }));
    const payload = [
        good(T0 - 3 * day),                                  // added
        good(T0 - 4 * day, { mode_type: undefined }),         // added, mode_type defaults to normal
        good(T0 - 3 * day),                                  // duplicate within file
        existing,                                            // duplicate of stored
        good(T0 - 400 * day),                                // too old
        good(T0 - 2 * day, { status: 'bogus' }),             // invalid
        good(T0 - 2 * day, { type: 'nap' }),                 // invalid
        good(T0 - 2 * day, { mode_type: 'weird' }),          // invalid
        { ...good(T0 - 2 * day), end: T0 - 3 * day },        // end before start
        { ...good(T0 - 2 * day), start: 'x' },               // bad start
        null, 7, [],                                         // not objects
        good(T0 - 1 * day, { duration: -1, extra: 'drop me' }) // added, duration recomputed, extra field dropped
    ];
    const res = await env.send('import_history', payload);
    assert.deepEqual(res, { ok: true, added: 3, duplicates: 2, invalid: 8, tooOld: 1 });
    assert.deepEqual(env.data.history.map((h) => h.start), [T0 - 5 * day, T0 - 4 * day, T0 - 3 * day, T0 - 1 * day]);
    assert.deepEqual(Object.keys(env.data.history[3]).sort(), ['duration', 'end', 'mode_type', 'start', 'status', 'type']);
    assert.equal(env.data.history[3].duration, 60);
    assert.equal(env.data.history[1].mode_type, 'normal');
});

test('import_history rejects a non-array payload and writes nothing', async () => {
    const env = createEnv(seeded());
    const res = await env.send('import_history', { history: [] });
    assert.equal(res.ok, false);
    assert.equal(typeof res.error, 'string');
    assert.equal(env.writes.length, 0);
});

test('import_history of only duplicates writes nothing', async () => {
    const entry = { start: T0 - 1000, end: T0, duration: 1, type: 'work', mode_type: 'normal', status: 'completed' };
    const env = createEnv(seeded({ history: [entry] }));
    const res = await env.send('import_history', [entry]);
    assert.deepEqual(res, { ok: true, added: 0, duplicates: 1, invalid: 0, tooOld: 0 });
    assert.equal(env.writes.length, 0);
});

test('reset_history clears the history', async () => {
    const entry = { start: T0 - 1000, end: T0, duration: 1, type: 'work', mode_type: 'normal', status: 'completed' };
    const env = createEnv(seeded({ history: [entry] }));
    const res = await env.send('reset_history');
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(env.data.history, []);
});

// --- audio / messaging -------------------------------------------------------
test('stop_clock never creates an offscreen document, but reaches an existing one', async () => {
    const env = createEnv(seeded());
    await env.send('stop_timer');
    await env.send('set_mode_type', 'focused');
    assert.equal(env.created, 0);
    await env.send('start_timer');
    assert.equal(env.created, 1);
    env.clearLog();
    await env.send('stop_timer');
    assert.deepEqual(env.actions(), ['stop_clock']);
    assert.equal(env.created, 1);
});

test('concurrent sounds share one offscreen document creation', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.hasDoc = false;
    env.created = 0;
    env.clearLog();
    env.at(T0 + 25 * MIN);
    await env.fire('timer_end'); // chime and stop_clock issued back to back
    assert.equal(env.created, 1);
    assert.deepEqual(env.actions(), ['play_chime', 'stop_clock']);
});

test('responses arrive after the change is written, unknown actions get no response', async () => {
    const env = createEnv(seeded());
    const res = await env.send('start_timer');
    assert.equal(res.ok, true);
    assert.equal(env.data.timer.running, true);
    assert.deepEqual(env.sendUnknown(), [false]);
});

test('offscreen messages sent by the worker carry the offscreen target', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    assert.ok(env.sent.every((m) => m.target === 'offscreen'));
});

test('a failing handler answers ok:false and the queue keeps working', async () => {
    const env = createEnv(seeded());
    const res = await env.send('import_history', 'nope');
    assert.equal(res.ok, false);
    assert.equal(env.errors.length, 1);
    assert.equal((await env.send('start_timer')).ok, true);
    assert.equal(env.data.timer.running, true);
});

// --- review follow-ups -------------------------------------------------------
const runningNormal = (extra = {}) => ({ ...ready(), running: true, startTime: T0 - 20 * MIN, targetTime: T0 + 5 * MIN, ...extra });
const race = (p, ms = 300) => Promise.race([p, new Promise((r) => setTimeout(() => r('HUNG'), ms))]);

test('reconcile leaves an alarm within a minute of the target alone and fixes one further off', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    const target = T0 + 25 * MIN;
    env.alarms.set('timer_end', { name: 'timer_end', scheduledTime: target + 20000 });
    await env.send('sync');
    assert.equal(env.alarms.get('timer_end').scheduledTime, target + 20000);
    env.alarms.set('timer_end', { name: 'timer_end', scheduledTime: target + 61000 });
    await env.send('sync');
    assert.equal(env.alarms.get('timer_end').scheduledTime, target);
});

test('skip_timer after the target passed records completed at targetTime', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.at(T0 + 25 * MIN + 30000);
    env.clearLog();
    await env.send('skip_timer');
    assert.deepEqual(env.data.history.map((h) => [h.status, h.end, h.duration]), [['completed', T0 + 25 * MIN, 1500]]);
    const t = env.data.timer;
    assert.deepEqual([t.mode, t.running, t.startTime], ['short_break', true, T0 + 25 * MIN + 30000]);
    assert.deepEqual(env.notifications, []);
});

test('the start tick plays only when starting from Ready', async () => {
    const fromBreak = createEnv(seeded({ timer: { ...ready(), mode: 'short_break', pomodoro_count: 1, duration: 5 * MIN } }));
    await fromBreak.send('start_timer');
    assert.equal(fromBreak.data.timer.running, true);
    assert.deepEqual(fromBreak.actions(), []);
    const laterWork = createEnv(seeded({ timer: { ...ready(), pomodoro_count: 2 } }));
    await laterWork.send('start_timer');
    assert.deepEqual(laterWork.actions(), []);
    assert.equal(laterWork.created, 0);
});

test('failed sounds never break a state change and leave no unhandled rejection', async () => {
    const env = createEnv(seeded());
    env.failSend = true;
    assert.equal((await env.send('start_timer')).ok, true);
    assert.equal(env.data.timer.running, true);
    assert.ok(env.alarms.has('timer_end'));
    env.failSend = false;
    env.failCreate = true;
    env.hasDoc = false;
    env.at(T0 + 25 * MIN);
    await env.fire('timer_end');
    assert.deepEqual([env.data.timer.mode, env.data.timer.running], ['short_break', true]);
    assert.equal(env.notifications.length, 1);
    await env.settled();
    assert.deepEqual(unhandled, []);
});

test('a notification that never settles does not block later actions', async () => {
    const env = createEnv(seeded());
    env.hangNotifications = true;
    await env.send('start_timer');
    env.at(T0 + 25 * MIN);
    assert.notEqual(await race(env.fire('timer_end')), 'HUNG');
    const res = await race(env.send('stop_timer'));
    assert.notEqual(res, 'HUNG');
    assert.equal(res.ok, true);
});

test('completion just past the 2 minute boundary is late', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.at(T0 + 27 * MIN + 1000);
    await env.fire('timer_end');
    assert.equal(env.data.timer.running, false);
    assert.deepEqual(env.notifications, []);
});

test('import_history rejects bad starts and future ends, derives durations, and treats the cutoff as too old', async () => {
    const day = 24 * 60 * MIN;
    const e = (start, end, extra = {}) => ({ start, end, type: 'work', mode_type: 'normal', status: 'completed', ...extra });
    const env = createEnv(seeded());
    const res = await env.send('import_history', [
        e(0, 1000), e(-5, 1000),                                // invalid starts
        e(T0 - 365 * day, T0 - 365 * day + 1000),               // exactly at the cutoff: too old
        e(T0 - MIN, T0 + 2 * day),                              // ends more than a day ahead: invalid
        e(T0 - 10 * MIN, T0 - 5 * MIN, { duration: 1e300 })     // kept, duration taken from start/end
    ]);
    assert.deepEqual(res, { ok: true, added: 1, duplicates: 0, invalid: 3, tooOld: 1 });
    assert.equal(env.data.history[0].duration, 300);
});

test('a session of exactly one second is recorded', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    env.advance(1000);
    await env.send('stop_timer');
    assert.deepEqual(env.data.history.map((h) => h.duration), [1]);
});

test('a stored timer with a corrupt pomodoro_count is repaired', async () => {
    for (const bad of ['x', -1, 1.5, null]) {
        const env = createEnv(seeded({ timer: { ...ready(), pomodoro_count: bad } }));
        await env.send('start_timer');
        assert.equal(env.data.timer.pomodoro_count, 0, `count ${bad}`);
        assert.deepEqual(env.actions(), ['play_clock']);
    }
});

test('reset_history on an empty history writes nothing', async () => {
    const env = createEnv(seeded());
    assert.equal((await env.send('reset_history')).ok, true);
    assert.equal(env.writes.length, 0);
});

test('two sounds that need the document at the same time create it once and both play', async () => {
    const env = createEnv(seeded({ timer: runningNormal() }));
    await Promise.all([env.fire('pre_end_warning'), env.fire('pre_end_warning')]);
    await env.settled();
    assert.equal(env.created, 1);
    assert.deepEqual(env.actions(), ['play_pre_end', 'play_pre_end']);
});

test('a sound reuses an existing offscreen document', async () => {
    const env = createEnv(seeded({ timer: runningNormal() }));
    env.hasDoc = true;
    await env.fire('pre_end_warning');
    assert.equal(env.created, 0);
    assert.deepEqual(env.actions(), ['play_pre_end']);
});

test('history is read only by paths that record or rewrite it', async () => {
    const env = createEnv(seeded());
    await env.send('start_timer');
    await env.send('sync');
    await env.send('save_settings', SETTINGS);
    env.at(T0 + 24 * MIN);
    await env.fire('pre_end_warning');
    assert.ok(env.reads.every((keys) => keys && !keys.includes('history')), JSON.stringify(env.reads));
    env.reads.length = 0;
    env.at(T0 + 25 * MIN);
    await env.fire('timer_end');
    assert.ok(env.reads.some((keys) => keys && keys.includes('history')));
    assert.equal(env.data.history.length, 1);
});
