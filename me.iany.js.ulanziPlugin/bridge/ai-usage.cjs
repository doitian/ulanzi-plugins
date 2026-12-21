// AI usage route: cache and provider logic only; server.cjs owns HTTP.
const { createUsageClient } = require('./usage-providers.cjs');
const { createProxyFetch } = require('./proxy-fetch.cjs');

const ERROR_CODES = new Set(['auth_missing', 'auth_denied', 'rate_limited', 'timeout', 'invalid_response', 'credentials_changed', 'credential_write_failed', 'request_failed', 'instance_missing', 'instance_not_found']);
function safeError(error) { return ERROR_CODES.has(error) ? error : 'request_failed'; }

// Only expose usage fields, never credential material or upstream error bodies.
function sanitize(data) {
    if (!data || !data.providers || typeof data.providers !== 'object') throw new Error('Invalid usage data');
    function account(row) {
        const result = { email: typeof row.email === 'string' ? row.email : '', active: row.active === true, limits: {} };
        if (row.error) result.error = safeError(row.error);
        if (Number.isInteger(row.reset_credits) && row.reset_credits > 0) {
            result.reset_credits = row.reset_credits;
            result.reset_expiries = (Array.isArray(row.reset_expiries) ? row.reset_expiries : [])
                .filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value))).slice(0, row.reset_credits);
        }
        for (const [key, value] of Object.entries(row.limits || {})) {
            if (!value || typeof value !== 'object') continue;
            result.limits[key] = {
                remaining_percent: typeof value.remaining_percent === 'number' && Number.isFinite(value.remaining_percent) ? value.remaining_percent : null,
                used_percent: typeof value.used_percent === 'number' && Number.isFinite(value.used_percent) ? value.used_percent : null,
                remaining_amount: typeof value.remaining_amount === 'number' && Number.isFinite(value.remaining_amount) ? value.remaining_amount : null,
                currency: ['USD', 'CNY', 'CREDITS'].includes(value.currency) ? value.currency : '',
                resets_at: typeof value.resets_at === 'string' ? value.resets_at : null,
                ...(typeof value.window_starts_at === 'string' && Number.isFinite(Date.parse(value.window_starts_at)) ? { window_starts_at: value.window_starts_at } : {})
            };
        }
        return result;
    }
    const providers = {};
    for (const name of ['claude', 'codex', 'gemini', 'opencode-go', 'moonshot', 'moonshot-cn', 'xai', 'kimi-code', 'radius', 'aliyun']) {
        const provider = data.providers[name];
        if (!provider || typeof provider !== 'object') continue;
        providers[name] = Array.isArray(provider.accounts)
            ? { accounts: provider.accounts.filter(row => row && typeof row === 'object').map(account) }
            : account(provider); // Normalize single-account provider output.
        if (provider.error) providers[name].error = safeError(provider.error);
        // A provider may deep-link its own usage page, for example an organization's billing page.
        if (typeof provider.url === 'string' && /^https:\/\/[^\s]+$/u.test(provider.url)) providers[name].url = provider.url;
    }
    return { providers };
}

function createUsageRoute({ run, now = Date.now, optionsStore = { read: () => ({}) } } = {}) {
    const runner = run || createUsageClient({ fetchImpl: createProxyFetch({ optionsStore }), optionsStore });
    let cache = null;
    let pending = null;
    let lastAttempt = -Infinity;
    let lastError = null;
    async function usage(force) {
        if (pending) return pending;
        if (cache && now() - cache.fetchedAt < 30 * 60 * 1000 && !force && !lastError) return cache;
        if (now() - lastAttempt < 90000) {
            if (lastError) throw lastError;
            return cache;
        }
        lastAttempt = now();
        pending = Promise.resolve().then(async () => {
            try {
                const data = sanitize(await runner());
                cache = { ...data, fetchedAt: now() };
                lastError = null;
                return cache;
            } catch (error) {
                lastError = error;
                throw error;
            } finally { pending = null; }
        });
        return pending;
    }
    return async function usageRoute(url, force = false) {
        return usage(force || url.searchParams.get('refresh') === '1');
    };
}

module.exports = { createUsageRoute, sanitize };
