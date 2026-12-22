const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createUsageClient, claudeLimits, claudeResets, codexLimits, codexResets, geminiLimits, geminiCredits, grokLimits, kimiCodeLimits, radiusLimits } = require('../me.iany.js.ulanziPlugin/bridge/usage-providers.cjs');
const time = 1900000000000;
const jwt = claims => 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
const codexUsage = { rate_limit: {
    primary_window: { limit_window_seconds: 604800, used_percent: 45, reset_at: time / 1000 + 86400 },
    secondary_window: { limit_window_seconds: 18000, used_percent: 12, reset_at: time / 1000 + 3600 }
} };
const claudeUsage = { five_hour: { utilization: 27, resets_at: '2030-03-18T12:00:00Z' }, limits: [
    { kind: 'weekly_scoped', percent: 65, resets_at: '2030-03-18T12:00:00Z', scope: { model: { display_name: 'Fable' } } }
] };
async function setup(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ulanzi-usage-test-'));
    t.after(async () => {
        assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
        assert.ok(path.basename(dir).startsWith('ulanzi-usage-test-'));
        for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir, name));
        await fs.rmdir(dir);
    });
    const claudeFile = path.join(dir, 'claude.json'); const codexFile = path.join(dir, 'codex.json');
    const claude = { other: { keep: true }, claudeAiOauth: { accessToken: 'claude-access', refreshToken: 'claude-refresh', expiresAt: time + 3600000, scopes: ['keep'] } };
    const codex = { other: { keep: true }, tokens: { access_token: jwt({ exp: time / 1000 + 3600 }), refresh_token: 'codex-refresh', id_token: jwt({ email: 'active@example.com' }), account_id: 'test-account' } };
    await fs.writeFile(claudeFile, JSON.stringify(claude)); await fs.writeFile(codexFile, JSON.stringify(codex));
    return { claude, codex, claudeFile, codexFile, options: {
        home: dir, env: { ULANZI_CLAUDE_CREDENTIALS: claudeFile, ULANZI_CODEX_CREDENTIALS: codexFile }, now: () => time, keychain: null
    } };
}
const json = data => new Response(JSON.stringify(data), { status: 200 });
test('OpenCode credentials provide Go windows and independent Moonshot China balance', async t => {
    const data = await setup(t);
    const authFile = path.join(path.dirname(data.codexFile), 'opencode.json');
    data.options.env.ULANZI_OPENCODE_AUTH = authFile;
    await fs.writeFile(authFile, JSON.stringify({
        'opencode-go': { type: 'api', key: 'go-key' },
        moonshotai: { type: 'api', key: 'international-key' },
        'moonshotai-cn': { type: 'api', key: 'china-key' }
    }));
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://opencode.ai/zen/go/v1/usage') {
            assert.equal(options.headers.Authorization, 'Bearer go-key');
            return json({ usage: {
                rolling: { percent: 25, resetsAt: '2030-03-18T12:00:00Z' },
                weekly: { percent: 80, resetsAt: '2030-03-20T12:00:00Z' },
                monthly: { percent: 0, resetsAt: '2030-04-01T00:00:00Z' }
            } });
        }
        if (url.includes('moonshot.')) {
            assert.equal(options.headers.Authorization, url.includes('.cn/') ? 'Bearer china-key' : 'Bearer international-key');
            return json({ code: 0, data: { available_balance: url.includes('.cn/') ? 123.45 : 12.34 } });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    const limits = result.providers['opencode-go'].accounts[0].limits;
    assert.equal(limits.rolling.remaining_percent, 75);
    assert.equal(limits.weekly.remaining_percent, 20);
    assert.equal(limits.monthly.remaining_percent, 100);
    assert.equal(result.providers['moonshot-cn'].accounts[0].limits.balance.currency, 'CNY');
    assert.equal(result.providers.moonshot.accounts[0].limits.balance.currency, 'USD');
    assert.ok(!JSON.stringify(result).includes('-key'));
});
test('OpenCode v2 provides the Go key from account.json or the SQLite credential store', async t => {
    const data = await setup(t);
    const dir = path.dirname(data.codexFile);
    data.options.env.ULANZI_OPENCODE_ACCOUNT = path.join(dir, 'account.json');
    data.options.env.ULANZI_OPENCODE_DB = path.join(dir, 'missing.db');
    await fs.writeFile(data.options.env.ULANZI_OPENCODE_ACCOUNT, JSON.stringify({
        version: 2,
        accounts: {
            'acc-1': { id: 'acc-1', serviceID: 'opencode-go', description: 'default', credential: { type: 'api', key: 'account-go-key' } },
            'acc-2': { id: 'acc-2', serviceID: 'other', credential: { type: 'api', key: 'unrelated' } }
        },
        active: { 'opencode-go': 'acc-1' }
    }));
    const usage = { usage: { weekly: { percent: 40, resetsAt: '2030-03-20T12:00:00Z' } } };
    const fetchImpl = expected => async (url, options) => {
        if (url === 'https://opencode.ai/zen/go/v1/usage') {
            assert.equal(options.headers.Authorization, 'Bearer ' + expected);
            return json(usage);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    };
    const fromAccount = await createUsageClient({ ...data.options, fetchImpl: fetchImpl('account-go-key') })();
    assert.equal(fromAccount.providers['opencode-go'].accounts[0].limits.weekly.remaining_percent, 60);
    assert.ok(!JSON.stringify(fromAccount).includes('account-go-key'));
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { t.skip('node:sqlite unavailable'); return; }
    const dbFile = path.join(dir, 'opencode.db');
    data.options.env.ULANZI_OPENCODE_DB = dbFile;
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)');
    const insert = db.prepare('INSERT INTO credential (id, integration_id, value, active, time_updated) VALUES (?, ?, ?, ?, ?)');
    insert.run('cred-old', 'opencode-go', JSON.stringify({ type: 'key', key: 'db-old-key' }), 0, 100);
    insert.run('cred-active', 'opencode-go', JSON.stringify({ type: 'key', key: 'db-go-key' }), 1, 50);
    insert.run('cred-other', 'moonshotai-cn', JSON.stringify({ type: 'key', key: 'unrelated' }), 1, 200);
    db.close();
    const fromDb = await createUsageClient({ ...data.options, fetchImpl: fetchImpl('db-go-key') })();
    assert.equal(fromDb.providers['opencode-go'].accounts[0].limits.weekly.remaining_percent, 60);
    assert.ok(!JSON.stringify(fromDb).includes('db-go-key'));
});
test('OpenCode v2 stores also serve Moonshot and Kimi Code API keys', async t => {
    const data = await setup(t);
    const dir = path.dirname(data.codexFile);
    data.options.env.ULANZI_OPENCODE_ACCOUNT = path.join(dir, 'account.json');
    data.options.env.ULANZI_OPENCODE_DB = path.join(dir, 'opencode.db');
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { t.skip('node:sqlite unavailable'); return; }
    await fs.writeFile(data.options.env.ULANZI_OPENCODE_ACCOUNT, JSON.stringify({
        version: 2,
        accounts: { 'acc-moonshot': { id: 'acc-moonshot', serviceID: 'moonshotai-cn', credential: { type: 'api', key: 'account-moonshot-key' } } },
        active: { 'moonshotai-cn': 'acc-moonshot' }
    }));
    const db = new DatabaseSync(data.options.env.ULANZI_OPENCODE_DB);
    db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)');
    const insert = db.prepare('INSERT INTO credential (id, integration_id, value, active, time_updated) VALUES (?, ?, ?, ?, ?)');
    insert.run('cred-moonshot', 'moonshotai-cn', JSON.stringify({ type: 'key', key: 'db-moonshot-key' }), 1, 10);
    insert.run('cred-kimi', 'kimi-code-plan-cn', JSON.stringify({ type: 'key', key: 'db-kimi-key' }), 1, 10);
    db.close();
    const seen = {};
    const kimiUsage = { usages: { limit_5h: { used_ratio: 0.5, reset_time: '2030-03-23T12:00:00Z' } } };
    const result = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url.includes('kimi')) { seen[url] = options.headers.Authorization; return json(kimiUsage); }
        if (url.includes('moonshot')) { seen[url] = options.headers.Authorization; return json({ code: 0, data: { available_balance: 5 } }); }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(seen['https://api.moonshot.cn/v1/users/me/balance'], 'Bearer db-moonshot-key');
    assert.equal(seen['https://api.kimi.com/coding/v1/usages'], 'Bearer db-kimi-key');
    assert.ok(!seen['https://api.moonshot.ai/v1/users/me/balance']);
    assert.equal(result.providers['moonshot-cn'].accounts[0].limits.balance.currency, 'CNY');
    assert.equal(result.providers.moonshot.accounts[0].limits.balance.currency, 'CNY');
    assert.equal(result.providers['kimi-code'].accounts[0].limits.five_hour.remaining_percent, 50);
    assert.ok(!JSON.stringify(result).includes('-key'));
});
const OPENCODE_GO_CONSOLE_VALUE = expires => ({
    type: 'oauth', methodID: 'device', access: 'console-access', refresh: 'console-refresh',
    expires, metadata: { server: 'https://console.test', orgID: 'org_1', orgName: 'Org' }
});
async function opencodeConsoleDb(t, file, value) {
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { t.skip('node:sqlite unavailable'); return null; }
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)');
    db.prepare('INSERT INTO credential (id, integration_id, value, active, time_updated) VALUES (?, ?, ?, ?, ?)')
        .run('cred-1', 'opencode', JSON.stringify(value), 1, 1);
    db.close();
    return DatabaseSync;
}
test('OpenCode Go prefers the console OAuth login and sends the org header', async t => {
    const data = await setup(t);
    const dbFile = path.join(path.dirname(data.codexFile), 'opencode.db');
    if (!await opencodeConsoleDb(t, dbFile, OPENCODE_GO_CONSOLE_VALUE(time + 3600000))) return;
    data.options.env.ULANZI_OPENCODE_DB = dbFile;
    const calls = [];
    const result = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://opencode.ai/inference/go/v1/usage') {
            calls.push(options.headers);
            return json({ usage: { rolling: { percent: 25, resetsAt: '2030-03-18T12:00:00Z' } } });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].Authorization, 'Bearer console-access');
    assert.equal(calls[0]['x-org-id'], 'org_1');
    assert.equal(result.providers['opencode-go'].accounts[0].limits.rolling.remaining_percent, 75);
    assert.ok(!JSON.stringify(result).includes('console-access'));
});
test('OpenCode Go refreshes an expiring console token and writes it back', async t => {
    const data = await setup(t);
    const dbFile = path.join(path.dirname(data.codexFile), 'opencode.db');
    const DatabaseSync = await opencodeConsoleDb(t, dbFile, OPENCODE_GO_CONSOLE_VALUE(time - 1000));
    if (!DatabaseSync) return;
    data.options.env.ULANZI_OPENCODE_DB = dbFile;
    const posts = [];
    const result = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://console.test/auth/device/token') {
            assert.equal(options.method, 'POST');
            assert.equal(options.headers['Content-Type'], 'application/json');
            posts.push(JSON.parse(options.body));
            return json({ access_token: 'rotated-console', refresh_token: 'rotated-refresh', expires_in: 3600, org_id: 'org_2' });
        }
        if (url === 'https://opencode.ai/inference/go/v1/usage') {
            assert.equal(options.headers.Authorization, 'Bearer rotated-console');
            return json({ usage: { rolling: { percent: 25, resetsAt: '2030-03-18T12:00:00Z' } } });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.deepEqual(posts, [{ grant_type: 'refresh_token', refresh_token: 'console-refresh', client_id: 'opencode-cli' }]);
    assert.ok(result.providers['opencode-go'].accounts);
    const db = new DatabaseSync(dbFile, { readonly: true });
    const stored = JSON.parse(db.prepare("SELECT value FROM credential WHERE id = 'cred-1'").get().value);
    db.close();
    assert.equal(stored.access, 'rotated-console');
    assert.equal(stored.refresh, 'rotated-refresh');
    assert.equal(stored.expires, time + 3600000);
    assert.equal(stored.metadata.orgID, 'org_2');
    assert.equal(stored.metadata.orgName, 'org_2');
    assert.equal(stored.type, 'oauth');
    assert.ok(!JSON.stringify(result).includes('rotated-console'));
});
test('OpenCode Go keeps a newer console credential written during refresh', async t => {
    const data = await setup(t);
    const dbFile = path.join(path.dirname(data.codexFile), 'opencode.db');
    const DatabaseSync = await opencodeConsoleDb(t, dbFile, OPENCODE_GO_CONSOLE_VALUE(time - 1000));
    if (!DatabaseSync) return;
    data.options.env.ULANZI_OPENCODE_DB = dbFile;
    const result = await createUsageClient({ ...data.options, fetchImpl: async url => {
        if (url === 'https://console.test/auth/device/token') {
            const db = new DatabaseSync(dbFile);
            db.prepare("UPDATE credential SET value = ? WHERE id = 'cred-1'").run(JSON.stringify({ type: 'oauth', access: 'newer-login' }));
            db.close();
            return json({ access_token: 'rotated-console', refresh_token: 'rotated-refresh', expires_in: 3600 });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(result.providers['opencode-go'].error, 'credentials_changed');
    const db = new DatabaseSync(dbFile, { readonly: true });
    assert.equal(JSON.parse(db.prepare("SELECT value FROM credential WHERE id = 'cred-1'").get().value).access, 'newer-login');
    db.close();
});
test('OpenCode Go refreshes the console token and retries once on 401', async t => {
    const data = await setup(t);
    const dbFile = path.join(path.dirname(data.codexFile), 'opencode.db');
    if (!await opencodeConsoleDb(t, dbFile, OPENCODE_GO_CONSOLE_VALUE(time + 3600000))) return;
    data.options.env.ULANZI_OPENCODE_DB = dbFile;
    let attempts = 0, refreshes = 0;
    const result = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://console.test/auth/device/token') {
            refreshes++;
            return json({ access_token: 'console-rotated', expires_in: 3600 });
        }
        if (url === 'https://opencode.ai/inference/go/v1/usage') {
            attempts++;
            if (attempts === 1) return new Response('secret-body', { status: 401 });
            assert.equal(options.headers.Authorization, 'Bearer console-rotated');
            return json({ usage: { rolling: { percent: 25, resetsAt: '2030-03-18T12:00:00Z' } } });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(attempts, 2);
    assert.equal(refreshes, 1);
    assert.equal(result.providers['opencode-go'].accounts[0].limits.rolling.remaining_percent, 75);
    assert.ok(!JSON.stringify(result).includes('secret'));
});
test('OpenCode console reads and rotates through the spawned sqlite helper', async t => {
    const data = await setup(t);
    const dbFile = path.join(path.dirname(data.codexFile), 'opencode.db');
    const DatabaseSync = await opencodeConsoleDb(t, dbFile, OPENCODE_GO_CONSOLE_VALUE(time - 1000));
    if (!DatabaseSync) return;
    // Ulanzi's bundled Node 20 has no node:sqlite; force the helper fallback.
    data.options.env.ULANZI_OPENCODE_DB = dbFile;
    data.options.env.ULANZI_SQLITE_HELPER = '1';
    data.options.env.ULANZI_NODE = process.execPath;
    const posts = [];
    const result = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://console.test/auth/device/token') {
            posts.push(JSON.parse(options.body));
            return json({ access_token: 'helper-rotated', refresh_token: 'helper-refresh', expires_in: 3600 });
        }
        if (url === 'https://opencode.ai/inference/go/v1/usage') {
            assert.equal(options.headers.Authorization, 'Bearer helper-rotated');
            assert.equal(options.headers['x-org-id'], 'org_1');
            return json({ usage: { rolling: { percent: 25, resetsAt: '2030-03-18T12:00:00Z' } } });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.deepEqual(posts, [{ grant_type: 'refresh_token', refresh_token: 'console-refresh', client_id: 'opencode-cli' }]);
    assert.equal(result.providers['opencode-go'].accounts[0].limits.rolling.remaining_percent, 75);
    const db = new DatabaseSync(dbFile, { readonly: true });
    const stored = JSON.parse(db.prepare("SELECT value FROM credential WHERE id = 'cred-1'").get().value);
    db.close();
    assert.equal(stored.access, 'helper-rotated');
    assert.equal(stored.refresh, 'helper-refresh');
    assert.ok(!JSON.stringify(result).includes('helper-rotated'));
});
test('OpenCode Go falls back to the API key when the console request fails', async t => {
    const data = await setup(t);
    const dir = path.dirname(data.codexFile);
    const dbFile = path.join(dir, 'opencode.db');
    if (!await opencodeConsoleDb(t, dbFile, OPENCODE_GO_CONSOLE_VALUE(time + 3600000))) return;
    data.options.env.ULANZI_OPENCODE_DB = dbFile;
    data.options.env.ULANZI_OPENCODE_AUTH = path.join(dir, 'auth.json');
    await fs.writeFile(data.options.env.ULANZI_OPENCODE_AUTH, JSON.stringify({ 'opencode-go': { type: 'api', key: 'fallback-key' } }));
    const urls = [];
    const result = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://opencode.ai/inference/go/v1/usage') { urls.push(url); return new Response('', { status: 500 }); }
        if (url === 'https://opencode.ai/zen/go/v1/usage') {
            urls.push(url);
            assert.equal(options.headers.Authorization, 'Bearer fallback-key');
            return json({ usage: { rolling: { percent: 25, resetsAt: '2030-03-18T12:00:00Z' } } });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.deepEqual(urls, ['https://opencode.ai/inference/go/v1/usage', 'https://opencode.ai/zen/go/v1/usage']);
    assert.equal(result.providers['opencode-go'].accounts[0].limits.rolling.remaining_percent, 75);
    assert.ok(!JSON.stringify(result).includes('fallback-key'));
    await fs.unlink(data.options.env.ULANZI_OPENCODE_AUTH);
    const failing = await createUsageClient({ ...data.options, fetchImpl: async url => {
        if (url.includes('opencode.ai')) return new Response('', { status: 500 });
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(failing.providers['opencode-go'].error, 'request_failed');
    data.options.env.OPENCODE_GO_API_KEY = 'override-key';
    const overridden = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url.includes('opencode.ai')) {
            assert.equal(url, 'https://opencode.ai/zen/go/v1/usage');
            assert.equal(options.headers.Authorization, 'Bearer override-key');
            return json({ usage: { rolling: { percent: 25, resetsAt: '2030-03-18T12:00:00Z' } } });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.ok(overridden.providers['opencode-go'].accounts);
});
test('Go environment override, malformed windows and China credential isolation', async t => {
    const data = await setup(t);
    data.options.env.OPENCODE_GO_API_KEY = 'override-go';
    data.options.env.MOONSHOT_API_KEY = 'international-only';
    const urls = [];
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        urls.push(url);
        if (url.includes('opencode.ai')) {
            assert.equal(options.headers.Authorization, 'Bearer override-go');
            return json({ usage: { rolling: { percent: null, resetsAt: '2030-01-01' } } });
        }
        if (url.includes('moonshot.ai')) return json({ code: 0, data: { available_balance: 10 } });
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    assert.equal(result.providers['opencode-go'].error, 'invalid_response');
    assert.equal(result.providers['moonshot-cn'].error, 'auth_missing');
    assert.ok(!urls.some(url => url.includes('moonshot.cn')));
    assert.ok(result.providers.codex.accounts);
});
test('Moonshot balance uses the correct endpoint and currency', async t => {
    const data = await setup(t);
    data.options.env.MOONSHOT_API_KEY = 'synthetic-key';
    data.options.env.MOONSHOT_BASE_URL = 'https://api.moonshot.cn/v1';
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url.includes('moonshot.cn')) {
            assert.equal(url, 'https://api.moonshot.cn/v1/users/me/balance');
            assert.equal(options.headers.Authorization, 'Bearer synthetic-key');
            return json({ code: 0, data: { available_balance: 123.45 } });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    assert.deepEqual(result.providers.moonshot.accounts[0].limits.balance, { remaining_amount: 123.45, currency: 'CNY' });
    assert.ok(!JSON.stringify(result).includes('synthetic-key'));
});
test('Grok weekly remaining uses CLI tokens, treats missing percent as unused, and refreshes', async t => {
    const data = await setup(t);
    const grokFile = path.join(path.dirname(data.codexFile), 'grok.json');
    data.options.env.ULANZI_GROK_CREDENTIALS = grokFile;
    const session = { other: { keep: true }, key: 'grok-access', refresh_token: 'grok-refresh', oidc_client_id: 'grok-client', email: 'grok@example.com', expires_at: new Date(time + 3600000).toISOString() };
    await fs.writeFile(grokFile, JSON.stringify({ 'https://auth.x.ai::grok-client': session }));
    const grokUsage = { config: { creditUsagePercent: 24, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2030-03-18T12:00:00Z' } } };
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url.includes('cli-chat-proxy.grok.com')) {
            assert.equal(options.headers.Authorization, 'Bearer grok-access');
            return json(grokUsage);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    assert.equal(result.providers.xai.accounts[0].limits.weekly.remaining_percent, 76);
    assert.equal(result.providers.xai.accounts[0].email, 'grok@example.com');
    assert.equal(grokLimits({ config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2030-03-18T12:00:00Z' } } }).weekly.remaining_percent, 100);
    assert.deepEqual(grokLimits({ config: {} }), {});
    session.key = jwt({ exp: time / 1000 - 1 });
    session.expires_at = new Date(time - 1).toISOString();
    await fs.writeFile(grokFile, JSON.stringify({ 'https://auth.x.ai::grok-client': session, extra: { keep: true } }));
    let refreshes = 0;
    const rotated = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url.endsWith('/oauth2/token')) {
            refreshes++;
            const form = new URLSearchParams(options.body);
            assert.equal(form.get('grant_type'), 'refresh_token');
            assert.equal(form.get('client_id'), 'grok-client');
            return json({ access_token: 'rotated-grok', refresh_token: 'rotated-grok-refresh', expires_in: 3600 });
        }
        if (url.includes('cli-chat-proxy.grok.com')) {
            assert.equal(options.headers.Authorization, 'Bearer rotated-grok');
            return json(grokUsage);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(refreshes, 1);
    assert.ok(rotated.providers.xai.accounts);
    const stored = JSON.parse(await fs.readFile(grokFile, 'utf8'));
    assert.equal(stored['https://auth.x.ai::grok-client'].refresh_token, 'rotated-grok-refresh');
    assert.deepEqual(stored.extra, { keep: true });
    assert.ok(!JSON.stringify(rotated).includes('grok-refresh'));
});
test('Grok refreshes the xAI login when a foreign login is stored first in the CLI auth file', async t => {
    const data = await setup(t);
    const grokFile = path.join(path.dirname(data.codexFile), 'grok.json');
    data.options.env.ULANZI_GROK_CREDENTIALS = grokFile;
    const cursor = { key: 'cursor-access', refresh_token: 'cursor-refresh', expires_at: new Date(time + 86400000).toISOString(), oidc_issuer: 'https://cursor.com' };
    const session = { key: 'stale-grok-access', refresh_token: 'grok-refresh', oidc_client_id: 'grok-client', oidc_issuer: 'https://auth.x.ai', email: 'grok@example.com', expires_at: new Date(time - 1).toISOString() };
    await fs.writeFile(grokFile, JSON.stringify({ 'cursor::session': cursor, 'https://auth.x.ai::grok-client': session }));
    let refreshes = 0;
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url.endsWith('/oauth2/token')) {
            refreshes++;
            const form = new URLSearchParams(options.body);
            assert.equal(form.get('refresh_token'), 'grok-refresh');
            assert.equal(form.get('client_id'), 'grok-client');
            return json({ access_token: 'rotated-grok-access', refresh_token: 'rotated-grok-refresh', expires_in: 3600 });
        }
        if (url.includes('cli-chat-proxy.grok.com')) {
            assert.equal(options.headers.Authorization, 'Bearer rotated-grok-access');
            return json({ config: { creditUsagePercent: 10, currentPeriod: { end: '2030-03-18T12:00:00Z' } } });
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    assert.equal(refreshes, 1);
    assert.equal(result.providers.xai.accounts[0].limits.weekly.remaining_percent, 90);
    const stored = JSON.parse(await fs.readFile(grokFile, 'utf8'));
    assert.deepEqual(stored['cursor::session'], cursor);
    assert.equal(stored['https://auth.x.ai::grok-client'].key, 'rotated-grok-access');
    assert.equal(stored['https://auth.x.ai::grok-client'].refresh_token, 'rotated-grok-refresh');
});
test('Grok reports a missing login instead of sending a foreign token', async t => {
    const data = await setup(t);
    const grokFile = path.join(path.dirname(data.codexFile), 'grok.json');
    data.options.env.ULANZI_GROK_CREDENTIALS = grokFile;
    const foreign = {
        'cursor::session': { key: 'cursor-access', refresh_token: 'cursor-refresh', expires_at: new Date(time + 86400000).toISOString(), oidc_issuer: 'https://cursor.com' },
        'https://box.ai::lookalike': { key: 'lookalike-access', refresh_token: 'lookalike-refresh', oidc_issuer: 'https://x.ai.evil.example' },
        'https://max.ai::lookalike': { key: 'max-access', refresh_token: 'max-refresh', oidc_issuer: 'https://max.ai' },
        'https://auth.x.ai.evil.example::lookalike': { key: 'prefix-access', refresh_token: 'prefix-refresh', oidc_issuer: 'https://cursor.com' }
    };
    await fs.writeFile(grokFile, JSON.stringify(foreign));
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        const authorization = String(options.headers?.Authorization || '');
        assert.ok(!/cursor-access|lookalike-access|max-access|prefix-access/.test(authorization));
        if (url.includes('cli-chat-proxy.grok.com') || url.includes('auth.x.ai')) throw new Error('unexpected grok request');
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    assert.equal(result.providers.xai.error, 'auth_missing');
    assert.deepEqual(JSON.parse(await fs.readFile(grokFile, 'utf8')), foreign);
});
test('normalizes both API schemas, duration-based Codex windows and scoped Claude limits', () => {
    assert.equal(codexLimits(codexUsage).five_hour.remaining_percent, 88);
    assert.equal(codexLimits(codexUsage).seven_day.remaining_percent, 55);
    assert.equal(claudeLimits(claudeUsage).seven_day_fable.remaining_percent, 35);
    for (const utilization of [null, '', undefined, '30']) assert.deepEqual(claudeLimits({ five_hour: { utilization, resets_at: '2030-01-01' } }), {});
    assert.deepEqual(claudeLimits({ five_hour: { utilization: 30, resets_at: null } }), {});
    assert.equal(claudeLimits({ five_hour: { utilization: 150, resets_at: '2030-01-01' } }).five_hour.remaining_percent, 0);
});
test('Kimi Code usage parses weekly and windowed limits and refreshes expired tokens', async t => {
    const data = await setup(t);
    const kimiDir = path.dirname(data.codexFile);
    const kimiFile = path.join(kimiDir, 'kimi-code.json');
    data.options.env.ULANZI_KIMI_CODE_CREDENTIALS = kimiFile;
    data.options.env.KIMI_SHARE_DIR = kimiDir;
    await fs.writeFile(path.join(kimiDir, 'device_id'), 'device-123');
    const token = { access_token: 'kimi-access', refresh_token: 'kimi-refresh', expires_at: time / 1000 + 3600, expires_in: 3600 };
    await fs.writeFile(kimiFile, JSON.stringify(token));
    const kimiUsage = {
        usages: {
            limit_5h: { used_ratio: 0.16, reset_time: '2030-03-18T17:00:00Z' },
            limit_month_total: { used_ratio: 0.2, reset_time: '2030-04-01T00:00:00Z' }
        },
        limits: [
            { window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', used: '16', remaining: '84', resetTime: '2030-03-18T12:00:00.123456789Z' } },
            { window: { duration: 10, timeUnit: 'TIME_UNIT_DAY' }, detail: { limit: 10, used: 5, reset_in: 3600 } }
        ]
    };
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://api.kimi.com/coding/v1/usages') {
            assert.equal(options.headers.Authorization, 'Bearer kimi-access');
            return json(kimiUsage);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    const limits = result.providers['kimi-code'].accounts[0].limits;
    assert.equal(limits.five_hour.remaining_percent, 84);
    assert.equal(limits.five_hour.resets_at, '2030-03-18T17:00:00.000Z');
    assert.equal(limits.monthly.remaining_percent, 80);
    assert.equal(limits['window_864000s'].remaining_percent, 50);
    assert.equal(limits['window_864000s'].resets_at, new Date(time + 3600000).toISOString());
    assert.ok(!JSON.stringify(result).includes('kimi-access'));
    assert.ok(!JSON.stringify(result).includes('kimi-refresh'));
    token.expires_at = time / 1000 - 1;
    await fs.writeFile(kimiFile, JSON.stringify(token));
    let refreshes = 0;
    const rotated = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://auth.kimi.com/api/oauth/token') {
            refreshes++;
            const form = new URLSearchParams(options.body);
            assert.equal(form.get('grant_type'), 'refresh_token');
            assert.equal(form.get('client_id'), '17e5f671-d194-4dfb-9706-5516cb48c098');
            assert.equal(form.get('refresh_token'), 'kimi-refresh');
            assert.equal(options.headers['X-Msh-Device-Id'], 'device-123');
            return json({ access_token: 'rotated-kimi', refresh_token: 'rotated-kimi-refresh', expires_in: 3600 });
        }
        if (url === 'https://api.kimi.com/coding/v1/usages') {
            assert.equal(options.headers.Authorization, 'Bearer rotated-kimi');
            return json(kimiUsage);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(refreshes, 1);
    assert.ok(rotated.providers['kimi-code'].accounts);
    const stored = JSON.parse(await fs.readFile(kimiFile, 'utf8'));
    assert.equal(stored.access_token, 'rotated-kimi');
    assert.equal(stored.refresh_token, 'rotated-kimi-refresh');
    assert.equal(stored.expires_at, time / 1000 + 3600);
    assert.ok(!JSON.stringify(rotated).includes('rotated-kimi'));
});
test('Kimi Code falls back to pi OAuth tokens and OpenCode API keys', async t => {
    const data = await setup(t);
    const dir = path.dirname(data.codexFile);
    const piFile = path.join(dir, 'pi-auth.json');
    const authFile = path.join(dir, 'opencode.json');
    data.options.env.ULANZI_PI_AUTH = piFile;
    data.options.env.ULANZI_OPENCODE_AUTH = authFile;
    const kimiUsage = { usages: { limit_5h: { used_ratio: 0.2, reset_time: '2030-03-23T12:00:00Z' } } };
    const xaiEntry = { type: 'oauth', access: 'keep-xai', refresh: 'keep-xai-refresh', expires: time + 3600000 };
    await fs.writeFile(piFile, JSON.stringify({
        'kimi-coding': { type: 'oauth', access: 'pi-access', refresh: 'pi-refresh', expires: time - 1 },
        xai: xaiEntry
    }));
    await fs.writeFile(authFile, JSON.stringify({ 'kimi-code-plan-cn': { type: 'api', key: 'cn-key' } }));
    const result = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://auth.kimi.com/api/oauth/token') {
            const form = new URLSearchParams(options.body);
            assert.equal(form.get('refresh_token'), 'pi-refresh');
            assert.ok(!options.headers['X-Msh-Device-Id']);
            return json({ access_token: 'pi-rotated', refresh_token: 'pi-rotated-refresh', expires_in: 3600 });
        }
        if (url === 'https://api.kimi.com/coding/v1/usages') {
            assert.equal(options.headers.Authorization, 'Bearer pi-rotated');
            return json(kimiUsage);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(result.providers['kimi-code'].accounts[0].limits.five_hour.remaining_percent, 80);
    const stored = JSON.parse(await fs.readFile(piFile, 'utf8'));
    assert.equal(stored['kimi-coding'].access, 'pi-rotated');
    assert.equal(stored['kimi-coding'].refresh, 'pi-rotated-refresh');
    assert.equal(stored['kimi-coding'].expires, time + 3600000);
    assert.deepEqual(stored.xai, xaiEntry);
    assert.ok(!JSON.stringify(result).includes('pi-rotated'));
    await fs.unlink(piFile);
    const keyed = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://api.kimi.com/coding/v1/usages') {
            assert.equal(options.headers.Authorization, 'Bearer cn-key');
            return json(kimiUsage);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(keyed.providers['kimi-code'].accounts[0].limits.five_hour.remaining_percent, 80);
    assert.ok(!JSON.stringify(keyed).includes('cn-key'));
    await fs.writeFile(authFile, JSON.stringify({ 'kimi-code-plan-global': { type: 'api', key: 'global-key' } }));
    const global = await createUsageClient({ ...data.options, fetchImpl: async url => {
        if (url.includes('kimi')) {
            assert.equal(url, 'https://api.kimi.ai/coding/v1/usages');
            return json(kimiUsage);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.ok(global.providers['kimi-code'].accounts);
});
test('Kimi Code limits drop malformed rows and require usage data', () => {
    const now = () => time;
    assert.equal(kimiCodeLimits({ usages: { limit_5h: { used_ratio: 0.4, reset_time: '2030-03-23T12:00:00Z' } } }, now).five_hour.used_percent, 40);
    assert.equal(kimiCodeLimits({ usages: { limit_month_total: { used_ratio: 1.5, reset_time: '2030-01-01' } } }, now).monthly.remaining_percent, 0);
    assert.equal(kimiCodeLimits({ limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', remaining: '40', resetTime: '2030-01-01' } }] }, now).five_hour.remaining_percent, 40);
    assert.deepEqual(kimiCodeLimits({ usages: { limit_5h: { used_ratio: 'x', reset_time: '2030-01-01' } } }, now), {});
    assert.deepEqual(kimiCodeLimits({ usages: { limit_5h: { used_ratio: 0.4 } } }, now), {});
    assert.deepEqual(kimiCodeLimits({ limits: [{ detail: { limit: 10, used: 5 } }] }, now), {});
    assert.deepEqual(kimiCodeLimits({ limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '', used: 5, resetTime: '2030-01-01' } }] }, now), {});
    assert.deepEqual(kimiCodeLimits({}, now), {});
});
test('fetches providers directly with their CLI tokens and does not expose credentials', async t => {
    const data = await setup(t); const urls = [];
    const fetchImpl = async (url, options) => {
        urls.push(url); assert.equal(options.redirect, 'error');
        if (url.includes('anthropic.com')) {
            assert.equal(options.headers.Authorization, 'Bearer claude-access');
            assert.equal(options.headers['Anthropic-Beta'], 'oauth-2025-04-20'); return json(claudeUsage);
        }
        assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
        assert.equal(options.headers['ChatGPT-Account-Id'], 'test-account'); return json(codexUsage);
    };
    const result = await createUsageClient({ ...data.options, fetchImpl })();
    assert.equal(urls.length, 2);
    assert.equal(result.providers.codex.accounts[0].email, 'active@example.com');
    assert.equal(result.providers.claude.accounts[0].limits.five_hour.remaining_percent, 73);
    assert.ok(!JSON.stringify(result).includes('refresh'));
});
test('banked resets come from cedar_ember grants and Codex reset credits, earliest expiry first', async t => {
    const grant = { resets_left: 1, usable_now: true, paused: false, ends_at: '2030-03-20T00:00:00Z' };
    assert.deepEqual(claudeResets({ cedar_ember: { eligible: true, grants: [grant, { ...grant, resets_left: 2, ends_at: '2030-03-19T00:00:00+00:00' },
        { ...grant, resets_left: 1, ends_at: null }, { ...grant, usable_now: false }, { ...grant, paused: true },
        { ...grant, resets_left: 0 }, { ...grant, resets_left: '1' }, null] } }),
        { count: 4, expiries: ['2030-03-19T00:00:00.000Z', '2030-03-19T00:00:00.000Z', '2030-03-20T00:00:00.000Z'] });
    for (const block of [{ eligible: false, grants: [grant] }, null, undefined]) assert.deepEqual(claudeResets({ cedar_ember: block }), { count: 0, expiries: [] });
    const usage = { rate_limit_reset_credits: { available_count: 2 } };
    assert.deepEqual(codexResets(usage), { count: 2, expiries: [] });
    assert.deepEqual(codexResets(usage, { credits: [
        { status: 'redeemed', expires_at: '2030-03-18T00:00:00Z' }, { status: 'available', expires_at: '2030-03-25T00:00:00Z' },
        { status: 'available', expires_at: '2030-03-21T00:00:00Z' }, { status: 'available', expires_at: 'bad' }
    ] }), { count: 2, expiries: ['2030-03-21T00:00:00.000Z', '2030-03-25T00:00:00.000Z'] });
    for (const value of [{ available_count: -1 }, { available_count: '2' }, null, undefined]) assert.deepEqual(codexResets({ rate_limit_reset_credits: value }), { count: 0, expiries: [] });
    const data = await setup(t);
    for (const detailsOk of [true, false]) {
        const urls = [];
        const fetchImpl = async (url, options) => {
            urls.push(url);
            if (url.includes('anthropic.com')) {
                assert.equal(url, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
                assert.match(options.headers['User-Agent'], /^claude-cli\/\d+\.\d+\.\d+ \(external, cli\)$/);
                return json({ ...claudeUsage, cedar_ember: { eligible: true, grants: [{ ...grant, id: 'secret-handle' }] } });
            }
            if (url.endsWith('/rate-limit-reset-credits')) {
                assert.equal(options.headers['ChatGPT-Account-Id'], 'test-account');
                return detailsOk ? json({ credits: [{ id: 'secret-credit', status: 'available', expires_at: '2030-03-21T00:00:00Z' }] }) : new Response('{}', { status: 500 });
            }
            return json({ ...codexUsage, rate_limit_reset_credits: { available_count: 1 } });
        };
        const result = await createUsageClient({ ...data.options, fetchImpl })();
        assert.ok(urls.includes('https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'));
        assert.equal(result.providers.claude.accounts[0].reset_credits, 1);
        assert.deepEqual(result.providers.claude.accounts[0].reset_expiries, ['2030-03-20T00:00:00.000Z']);
        assert.equal(result.providers.codex.accounts[0].reset_credits, 1);
        assert.deepEqual(result.providers.codex.accounts[0].reset_expiries, detailsOk ? ['2030-03-21T00:00:00.000Z'] : []);
        assert.ok(!/secret-(handle|credit)/.test(JSON.stringify(result)));
    }
});
test('Codex skips the reset credit call when nothing is banked', async t => {
    const data = await setup(t); const urls = [];
    await createUsageClient({ ...data.options, fetchImpl: async url => { urls.push(url); return json(url.includes('anthropic') ? claudeUsage : codexUsage); } })();
    assert.ok(!urls.some(url => url.endsWith('/rate-limit-reset-credits')));
});
test('refreshes expired tokens and atomically preserves unrelated credential fields', async t => {
    const data = await setup(t);
    data.codex.tokens.access_token = jwt({ exp: time / 1000 - 1 });
    data.claude.claudeAiOauth.expiresAt = time - 1;
    await fs.writeFile(data.codexFile, JSON.stringify(data.codex));
    await fs.writeFile(data.claudeFile, JSON.stringify(data.claude));
    let refreshes = 0;
    const fetchImpl = async (url, options) => {
        if (url.endsWith('/oauth/token')) {
            refreshes++;
            const form = new URLSearchParams(options.body);
            assert.equal(form.get('grant_type'), 'refresh_token');
            assert.ok(form.get('client_id'));
            return json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600, id_token: jwt({ email: 'new@example.com' }) });
        }
        assert.equal(options.headers.Authorization, 'Bearer rotated-access');
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    };
    const result = await createUsageClient({ ...data.options, fetchImpl })();
    assert.equal(refreshes, 2); assert.ok(result.providers.codex.accounts);
    for (const file of [data.codexFile, data.claudeFile]) assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).other, { keep: true });
    const stored = JSON.parse(await fs.readFile(data.claudeFile, 'utf8'));
    assert.equal(stored.claudeAiOauth.refreshToken, 'rotated-refresh');
    assert.equal(stored.claudeAiOauth.expiresAt, time + 3600000);
    assert.deepEqual(stored.claudeAiOauth.scopes, ['keep']);
});
test('401 refreshes and retries only once; failed provider does not block the other', async t => {
    const data = await setup(t); let attempts = 0; let refreshes = 0;
    const fetchImpl = async url => {
        if (url.includes('anthropic.com')) return json(claudeUsage);
        if (url.endsWith('/oauth/token')) { refreshes++; return json({ access_token: 'new' }); }
        attempts++; return new Response('secret-body', { status: 401 });
    };
    const result = await createUsageClient({ ...data.options, fetchImpl })();
    assert.equal(attempts, 2); assert.equal(refreshes, 1);
    assert.equal(result.providers.codex.error, 'auth_denied');
    assert.ok(result.providers.claude.accounts); assert.ok(!JSON.stringify(result).includes('secret'));
});
test('403 and 429 are not refreshed/retried and missing credentials make no request', async t => {
    const data = await setup(t); let calls = 0;
    const fetchImpl = async url => { calls++; return new Response('', { status: url.includes('anthropic') ? 429 : 403 }); };
    const client = createUsageClient({ ...data.options, fetchImpl });
    const result = await client(); assert.equal(calls, 2);
    assert.equal(result.providers.claude.error, 'rate_limited'); assert.equal(result.providers.codex.error, 'auth_denied');
    await fs.unlink(data.codexFile); await fs.unlink(data.claudeFile);
    const missing = await client(); assert.equal(calls, 2); assert.equal(missing.providers.codex.error, 'auth_missing');
});
test('macOS keychain credentials are used and refreshed in place when the CLI file is absent', async t => {
    const data = await setup(t);
    await fs.unlink(data.claudeFile);
    const keychain = { raw: JSON.stringify({ claudeAiOauth: { accessToken: 'stale-access', refreshToken: 'stale-refresh', expiresAt: time, scopes: ['keep'] } }) };
    keychain.read = async () => keychain.raw;
    keychain.write = async raw => { keychain.raw = raw; };
    const fetchImpl = async (url, options) => {
        if (url.endsWith('/oauth/token')) {
            assert.equal(new URLSearchParams(options.body).get('refresh_token'), 'stale-refresh');
            return json({ access_token: 'keychain-access', refresh_token: 'keychain-refresh', expires_in: 3600 });
        }
        assert.equal(options.headers.Authorization, 'Bearer keychain-access');
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    };
    const result = await createUsageClient({ home: data.options.home, env: {}, now: () => time, keychain, fetchImpl })();
    assert.equal(result.providers.claude.accounts[0].limits.five_hour.remaining_percent, 73);
    const stored = JSON.parse(keychain.raw).claudeAiOauth;
    assert.equal(stored.accessToken, 'keychain-access');
    assert.equal(stored.refreshToken, 'keychain-refresh');
    assert.equal(stored.expiresAt, time + 3600000);
    assert.deepEqual(stored.scopes, ['keep']);
    assert.ok(!JSON.stringify(result).includes('keychain-access'));
});
test('keychain read or write failures surface as credential errors', async t => {
    const data = await setup(t);
    await fs.unlink(data.claudeFile);
    const denied = async () => { throw new Error('keychain denied'); };
    const fetchImpl = async url => json(url.includes('anthropic') ? claudeUsage : codexUsage);
    const unreadable = await createUsageClient({ home: data.options.home, env: {}, now: () => time, fetchImpl,
        keychain: { read: denied, write: denied } })();
    assert.equal(unreadable.providers.claude.error, 'auth_missing');
    const keychain = { raw: JSON.stringify({ claudeAiOauth: { accessToken: 'stale-access', refreshToken: 'stale-refresh', expiresAt: time } }) };
    keychain.read = async () => keychain.raw; keychain.write = denied;
    const unwritable = await createUsageClient({ home: data.options.home, env: {}, now: () => time, keychain,
        fetchImpl: async url => url.endsWith('/oauth/token') ? json({ access_token: 'new-access', refresh_token: 'new-refresh' }) : json(claudeUsage) })();
    assert.equal(unwritable.providers.claude.error, 'credential_write_failed');
});
test('concurrent CLI credential change is preserved during token refresh', async t => {
    const data = await setup(t);
    data.codex.tokens.access_token = jwt({ exp: 1 }); await fs.writeFile(data.codexFile, JSON.stringify(data.codex));
    const newer = JSON.stringify({ tokens: { access_token: 'newer-login' } });
    const fetchImpl = async url => {
        if (url.includes('anthropic.com')) return json(claudeUsage);
        await fs.writeFile(data.codexFile, newer);
        return json({ access_token: 'older-rotation', refresh_token: 'older-refresh' });
    };
    const result = await createUsageClient({ ...data.options, fetchImpl })();
    assert.equal(result.providers.codex.error, 'credentials_changed');
    assert.equal(await fs.readFile(data.codexFile, 'utf8'), newer);
});
test('Radius reads the pi login, the signed-in seat allowance and the credit balance', async t => {
    const data = await setup(t);
    const piFile = path.join(path.dirname(data.codexFile), 'pi-auth.json');
    data.options.env.ULANZI_PI_AUTH = piFile;
    const radius = { type: 'oauth', access: 'radius-access', refresh: 'radius-refresh', expires: time + 3600000, scope: 'gateway offline_access' };
    await fs.writeFile(piFile, JSON.stringify({ radius, xai: { type: 'oauth', access: 'keep-xai' } }));
    const context = { ok: true, actor: { principal_id: 'usr_1', principal_kind: 'user' }, organization: { id: 'org_1', role: 'owner' }, scopes: ['gateway'] };
    const membership = {
        ok: true, currency: 'USD',
        membership: { current_period_start: '2030-03-01T00:00:00Z', current_period_end: '2030-04-01T00:00:00Z' },
        seats: [
            { principal_id: 'usr_0', tier: 'tier_1', allowance: 18, used: 18 },
            { principal_id: 'usr_1', tier: 'tier_2', allowance: 42, used: 21 }
        ]
    };
    const urls = [];
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        urls.push(url);
        if (url.startsWith('https://radius.pi.dev')) assert.equal(options.headers.Authorization, 'Bearer radius-access');
        if (url === 'https://radius.pi.dev/v1/context') return json(context);
        if (url === 'https://radius.pi.dev/v1/organizations/org_1/billing/membership') return json(membership);
        if (url === 'https://radius.pi.dev/v1/organizations/org_1/billing/balance') return json({ ok: true, currency: 'USD', balance: { available: 12.5, reserved: 0 } });
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    const limits = result.providers.radius.accounts[0].limits;
    assert.deepEqual(urls.filter(url => url.startsWith('https://radius')), [
        'https://radius.pi.dev/v1/context',
        'https://radius.pi.dev/v1/organizations/org_1/billing/membership',
        'https://radius.pi.dev/v1/organizations/org_1/billing/balance'
    ]);
    assert.equal(limits.monthly.used_percent, 50);
    assert.equal(limits.monthly.remaining_percent, 50);
    assert.equal(limits.monthly.resets_at, '2030-04-01T00:00:00.000Z');
    assert.equal(limits.monthly.window_starts_at, '2030-03-01T00:00:00.000Z');
    assert.deepEqual(limits.balance, { remaining_amount: 12.5, currency: 'USD' });
    assert.equal(result.providers.radius.url, 'https://radius.earendil.com/organizations/org_1/billing');
    assert.ok(!JSON.stringify(result).includes('radius-access'));
    const stored = JSON.parse(await fs.readFile(piFile, 'utf8'));
    assert.deepEqual(stored.radius, radius);
    assert.deepEqual(stored.xai, { type: 'oauth', access: 'keep-xai' });
    // A seat without a usable allowance only reports the credit balance.
    assert.deepEqual(radiusLimits({ ok: true, seats: [{ principal_id: 'usr_1', allowance: 0, used: 0 }] }, 'usr_1'), {});
    assert.deepEqual(radiusLimits({ ok: true, seats: [] }, 'usr_1'), {});
    assert.equal(radiusLimits(membership, 'usr_0').monthly.remaining_percent, 0);
});
test('Radius refreshes expired pi logins and falls back to an API key', async t => {
    const data = await setup(t);
    const piFile = path.join(path.dirname(data.codexFile), 'pi-auth.json');
    data.options.env.ULANZI_PI_AUTH = piFile;
    data.options.env.PI_RADIUS_GATEWAY = 'gateway.example/';
    const radius = { type: 'oauth', access: 'stale-access', refresh: 'stale-refresh', expires: time - 1, scope: 'gateway offline_access' };
    await fs.writeFile(piFile, JSON.stringify({ radius, anthropic: { keep: true } }));
    const context = { ok: true, actor: { principal_id: 'usr_1' }, organization: { id: 'org_1' } };
    const membership = { ok: true, currency: 'USD', membership: { current_period_start: '2030-03-01T00:00:00Z', current_period_end: '2030-04-01T00:00:00Z' }, seats: [{ principal_id: 'usr_1', allowance: 42, used: 6 }] };
    let refreshes = 0;
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://gateway.example/v1/oauth/token') {
            refreshes++;
            assert.ok(await fs.stat(await fs.realpath(piFile) + '.lock'), 'pi auth lock is held during the refresh');
            const form = new URLSearchParams(options.body);
            assert.equal(form.get('grant_type'), 'refresh_token');
            assert.equal(form.get('client_id'), 'pi-gateway');
            assert.equal(form.get('refresh_token'), 'stale-refresh');
            return json({ access_token: 'rotated-radius', refresh_token: 'rotated-radius-refresh', expires_in: 3600, scope: 'gateway offline_access' });
        }
        if (url === 'https://gateway.example/v1/context') {
            assert.equal(options.headers.Authorization, 'Bearer rotated-radius');
            return json(context);
        }
        if (url.startsWith('https://gateway.example/v1/organizations/')) {
            assert.equal(options.headers.Authorization, 'Bearer rotated-radius');
            return url.endsWith('/billing/balance') ? new Response('', { status: 500 }) : json(membership);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    assert.equal(refreshes, 1);
    assert.ok(!JSON.stringify(result).includes('rotated-radius'));
    const limits = result.providers.radius.accounts[0].limits;
    assert.equal(limits.monthly.used_percent, 14.285714285714285);
    assert.equal(limits.balance, undefined);
    assert.equal(result.providers.radius.url, undefined);
    const stored = JSON.parse(await fs.readFile(piFile, 'utf8'));
    assert.deepEqual(stored.radius, { type: 'oauth', access: 'rotated-radius', refresh: 'rotated-radius-refresh', expires: time + 3600000, scope: 'gateway offline_access' });
    assert.deepEqual(stored.anthropic, { keep: true });
    await assert.rejects(fs.stat(await fs.realpath(piFile) + '.lock'), error => error.code === 'ENOENT');
    await fs.unlink(piFile);
    const missing = await createUsageClient({ ...data.options, fetchImpl: async url => {
        if (url.startsWith('https://gateway.example')) throw new Error('no login should be read');
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(missing.providers.radius.error, 'auth_missing');
    data.options.env.RADIUS_API_KEY = 'org-api-key';
    const keyed = await createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url.startsWith('https://gateway.example')) {
            assert.equal(options.headers.Authorization, 'Bearer org-api-key');
            if (url === 'https://gateway.example/v1/context') return json(context);
            return url.endsWith('/billing/balance') ? json({ ok: true, currency: 'USD', balance: { available: 3 } }) : json(membership);
        }
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } })();
    assert.equal(keyed.providers.radius.accounts[0].limits.balance.remaining_amount, 3);
    assert.ok(!JSON.stringify(keyed).includes('org-api-key'));
});
test('Radius defers to a concurrent pi login and tolerates a missing membership', async t => {
    const data = await setup(t);
    const piFile = path.join(path.dirname(data.codexFile), 'pi-auth.json');
    data.options.env.ULANZI_PI_AUTH = piFile;
    await fs.writeFile(piFile, JSON.stringify({ radius: { type: 'oauth', access: 'stale-access', refresh: 'stale-refresh', expires: time - 1 } }));
    const context = { ok: true, actor: { principal_id: 'usr_1' }, organization: { id: 'org_1' } };
    let attempts = 0;
    const client = createUsageClient({ ...data.options, fetchImpl: async (url, options) => {
        if (url === 'https://radius.pi.dev/v1/oauth/token') {
            // Another pi process rotated the login while our refresh ran.
            await fs.writeFile(piFile, JSON.stringify({ radius: { type: 'oauth', access: 'newer-access', refresh: 'newer-refresh', expires: time + 7200000 } }));
            return new Response('', { status: 500 });
        }
        if (url === 'https://radius.pi.dev/v1/context') {
            attempts++;
            assert.equal(options.headers.Authorization, 'Bearer newer-access');
            return json(context);
        }
        if (url.endsWith('/billing/membership')) return new Response('', { status: 403 });
        if (url.endsWith('/billing/balance')) return json({ ok: true, currency: 'USD', balance: { available: 5 } });
        return json(url.includes('anthropic') ? claudeUsage : codexUsage);
    } });
    const result = await client();
    assert.equal(attempts, 1);
    assert.deepEqual(result.providers.radius.accounts[0].limits, { balance: { remaining_amount: 5, currency: 'USD' } });
    const stored = JSON.parse(await fs.readFile(piFile, 'utf8'));
    assert.equal(stored.radius.access, 'newer-access');
});
test('Gemini parses Antigravity CLI 5h/7d buckets, untouched resets and AI credits', async t => {
    const data = await setup(t);
    const calls = [];
    const usageEnvelope = {
        status: 'SUCCESS',
        email: 'dev@example.com',
        command: {
            name: 'usage',
            data: {
                groups: [
                    {
                        name: 'Gemini Models',
                        buckets: [
                            { id: 'gemini-5h', window: '5 hours', remaining_fraction: 0.85, reset_time: '2030-03-18T12:00:00Z' },
                            { id: 'gemini-weekly', window: '7 days', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }
                        ]
                    },
                    {
                        name: 'Third-Party Models',
                        buckets: [{ id: '3p-5h', window: '5 hours', remaining_fraction: 0.1, reset_time: '2030-03-18T12:00:00Z' }]
                    }
                ]
            }
        }
    };
    const creditsEnvelope = {
        status: 'SUCCESS',
        command: {
            name: 'credits',
            data: { available_credits: 850, monthly_credits: 1000, reset_time: '2030-04-01T00:00:00Z', activity_url: 'https://one.google.com/ai/activity' }
        }
    };
    const execFileImpl = (exe, args, options, callback) => {
        calls.push({ exe, args, env: options.env });
        if (exe.endsWith(path.join('.local', 'bin', 'agy'))) {
            if (args[0] === 'usage') return callback(null, 'banner\n' + JSON.stringify(usageEnvelope) + '\n', 'server log');
            if (args.includes('/credits')) return callback(null, JSON.stringify(creditsEnvelope), '');
        }
        const missing = new Error('not found');
        missing.code = 'ENOENT';
        callback(missing, '', '');
    };
    const result = await createUsageClient({ ...data.options, platform: 'darwin', execFileImpl,
        fetchImpl: async url => json(url.includes('anthropic') ? claudeUsage : codexUsage) })();
    const gemini = result.providers.gemini;
    assert.equal(gemini.url, 'https://one.google.com/ai/activity');
    assert.equal(gemini.accounts[0].email, 'dev@example.com');
    assert.equal(gemini.accounts[0].limits.five_hour.remaining_percent, 85);
    assert.equal(gemini.accounts[0].limits.five_hour.resets_at, '2030-03-18T12:00:00.000Z');
    assert.equal(gemini.accounts[0].limits.seven_day.remaining_percent, 100);
    assert.equal(gemini.accounts[0].limits.seven_day.resets_at, null);
    assert.deepEqual(gemini.accounts[0].limits.balance, {
        remaining_amount: 850, currency: 'CREDITS', remaining_percent: 85, resets_at: '2030-04-01T00:00:00.000Z'
    });
    assert.equal(gemini.accounts[0].limits['3p-5h'], undefined);
    assert.equal(calls[0].env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.deepEqual(geminiLimits({ quota: { 'gemini-weekly': { remaining_fraction: 0.4, reset_in_seconds: 600 } } }, () => time), {
        seven_day: { used_percent: 60, remaining_percent: 40, resets_at: new Date(time + 600000).toISOString() }
    });
    assert.deepEqual(geminiCredits({ total: 1000, used: 250 }), {
        limit: { remaining_amount: 750, currency: 'CREDITS', remaining_percent: 75 }, url: ''
    });
});
test('Gemini skips credits on Workspace Team plans and honors proxy and error states', async t => {
    const data = await setup(t);
    let calls = [];
    const teamUsage = {
        status: 'SUCCESS',
        command: {
            name: 'usage',
            data: {
                groups: [{
                    name: 'Gemini Models',
                    description: 'Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator.',
                    buckets: []
                }]
            }
        }
    };
    let storedProxy = { proxy: 'http://127.0.0.1:7890' };
    const optionsStore = { read: () => storedProxy };
    const teamResult = await createUsageClient({
        ...data.options, platform: 'win32', optionsStore,
        env: { ...data.options.env, LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
        execFileImpl: (exe, args, options, callback) => {
            calls.push({ exe, args, env: options.env });
            callback(null, JSON.stringify(teamUsage), '');
        },
        fetchImpl: async url => json(url.includes('anthropic') ? claudeUsage : codexUsage)
    })();
    assert.equal(calls.length, 1);
    assert.ok(calls[0].exe.endsWith('agy.exe'));
    assert.deepEqual(calls[0].args, ['--no-server', 'usage', '--json']);
    assert.equal(calls[0].env.HTTPS_PROXY, 'http://127.0.0.1:7890/');
    assert.equal(calls[0].env.NO_PROXY, '127.0.0.1,localhost,::1');
    assert.deepEqual(teamResult.providers.gemini, { accounts: [{ email: '', active: true, limits: {} }] });

    calls = [];
    const workspaceWithBuckets = {
        status: 'SUCCESS',
        command: {
            name: 'usage',
            data: {
                groups: [
                    {
                        name: 'Gemini Models',
                        buckets: [
                            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9475, reset_time: '2030-03-25T00:00:00Z' },
                            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.955, reset_time: '2030-03-18T12:00:00Z' }
                        ]
                    },
                    {
                        name: 'Third-Party Models',
                        description: 'Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
                        buckets: []
                    }
                ]
            }
        }
    };
    const workspaceResult = await createUsageClient({
        ...data.options, env: { ...data.options.env, ULANZI_AGY: '/opt/agy' },
        execFileImpl: (exe, args, options, callback) => {
            calls.push(args);
            callback(null, JSON.stringify(workspaceWithBuckets), '');
        },
        fetchImpl: async url => json(url.includes('anthropic') ? claudeUsage : codexUsage)
    })();
    assert.equal(calls.length, 1);
    assert.equal(workspaceResult.providers.gemini.accounts[0].limits.five_hour.remaining_percent, 95.5);
    assert.equal(workspaceResult.providers.gemini.accounts[0].limits.seven_day.remaining_percent, 94.75);
    assert.equal(workspaceResult.providers.gemini.accounts[0].limits.balance, undefined);

    calls = [];
    storedProxy = { proxy: 'socks5://127.0.0.1:1080' };
    const badProxy = await createUsageClient({
        ...data.options, optionsStore,
        execFileImpl: (exe, args, options, callback) => { calls.push(args); callback(null, '{}', ''); },
        fetchImpl: async url => json(url.includes('anthropic') ? claudeUsage : codexUsage)
    })();
    assert.equal(badProxy.providers.gemini.error, 'request_failed');
    assert.equal(calls.length, 0);

    for (const [stdout, err, expected] of [
        ['', null, 'auth_missing'],
        [JSON.stringify({ status: 'ERROR', error: 'UNAUTHENTICATED (code 401)' }), new Error('exit 1'), 'auth_denied'],
        [JSON.stringify({ status: 'ERROR', error: 'RESOURCE_EXHAUSTED 429' }), new Error('exit 1'), 'rate_limited'],
        ['', Object.assign(new Error('killed'), { killed: true }), 'timeout']
    ]) {
        const res = await createUsageClient({
            ...data.options, env: { ...data.options.env, ULANZI_AGY: '/opt/agy' },
            execFileImpl: (exe, args, options, callback) => callback(err, stdout, ''),
            fetchImpl: async url => json(url.includes('anthropic') ? claudeUsage : codexUsage)
        })();
        assert.equal(res.providers.gemini.error, expected);
    }
});
