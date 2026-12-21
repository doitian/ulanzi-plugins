// Direct API contract follows ulanzi-studio-niri's ai_usage.py (fff7a7ed).
// Credential contents and upstream response bodies must never be logged.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const sqlite = require('./sqlite.cjs');
const { normalizeProxy } = require('./proxy-fetch.cjs');

const RADIUS_DEFAULT_GATEWAY = 'https://radius.pi.dev';
const RADIUS_CONSOLE_URL = 'https://radius.earendil.com';
const RADIUS_CLIENT_ID = 'pi-gateway';
function radiusGateway(env) {
    const configured = (env.PI_RADIUS_GATEWAY || RADIUS_DEFAULT_GATEWAY).trim();
    return (/^https?:\/\//i.test(configured) ? configured : 'https://' + configured).replace(/\/+$/, '');
}
const PROVIDERS = {
    claude: {
        usage: 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1',
        token: 'https://platform.claude.com/v1/oauth/token',
        client: '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
    },
    codex: {
        usage: 'https://chatgpt.com/backend-api/wham/usage',
        resetCredits: 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits',
        token: 'https://auth.openai.com/oauth/token',
        client: 'app_EMoamEEZ73f0CkXaXp7hrann'
    }
};
class UsageError extends Error {
    constructor(code, status) { super(code); this.code = code; this.status = status; }
}
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function jwtClaims(token) {
    try {
        const value = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        return object(value) ? value : {};
    } catch (_) { return {}; }
}
function normalizedLimit(used, reset) {
    if (typeof used !== 'number' || !Number.isFinite(used)) return null;
    const timestamp = typeof reset === 'number' ? reset * 1000 : typeof reset === 'string' ? Date.parse(reset) : NaN;
    if (!Number.isFinite(timestamp) || timestamp <= 0 || !Number.isFinite(new Date(timestamp).getTime())) return null;
    return { used_percent: used, remaining_percent: Math.max(0, Math.min(100, 100 - used)), resets_at: new Date(timestamp).toISOString() };
}
function claudeLimits(data) {
    const limits = {};
    for (const key of ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_fable']) {
        const window = data[key];
        const limit = window && normalizedLimit(window.utilization, window.resets_at);
        if (limit) limits[key] = limit;
    }
    for (const entry of Array.isArray(data.limits) ? data.limits : []) {
        if (!object(entry)) continue;
        let key = { session: 'five_hour', weekly_all: 'seven_day' }[entry.kind];
        if (entry.kind === 'weekly_scoped') {
            const name = entry.scope?.model?.display_name;
            const slug = typeof name === 'string' ? name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') : '';
            key = slug ? 'seven_day_' + slug : null;
        }
        const limit = normalizedLimit(entry.percent, entry.resets_at);
        if (key && limit && !limits[key]) limits[key] = limit;
    }
    return limits;
}
function codexLimits(data) {
    if (!object(data.rate_limit)) throw new UsageError('invalid_response');
    const limits = {};
    for (const field of ['primary_window', 'secondary_window']) {
        const window = data.rate_limit[field];
        if (!object(window)) continue;
        const duration = window.limit_window_seconds;
        if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) continue;
        const match = [[18000, 'five_hour'], [604800, 'seven_day'], [2592000, 'thirty_day']]
            .find(([seconds]) => duration >= seconds * 0.95 && duration <= seconds * 1.05);
        const key = match ? match[1] : 'window_' + duration + 's';
        const limit = normalizedLimit(window.used_percent, window.reset_at);
        if (limit) limits[key] = limit;
    }
    return limits;
}
function isoTime(value) {
    const timestamp = typeof value === 'number' ? value * 1000 : typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toISOString() : null;
}
// Banked limit resets: a count plus the known expiries, earliest first.
// Only grants the server marks usable right now are counted.
function claudeResets(data) {
    const block = data.cedar_ember;
    const resets = { count: 0, expiries: [] };
    if (!object(block) || block.eligible !== true || !Array.isArray(block.grants)) return resets;
    for (const grant of block.grants) {
        if (!object(grant) || grant.usable_now !== true || grant.paused === true || !Number.isInteger(grant.resets_left) || grant.resets_left <= 0) continue;
        resets.count += grant.resets_left;
        const expiry = isoTime(grant.ends_at);
        if (expiry) resets.expiries.push(...Array(Math.min(grant.resets_left, 64)).fill(expiry));
    }
    resets.expiries = resets.expiries.sort().slice(0, resets.count);
    return resets;
}
// The usage response only carries the count; expiries come from the optional credits call.
function codexResets(data, details) {
    const count = object(data.rate_limit_reset_credits) ? data.rate_limit_reset_credits.available_count : 0;
    if (!Number.isInteger(count) || count <= 0) return { count: 0, expiries: [] };
    const credits = object(details) && Array.isArray(details.credits) ? details.credits : [];
    const expiries = credits.filter(credit => object(credit) && credit.status === 'available').map(credit => isoTime(credit.expires_at)).filter(Boolean);
    return { count, expiries: expiries.sort().slice(0, count) };
}
// The grok CLI also stores other logins (e.g. `cursor::session`) in the same
// auth.json, so pick the xAI entry rather than whichever key comes first.
function xaiIssuer(value) {
    if (typeof value !== 'string') return false;
    try {
        const { hostname } = new URL(value);
        return hostname === 'x.ai' || hostname.endsWith('.x.ai');
    } catch (_) { return false; }
}
function grokSession(data) {
    const entries = Object.entries(data).filter(([, entry]) => object(entry) && typeof entry.key === 'string' && entry.key);
    const entry = entries.find(([name]) => name.startsWith('https://auth.x.ai::')) ||
        entries.find(([, value]) => xaiIssuer(value.oidc_issuer));
    return entry ? entry[1] : null;
}
function grokLimits(data) {
    const config = object(data.config) ? data.config : data;
    const period = object(config.currentPeriod) ? config.currentPeriod : null;
    const used = typeof config.creditUsagePercent === 'number' && Number.isFinite(config.creditUsagePercent) ? config.creditUsagePercent : 0;
    const limit = normalizedLimit(used, (period && period.end) || config.billingPeriodEnd);
    return limit ? { weekly: limit } : {};
}
function numberValue(value) {
    if (typeof value === 'string') {
        if (!value.trim()) return null;
        value = Number(value);
    }
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function kimiCodeReset(data, now) {
    const reset = data.reset_at ?? data.resetAt ?? data.reset_time ?? data.resetTime;
    const timestamp = typeof reset === 'number' ? reset * 1000 : typeof reset === 'string' ? Date.parse(reset) : NaN;
    if (Number.isFinite(timestamp)) return timestamp;
    const seconds = numberValue(data.reset_in ?? data.resetIn ?? data.ttl);
    return seconds !== null && seconds > 0 ? now() + seconds * 1000 : NaN;
}
// Windowed quota row: { limit, used | remaining, resetTime } with string values.
function kimiCodeQuota(data, now) {
    if (!object(data)) return null;
    const limit = numberValue(data.limit);
    let used = numberValue(data.used);
    if (used === null && limit !== null) {
        const remaining = numberValue(data.remaining);
        if (remaining !== null) used = limit - remaining;
    }
    if (used === null || limit === null || limit <= 0) return null;
    return normalizedLimit(used / limit * 100, kimiCodeReset(data, now) / 1000);
}
// Named plan quota: { used_ratio, reset_time }.
function kimiCodeRatio(data, now) {
    if (!object(data)) return null;
    const ratio = numberValue(data.used_ratio);
    if (ratio === null) return null;
    return normalizedLimit(ratio * 100, kimiCodeReset(data, now) / 1000);
}
function kimiCodeWindowSeconds(item, detail) {
    for (const source of [item.window, item, detail]) {
        if (!object(source)) continue;
        const duration = numberValue(source.duration);
        if (!duration || duration <= 0) continue;
        const unit = typeof source.timeUnit === 'string' ? source.timeUnit.toUpperCase() : '';
        return duration * (unit.includes('MINUTE') ? 60 : unit.includes('HOUR') ? 3600 : unit.includes('DAY') ? 86400 : 1);
    }
    return 0;
}
const KIMI_USAGE_KEYS = { limit_5h: 'five_hour', limit_month_total: 'monthly' };
function kimiCodeLimits(data, now = Date.now) {
    const limits = {};
    const usages = object(data.usages) ? data.usages : {};
    for (const [name, key] of Object.entries(KIMI_USAGE_KEYS)) {
        const limit = kimiCodeRatio(usages[name], now);
        if (limit) limits[key] = limit;
    }
    for (const item of Array.isArray(data.limits) ? data.limits : []) {
        if (!object(item)) continue;
        const detail = object(item.detail) ? item.detail : item;
        const limit = kimiCodeQuota(detail, now);
        if (!limit) continue;
        const seconds = kimiCodeWindowSeconds(item, detail);
        const match = [[18000, 'five_hour'], [604800, 'seven_day'], [2592000, 'thirty_day']]
            .find(([target]) => seconds >= target * 0.95 && seconds <= target * 1.05);
        const key = match ? match[1] : seconds ? 'window_' + seconds + 's' : null;
        if (key && !limits[key]) limits[key] = limit;
    }
    return limits;
}
// Radius meters a monthly membership seat in USD; the seat belonging to the
// signed-in principal is the plan allowance shown for this account.
function radiusLimits(data, principalId) {
    if (!object(data)) return {};
    const membership = object(data.membership) ? data.membership : {};
    const seats = Array.isArray(data.seats) ? data.seats.filter(seat => object(seat)) : [];
    const seat = seats.find(entry => typeof principalId === 'string' && principalId && entry.principal_id === principalId) ||
        (seats.length === 1 ? seats[0] : null);
    if (!seat) return {};
    const allowance = numberValue(seat.allowance);
    const used = numberValue(seat.used);
    if (allowance === null || allowance <= 0 || used === null) return {};
    const limit = normalizedLimit(used / allowance * 100, membership.current_period_end);
    if (!limit) return {};
    const start = isoTime(membership.current_period_start);
    if (start) limit.window_starts_at = start;
    return { monthly: limit };
}
// Untouched Antigravity buckets report epoch 0 until the first prompt starts the window.
function geminiBucketLimit(bucket, now = Date.now) {
    if (!object(bucket) || bucket.disabled === true) return null;
    let remaining = null;
    if (typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)) {
        remaining = Math.max(0, Math.min(100, bucket.remaining_fraction * 100));
    } else if (typeof bucket.remaining_percent === 'number' && Number.isFinite(bucket.remaining_percent)) {
        remaining = Math.max(0, Math.min(100, bucket.remaining_percent));
    } else if (typeof bucket.used_percent === 'number' && Number.isFinite(bucket.used_percent)) {
        remaining = Math.max(0, Math.min(100, 100 - bucket.used_percent));
    }
    if (remaining === null) return null;
    let resetsAt = isoTime(bucket.reset_time ?? bucket.resets_at);
    if (!resetsAt) {
        const seconds = numberValue(bucket.reset_in_seconds);
        if (seconds !== null && seconds > 0) resetsAt = new Date(now() + seconds * 1000).toISOString();
    }
    return { used_percent: 100 - remaining, remaining_percent: remaining, resets_at: resetsAt };
}
function geminiCredits(payload) {
    const root = object(payload) && object(payload.command) ? payload.command.data : payload;
    if (!object(root)) return null;
    const direct = [root.credits, root.balance, root.g1_credits].find(value => typeof value === 'number' && Number.isFinite(value));
    const sources = [root.credits, root.balance, root.g1_credits, root].filter(object);
    let remaining = direct ?? null;
    let source = root;
    for (const candidate of sources) {
        if (remaining !== null) break;
        for (const key of ['remaining_credits', 'available_credits', 'credits_remaining', 'credit_balance', 'remaining_balance', 'available_balance', 'remaining_amount', 'remaining', 'available', 'balance', 'amount']) {
            const value = numberValue(candidate[key]);
            if (value !== null) { remaining = value; source = candidate; break; }
        }
        if (remaining === null) {
            const total = numberValue(candidate.total_credits ?? candidate.monthly_credits ?? candidate.included_credits ?? candidate.allotment ?? candidate.limit ?? candidate.total);
            const used = numberValue(candidate.used_credits ?? candidate.used);
            if (total !== null && used !== null) { remaining = total - used; source = candidate; }
        }
    }
    if (remaining === null) return null;
    const currency = ['USD', 'CNY'].includes(source.currency) ? source.currency : ['USD', 'CNY'].includes(root.currency) ? root.currency : 'CREDITS';
    const limit = { remaining_amount: Math.max(0, remaining), currency };
    const total = numberValue(source.total_credits ?? source.monthly_credits ?? source.included_credits ?? source.allotment ?? source.limit ?? source.total);
    if (total !== null && total > 0) limit.remaining_percent = Math.max(0, Math.min(100, remaining / total * 100));
    const resetsAt = isoTime(source.reset_time ?? source.resets_at ?? source.refresh_time ?? source.renews_at ?? source.period_end ?? source.expires_at);
    if (resetsAt) limit.resets_at = resetsAt;
    const start = isoTime(source.window_starts_at ?? source.period_start ?? source.current_period_start);
    if (start) limit.window_starts_at = start;
    const url = [source.manage_url, source.activity_url, source.purchase_url, source.url, root.manage_url, root.activity_url, root.purchase_url, root.url]
        .find(value => typeof value === 'string' && /^https:\/\/[^\s]+$/u.test(value)) || '';
    return { limit, url };
}
const GEMINI_BUCKET_KEYS = { 'gemini-5h': 'five_hour', 'gemini-weekly': 'seven_day', 'gemini-7d': 'seven_day' };
function geminiLimits(payload, now = Date.now) {
    if (!object(payload)) return {};
    const data = object(payload.command) && object(payload.command.data) ? payload.command.data : payload;
    const limits = {};
    for (const group of Array.isArray(data.groups) ? data.groups : []) {
        if (!object(group) || !Array.isArray(group.buckets)) continue;
        const geminiGroup = typeof group.name === 'string' && /\bgemini\b/i.test(group.name) && !/third[- ]party|\b3p\b/i.test(group.name);
        for (const bucket of group.buckets) {
            if (!object(bucket)) continue;
            const id = typeof bucket.id === 'string' ? bucket.id.trim().toLowerCase() : '';
            if (id.startsWith('3p-')) continue;
            let key = GEMINI_BUCKET_KEYS[id];
            if (!key && (geminiGroup || id.startsWith('gemini-'))) {
                const win = typeof bucket.window === 'string' ? bucket.window.trim() : '';
                if (/^5\s*h/i.test(win)) key = 'five_hour';
                else if (/^(?:7\s*d|week)/i.test(win)) key = 'seven_day';
            }
            const limit = key && !limits[key] ? geminiBucketLimit(bucket, now) : null;
            if (limit) limits[key] = limit;
        }
    }
    const quota = object(data.quota) ? data.quota : object(payload.quota) ? payload.quota : null;
    if (quota) {
        for (const [id, key] of Object.entries(GEMINI_BUCKET_KEYS)) {
            const limit = !limits[key] ? geminiBucketLimit(quota[id], now) : null;
            if (limit) limits[key] = limit;
        }
    }
    const credits = geminiCredits(payload);
    if (credits) limits.balance = credits.limit;
    return limits;
}
async function readCredential(file) {
    try { return parseCredential(await fs.readFile(file, 'utf8')); }
    catch (error) { throw error instanceof UsageError ? error : new UsageError('auth_missing'); }
}
async function writeCredential(file, expectedRaw, data) {
    const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
    try {
        const handle = await fs.open(temporary, 'wx', 0o600);
        try { await handle.writeFile(JSON.stringify(data)); await handle.sync(); }
        finally { await handle.close(); }
        // Preserve a login/refresh performed by the CLI while our request ran.
        if (await fs.readFile(file, 'utf8') !== expectedRaw) throw new UsageError('credentials_changed');
        await fs.rename(temporary, file);
    } catch (error) {
        if (error instanceof UsageError) throw error;
        throw new UsageError('credential_write_failed');
    } finally { await fs.unlink(temporary).catch(() => {}); }
}

// pi serializes auth.json refreshes with proper-lockfile's `<file>.lock` directory.
// Sharing that lock keeps a widget refresh from rotating the token under pi, which
// would leave whichever side lost the race holding a stale refresh token.
const CREDENTIAL_LOCK_WAIT = 5000;
const CREDENTIAL_LOCK_TOUCH = 3000;
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function lockCredential(file) {
    let lockPath;
    try { lockPath = await fs.realpath(file); }
    catch (_) { lockPath = file; }
    lockPath += '.lock';
    const deadline = Date.now() + CREDENTIAL_LOCK_WAIT;
    for (;;) {
        try { await fs.mkdir(lockPath); break; }
        catch (error) {
            if (error.code !== 'EEXIST' && error.code !== 'EPERM') return { release: null };
            if (Date.now() >= deadline) return null;
            await delay(50);
        }
    }
    const touch = () => { fs.utimes(lockPath, new Date(), new Date()).catch(() => {}); };
    const timer = setInterval(touch, CREDENTIAL_LOCK_TOUCH);
    timer.unref?.();
    return { release: () => { clearInterval(timer); return fs.rmdir(lockPath).catch(() => {}); } };
}

function parseCredential(raw) {
    try {
        const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (!object(data)) throw new Error();
        return { raw, data };
    } catch (_) { throw new UsageError('auth_missing'); }
}

// Claude Code stores OAuth credentials in the login keychain on macOS instead
// of ~/.claude/.credentials.json, so a file-only lookup misses a valid login.
const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials';

function createKeychain(env) {
    const run = promisify(execFile);
    const options = { timeout: 20000, maxBuffer: 1 << 20 };
    return {
        async read() {
            const { stdout } = await run('security', ['find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE, '-w'], options);
            return stdout.trim();
        },
        async write(raw) {
            const account = env.USER || env.LOGNAME || os.userInfo().username;
            await run('security', ['add-generic-password', '-U', '-s', CLAUDE_KEYCHAIN_SERVICE, '-a', account, '-w', raw], options);
        }
    };
}

async function readKeychain(keychain) {
    try { return parseCredential(await keychain.read()); }
    catch (error) { throw error instanceof UsageError ? error : new UsageError('auth_missing'); }
}

async function writeKeychain(keychain, expectedRaw, data) {
    try {
        if (await keychain.read() !== expectedRaw) throw new UsageError('credentials_changed');
        await keychain.write(JSON.stringify(data));
    } catch (error) {
        if (error instanceof UsageError) throw error;
        throw new UsageError('credential_write_failed');
    }
}

function fileStore(file) {
    return { read: () => readCredential(file), write: (expectedRaw, data) => writeCredential(file, expectedRaw, data) };
}

function keychainStore(keychain) {
    return { read: () => readKeychain(keychain), write: (expectedRaw, data) => writeKeychain(keychain, expectedRaw, data) };
}

function createUsageClient({ env = process.env, home = os.homedir(), fetchImpl = fetch, now = Date.now, keychain = process.platform === 'darwin' ? createKeychain(env) : null, optionsStore = { read: () => ({}) }, execFileImpl = execFile, platform = process.platform } = {}) {
    const sqliteContext = { env, cache: {} };
    const files = {
        claude: env.ULANZI_CLAUDE_CREDENTIALS || path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), '.credentials.json'),
        codex: env.ULANZI_CODEX_CREDENTIALS || path.join(env.CODEX_HOME || path.join(home, '.codex'), 'auth.json')
    };
    async function claudeStore() {
        if (keychain && !env.ULANZI_CLAUDE_CREDENTIALS) {
            try { await fs.access(files.claude); }
            catch (_) { return keychainStore(keychain); }
        }
        return fileStore(files.claude);
    }
    async function request(url, options) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 20000);
        try {
            const response = await fetchImpl(url, { ...options, redirect: 'error', signal: controller.signal });
            if (!response.ok) {
                await response.body?.cancel();
                throw new UsageError(response.status === 401 || response.status === 403 ? 'auth_denied' : response.status === 429 ? 'rate_limited' : 'request_failed', response.status);
            }
            const reader = response.body.getReader();
            const chunks = [];
            let size = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > 1024 * 1024) { await reader.cancel(); throw new UsageError('invalid_response'); }
                chunks.push(Buffer.from(value));
            }
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!object(data)) throw new UsageError('invalid_response');
            return data;
        } catch (error) {
            if (error instanceof UsageError) throw error;
            throw new UsageError(controller.signal.aborted ? 'timeout' : 'request_failed');
        } finally { clearTimeout(timeout); }
    }
    async function provider(name) {
        try {
            const config = PROVIDERS[name];
            const store = name === 'claude' ? await claudeStore() : fileStore(files[name]);
            let credential = await store.read();
            const tokens = () => name === 'claude' ? credential.data.claudeAiOauth : credential.data.tokens;
            const accessToken = () => name === 'claude' ? tokens()?.accessToken : tokens()?.access_token;
            if (typeof accessToken() !== 'string' || !accessToken()) throw new UsageError('auth_missing');
            async function refresh() {
                // Re-read before rotating: another CLI may already have refreshed.
                const latest = await store.read();
                if (latest.raw !== credential.raw) { credential = latest; return; }
                const refreshToken = name === 'claude' ? tokens().refreshToken : tokens().refresh_token;
                if (typeof refreshToken !== 'string' || !refreshToken) throw new UsageError('auth_denied');
                const result = await request(config.token, {
                    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: config.client }).toString()
                });
                if (typeof result.access_token !== 'string' || !result.access_token) throw new UsageError('invalid_response');
                if (name === 'claude') {
                    tokens().accessToken = result.access_token;
                    if (typeof result.refresh_token === 'string' && result.refresh_token) tokens().refreshToken = result.refresh_token;
                    tokens().expiresAt = typeof result.expires_in === 'number' && result.expires_in > 0 ? now() + result.expires_in * 1000 : 0;
                } else {
                    tokens().access_token = result.access_token;
                    if (typeof result.refresh_token === 'string' && result.refresh_token) tokens().refresh_token = result.refresh_token;
                    if (typeof result.id_token === 'string' && result.id_token) tokens().id_token = result.id_token;
                    credential.data.last_refresh = new Date(now()).toISOString();
                }
                await store.write(credential.raw, credential.data);
                credential = await store.read();
            }
            const expires = name === 'claude' ? tokens().expiresAt : jwtClaims(accessToken()).exp * 1000;
            let refreshed = false;
            if (typeof expires === 'number' && expires > 0 && expires <= now() + 30000) { await refresh(); refreshed = true; }
            async function usageRequest(url = config.usage) {
                const token = accessToken();
                if (typeof token !== 'string' || !token) throw new UsageError('auth_missing');
                const headers = { Accept: 'application/json', Authorization: 'Bearer ' + token, 'User-Agent': 'ulanzi-js-widgets/1.0' };
                if (name === 'claude') {
                    headers['Anthropic-Beta'] = 'oauth-2025-04-20';
                    // cedar_ember is only returned to a released claude-cli >= 2.1.280 in this exact UA shape.
                    headers['User-Agent'] = 'claude-cli/2.1.288 (external, cli)';
                } else if (typeof tokens().account_id === 'string' && tokens().account_id) {
                    headers['ChatGPT-Account-Id'] = tokens().account_id;
                }
                return request(url, { headers });
            }
            let data;
            try { data = await usageRequest(); }
            catch (error) {
                if (error.status !== 401 || refreshed) throw error;
                await refresh();
                data = await usageRequest();
            }
            const limits = name === 'claude' ? claudeLimits(data) : codexLimits(data);
            if (!Object.keys(limits).length) throw new UsageError('invalid_response');
            const email = name === 'codex' ? jwtClaims(tokens().id_token || '').email : '';
            let resets = name === 'claude' ? claudeResets(data) : codexResets(data);
            if (name === 'codex' && resets.count > 0) {
                try { resets = codexResets(data, await usageRequest(config.resetCredits)); } catch (_) { /* The count stands without expiries. */ }
            }
            return { accounts: [{ email: typeof email === 'string' ? email : '', active: true, limits, reset_credits: resets.count, reset_expiries: resets.expiries }] };
        } catch (error) {
            return { error: error instanceof UsageError ? error.code : 'request_failed' };
        }
    }
    const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
    const OPENCODE_GO_CONSOLE_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
    const OPENCODE_CONSOLE_URL = 'https://opencode.ai/console';
    const OPENCODE_CLIENT_ID = 'opencode-cli';
    const openCodeDir = () => path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode');
    function apiKey(auth, name) {
        const entry = auth[name];
        return entry?.type === 'api' && typeof entry.key === 'string' ? entry.key.trim() : '';
    }
    // OpenCode v2 keeps credentials in the SQLite credential table (opencode.db);
    // early v2 builds used account.json. auth.json is imported once and never
    // written back, so read the newer stores first for every integration.
    async function openCodeDatabase() {
        const file = env.ULANZI_OPENCODE_DB || env.OPENCODE_DB || path.join(openCodeDir(), 'opencode.db');
        // Opening a missing database would create an empty file, so probe first.
        try { await fs.stat(file); } catch (_) { return null; }
        return await sqlite.available(sqliteContext) ? { file } : null;
    }
    async function openCodeDbApiKeys(names) {
        const database = await openCodeDatabase();
        if (!database) return {};
        try {
            const rows = await sqlite.query(database.file, `SELECT integration_id, value, active, time_updated FROM credential WHERE integration_id IN (${names.map(() => '?').join(', ')})`, names, sqliteContext);
            const groups = {};
            for (const row of rows) {
                try {
                    const value = JSON.parse(row.value);
                    if (!object(value) || value.type !== 'key' || typeof value.key !== 'string' || !value.key.trim()) continue;
                    (groups[row.integration_id] ||= []).push({
                        key: value.key.trim(),
                        active: row.active === 1,
                        updated: typeof row.time_updated === 'number' ? row.time_updated : 0
                    });
                } catch (_) {}
            }
            const keys = {};
            for (const [name, entries] of Object.entries(groups)) {
                entries.sort((a, b) => b.active - a.active || b.updated - a.updated);
                keys[name] = entries[0].key;
            }
            return keys;
        } catch (_) { return {}; }
    }
    async function openCodeAccountApiKeys(names) {
        const file = env.ULANZI_OPENCODE_ACCOUNT || path.join(openCodeDir(), 'account.json');
        let data;
        try { data = (await readCredential(file)).data; } catch (_) { return {}; }
        if (!object(data.accounts)) return {};
        const entries = {};
        for (const account of Object.values(data.accounts)) {
            if (!object(account) || !names.includes(account.serviceID)) continue;
            const credential = account.credential;
            if (!object(credential) || credential.type !== 'api' || typeof credential.key !== 'string' || !credential.key.trim()) continue;
            const active = object(data.active) && data.active[account.serviceID] === account.id;
            if (!entries[account.serviceID] || (active && !entries[account.serviceID].active)) {
                entries[account.serviceID] = { key: credential.key.trim(), active };
            }
        }
        return Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, entry.key]));
    }
    async function openCodeAuthApiKeys(names) {
        const file = env.ULANZI_OPENCODE_AUTH || path.join(openCodeDir(), 'auth.json');
        let data;
        try { data = (await readCredential(file)).data; } catch (_) { return {}; }
        const keys = {};
        for (const name of names) {
            const key = apiKey(data, name);
            if (key) keys[name] = key;
        }
        return keys;
    }
    // Preferred integration first; returns { name, key } of the first match.
    async function openCodeApiKey(names) {
        const stores = await Promise.all([openCodeDbApiKeys(names), openCodeAccountApiKeys(names), openCodeAuthApiKeys(names)]);
        for (const name of names) {
            for (const store of stores) if (store[name]) return { name, key: store[name] };
        }
        return null;
    }
    // The OpenCode Console login lives in the v2 credential table as the
    // `opencode` integration's OAuth row; { file, id, raw, value }.
    async function openCodeDbConsoleCredential() {
        const database = await openCodeDatabase();
        if (!database) return null;
        try {
            const rows = await sqlite.query(database.file, "SELECT id, value FROM credential WHERE integration_id = 'opencode' ORDER BY active DESC, time_updated DESC LIMIT 1", [], sqliteContext);
            const row = rows[0];
            if (!row) return null;
            const value = JSON.parse(row.value);
            if (!object(value) || value.type !== 'oauth') return null;
            return { file: database.file, id: String(row.id), raw: String(row.value), value };
        } catch (_) { throw new UsageError('auth_missing'); }
    }
    // Store a rotated console token unless OpenCode replaced the row meanwhile.
    async function writeConsoleCredential(credential) {
        const raw = JSON.stringify(credential.value);
        let changes;
        try {
            changes = await sqlite.execute(credential.file, 'UPDATE credential SET value = ?, time_updated = ? WHERE id = ? AND value = ?', [raw, now(), credential.id, credential.raw], sqliteContext);
        } catch (_) { throw new UsageError('credential_write_failed'); }
        if (!changes) throw new UsageError('credentials_changed');
        credential.raw = raw;
    }
    async function openCodeConsoleAccessToken(credential, { forceRefresh = false } = {}) {
        const token = credential.value.access;
        if (typeof token !== 'string' || !token) throw new UsageError('auth_missing');
        const expires = typeof credential.value.expires === 'number' ? credential.value.expires : 0;
        if (!forceRefresh && !(expires > 0 && expires <= now() + 30000)) return token;
        const metadata = object(credential.value.metadata) ? { ...credential.value.metadata } : {};
        const server = typeof metadata.server === 'string' && metadata.server ? metadata.server.replace(/\/+$/, '') : OPENCODE_CONSOLE_URL;
        const result = await request(server + '/auth/device/token', {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                grant_type: 'refresh_token',
                refresh_token: typeof credential.value.refresh === 'string' ? credential.value.refresh : '',
                client_id: OPENCODE_CLIENT_ID
            })
        });
        if (typeof result.access_token !== 'string' || !result.access_token) throw new UsageError('invalid_response');
        if (typeof result.org_id === 'string' && result.org_id) {
            if (metadata.orgID !== result.org_id) metadata.orgName = result.org_id;
            metadata.orgID = result.org_id;
        }
        credential.value = {
            ...credential.value,
            access: result.access_token,
            refresh: typeof result.refresh_token === 'string' && result.refresh_token ? result.refresh_token : credential.value.refresh,
            expires: typeof result.expires_in === 'number' && result.expires_in > 0 ? now() + result.expires_in * 1000 : 0,
            metadata
        };
        await writeConsoleCredential(credential);
        return result.access_token;
    }
    // Go usage through the console login, refreshing once and retrying on 401.
    async function openCodeGoConsoleUsage(credential) {
        const metadata = object(credential.value.metadata) ? credential.value.metadata : {};
        const extra = typeof metadata.orgID === 'string' && metadata.orgID ? { 'x-org-id': metadata.orgID } : {};
        const usage = token => request(OPENCODE_GO_CONSOLE_USAGE_URL, { headers: { Accept: 'application/json', Authorization: 'Bearer ' + token, ...extra } });
        try { return await usage(await openCodeConsoleAccessToken(credential)); }
        catch (error) {
            if (error.status !== 401) throw error;
            return usage(await openCodeConsoleAccessToken(credential, { forceRefresh: true }));
        }
    }
    async function openCodeGoApiKeyUsage() {
        const key = (env.OPENCODE_GO_API_KEY || '').trim() || (await openCodeApiKey(['opencode-go']) || {}).key || '';
        if (!key) throw new UsageError('auth_missing');
        return request(OPENCODE_GO_USAGE_URL, { headers: { Accept: 'application/json', Authorization: 'Bearer ' + key } });
    }
    // OPENCODE_GO_API_KEY wins; otherwise the console login is used, falling
    // back to the `opencode-go` API key when the console request fails.
    async function openCodeGoUsageData() {
        if ((env.OPENCODE_GO_API_KEY || '').trim()) return openCodeGoApiKeyUsage();
        const credential = await openCodeDbConsoleCredential();
        if (!credential) return openCodeGoApiKeyUsage();
        try { return await openCodeGoConsoleUsage(credential); }
        catch (error) {
            const key = (await openCodeApiKey(['opencode-go']) || {}).key || '';
            if (!key) throw error;
            return request(OPENCODE_GO_USAGE_URL, { headers: { Accept: 'application/json', Authorization: 'Bearer ' + key } });
        }
    }
    async function openCodeGo() {
        try {
            const data = await openCodeGoUsageData();
            if (!object(data.usage)) throw new UsageError('invalid_response');
            const limits = {};
            for (const name of ['rolling', 'weekly', 'monthly']) {
                const window = data.usage[name];
                const limit = window && normalizedLimit(window.percent, window.resetsAt);
                if (limit) limits[name] = limit;
            }
            if (!Object.keys(limits).length) throw new UsageError('invalid_response');
            return { accounts: [{ email: '', active: true, limits }] };
        } catch (error) { return { error: error instanceof UsageError ? error.code : 'request_failed' }; }
    }
    async function moonshot(china = false) {
        try {
            const configuredBase = (env.MOONSHOT_BASE_URL || 'https://api.moonshot.ai/v1').replace(/\/$/, '');
            let key = china ? (env.MOONSHOT_CN_API_KEY || (configuredBase === 'https://api.moonshot.cn/v1' ? env.MOONSHOT_API_KEY : '') || '').trim() : (env.MOONSHOT_API_KEY || '').trim();
            let base = china ? 'https://api.moonshot.cn/v1' : configuredBase;
            if (!key) {
                const found = await openCodeApiKey(china ? ['moonshotai-cn'] : ['moonshotai', 'moonshotai-cn']);
                if (!found) throw new UsageError('auth_missing');
                key = found.key;
                base = found.name === 'moonshotai-cn' ? 'https://api.moonshot.cn/v1' : 'https://api.moonshot.ai/v1';
            }
            if (!['https://api.moonshot.ai/v1', 'https://api.moonshot.cn/v1'].includes(base)) throw new UsageError('request_failed');
            const data = await request(base + '/users/me/balance', { headers: { Accept: 'application/json', Authorization: 'Bearer ' + key } });
            const balance = data.data?.available_balance;
            if (data.code !== 0 || typeof balance !== 'number' || !Number.isFinite(balance)) throw new UsageError('invalid_response');
            return { accounts: [{ email: '', active: true, limits: { balance: { remaining_amount: balance, currency: base.includes('.cn/') ? 'CNY' : 'USD' } } }] };
        } catch (error) { return { error: error instanceof UsageError ? error.code : 'request_failed' }; }
    }
    async function grok() {
        try {
            const file = env.ULANZI_GROK_CREDENTIALS || path.join(env.GROK_HOME || path.join(home, '.grok'), 'auth.json');
            let credential = await readCredential(file);
            const session = () => grokSession(credential.data);
            if (!session()) throw new UsageError('auth_missing');
            async function refresh() {
                const latest = await readCredential(file);
                if (latest.raw !== credential.raw) { credential = latest; return; }
                const entry = session();
                if (typeof entry.refresh_token !== 'string' || !entry.refresh_token) throw new UsageError('auth_denied');
                const clientId = typeof entry.oidc_client_id === 'string' && entry.oidc_client_id ? entry.oidc_client_id : '';
                if (!clientId) throw new UsageError('auth_denied');
                const result = await request('https://auth.x.ai/oauth2/token', {
                    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: entry.refresh_token, client_id: clientId }).toString()
                });
                if (typeof result.access_token !== 'string' || !result.access_token) throw new UsageError('invalid_response');
                entry.key = result.access_token;
                if (typeof result.refresh_token === 'string' && result.refresh_token) entry.refresh_token = result.refresh_token;
                if (typeof result.expires_in === 'number' && result.expires_in > 0) entry.expires_at = new Date(now() + result.expires_in * 1000).toISOString();
                await writeCredential(file, credential.raw, credential.data);
                credential = await readCredential(file);
            }
            const expires = Date.parse(session().expires_at) || jwtClaims(session().key).exp * 1000;
            let refreshed = false;
            if (typeof expires === 'number' && expires > 0 && expires <= now() + 30000) { await refresh(); refreshed = true; }
            async function usageRequest() {
                const token = session()?.key;
                if (typeof token !== 'string' || !token) throw new UsageError('auth_missing');
                return request('https://cli-chat-proxy.grok.com/v1/billing?format=credits', {
                    headers: { Accept: 'application/json', Authorization: 'Bearer ' + token, 'User-Agent': 'ulanzi-js-widgets/1.0' }
                });
            }
            let data;
            try { data = await usageRequest(); }
            catch (error) {
                if (error.status !== 401 || refreshed) throw error;
                await refresh();
                data = await usageRequest();
            }
            const limits = grokLimits(data);
            if (!Object.keys(limits).length) throw new UsageError('invalid_response');
            const email = session().email;
            return { accounts: [{ email: typeof email === 'string' ? email : '', active: true, limits }] };
        } catch (error) { return { error: error instanceof UsageError ? error.code : 'request_failed' }; }
    }
    async function kimiCode() {
        try {
            const shareDir = env.KIMI_SHARE_DIR || path.join(home, '.kimi');
            const cliFile = env.ULANZI_KIMI_CODE_CREDENTIALS || path.join(shareDir, 'credentials', 'kimi-code.json');
            const piFile = env.ULANZI_PI_AUTH || path.join(env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent'), 'auth.json');
            async function cliHeaders() {
                const headers = { 'X-Msh-Platform': 'kimi_cli' };
                try {
                    const deviceId = (await fs.readFile(path.join(shareDir, 'device_id'), 'utf8')).trim();
                    if (deviceId) headers['X-Msh-Device-Id'] = deviceId;
                } catch (_) { /* The device id header is best-effort. */ }
                return headers;
            }
            async function refreshToken(refreshValue, headers) {
                const result = await request('https://auth.kimi.com/api/oauth/token', {
                    method: 'POST',
                    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
                    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshValue, client_id: '17e5f671-d194-4dfb-9706-5516cb48c098' }).toString()
                });
                if (typeof result.access_token !== 'string' || !result.access_token) throw new UsageError('invalid_response');
                return result;
            }
            async function usages(token) {
                if (typeof token !== 'string' || !token) throw new UsageError('auth_missing');
                const base = (env.KIMI_CODE_BASE_URL || 'https://api.kimi.com/coding/v1').replace(/\/+$/, '');
                return request(base + '/usages', { headers: { Accept: 'application/json', Authorization: 'Bearer ' + token, 'User-Agent': 'ulanzi-js-widgets/1.0' } });
            }
            // layout adapts each tool's credential file to { access, refresh, expires(ms) }.
            async function oauthUsage(file, layout) {
                let credential = await readCredential(file);
                const view = () => layout.tokens(credential.data);
                if (typeof view().access !== 'string' || !view().access) throw new UsageError('auth_missing');
                async function refresh() {
                    const latest = await readCredential(file);
                    if (latest.raw !== credential.raw) { credential = latest; return; }
                    if (typeof view().refresh !== 'string' || !view().refresh) throw new UsageError('auth_denied');
                    const result = await refreshToken(view().refresh, await layout.headers());
                    layout.apply(credential.data, result, now());
                    await writeCredential(file, credential.raw, credential.data);
                    credential = await readCredential(file);
                }
                const expires = view().expires;
                let refreshed = false;
                if (expires > 0 && expires <= now() + 30000) { await refresh(); refreshed = true; }
                let data;
                try { data = await usages(view().access); }
                catch (error) {
                    if (error.status !== 401 || refreshed) throw error;
                    await refresh();
                    data = await usages(view().access);
                }
                return data;
            }
            const cliLayout = {
                tokens: data => ({ access: data.access_token, refresh: data.refresh_token, expires: typeof data.expires_at === 'number' ? data.expires_at * 1000 : 0 }),
                headers: cliHeaders,
                apply(data, result, timestamp) {
                    data.access_token = result.access_token;
                    if (typeof result.refresh_token === 'string' && result.refresh_token) data.refresh_token = result.refresh_token;
                    const seconds = typeof result.expires_in === 'number' && result.expires_in > 0 ? result.expires_in : 0;
                    data.expires_in = seconds;
                    data.expires_at = seconds ? timestamp / 1000 + seconds : 0;
                }
            };
            const piLayout = {
                tokens(data) {
                    const entry = object(data['kimi-coding']) && data['kimi-coding'].type === 'oauth' ? data['kimi-coding'] : {};
                    return { access: entry.access, refresh: entry.refresh, expires: typeof entry.expires === 'number' ? entry.expires : 0 };
                },
                headers: async () => ({}),
                apply(data, result, timestamp) {
                    const entry = data['kimi-coding'];
                    entry.access = result.access_token;
                    if (typeof result.refresh_token === 'string' && result.refresh_token) entry.refresh = result.refresh_token;
                    if (typeof result.expires_in === 'number' && result.expires_in > 0) entry.expires = timestamp + result.expires_in * 1000;
                }
            };
            async function apiKeyUsage() {
                const found = await openCodeApiKey(['kimi-code-plan-cn', 'kimi-code-plan-global']);
                if (!found) throw new UsageError('auth_missing');
                const base = found.name === 'kimi-code-plan-cn' ? 'https://api.kimi.com/coding/v1' : 'https://api.kimi.ai/coding/v1';
                return request(base + '/usages', { headers: { Accept: 'application/json', Authorization: 'Bearer ' + found.key, 'User-Agent': 'ulanzi-js-widgets/1.0' } });
            }
            let data;
            try { data = await oauthUsage(cliFile, cliLayout); }
            catch (error) {
                if (!(error instanceof UsageError) || error.code !== 'auth_missing') throw error;
                try { data = await oauthUsage(piFile, piLayout); }
                catch (piError) {
                    if (!(piError instanceof UsageError) || piError.code !== 'auth_missing') throw piError;
                    data = await apiKeyUsage();
                }
            }
            const limits = kimiCodeLimits(data, now);
            if (!Object.keys(limits).length) throw new UsageError('invalid_response');
            return { accounts: [{ email: '', active: true, limits }] };
        } catch (error) { return { error: error instanceof UsageError ? error.code : 'request_failed' }; }
    }
    // Radius credentials live in pi's auth.json; an organization API key can stand in for them.
    async function radius() {
        try {
            const gateway = radiusGateway(env);
            const file = env.ULANZI_PI_AUTH || path.join(env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent'), 'auth.json');
            const apiKey = (env.RADIUS_API_KEY || '').trim();
            let credential = apiKey ? null : await readCredential(file);
            const entry = () => credential && object(credential.data.radius) ? credential.data.radius : null;
            const access = () => apiKey || entry()?.access;
            if (typeof access() !== 'string' || !access()) throw new UsageError('auth_missing');
            let refreshed = false;
            async function refresh() {
                if (apiKey) return;
                const originalRaw = credential.raw;
                const lock = await lockCredential(file);
                if (!lock) { credential = await readCredential(file); return; }
                try {
                    const latest = await readCredential(file);
                    if (latest.raw !== originalRaw) { credential = latest; return; }
                    const current = entry();
                    if (!current || typeof current.refresh !== 'string' || !current.refresh) throw new UsageError('auth_denied');
                    const result = await request(gateway + '/v1/oauth/token', {
                        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: RADIUS_CLIENT_ID, refresh_token: current.refresh }).toString()
                    });
                    if (typeof result.access_token !== 'string' || !result.access_token) throw new UsageError('invalid_response');
                    current.access = result.access_token;
                    if (typeof result.refresh_token === 'string' && result.refresh_token) current.refresh = result.refresh_token;
                    if (typeof result.expires_in === 'number' && result.expires_in > 0) current.expires = now() + result.expires_in * 1000;
                    if (typeof result.scope === 'string' && result.scope) current.scope = result.scope;
                    await writeCredential(file, credential.raw, credential.data);
                    credential = await readCredential(file);
                } catch (error) {
                    // pi may have refreshed while our request was in flight; prefer its tokens.
                    const latest = await readCredential(file).catch(() => null);
                    if (!latest || latest.raw === originalRaw) throw error;
                    credential = latest;
                } finally {
                    if (lock.release) await lock.release();
                }
            }
            const expires = entry()?.expires;
            if (typeof expires === 'number' && expires > 0 && expires <= now() + 30000) { await refresh(); refreshed = true; }
            async function api(pathname) {
                const token = access();
                if (typeof token !== 'string' || !token) throw new UsageError('auth_missing');
                return request(gateway + pathname, { headers: { Accept: 'application/json', Authorization: 'Bearer ' + token, 'User-Agent': 'ulanzi-js-widgets/1.0' } });
            }
            async function apiRetry(pathname) {
                try { return await api(pathname); }
                catch (error) {
                    if (error.status !== 401 || refreshed || apiKey) throw error;
                    refreshed = true;
                    await refresh();
                    return api(pathname);
                }
            }
            const context = await apiRetry('/v1/context');
            const organization = object(context.organization) && typeof context.organization.id === 'string' ? context.organization.id : '';
            if (!organization) throw new UsageError('invalid_response');
            const principal = object(context.actor) && typeof context.actor.principal_id === 'string' ? context.actor.principal_id : '';
            const membershipPath = '/v1/organizations/' + encodeURIComponent(organization) + '/billing/membership';
            let limits = {};
            try { limits = radiusLimits(await apiRetry(membershipPath), principal); }
            catch (error) { if (error.status !== 403 && error.status !== 404) throw error; }
            try {
                const billing = await apiRetry('/v1/organizations/' + encodeURIComponent(organization) + '/billing/balance');
                const available = object(billing.balance) ? numberValue(billing.balance.available) : null;
                if (available !== null) limits.balance = { remaining_amount: Math.max(0, available), currency: billing.currency === 'USD' ? 'USD' : '' };
            } catch (_) { /* The membership allowance stands without a credit balance. */ }
            if (!Object.keys(limits).length) throw new UsageError('invalid_response');
            // The public gateway's console deep-links the organization's billing page.
            const link = gateway === RADIUS_DEFAULT_GATEWAY ? RADIUS_CONSOLE_URL + '/organizations/' + encodeURIComponent(organization) + '/billing' : '';
            return { accounts: [{ email: '', active: true, limits }], ...(link ? { url: link } : {}) };
        } catch (error) { return { error: error instanceof UsageError ? error.code : 'request_failed' }; }
    }
    function agyCandidates() {
        const configured = (env.ULANZI_AGY || '').trim();
        if (configured) return [configured];
        const list = [];
        if (typeof env.PATH === 'string' && env.PATH.trim()) list.push(platform === 'win32' ? 'agy.exe' : 'agy');
        if (platform === 'win32') {
            list.push(path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'));
            list.push(path.join(home, '.local', 'bin', 'agy.exe'));
        } else {
            list.push(path.join(home, '.local', 'bin', 'agy'));
            list.push(path.join(home, '.gemini', 'antigravity-cli', 'bin', 'agy'));
        }
        return list;
    }
    function parseAgyJson(stdout) {
        if (typeof stdout !== 'string') return null;
        const trimmed = stdout.trim();
        if (!trimmed) return null;
        try {
            const parsed = JSON.parse(trimmed);
            if (object(parsed)) return parsed;
        } catch (_) {}
        const lines = trimmed.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].trim();
            if (!line.startsWith('{')) continue;
            try {
                const parsed = JSON.parse(line);
                if (object(parsed)) return parsed;
            } catch (_) {}
        }
        return null;
    }
    function agyErrorCode(text, fallback = 'request_failed') {
        if (typeof text !== 'string' || !text.trim()) return fallback;
        if (/not logged in|login required|please (?:sign|log) in|no active account|api key/i.test(text)) return 'auth_missing';
        if (/unauthenticated|unauthorized|token.*expired|re-?authenticate|\b401\b|\b403\b|permission_denied/i.test(text)) return 'auth_denied';
        if (/rate[_ -]?limit|resource_exhausted|\b429\b|too many requests/i.test(text)) return 'rate_limited';
        if (/timed? ?out|deadline_exceeded/i.test(text)) return 'timeout';
        return fallback;
    }
    async function runAgy(args, proxy) {
        const candidates = agyCandidates();
        if (!candidates.length) throw new UsageError('auth_missing');
        const fullArgs = proxy ? ['--no-server', ...args] : args;
        const childEnv = { ...env, PATH: env.PATH || '', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
        if (proxy) {
            childEnv.HTTP_PROXY = childEnv.HTTPS_PROXY = childEnv.http_proxy = childEnv.https_proxy = proxy.href;
            childEnv.NO_PROXY = childEnv.no_proxy = '127.0.0.1,localhost,::1';
        }
        for (const executable of candidates) {
            const result = await new Promise(resolve => {
                execFileImpl(executable, fullArgs, { timeout: 20000, windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 20, env: childEnv },
                    (error, stdout = '', stderr = '') => resolve({ error, stdout, stderr }));
            });
            if (result.error && result.error.code === 'ENOENT') continue;
            if (result.error && (result.error.killed || result.error.code === 'ETIMEDOUT')) throw new UsageError('timeout');
            return result;
        }
        throw new UsageError('auth_missing');
    }
    async function gemini() {
        try {
            const proxy = normalizeProxy(optionsStore.read()?.proxy);
            const usageRun = await runAgy(['usage', '--json'], proxy);
            const parsed = parseAgyJson(usageRun.stdout);
            if (!parsed) {
                if (!usageRun.error && !usageRun.stdout.trim()) throw new UsageError('auth_missing');
                throw new UsageError(agyErrorCode(usageRun.stdout + '\n' + usageRun.stderr, usageRun.error ? 'request_failed' : 'invalid_response'));
            }
            const status = typeof parsed.status === 'string' ? parsed.status.toUpperCase() : '';
            if (status === 'ERROR' || (usageRun.error && status !== 'SUCCESS')) {
                throw new UsageError(agyErrorCode((parsed.error || '') + '\n' + (parsed.response || '') + '\n' + usageRun.stderr, 'request_failed'));
            }
            const commandData = object(parsed.command) && object(parsed.command.data) ? parsed.command.data : null;
            if (!Array.isArray(commandData?.groups) && !object(commandData?.quota) && !object(parsed.quota)) {
                throw new UsageError(agyErrorCode(parsed.response || '', 'invalid_response'));
            }
            const limits = geminiLimits(parsed, now);
            let url = geminiCredits(parsed)?.url || '';
            const adminManaged = Array.isArray(commandData?.groups) && commandData.groups.some(group => object(group) && typeof group.description === 'string' && /managed by your administrator/i.test(group.description));
            if (!limits.balance && !adminManaged) {
                try {
                    const creditsRun = await runAgy(['-p', '/credits', '--output-format', 'json', '--print-timeout', '15s'], proxy);
                    const creditsParsed = parseAgyJson(creditsRun.stdout);
                    const creditsStatus = typeof creditsParsed?.status === 'string' ? creditsParsed.status.toUpperCase() : '';
                    if (creditsParsed && creditsStatus !== 'ERROR' && (!creditsRun.error || creditsStatus === 'SUCCESS')) {
                        const credits = geminiCredits(creditsParsed);
                        if (credits) {
                            limits.balance = credits.limit;
                            if (credits.url) url = credits.url;
                        }
                    }
                } catch (_) { /* Baseline Gemini quotas stand without an overage credit pool. */ }
            }
            const email = typeof commandData?.email === 'string' ? commandData.email : typeof parsed.email === 'string' ? parsed.email : '';
            return { accounts: [{ email, active: true, limits }], ...(url ? { url } : {}) };
        } catch (error) { return { error: error instanceof UsageError ? error.code : 'request_failed' }; }
    }
    return async () => {
        const [claude, codex, geminiData, go, balance, china, xai, kimi, rad] = await Promise.all([provider('claude'), provider('codex'), gemini(), openCodeGo(), moonshot(), moonshot(true), grok(), kimiCode(), radius()]);
        return { providers: { claude, codex, gemini: geminiData, 'opencode-go': go, moonshot: balance, 'moonshot-cn': china, xai, 'kimi-code': kimi, radius: rad } };
    };
}
module.exports = { createUsageClient, claudeLimits, claudeResets, codexLimits, codexResets, geminiLimits, geminiCredits, grokLimits, kimiCodeLimits, radiusLimits, writeCredential };
