/* global $UD */
(function () {
'use strict';
const sources = new Map();
// Supplied by the plugin runtime; the fallback is only for standalone HTML previews.
const USAGE_URL = (window.ULANZI_BRIDGE_URL || 'http://127.0.0.1:18765') + '/usage';
const PROVIDER_URLS = {
    claude: 'https://claude.ai/new#settings/usage',
    codex: 'https://chatgpt.com/#settings/Usage',
    gemini: 'https://one.google.com/ai/activity',
    'opencode-go': 'https://opencode.ai/go',
    moonshot: 'https://platform.kimi.com/console/account',
    'moonshot-cn': 'https://platform.kimi.com/console/account',
    'kimi-code': 'https://www.kimi.com/code/console',
    radius: 'https://radius.earendil.com/',
    xai: 'https://grok.com/?_s=usage',
    aliyun: 'https://usercenter2.aliyun.com/'
};

function sourceFor(url, config) {
    const key = url + (config ? JSON.stringify(config) : '');
    if (sources.has(key)) return sources.get(key);
    const source = { key, listeners: new Set(), data: null, error: '', pending: null };
    source.refresh = function (force) {
        if (source.pending) return source.pending;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 65000);
        source.pending = Promise.resolve().then(async () => {
            try {
                const target = new URL(url);
                if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.username || target.password) {
                    throw new Error('Invalid helper URL');
                }
                if (force) target.searchParams.set('refresh', '1');
                const response = await fetch(target.href, {
                    headers: { 'X-Ulanzi-Bridge': '1' }, signal: controller.signal, cache: 'no-store',
                    ...(config ? { method: 'POST', body: JSON.stringify(config) } : {})
                });
                if (!response.ok) throw new Error('Helper error');
                const data = await response.json();
                if (!data || !data.providers || !Number.isFinite(data.fetchedAt)) throw new Error('Invalid response');
                source.data = data;
                source.error = '';
            } catch (_) {
                source.error = 'Helper offline';
            } finally {
                clearTimeout(timeout);
                source.pending = null;
                for (const widget of source.listeners) widget.render();
            }
        });
        return source.pending;
    };
    source.timer = setInterval(() => source.refresh(false), 60000);
    sources.set(key, source);
    return source;
}

function selectUsage(data, settings) {
    const provider = data && data.providers[settings.provider || 'codex'];
    if (!provider) return { error: 'No provider data' };
    if (provider.error && settings.provider === 'aliyun' && ['auth_missing', 'auth_denied'].includes(provider.error)) {
        return { error: provider.error === 'auth_missing' ? 'Access keys required' : 'Access denied' };
    }
    if (provider.error) return { error: {
        auth_missing: 'CLI login required', auth_denied: 'Login expired',
        rate_limited: 'Rate limited', timeout: 'API timeout',
        credentials_changed: 'Login changed - retry', credential_write_failed: 'Credential save failed',
        instance_missing: 'Instance ID required', instance_not_found: 'Instance not found'
    }[provider.error] || 'API unavailable' };
    const email = (settings.account || '').trim().toLowerCase();
    const row = Array.isArray(provider.accounts)
        ? provider.accounts.find(account => email ? (account.email || '').toLowerCase() === email : account.active === true) ||
            (provider.accounts.length === 1 && !provider.accounts[0].email ? provider.accounts[0] : null)
        : (!email || (provider.email || '').toLowerCase() === email ? provider : null);
    if (!row) return { error: 'No account' };
    if (row.error) return { error: 'Login / retry' };
    const limit = row.limits && row.limits[settings.limit || 'five_hour'];
    if (!limit) return { error: 'No limit data' };
    if (typeof limit.remaining_amount === 'number' && Number.isFinite(limit.remaining_amount)) {
        return { amount: limit.remaining_amount, currency: limit.currency || '', reset: Date.parse(limit.resets_at),
            windowStart: Date.parse(limit.window_starts_at),
            ...(typeof limit.remaining_percent === 'number' && Number.isFinite(limit.remaining_percent) ? { remaining: limit.remaining_percent } : {}) };
    }
    let remaining = limit.remaining_percent;
    if (typeof remaining !== 'number' || !Number.isFinite(remaining)) {
        if (typeof limit.used_percent !== 'number' || !Number.isFinite(limit.used_percent)) return { error: 'No usage data' };
        remaining = 100 - limit.used_percent;
    }
    const resets = Number.isInteger(row.reset_credits) ? row.reset_credits : 0;
    const resetExpiries = resets > 0 && Array.isArray(row.reset_expiries) ? row.reset_expiries.map(Date.parse).filter(Number.isFinite).sort((a, b) => a - b) : [];
    return { remaining: Math.max(0, Math.min(100, remaining)), reset: Date.parse(limit.resets_at), windowStart: Date.parse(limit.window_starts_at), resets, resetExpiries };
}

const COLORS = { gray: '#a0a0a0', green: '#00c850', yellow: '#f0be00', red: '#e63c32', blue: '#5aa0dc', white: '#ffffff' };
function resetText(reset) {
    if (!Number.isFinite(reset)) return '';
    const seconds = Math.floor((reset - Date.now()) / 1000);
    if (seconds <= 0) return 'now';
    if (seconds < 60) return '<1m';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + 'm';
    if (minutes < 1440) return Math.floor(minutes / 60) + 'h' + (minutes % 60) + 'm';
    return Math.floor(minutes / 1440) + 'd' + Math.floor(minutes % 1440 / 60) + 'h';
}
function balanceParts(amount, currency) {
    if (currency === 'CREDITS') {
        const credits = Math.round(Math.max(0, amount));
        if (credits < 10000) return [String(credits), 'CR'];
        for (const [divisor, suffix] of [[1e3, 'K'], [1e6, 'M'], [1e9, 'B'], [1e12, 'T']]) {
            if (Math.floor(credits / divisor) < 1000 || suffix === 'T') return [Math.floor(credits / divisor) + suffix, 'CR'];
        }
    }
    const prefix = { USD: '$', CNY: '¥' }[currency] || (currency ? currency + ' ' : '');
    const cents = Math.round(Math.max(0, amount) * 100);
    if (cents < 100000) return [prefix + Math.floor(cents / 100), '.' + String(cents % 100).padStart(2, '0')];
    let divisor = 100;
    for (const suffix of ['K', 'M', 'B', 'T']) {
        divisor *= 1000;
        if (Math.floor(cents / divisor) < 1000 || suffix === 'T') {
            return [prefix + Math.floor(cents / divisor) + suffix, '.' + String(Math.floor(cents % divisor * 1000 / divisor)).padStart(3, '0')];
        }
    }
}
function presentation(usage, stale) {
    if (usage.error) {
        const code = { 'CLI login required': '401', 'Login expired': '401', 'Login / retry': '401', 'Access keys required': '401', 'Access denied': '401', 'Rate limited': '429', 'API timeout': 'TO' }[usage.error];
        const missing = ['No provider data', 'No account', 'No limit data', 'No usage data', 'Loading...'].includes(usage.error);
        return { center: code || (missing ? 'n/a' : 'Err'), footer: '', color: missing ? COLORS.gray : COLORS.red };
    }
    const balance = typeof usage.amount === 'number';
    const parts = balance ? balanceParts(usage.amount, usage.currency) : [Math.round(usage.remaining) + '%', resetText(usage.reset)];
    if (balance && Number.isFinite(usage.reset)) parts[1] = resetText(usage.reset);
    const creditPercent = balance && usage.currency === 'CREDITS' && typeof usage.remaining === 'number';
    const thresholds = balance && !creditPercent ? (usage.currency === 'CNY' ? [70, 36] : usage.currency === 'CREDITS' ? [200, 50] : [12, 6]) : [60, 30];
    const value = balance && !creditPercent ? usage.amount : usage.remaining;
    return { center: parts[0], footer: parts[1], color: stale ? COLORS.gray : value >= thresholds[0] ? COLORS.green : value >= thresholds[1] ? COLORS.yellow : COLORS.red };
}
// Windows measured in days; the reset gauge needs the full period to compare against.
const LIMIT_DAYS = { seven_day: 7, seven_day_fable: 7, seven_day_sonnet: 7, weekly: 7, monthly: 30 };
function gauges(usage, limit, now) {
    const days = LIMIT_DAYS[limit];
    if (!days || usage.error || typeof usage.remaining !== 'number') return null;
    const duration = Number.isFinite(usage.windowStart) && usage.reset > usage.windowStart ? usage.reset - usage.windowStart : days * 86400000;
    const left = Number.isFinite(usage.reset) ? (usage.reset - (now ?? Date.now())) / duration : null;
    return { usage: usage.remaining / 100, time: left === null ? null : Math.max(0, Math.min(1, left)) };
}
function drawBar(ctx, x, y, width, height, fraction, color) {
    ctx.fillStyle = '#323232';
    ctx.fillRect(x, y, width, height);
    const filled = Math.round(height * Math.max(0, Math.min(1, fraction)));
    if (filled > 0) {
        ctx.fillStyle = color;
        ctx.fillRect(x, y + height - filled, width, filled);
    }
}
function resetColor(expiry, now) {
    if (!Number.isFinite(expiry)) return COLORS.white;
    const days = (expiry - (now || Date.now())) / 86400000;
    return days <= 3 ? COLORS.red : days <= 7 ? COLORS.yellow : COLORS.white;
}
// One pip per banked reset, colored by its own expiry; more than three collapse to the earliest pip and a count.
// The row shares the stale marker's line, so a stale marker follows the pips.
function drawPips(ctx, count, expiries, stale) {
    const shown = count > 3 ? 1 : count;
    const label = count > 3 ? '×' + count : '';
    ctx.font = '12px "Segoe UI", sans-serif';
    const labelWidth = label ? ctx.measureText(label).width + 3 : 0;
    ctx.font = '9px "Segoe UI", sans-serif';
    const staleWidth = stale ? ctx.measureText('stale').width + 5 : 0;
    let x = 72 - (shown * 12 - 5 + labelWidth + staleWidth) / 2 + 3.5;
    for (let i = 0; i < shown; i++, x += 12) {
        ctx.fillStyle = stale ? COLORS.gray : resetColor(expiries[i]);
        ctx.beginPath(); ctx.arc(x, 104, 3.5, 0, Math.PI * 2); ctx.fill();
    }
    ctx.textAlign = 'left';
    x -= 8.5;
    if (label) { ctx.font = '12px "Segoe UI", sans-serif'; ctx.fillText(label, x + 3, 104); x += labelWidth; }
    if (stale) { ctx.fillStyle = COLORS.gray; ctx.font = '9px "Segoe UI", sans-serif'; ctx.fillText('stale', x + 5, 104); }
    ctx.textAlign = 'center';
}
function drawFit(ctx, text, x, y, size, width) {
    do { ctx.font = size + 'px "Segoe UI", sans-serif'; size--; }
    while (size >= 10 && ctx.measureText(text).width > width);
    ctx.fillText(text, x, y);
}

function AiUsageWidget(context) {
    this.context = context;
    this.settings = {};
    this.active = true;
    this.destroyed = false;
    this.source = null;
    this.icon = null;
    this.iconProvider = null;
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.canvas.height = 144;
    this.ctx = this.canvas.getContext('2d');
}
AiUsageWidget.prototype.updateSettings = function (settings) {
    this.settings = Object.assign({}, this.settings, settings || {});
    delete this.settings.helperUrl; // Ignore URLs saved by older plugin versions.
    const aliyun = this.settings.provider === 'aliyun';
    if (aliyun) this.settings.limit = 'monthly';
    const url = USAGE_URL + (aliyun ? '/aliyun' : '');
    const config = aliyun ? {
        aliyunInstanceId: String(this.settings.aliyunInstanceId || '').trim(),
        aliyunAccessKeyId: String(this.settings.aliyunAccessKeyId || '').trim(),
        aliyunAccessKeySecret: String(this.settings.aliyunAccessKeySecret || '').trim()
    } : null;
    const sourceKey = url + (config ? JSON.stringify(config) : '');
    if (!this.source || sourceKey !== this.source.key) {
        this.detach();
        this.url = url;
        this.source = sourceFor(url, config);
        this.source.listeners.add(this);
        this.source.refresh(false);
    }
    this.render();
};
AiUsageWidget.prototype.ensureConnected = function () {
    if (this.destroyed) return;
    if (!this.source) this.updateSettings({});
    this.render();
};
AiUsageWidget.prototype.setActive = function (active) {
    this.active = String(active) === 'true';
    if (this.active) this.ensureConnected();
};
AiUsageWidget.prototype.handlePress = function () {
    if (this.destroyed) return;
    if (this.source) this.source.refresh(true);
    const provider = this.settings.provider || 'codex';
    const data = this.source && this.source.data && this.source.data.providers ? this.source.data.providers[provider] : null;
    const target = (this.settings.url || '').trim() || (data && typeof data.url === 'string' ? data.url : '') || PROVIDER_URLS[provider];
    if (target) {
        $UD.openUrl(target, false, null, this.context);
        if (typeof window.ULANZI_FOCUS_BROWSER === 'function') {
            Promise.resolve().then(() => {
                if (!this.destroyed) return window.ULANZI_FOCUS_BROWSER(target);
            }).catch(() => {});
        }
    }
};
AiUsageWidget.prototype.detach = function () {
    if (!this.source) return;
    this.source.listeners.delete(this);
    if (!this.source.listeners.size) {
        clearInterval(this.source.timer);
        sources.delete(this.source.key);
    }
    this.source = null;
};
AiUsageWidget.prototype.destroy = function () { this.destroyed = true; this.detach(); };
AiUsageWidget.prototype.getSnapshot = function () {
    const source = this.source;
    const selected = source && source.data ? selectUsage(source.data, this.settings) : { error: source?.error || 'Loading...' };
    const usage = selected.error ? { error: selected.error }
        : typeof selected.amount === 'number' ? { remaining_amount: selected.amount, currency: selected.currency,
            ...(Number.isFinite(selected.reset) ? { resets_at: new Date(selected.reset).toISOString() } : {}) }
        : { remaining_percent: selected.remaining, resets_at: Number.isFinite(selected.reset) ? new Date(selected.reset).toISOString() : null, reset_credits: selected.resets,
            reset_expiries: selected.resetExpiries.map(expiry => new Date(expiry).toISOString()) };
    return {
        context: this.context,
        active: this.active,
        settings: {
            provider: this.settings.provider || 'codex',
            limit: this.settings.limit || 'five_hour',
            account: this.settings.account || '',
            label: this.settings.label || '',
            gauge: this.settings.gauge || 'none'
        },
        usage,
        fetchedAt: source?.data?.fetchedAt ?? null,
        stale: Boolean(source && (source.error || (source.data && Date.now() - source.data.fetchedAt > 35 * 60000))),
        error: source?.error || null
    };
};
AiUsageWidget.prototype.render = function () {
    if (this.destroyed || !this.active) return;
    const source = this.source;
    const usage = source && source.data ? selectUsage(source.data, this.settings) : { error: source?.error || 'Loading...' };
    const stale = source && (source.error || (source.data && Date.now() - source.data.fetchedAt > 35 * 60000));
    const ctx = this.ctx;
    ctx.fillStyle = '#000000'; ctx.fillRect(0, 0, 144, 144);
    ctx.textBaseline = 'middle';
    const provider = this.settings.provider || 'codex';
    if (this.iconProvider !== provider) {
        this.iconProvider = provider;
        const icon = new Image();
        this.icon = icon;
        icon.onload = () => { if (this.icon === icon) this.render(); };
        icon.src = '../resources/ai-usage/' + ({ claude: 'claude', gemini: 'gemini', moonshot: 'moonshot', 'moonshot-cn': 'moonshot', 'kimi-code': 'moonshot', 'opencode-go': 'opencode-go', xai: 'xai', radius: 'radius', aliyun: 'aliyun' }[provider] || 'codex') + '.svg';
    }
    if (this.icon && this.icon.complete && this.icon.naturalWidth) ctx.drawImage(this.icon, 100, 15, 29, 29);
    ctx.textAlign = 'left'; ctx.fillStyle = '#ffffff';
    const label = { five_hour: '5H', seven_day: '7D', seven_day_fable: 'FABLE', seven_day_sonnet: 'SONNET', balance: 'BAL', rolling: 'GO 5H', weekly: provider === 'xai' ? '7D' : 'GO 7D', monthly: provider === 'aliyun' || provider === 'radius' ? 'MONTH' : provider === 'xai' || provider === 'kimi-code' ? '30D' : 'GO 30D' }[this.settings.limit || 'five_hour'] || this.settings.limit;
    drawFit(ctx, this.settings.label || label, 15, 29, 20, 80);
    const display = presentation(usage, stale);
    ctx.textAlign = 'center'; ctx.fillStyle = display.color;
    drawFit(ctx, display.center, 72, 72, 41, 114);
    const dials = (this.settings.gauge || 'none') === 'bars' ? gauges(usage, this.settings.limit || 'five_hour') : null;
    ctx.fillStyle = '#b4b4b4';
    drawFit(ctx, display.footer, 72, 124, 20, 114);
    if (dials) {
        const timeColor = stale ? COLORS.gray : COLORS.blue;
        // Start below the label/icon row so the bars never crowd it.
        drawBar(ctx, 4, 52, 8, 84, dials.usage, display.color);
        if (dials.time !== null) drawBar(ctx, 132, 52, 8, 84, dials.time, timeColor);
    }
    const pips = usage.resets > 0 && (this.settings.limit || 'five_hour') === 'seven_day';
    if (pips) drawPips(ctx, usage.resets, usage.resetExpiries, stale);
    // Keep a stale indication without replacing the reset/decimal footer.
    else if (stale) { ctx.fillStyle = COLORS.gray; ctx.font = '9px "Segoe UI", sans-serif'; ctx.fillText('stale', 72, 103); }
    $UD.setBaseDataIcon(this.context, this.canvas.toDataURL('image/png'), '');
};
window.AiUsageWidget = AiUsageWidget;
// Pure selection logic is shared with the fixture tests.
AiUsageWidget.selectUsage = selectUsage;
AiUsageWidget.presentation = presentation;
AiUsageWidget.balanceParts = balanceParts;
AiUsageWidget.gauges = gauges;
AiUsageWidget.resetColor = resetColor;
}());
