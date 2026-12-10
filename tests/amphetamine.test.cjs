const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createAmphetamineRoutes, parseStatus } = require('../me.iany.js.ulanziPlugin/bridge/amphetamine.cjs');
const root = path.join(__dirname, '../me.iany.js.ulanziPlugin');

function stateStub({ active = false, running = true } = {}) {
    const state = { active, running, calls: [], failStatus: null, failToggle: null };
    state.exec = (file, args, options, callback) => {
        state.calls.push({ file, args });
        const finish = (error, stdout = '') => setTimeout(() => callback(error, stdout, ''), 0);
        if (file === 'pgrep') {
            if (!state.running) return finish(Object.assign(new Error('pgrep exited 1'), { code: 1 }));
            return finish(null, '4242\n');
        }
        if (file === 'osascript') {
            const script = args[1];
            if (script.includes('start new session')) {
                if (state.failToggle) return finish(state.failToggle);
                state.active = true;
                state.running = true;
                return finish(null, '');
            }
            if (script.includes('end session')) {
                if (state.failToggle) return finish(state.failToggle);
                state.active = false;
                return finish(null, '');
            }
            if (state.failStatus) return finish(state.failStatus);
            return finish(null, String(state.active) + '|' + (state.active ? '600' : '-3') + '|false');
        }
        finish(Object.assign(new Error('unexpected command'), { code: 2 }));
    };
    return state;
}

function makeRoutes({ active = false, running = true, platform = 'darwin', installed = true } = {}) {
    const state = stateStub({ active, running });
    let clock = 10_000;
    const routes = createAmphetamineRoutes({
        exec: state.exec, platform, exists: () => installed,
        now: () => clock, cacheMs: 1000
    });
    return { state, routes, tick: ms => { clock += ms; } };
}

function statusCalls(state) {
    return state.calls.filter(call => call.file === 'osascript' && call.args[1].includes('session is active')).length;
}

function commands(state) {
    return state.calls
        .filter(call => call.file === 'osascript')
        .map(call => call.args[1])
        .filter(script => /(start new session|end session)$/.test(script));
}

test('parseStatus validates the AppleScript reading', () => {
    assert.deepEqual(parseStatus('true|0|false'), { active: true, remaining: 0, trigger: false });
    assert.deepEqual(parseStatus(' false | 3599 | true \n'), { active: false, remaining: 3599, trigger: true });
    assert.throws(() => parseStatus('yes|0|false'), /invalid_response/);
    assert.throws(() => parseStatus('true|soon|false'), /invalid_response/);
    assert.throws(() => parseStatus('true|0'), /invalid_response/);
    assert.throws(() => parseStatus('true|0|false|extra'), /invalid_response/);
    assert.throws(() => parseStatus(''), /invalid_response/);
});

test('status reports unsupported platforms and missing installs without spawning anything', async () => {
    const unsupported = makeRoutes({ platform: 'win32' });
    assert.deepEqual(await unsupported.routes.status(), { installed: false, active: false, remaining: -3, trigger: false, error: 'unsupported' });
    assert.equal(unsupported.state.calls.length, 0);

    const missing = makeRoutes({ installed: false });
    assert.equal((await missing.routes.status()).error, 'not_installed');
    assert.equal(missing.state.calls.length, 0);
});

test('status never launches Amphetamine and reads the active session', async () => {
    const closed = makeRoutes({ running: false });
    assert.deepEqual(await closed.routes.status(), { installed: true, active: false, remaining: -3, trigger: false, error: null });
    assert.deepEqual(closed.state.calls.map(call => call.file), ['pgrep']);

    const open = makeRoutes({ active: true });
    const reading = await open.routes.status();
    assert.deepEqual(reading, { installed: true, active: true, remaining: 600, trigger: false, error: null });
    assert.ok(open.state.calls[1].args[1].includes('session time remaining'));
    assert.ok(open.state.calls[1].args[1].includes('session is Trigger'));
});

test('status is cached briefly so multiple keys share one AppleScript call', async () => {
    const { state, routes, tick } = makeRoutes({ active: true });
    await routes.status();
    await routes.status();
    assert.equal(statusCalls(state), 1);
    tick(1000);
    await routes.status();
    assert.equal(statusCalls(state), 2);
});

test('toggle ends an active session and starts one when idle', async () => {
    const active = makeRoutes({ active: true });
    const ended = await active.routes.toggle();
    assert.equal(ended.ok, true);
    assert.equal(ended.status.active, false);
    assert.deepEqual(commands(active.state), ['tell application "Amphetamine" to end session']);

    const idle = makeRoutes({ active: false });
    const started = await idle.routes.toggle();
    assert.equal(started.ok, true);
    assert.equal(started.status.active, true);
    assert.deepEqual(commands(idle.state), ['tell application "Amphetamine" to start new session']);
});

test('toggle launches Amphetamine and starts a session when the app is closed', async () => {
    const { state, routes } = makeRoutes({ running: false });
    const result = await routes.toggle();
    assert.equal(result.ok, true);
    assert.equal(result.status.active, true);
    assert.deepEqual(commands(state), ['tell application "Amphetamine" to start new session']);
});

test('toggle serializes concurrent presses so they cannot double-start', async () => {
    const { state, routes } = makeRoutes({ active: false });
    const [first, second] = await Promise.all([routes.toggle(), routes.toggle()]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.deepEqual(commands(state), [
        'tell application "Amphetamine" to start new session',
        'tell application "Amphetamine" to end session'
    ]);
    assert.equal(second.status.active, false);
});

test('AppleScript failures map to safe codes and never leak stderr', async () => {
    const denied = makeRoutes({ active: true });
    denied.state.failStatus = Object.assign(new Error('osascript failed'), {
        stderr: 'Not authorized to send Apple events to Amphetamine. (-1743)'
    });
    const reading = await denied.routes.status();
    assert.equal(reading.error, 'permission_denied');
    assert.ok(!JSON.stringify(reading).includes('Amphetamine. ('));

    const timedOut = makeRoutes({ active: true });
    timedOut.state.failStatus = Object.assign(new Error('killed'), { killed: true });
    assert.equal((await timedOut.routes.status()).error, 'timeout');

    const broken = makeRoutes({ active: true });
    broken.state.failStatus = Object.assign(new Error('command failed'), { code: 1 });
    assert.equal((await broken.routes.status()).error, 'command_failed');

    const failedToggle = makeRoutes({ active: false });
    failedToggle.state.failToggle = Object.assign(new Error('osascript failed'), { code: 1 });
    const result = await failedToggle.routes.toggle();
    assert.equal(result.ok, false);
    assert.equal(result.error, 'command_failed');
});

function runtime(fetch) {
    const timers = new Set();
    const texts = [];
    const labelColors = [];
    const images = [];
    const drawn = [];
    const ctx = {
        clearRect() {},
        drawImage(image) { drawn.push(image.src); },
        measureText(text) { return { width: String(text).length * 8 }; },
        fillText(text) { texts.push(String(text)); labelColors.push(ctx.fillStyle); }
    };
    const env = {
        Image: class {
            constructor() { this.complete = true; this.naturalWidth = 196; }
            set src(value) { this.url = value; images.push(value); }
            get src() { return this.url; }
        },
        window: { ULANZI_BRIDGE_URL: 'http://127.0.0.1:23456' }, URL, AbortController, fetch, console,
        setTimeout, clearTimeout,
        setInterval(fn) { timers.add(fn); return fn; }, clearInterval(fn) { timers.delete(fn); },
        document: { createElement() { return { getContext: () => ctx, toDataURL: () => 'data:image/png;base64,test' }; } },
        $UD: { setBaseDataIcon() {} }
    };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'plugin/widgets/amphetamine.js'), 'utf8'), env);
    return { env, timers, texts, labelColors, images, drawn };
}

function fetchStub(requests, bodies = {}) {
    return async (url, options = {}) => {
        requests.push({ url, method: options.method || 'GET' });
        if (url.includes('/amphetamine/toggle')) return { ok: true, json: async () => bodies.toggle || { ok: true } };
        return { ok: true, json: async () => Object.assign({ installed: true, active: false, remaining: -3, trigger: false, error: null }, bodies.status) };
    };
}

test('active key draws the filled cup and counts down the session', async () => {
    const requests = [];
    const { env, texts, labelColors, drawn } = runtime(fetchStub(requests, { status: { active: true, remaining: 600 } }));
    const widget = new env.window.AmphetamineWidget('amp');
    widget.updateSettings({});
    await widget.source.pending;
    assert.equal(texts.at(-1), '10m');
    assert.equal(labelColors.at(-1), '#9974f8');
    assert.equal(drawn.at(-1), '../resources/amphetamine/active.png');
    widget.destroy();
});

test('inactive key draws the outlined cup and shows OFF', async () => {
    const requests = [];
    const { env, texts, labelColors, images, drawn } = runtime(fetchStub(requests));
    const widget = new env.window.AmphetamineWidget('amp');
    widget.updateSettings({});
    await widget.source.pending;
    assert.equal(texts.at(-1), 'OFF');
    assert.equal(labelColors.at(-1), '#9aa0a6');
    assert.equal(drawn.at(-1), '../resources/amphetamine/inactive.png');
    assert.deepEqual(images, ['../resources/amphetamine/inactive.png']);
    widget.destroy();
});

test('session kinds and custom labels are reflected on the key', async () => {
    const requests = [];
    const { env, texts } = runtime(fetchStub(requests, { status: { active: true, remaining: 0, trigger: false } }));
    const widget = new env.window.AmphetamineWidget('amp');
    widget.updateSettings({});
    await widget.source.pending;
    assert.ok(texts.includes('∞'));
    widget.updateSettings({ label: 'AMP' });
    assert.ok(texts.includes('AMP ∞'));
    widget.destroy();
});

test('formatRemaining covers infinite, trigger, app-based and finite sessions', () => {
    const Widget = (() => {
        const { env } = runtime(async () => ({ ok: true, json: async () => ({}) }));
        return env.window.AmphetamineWidget;
    })();
    assert.equal(Widget.formatRemaining(0), '∞');
    assert.equal(Widget.formatRemaining(-1), 'TRIGGER');
    assert.equal(Widget.formatRemaining(-2), 'TIMED');
    assert.equal(Widget.formatRemaining(-3), '∞');
    assert.equal(Widget.formatRemaining(45), '45s');
    assert.equal(Widget.formatRemaining(600), '10m');
    assert.equal(Widget.formatRemaining(3600), '1h');
    assert.equal(Widget.formatRemaining(5400), '1h30m');
});

test('press posts a toggle, refreshes status and ignores repeat presses', async () => {
    const requests = [];
    const { env, timers } = runtime(fetchStub(requests));
    const widget = new env.window.AmphetamineWidget('amp');
    widget.updateSettings({});
    await widget.source.pending;
    const first = widget.handlePress();
    const second = widget.handlePress();
    assert.equal(second, undefined); // Busy guard drops the second press.
    await first;
    assert.equal(requests.filter(request => request.method === 'POST').length, 1);
    assert.ok(requests.find(request => request.method === 'POST').url.endsWith('/amphetamine/toggle'));
    assert.ok(requests.filter(request => request.url.endsWith('/amphetamine/status')).length >= 2);
    widget.destroy();
    assert.equal(timers.size, 0);
});

test('helper and session errors render as short codes', async () => {
    const missing = runtime(async () => { throw new Error('offline'); });
    const missingWidget = new missing.env.window.AmphetamineWidget('amp');
    missingWidget.updateSettings({});
    await missingWidget.source.pending;
    assert.ok(missing.texts.includes('HELPER'));
    missingWidget.destroy();

    const unsupported = runtime(fetchStub([], { status: { installed: false, error: 'not_installed' } }));
    const unsupportedWidget = new unsupported.env.window.AmphetamineWidget('amp');
    unsupportedWidget.updateSettings({});
    await unsupportedWidget.source.pending;
    assert.ok(unsupported.texts.includes('NO APP'));
    unsupportedWidget.destroy();
});