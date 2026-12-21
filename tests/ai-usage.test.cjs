const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createUsageRoute, sanitize } = require('../me.iany.js.ulanziPlugin/bridge/ai-usage.cjs');
const { sanitizeOptions } = require('../me.iany.js.ulanziPlugin/bridge/usage-options.cjs');
const { createProxyFetch } = require('../me.iany.js.ulanziPlugin/bridge/proxy-fetch.cjs');
const http = require('node:http');
const net = require('node:net');
const { createServer, createRoutes } = require('../me.iany.js.ulanziPlugin/bridge/server.cjs');
const root = path.join(__dirname, '../me.iany.js.ulanziPlugin');
const fixture = { providers: {
    codex: { accounts: [
        { email: 'old@example.com', active: false, limits: { five_hour: { remaining_percent: 12 } } },
        { email: 'active@example.com', active: true, limits: {
            five_hour: { remaining_percent: 73, used_percent: 27, resets_at: '2099-01-01T00:00:00Z' },
            seven_day: { used_percent: 100 }
        } }
    ] },
    claude: { accounts: [{ active: true, limits: { seven_day_fable: { remaining_percent: 40 } } }] }
} };
function runtime(fetch = async () => ({ ok: true, json: async () => ({ ...fixture, fetchedAt: Date.now() }) }), focusBrowser) {
    const timers = new Set();
    const texts = [];
    const icons = [];
    const opened = [];
    const shapes = [];
    const ctx = { drawImage() {}, measureText(text) { return { width: text.length * 10 }; }, fillText(text) { texts.push(text); },
        fillRect(...args) { shapes.push(['rect', ...args]); }, arc(...args) { shapes.push(['arc', ...args]); },
        beginPath() {}, moveTo() {}, closePath() {}, fill() {} };
    const env = { Image: class { constructor() { this.complete = true; this.naturalWidth = 24; } }, window: { ULANZI_BRIDGE_URL: 'http://127.0.0.1:23456', ULANZI_FOCUS_BROWSER: focusBrowser }, URL, AbortController, fetch, console,
        setTimeout, clearTimeout,
        setInterval(fn) { timers.add(fn); return fn; }, clearInterval(fn) { timers.delete(fn); },
        document: { createElement() { return { getContext: () => ctx, toDataURL: () => 'data:image/png;base64,test' }; } },
        $UD: { setBaseDataIcon(context) { icons.push(context); }, openUrl(url) { opened.push(url); } }
    };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'plugin/widgets/ai-usage.js'), 'utf8'), env);
    return { Widget: env.window.AiUsageWidget, timers, texts, icons, opened, shapes };
}
test('selects active/exact account, remaining vs used, missing/error and model windows', () => {
    const select = runtime().Widget.selectUsage;
    assert.equal(select(fixture, {}).remaining, 73);
    assert.equal(select(fixture, { account: 'OLD@example.com' }).remaining, 12);
    assert.equal(select(fixture, { limit: 'seven_day' }).remaining, 0);
    assert.equal(select(fixture, { provider: 'claude', limit: 'seven_day_fable' }).remaining, 40);
    assert.equal(select({ providers: { xai: { accounts: [{ active: true, limits: { weekly: { remaining_percent: 76 } } }] } } }, { provider: 'xai', limit: 'weekly' }).remaining, 76);
    const radius = select({ providers: { radius: { accounts: [{ active: true, limits: { monthly: { used_percent: 50, resets_at: '2030-04-01T00:00:00Z', window_starts_at: '2030-03-01T00:00:00Z' } } }] } } }, { provider: 'radius', limit: 'monthly' });
    assert.equal(radius.remaining, 50);
    assert.equal(radius.reset, Date.parse('2030-04-01T00:00:00Z'));
    assert.equal(radius.windowStart, Date.parse('2030-03-01T00:00:00Z'));
    assert.ok(select(fixture, { account: 'unknown' }).error);
    assert.ok(select(fixture, { limit: 'absent' }).error);
    for (const remaining of [null, '', '50', NaN]) {
        assert.ok(select({ providers: { codex: { limits: { five_hour: { remaining_percent: remaining } } } } }, {}).error);
    }
    assert.equal(select({ providers: { codex: { limits: { five_hour: { remaining_percent: -5 } } } } }, {}).remaining, 0);
    assert.ok(select({ providers: { codex: { error: 'unauthorized' } } }, {}).error);
    assert.ok(select({ providers: { codex: { accounts: [{ active: false, limits: {} }] } } }, {}).error);
});
test('keys share fetches, retain stale readings, skip inactive renders and release polling', async () => {
    let calls = 0;
    let fail = false;
    const { Widget, timers, texts, icons } = runtime(async () => {
        calls++;
        if (fail) throw new Error('offline');
        return { ok: true, json: async () => ({ ...fixture, fetchedAt: Date.now() }) };
    });
    const a = new Widget('a'); const b = new Widget('b');
    a.updateSettings({}); b.updateSettings({ limit: 'seven_day' });
    await a.source.pending;
    assert.equal(calls, 1); assert.equal(timers.size, 1);
    assert.ok(texts.includes('73%')); assert.ok(texts.includes('0%'));
    b.setActive(false);
    const before = icons.filter(x => x === 'b').length;
    fail = true; await a.source.refresh(true);
    assert.ok(texts.includes('stale'));
    assert.equal(icons.filter(x => x === 'b').length, before);
    a.destroy(); assert.equal(timers.size, 1);
    b.destroy(); assert.equal(timers.size, 0);
});
test('a helper that fails before any reading shows an error instead of missing data', async t => {
    const { Widget, texts } = runtime(async () => { throw new Error('offline'); });
    const widget = new Widget('offline-key');
    t.after(() => widget.destroy());
    widget.updateSettings({});
    assert.deepEqual(texts.splice(0), ['5H', 'n/a', '']);
    await widget.source.pending;
    assert.deepEqual(texts.splice(0), ['5H', 'Err', '', 'stale']);
});

test('instance snapshots select configured usage and retain stale data without fetching', async t => {
    let calls = 0;
    let fail = false;
    const { Widget } = runtime(async () => {
        calls++;
        if (fail) throw new Error('private upstream error');
        return { ok: true, json: async () => ({ ...fixture, fetchedAt: Date.now() }) };
    });
    const widget = new Widget('configured-key');
    t.after(() => widget.destroy());
    assert.equal(widget.getSnapshot().usage.error, 'Loading...');
    assert.equal(widget.getSnapshot().fetchedAt, null);
    widget.updateSettings({ account: 'OLD@example.com', label: 'Work', token: 'private-token' });
    await widget.source.pending;
    let snapshot = widget.getSnapshot();
    assert.equal(snapshot.context, 'configured-key');
    assert.equal(snapshot.settings.provider, 'codex');
    assert.equal(snapshot.settings.limit, 'five_hour');
    assert.equal(snapshot.settings.label, 'Work');
    assert.equal(snapshot.usage.remaining_percent, 12);
    assert.equal(snapshot.usage.resets_at, null);
    assert.equal(snapshot.stale, false);
    assert.equal(snapshot.error, null);
    assert.ok(!JSON.stringify(snapshot).includes('private-token'));
    widget.updateSettings({ account: '', limit: 'five_hour' });
    snapshot = widget.getSnapshot();
    assert.equal(snapshot.usage.remaining_percent, 73);
    assert.equal(snapshot.usage.resets_at, '2099-01-01T00:00:00.000Z');
    widget.setActive(false);
    fail = true;
    await widget.source.refresh(true);
    snapshot = widget.getSnapshot();
    assert.equal(snapshot.active, false);
    assert.equal(snapshot.stale, true);
    assert.equal(snapshot.error, 'Helper offline');
    assert.equal(snapshot.usage.remaining_percent, 73);
    assert.equal(calls, 2);
    widget.updateSettings({ account: 'missing@example.com' });
    assert.equal(widget.getSnapshot().usage.error, 'No account');
    widget.source.error = '';
    widget.source.data = { providers: { moonshot: { limits: { balance: { remaining_amount: 123.45, currency: 'CNY' } } } }, fetchedAt: Date.now() - 36 * 60000 };
    widget.updateSettings({ provider: 'moonshot', limit: 'balance', account: '' });
    snapshot = widget.getSnapshot();
    assert.equal(snapshot.usage.remaining_amount, 123.45);
    assert.equal(snapshot.usage.currency, 'CNY');
    assert.equal(snapshot.stale, true);
});
test('press opens provider defaults or an override, including while offline', () => {
    const { Widget, opened } = runtime();
    const widget = new Widget('key');
    for (const [provider, expected] of Object.entries({
        claude: 'https://claude.ai/new#settings/usage', codex: 'https://chatgpt.com/#settings/Usage',
        gemini: 'https://one.google.com/ai/activity',
        'opencode-go': 'https://opencode.ai/go', moonshot: 'https://platform.kimi.com/console/account',
        'moonshot-cn': 'https://platform.kimi.com/console/account', 'kimi-code': 'https://www.kimi.com/code/console', xai: 'https://grok.com/?_s=usage'
    })) {
        widget.settings = { provider };
        widget.handlePress(); assert.equal(opened.at(-1), expected);
    }
    widget.settings = { provider: 'opencode-go', url: '  https://opencode.ai/workspace/example/go  ' };
    widget.handlePress(); assert.equal(opened.at(-1), 'https://opencode.ai/workspace/example/go');
    widget.settings.url = '  ';
    widget.handlePress(); assert.equal(opened.at(-1), 'https://opencode.ai/go');
    const count = opened.length;
    widget.destroy(); widget.handlePress(); assert.equal(opened.length, count);
});
test('press opens normally before requesting native focus, and focus failure is harmless', async () => {
    const events = [];
    const { Widget, opened } = runtime(undefined, async url => {
        assert.equal(opened.at(-1), url);
        events.push(url);
        throw new Error('Focus denied');
    });
    const widget = new Widget('key');
    widget.settings = { url: '  https://example.com/usage  ' };
    widget.handlePress();
    assert.equal(opened.length, 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['https://example.com/usage']);
    widget.handlePress();
    widget.destroy();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.length, 1);
    widget.handlePress();
    assert.equal(opened.length, 2);
});

test('saved helper URLs cannot override the runtime endpoint', async () => {
    const urls = [];
    const { Widget } = runtime(async url => {
        urls.push(url);
        return { ok: true, json: async () => ({ ...fixture, fetchedAt: Date.now() }) };
    });
    const a = new Widget('a');
    a.updateSettings({ helperUrl: 'http://example.com/usage' }); await a.source.pending;
    assert.equal(urls[0], 'http://127.0.0.1:23456/usage');
    assert.equal(a.settings.helperUrl, undefined);
    a.destroy();
});
test('press opens the page and forces a shared refresh, including offline recovery', async () => {
    const urls = [];
    const { Widget, opened, texts } = runtime(async url => {
        urls.push(url);
        if (urls.length === 1) throw new Error('offline');
        return { ok: true, json: async () => ({ ...fixture, fetchedAt: Date.now() }) };
    });
    const a = new Widget('a'); const b = new Widget('b');
    a.updateSettings({}); b.updateSettings({ limit: 'seven_day' });
    await a.source.pending;
    a.handlePress(); b.handlePress();
    assert.equal(opened.length, 2);
    await a.source.pending;
    assert.equal(urls.length, 2);
    assert.equal(new URL(urls[1]).searchParams.get('refresh'), '1');
    assert.ok(texts.includes('73%')); assert.ok(texts.includes('0%'));
    a.destroy(); b.destroy();
    a.handlePress(); assert.equal(urls.length, 2); assert.equal(opened.length, 2);
});
test('helper caches, coalesces requests, rate-limits retries and validates browser access', async t => {
    let calls = 0; let time = 100000; let fail = false;
    const usageRoute = createUsageRoute({ now: () => time, run: async () => {
        calls++; await new Promise(resolve => setTimeout(resolve, 10));
        if (fail) throw new Error('secret upstream response');
        return fixture;
    } });
    const server = createServer({ routes: new Map([['/usage', usageRoute]]) });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const url = 'http://127.0.0.1:' + server.address().port + '/usage';
    const get = (suffix = '') => fetch(url + suffix, { headers: { 'X-Ulanzi-Usage': '1', Origin: 'null' } });
    const responses = await Promise.all([get(), get()]);
    assert.equal(calls, 1);
    assert.equal((await responses[0].json()).providers.codex.accounts[1].limits.five_hour.remaining_percent, 73);
    assert.equal((await get('?refresh=1')).status, 200); assert.equal(calls, 1);
    time += 90000; await get('?refresh=1'); assert.equal(calls, 2);
    time += 1800001; fail = true;
    const failed = await get(); assert.equal(failed.status, 503);
    assert.ok(!(await failed.text()).includes('secret'));
    await get(); assert.equal(calls, 3);
    time += 90000; fail = false; assert.equal((await get()).status, 200);
    assert.equal((await fetch(url)).status, 403);
    assert.equal((await fetch(url, { headers: { Origin: 'https://evil.example', 'X-Ulanzi-Usage': '1' } })).status, 403);
    const badHostStatus = await new Promise((resolve, reject) => {
        require('node:http').get(url, { headers: { Host: 'evil.example', 'X-Ulanzi-Usage': '1' } }, response => {
            response.resume(); resolve(response.statusCode);
        }).on('error', reject);
    });
    assert.equal(badHostStatus, 403);
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'null' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'null');
});
test('refresh endpoint shares the usage cache, throttle and in-flight requests', async t => {
    let calls = 0; let time = 100000; let fail = false;
    const usageRoute = createUsageRoute({ now: () => time, run: async () => {
        calls++;
        await new Promise(resolve => setTimeout(resolve, 20));
        if (fail) throw new Error('private upstream details');
        return fixture;
    } });
    const server = createServer({ routes: createRoutes({ usageRoute }) });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const base = 'http://127.0.0.1:' + server.address().port;
    const headers = { 'X-Ulanzi-Bridge': '1', Origin: 'null' };
    const read = () => fetch(base + '/usage', { headers });
    const refresh = () => fetch(base + '/usage/refresh', { method: 'POST', headers });
    const initial = await (await read()).json();
    assert.equal(calls, 1);
    assert.deepEqual(await (await refresh()).json(), initial);
    assert.equal(calls, 1);
    time += 90000;
    assert.deepEqual(await (await read()).json(), initial);
    const responses = await Promise.all([refresh(), refresh()]);
    assert.equal(calls, 2);
    const updated = await responses[0].json();
    assert.equal(updated.fetchedAt, time);
    assert.deepEqual(await responses[1].json(), updated);
    assert.deepEqual(await (await read()).json(), updated);
    assert.equal(calls, 2);

    const endpoint = base + '/usage/refresh';
    assert.equal((await fetch(endpoint, { method: 'POST' })).status, 403);
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { 'X-Ulanzi-Usage': '1' } })).status, 403);
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
    const wrongMethod = await fetch(endpoint, { headers });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
    const preflight = await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: 'null' } });
    assert.equal(preflight.status, 204);
    assert.ok(preflight.headers.get('access-control-allow-methods').includes('POST'));
    assert.equal(calls, 2);

    time += 90000; fail = true;
    const failed = await refresh();
    assert.equal(failed.status, 503);
    assert.ok(!(await failed.text()).includes('private'));
    assert.equal((await refresh()).status, 503);
    assert.equal(calls, 3);
    time += 90000; fail = false;
    assert.equal((await refresh()).status, 200);
    assert.equal(calls, 4);
});

test('usage options are trimmed, typed and bounded', () => {
    assert.deepEqual(sanitizeOptions(null), { proxy: '' });
    assert.deepEqual(sanitizeOptions('http://127.0.0.1:7890'), { proxy: '' });
    assert.deepEqual(sanitizeOptions({ proxy: 7890 }), { proxy: '' });
    assert.deepEqual(sanitizeOptions({ proxy: '  http://127.0.0.1:7890  ' }), { proxy: 'http://127.0.0.1:7890' });
    assert.equal(sanitizeOptions({ proxy: 'x'.repeat(500) }).proxy.length, 300);
});
test('invalid proxies reject before any request is made', async () => {
    const calls = [];
    const fetchImpl = async (...args) => { calls.push(args); return { ok: true }; };
    let stored = { proxy: 'not a url' };
    const proxyFetch = createProxyFetch({ optionsStore: { read: () => stored }, fetchImpl });
    await assert.rejects(proxyFetch('https://api.example.com/usage'), /invalid_proxy/);
    stored = { proxy: 'socks5://127.0.0.1:1080' };
    await assert.rejects(proxyFetch('https://api.example.com/usage'), /invalid_proxy/);
    assert.equal(calls.length, 0);
});
test('a configured proxy tunnels https requests and never falls back to direct', async t => {
    const seen = [];
    const proxy = http.createServer();
    proxy.on('connect', (req, socket) => { seen.push(req.url); socket.destroy(); });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));
    let stored = { proxy: 'http://127.0.0.1:' + proxy.address().port };
    const calls = [];
    const fetchImpl = async (...args) => { calls.push(args); return { ok: true }; };
    const proxyFetch = createProxyFetch({ optionsStore: { read: () => stored }, fetchImpl });
    // The tunnel fails after CONNECT here; what matters is the proxy saw it.
    await assert.rejects(proxyFetch('https://api.example.com/usage'));
    assert.deepEqual(seen, ['api.example.com:443']);
    assert.equal(calls.length, 0);
    // Plain-http targets fail closed instead of bypassing the tunnel.
    await assert.rejects(proxyFetch('http://api.example.com/usage'), /invalid_request/);
    assert.deepEqual(seen, ['api.example.com:443']);
    // Without a proxy the direct fetch implementation is used untouched.
    stored = { proxy: '' };
    await proxyFetch('https://api.example.com/usage');
    assert.equal(calls.length, 1);
    assert.deepEqual(seen, ['api.example.com:443']);
    // A dead proxy rejects instead of going direct.
    stored = { proxy: 'http://127.0.0.1:1' };
    await assert.rejects(proxyFetch('https://api.example.com/usage'));
    assert.equal(calls.length, 1);
    assert.deepEqual(seen, ['api.example.com:443']);
});
test('proxy credentials are sent as basic proxy authorization', async t => {
    let authorization = null;
    const proxy = http.createServer();
    proxy.on('connect', (req, socket) => { authorization = req.headers['proxy-authorization'] || null; socket.destroy(); });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));
    const stored = { proxy: 'http://user:pass@127.0.0.1:' + proxy.address().port };
    const proxyFetch = createProxyFetch({ optionsStore: { read: () => stored }, fetchImpl: async () => ({ ok: true }) });
    await assert.rejects(proxyFetch('https://api.example.com/usage'));
    assert.equal(authorization, 'Basic ' + Buffer.from('user:pass').toString('base64'));
});
test('proxied response bodies can be cancelled after they end without crashing the process', async t => {
    const upstream = http.createServer((req, res) => {
        if (req.url === '/limited') res.writeHead(429).end('{"error":"rate_limited"}');
        else res.writeHead(200).end(JSON.stringify({ ok: true, pad: 'x'.repeat(100000) }));
    });
    const proxy = http.createServer();
    proxy.on('connect', (req, socket) => {
        const out = net.connect(upstream.address().port, '127.0.0.1', () => {
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            out.pipe(socket).pipe(out);
        });
        out.on('error', () => socket.destroy());
        socket.on('error', () => out.destroy());
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        upstream.close(); upstream.closeAllConnections();
        proxy.close(); proxy.closeAllConnections();
    });
    const uncaught = [];
    const onUncaught = error => uncaught.push(error);
    process.on('uncaughtException', onUncaught);
    t.after(() => process.off('uncaughtException', onUncaught));
    // The tunnel stays plaintext; only the stream handling is under test.
    const tlsConnect = ({ socket }) => { process.nextTick(() => socket.emit('secureConnect')); return socket; };
    const proxyFetch = createProxyFetch({ optionsStore: { read: () => ({ proxy: 'http://127.0.0.1:' + proxy.address().port }) }, tlsConnect });
    for (let i = 0; i < 10; i++) {
        const response = await proxyFetch('https://api.example.com/limited');
        assert.equal(response.status, 429);
        await response.body.cancel();
    }
    const data = await (await proxyFetch('https://api.example.com/usage')).json();
    assert.equal(data.ok, true);
    assert.equal(data.pad.length, 100000);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(uncaught.map(error => error.code), []);
});
test('usage options round-trip through the shared bridge routes', async t => {
    let stored = { proxy: '' };
    const optionsStore = { read: () => stored, write: options => { stored = sanitizeOptions(options); return stored; } };
    const server = createServer({ routes: createRoutes({ optionsStore, usageRoute: createUsageRoute({ run: async () => fixture }) }) });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const base = 'http://127.0.0.1:' + server.address().port;
    const headers = { 'X-Ulanzi-Bridge': '1', Origin: 'null' };
    assert.deepEqual(await (await fetch(base + '/usage/options', { headers })).json(), { proxy: '' });
    const saved = await fetch(base + '/usage/options/save', { method: 'POST', headers, body: JSON.stringify({ proxy: ' http://127.0.0.1:7890 ' }) });
    assert.equal(saved.status, 200);
    assert.deepEqual((await saved.json()).options, { proxy: 'http://127.0.0.1:7890' });
    assert.deepEqual(await (await fetch(base + '/usage/options', { headers })).json(), { proxy: 'http://127.0.0.1:7890' });
    assert.equal((await fetch(base + '/usage/options/save', { headers })).status, 405);
    assert.equal((await fetch(base + '/usage/options', { method: 'POST', headers })).status, 405);
    assert.equal((await fetch(base + '/usage/options')).status, 403);
});
test('helper excludes secrets and isolates provider errors', () => {
    const output = sanitize({ providers: { codex: fixture.providers.codex, claude: { error: 'secret token' } }, token: 'secret' });
    assert.ok(!JSON.stringify(output).includes('secret'));
    assert.equal(output.providers.codex.accounts[1].limits.five_hour.remaining_percent, 73);
    assert.ok(output.providers.claude.error);
    const radius = sanitize({ providers: { radius: { url: 'https://radius.earendil.com/organizations/org_1/billing', accounts: [{ active: true, limits: {
        monthly: { used_percent: 25, remaining_percent: 75, resets_at: '2030-04-01T00:00:00Z', window_starts_at: '2030-03-01T00:00:00Z' },
        balance: { remaining_amount: 4.5, currency: 'USD' }
    } }] } } });
    assert.equal(radius.providers.radius.accounts[0].limits.monthly.remaining_percent, 75);
    assert.equal(radius.providers.radius.accounts[0].limits.monthly.window_starts_at, '2030-03-01T00:00:00Z');
    assert.deepEqual(radius.providers.radius.accounts[0].limits.balance, { remaining_percent: null, used_percent: null, remaining_amount: 4.5, currency: 'USD', resets_at: null });
    assert.equal(radius.providers.radius.url, 'https://radius.earendil.com/organizations/org_1/billing');
    const unsafe = sanitize({ providers: { radius: { url: 'javascript:alert(1)', accounts: [] } } });
    assert.equal(unsafe.providers.radius.url, undefined);
});
test('different widget routes share one server and failures stay isolated', async t => {
    const server = createServer({ routes: new Map([
        ['/usage', createUsageRoute({ run: async () => fixture })],
        ['/system-stats', async url => ({ sample: url.searchParams.get('sample'), cpu: 42 })],
        ['/broken', async () => { throw new Error('private details'); }]
    ]) });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const base = 'http://127.0.0.1:' + server.address().port;
    const get = route => fetch(base + route, { headers: { 'X-Ulanzi-Bridge': '1', Origin: 'null' } });
    const [usage, stats] = await Promise.all([get('/usage'), get('/system-stats?sample=latest')]);
    assert.ok((await usage.json()).providers.codex);
    assert.deepEqual(await stats.json(), { sample: 'latest', cpu: 42 });
    assert.equal((await get('/unknown')).status, 404);
    const broken = await get('/broken');
    assert.equal(broken.status, 503); assert.ok(!(await broken.text()).includes('private'));
    assert.equal((await get('/system-stats')).status, 200);
    assert.equal((await fetch(base + '/system-stats', { headers: { 'X-Ulanzi-Usage': '1' } })).status, 403);
    assert.equal((await fetch(base + '/system-stats', { method: 'POST', headers: { 'X-Ulanzi-Bridge': '1' } })).status, 405);
});
test('manifest assets, scripts and localization entries are complete', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json')));
    for (const action of manifest.Actions) {
        for (const file of [action.Icon, action.PropertyInspectorPath, ...action.States.map(s => s.Image)]) {
            assert.ok(fs.existsSync(path.join(root, file)), file);
        }
    }
    for (const lang of ['en', 'zh_CN']) {
        const locale = JSON.parse(fs.readFileSync(path.join(root, lang + '.json')));
        assert.equal(locale.Actions.length, manifest.Actions.length);
    }
    const app = fs.readFileSync(path.join(root, 'plugin/app.html'), 'utf8');
    assert.ok(app.indexOf('widgets/ai-usage.js') < app.indexOf('./app.js'));
});
test('reference percentage thresholds, balance split and balance thresholds', () => {
    const { Widget } = runtime();
    for (const [remaining, color] of [[0, '#e63c32'], [29.9, '#e63c32'], [30, '#f0be00'], [59.9, '#f0be00'], [60, '#00c850'], [100, '#00c850']]) {
        assert.equal(Widget.presentation({ remaining }, false).color, color);
    }
    assert.equal(Widget.presentation({ error: 'No limit data' }).color, '#a0a0a0');
    assert.equal(Widget.presentation({ error: 'Rate limited' }).center, '429');
    for (const [amount, currency, center, footer, color] of [
        [123.45, 'CNY', '¥123', '.45', '#00c850'], [12345.67, 'CNY', '¥12K', '.345', '#00c850'],
        [70, 'CNY', '¥70', '.00', '#00c850'], [36, 'CNY', '¥36', '.00', '#f0be00'],
        [35.99, 'CNY', '¥35', '.99', '#e63c32'], [12, 'USD', '$12', '.00', '#00c850'],
        [6, 'USD', '$6', '.00', '#f0be00'], [-1, 'USD', '$0', '.00', '#e63c32']
    ]) {
        const display = Widget.presentation({ amount, currency }, false);
        assert.equal(display.center, center); assert.equal(display.footer, footer); assert.equal(display.color, color);
    }
    const data = sanitize({ providers: { moonshot: { accounts: [{ active: true, limits: { balance: { remaining_amount: 123.45, currency: 'CNY' } } }] } } });
    assert.equal(Widget.selectUsage(data, { provider: 'moonshot', limit: 'balance' }).amount, 123.45);
});
test('gauges cover day windows only and clamp the remaining share of the period', () => {
    const { Widget } = runtime();
    const now = Date.parse('2030-03-10T00:00:00Z');
    const day = 86400000;
    for (const limit of ['five_hour', 'rolling', 'balance', 'absent']) {
        assert.equal(Widget.gauges({ remaining: 50, reset: now + day }, limit, now), null);
    }
    assert.equal(Widget.gauges({ error: 'No account' }, 'seven_day', now), null);
    assert.equal(Widget.gauges({ amount: 12, currency: 'USD' }, 'seven_day', now), null);
    assert.deepEqual({ ...Widget.gauges({ remaining: 40, reset: now + 3.5 * day }, 'seven_day', now) }, { usage: 0.4, time: 0.5 });
    assert.deepEqual({ ...Widget.gauges({ remaining: 0, reset: now + 15 * day }, 'monthly', now) }, { usage: 0, time: 0.5 });
    assert.equal(Widget.gauges({ remaining: 60, reset: now - day }, 'weekly', now).time, 0);
    assert.equal(Widget.gauges({ remaining: 60, reset: now + 30 * day }, 'weekly', now).time, 1);
    assert.equal(Widget.gauges({ remaining: 60 }, 'weekly', now).time, null);
});
test('gauge styles draw only when selected, and never for hour windows', async () => {
    for (const [gauge, limit, arcs, rects] of [['none', 'seven_day', 0, 1], ['pie', 'seven_day', 0, 1], ['bars', 'seven_day', 0, 5], ['bars', 'five_hour', 0, 1]]) {
        const limits = { five_hour: { remaining_percent: 73, resets_at: '2099-01-01T00:00:00Z' }, seven_day: { remaining_percent: 40, resets_at: '2099-01-01T00:00:00Z' } };
        const { Widget, shapes } = runtime(async () => ({ ok: true, json: async () => ({ providers: { codex: { accounts: [{ active: true, limits }] } }, fetchedAt: Date.now() }) }));
        const widget = new Widget('gauge');
        widget.updateSettings({ gauge, limit });
        await widget.source.pending;
        shapes.length = 0;
        widget.render();
        assert.equal(shapes.filter(shape => shape[0] === 'arc').length, arcs, gauge + '/' + limit);
        assert.equal(shapes.filter(shape => shape[0] === 'rect').length, rects, gauge + '/' + limit);
    }
});
test('7D keys show one pip per banked reset colored by expiry and collapse above three', async () => {
    const { Widget } = runtime();
    const now = Date.parse('2030-03-10T00:00:00Z');
    const day = 86400000;
    assert.equal(Widget.resetColor(now + 2 * day, now), '#e63c32');
    assert.equal(Widget.resetColor(now + 3 * day, now), '#e63c32');
    assert.equal(Widget.resetColor(now + 5 * day, now), '#f0be00');
    assert.equal(Widget.resetColor(now + 7 * day, now), '#f0be00');
    assert.equal(Widget.resetColor(now + 8 * day, now), '#ffffff');
    assert.equal(Widget.resetColor(NaN, now), '#ffffff');
    const data = sanitize({ providers: { codex: { accounts: [{ active: true, reset_credits: 2, reset_expiries: ['2030-03-20T00:00:00Z', 'bad', '2030-03-12T00:00:00Z'], limits: {
        five_hour: { remaining_percent: 73 }, seven_day: { remaining_percent: 40 }
    } }] }, claude: { accounts: [{ active: true, reset_credits: -1, reset_expiries: ['2030-03-12T00:00:00Z'], limits: { seven_day: { remaining_percent: 40 } } }] } } });
    assert.deepEqual(data.providers.codex.accounts[0].reset_expiries, ['2030-03-20T00:00:00Z', '2030-03-12T00:00:00Z']);
    assert.equal(data.providers.claude.accounts[0].reset_expiries, undefined);
    const selected = Widget.selectUsage(data, { limit: 'seven_day' });
    assert.equal(selected.resets, 2);
    assert.deepEqual([...selected.resetExpiries], [Date.parse('2030-03-12T00:00:00Z'), Date.parse('2030-03-20T00:00:00Z')]);
    assert.equal(Widget.selectUsage(data, { limit: 'five_hour' }).resets, 2);
    assert.equal(Widget.selectUsage(data, { provider: 'claude', limit: 'seven_day' }).resets, 0);
    const soon = new Date(Date.now() + day).toISOString();
    const later = new Date(Date.now() + 30 * day).toISOString();
    for (const [resets, expiries, colors, label, limit = 'seven_day'] of [
        [0, [], [], null], [2, [later, soon], ['#e63c32', '#ffffff'], null], [3, [soon], ['#e63c32', '#ffffff', '#ffffff'], null], [5, [later, soon], ['#e63c32'], '×5'],
        [2, [soon], [], null, 'five_hour']
    ]) {
        const limits = { [limit]: { remaining_percent: 40, resets_at: '2099-01-01T00:00:00Z' } };
        const { Widget, shapes, texts } = runtime(async () => ({ ok: true, json: async () => ({ providers: { codex: { accounts: [{ active: true, reset_credits: resets, reset_expiries: expiries, limits }] } }, fetchedAt: Date.now() }) }));
        const widget = new Widget('pips');
        widget.updateSettings({ limit });
        await widget.source.pending;
        const fills = [];
        widget.ctx.arc = function () { fills.push(this.fillStyle); };
        texts.length = 0;
        widget.render();
        assert.deepEqual(fills, colors, limit + '/' + resets);
        if (label) assert.ok(texts.includes(label));
        assert.equal(widget.getSnapshot().usage.reset_credits, resets);
        widget.destroy();
    }
});
test('Radius monthly keys label the calendar window and bar the period', async () => {
    const start = Date.parse('2030-03-01T00:00:00Z');
    const end = Date.parse('2030-04-01T00:00:00Z');
    const { Widget, texts, shapes, opened } = runtime(async () => ({ ok: true, json: async () => ({ providers: {
        radius: { url: 'https://radius.earendil.com/organizations/org_1/billing', accounts: [{ active: true, limits: { monthly: { used_percent: 25, resets_at: new Date(end).toISOString(), window_starts_at: new Date(start).toISOString() } } }] }
    }, fetchedAt: Date.now() }) }));
    const widget = new Widget('radius-monthly');
    widget.updateSettings({ provider: 'radius', limit: 'monthly', gauge: 'bars' });
    await widget.source.pending;
    assert.ok(texts.includes('MONTH'));
    assert.ok(texts.includes('75%'));
    const now = start + (end - start) / 4;
    assert.deepEqual({ ...Widget.gauges(Widget.selectUsage(widget.source.data, { provider: 'radius', limit: 'monthly' }), 'monthly', now) }, { usage: 0.75, time: 0.75 });
    assert.ok(shapes.some(shape => shape[0] === 'rect'));
    widget.handlePress();
    assert.deepEqual(opened, ['https://radius.earendil.com/organizations/org_1/billing']);
    widget.destroy();
});
test('Gemini renders 5h/7d quotas, AI credit balances and Team plan n/a state', async () => {
    const sanitized = sanitize({ providers: { gemini: { accounts: [{ active: true, limits: {
        five_hour: { remaining_percent: 85, used_percent: 15, resets_at: '2099-01-01T00:00:00Z' },
        seven_day: { remaining_percent: 100, used_percent: 0, resets_at: null },
        balance: { remaining_amount: 850, currency: 'CREDITS', remaining_percent: 85 }
    } }] } } });
    assert.equal(sanitized.providers.gemini.accounts[0].limits.balance.currency, 'CREDITS');
    const { Widget, texts } = runtime(async () => ({ ok: true, json: async () => ({ ...sanitized, fetchedAt: Date.now() }) }));
    const widget = new Widget('gemini-key');
    widget.updateSettings({ provider: 'gemini', limit: 'balance' });
    await widget.source.pending;
    assert.ok(texts.includes('BAL'));
    assert.ok(texts.includes('850'));
    assert.ok(texts.includes('CR'));
    assert.deepEqual({ ...Widget.presentation({ amount: 25000, currency: 'CREDITS' }, false) }, { center: '25K', footer: 'CR', color: '#00c850' });
    assert.equal(Widget.presentation({ amount: 850, currency: 'CREDITS', remaining: 20 }, false).color, '#e63c32');
    assert.equal(Widget.presentation({ amount: 100, currency: 'CREDITS' }, false).color, '#f0be00');
    assert.equal(Widget.presentation({ amount: 20, currency: 'CREDITS' }, false).color, '#e63c32');
    assert.equal(Widget.selectUsage({ providers: { gemini: { accounts: [{ active: true, limits: {} }] } } }, { provider: 'gemini', limit: 'five_hour' }).error, 'No limit data');
    assert.ok(fs.existsSync(path.join(root, 'resources/ai-usage/gemini.svg')));
    widget.destroy();
});
