/* global $UD */
(function () {
'use strict';
const sources = new Map();
// Supplied by the plugin runtime; the fallback is only for standalone HTML previews.
const BRIDGE = (window.ULANZI_BRIDGE_URL || 'http://127.0.0.1:18765') + '/amphetamine';
const STATUS_URL = BRIDGE + '/status';
const TOGGLE_URL = BRIDGE + '/toggle';
const POLL_INTERVAL = 3000;
const FLASH_MS = 3000;
const RED = '#e63c32';
const GRAY = '#9aa0a6';
const PURPLE = '#9974f8';
const ICON_SIZE = 112;
const ICON_X = (144 - ICON_SIZE) / 2;
const ICON_DIR = '../resources/amphetamine/';
const FONT_STACK = '"SF Pro Text", "Segoe UI", "Microsoft YaHei", sans-serif';
const ERRORS = {
    unsupported: 'MAC ONLY',
    not_installed: 'NO APP',
    permission_denied: 'PERMIT',
    timeout: 'TIMEOUT',
    command_failed: 'ERROR',
    invalid_response: 'ERROR',
    offline: 'HELPER'
};

function sourceFor(url) {
    if (sources.has(url)) return sources.get(url);
    const source = { listeners: new Set(), data: null, error: '', pending: null };
    source.refresh = function () {
        if (source.pending) return source.pending;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 25000);
        source.pending = Promise.resolve().then(async () => {
            try {
                const response = await fetch(url, {
                    headers: { 'X-Ulanzi-Bridge': '1' }, signal: controller.signal, cache: 'no-store'
                });
                if (!response.ok) throw new Error('Helper error');
                const data = await response.json();
                if (!data || typeof data !== 'object') throw new Error('Invalid response');
                source.data = data;
                source.error = '';
            } catch (_) {
                source.error = 'offline';
            } finally {
                clearTimeout(timeout);
                source.pending = null;
                for (const widget of source.listeners) widget.render();
            }
        });
        return source.pending;
    };
    source.timer = setInterval(() => source.refresh(), POLL_INTERVAL);
    sources.set(url, source);
    return source;
}

function formatRemaining(seconds) {
    if (seconds === -1) return 'TRIGGER';
    if (seconds === -2) return 'TIMED';
    if (!(seconds > 0)) return '∞';
    if (seconds < 60) return Math.round(seconds) + 's';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + 'm';
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? hours + 'h' + rest + 'm' : hours + 'h';
}

function statusLabel(data) {
    if (!data.active) return 'OFF';
    if (data.trigger) return 'TRIGGER';
    return formatRemaining(data.remaining);
}

function AmphetamineWidget(context) {
    this.context = context;
    this.settings = {};
    this.active = true;
    this.destroyed = false;
    this.source = null;
    this.busy = false;
    this.flash = '';
    this.flashTimer = null;
    this.icon = null;
    this.iconFile = '';
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.canvas.height = 144;
    this.ctx = this.canvas.getContext('2d');
    this.render();
}
AmphetamineWidget.prototype.updateSettings = function (settings) {
    this.settings = Object.assign({}, this.settings, settings || {});
    if (!this.source) {
        this.source = sourceFor(STATUS_URL);
        this.source.listeners.add(this);
        this.source.refresh();
    }
    this.render();
};
AmphetamineWidget.prototype.ensureConnected = function () {
    if (this.destroyed) return;
    if (!this.source) this.updateSettings({});
    else this.source.refresh();
    this.render();
};
AmphetamineWidget.prototype.setActive = function (active) {
    this.active = String(active) === 'true';
    if (this.active) this.ensureConnected();
};
AmphetamineWidget.prototype.presentation = function () {
    if (this.flash) return { active: false, label: ERRORS[this.flash] || ERRORS.command_failed, error: this.flash };
    const source = this.source;
    const data = source && source.data;
    if (!data) {
        if (source && source.error) return { active: false, label: ERRORS.offline, error: 'offline' };
        return { active: false, label: '...', error: '' };
    }
    const error = data.error || (source && source.error) || '';
    if (error && !data.active) return { active: false, label: ERRORS[error] || ERRORS.command_failed, error };
    const custom = (this.settings.label || '').trim();
    return { active: Boolean(data.active), label: custom ? custom + ' ' + statusLabel(data) : statusLabel(data), error: '' };
};
AmphetamineWidget.prototype.handlePress = function () {
    if (this.destroyed || this.busy) return;
    this.busy = true;
    return Promise.resolve().then(async () => {
        let failure = '';
        try {
            const response = await fetch(TOGGLE_URL, {
                method: 'POST', headers: { 'X-Ulanzi-Bridge': '1' }, cache: 'no-store'
            });
            const data = await response.json();
            if (!response.ok || !data.ok) failure = (data && data.error) || 'command_failed';
        } catch (_) {
            failure = 'offline';
        }
        if (this.destroyed) return;
        this.busy = false;
        if (failure) {
            this.flash = failure;
            clearTimeout(this.flashTimer);
            this.flashTimer = setTimeout(() => { this.flash = ''; this.render(); }, FLASH_MS);
        }
        if (this.source) {
            // A poll started before the toggle would report the old state; let it finish, then read again.
            if (this.source.pending) await this.source.pending;
            await this.source.refresh();
        }
        this.render();
    });
};

AmphetamineWidget.prototype.destroy = function () {
    this.destroyed = true;
    clearTimeout(this.flashTimer);
    if (!this.source) return;
    this.source.listeners.delete(this);
    if (!this.source.listeners.size) {
        clearInterval(this.source.timer);
        sources.delete(STATUS_URL);
    }
    this.source = null;
};
AmphetamineWidget.prototype.render = function () {
    if (this.destroyed || !this.active) return;
    const state = this.presentation();
    const ctx = this.ctx;
    ctx.clearRect(0, 0, 144, 144);
    const file = state.active ? 'active.png' : 'inactive.png';
    if (this.iconFile !== file) {
        this.iconFile = file;
        const icon = new Image();
        this.icon = icon;
        icon.onload = () => { if (this.icon === icon) this.render(); };
        icon.src = ICON_DIR + file;
    }
    if (this.icon.complete && this.icon.naturalWidth) ctx.drawImage(this.icon, ICON_X, 0, ICON_SIZE, ICON_SIZE);
    const color = state.error ? RED : state.active ? PURPLE : GRAY;
    drawLabel(ctx, state.label, color);
    $UD.setBaseDataIcon(this.context, this.canvas.toDataURL('image/png'), '');
};

function drawLabel(ctx, text, color) {
    let size = 21;
    ctx.font = '600 ' + size + 'px ' + FONT_STACK;
    while (size > 12 && ctx.measureText(text).width > 132) {
        size--;
        ctx.font = '600 ' + size + 'px ' + FONT_STACK;
    }
    let shown = text;
    if (ctx.measureText(shown).width > 132) {
        while (shown.length > 1 && ctx.measureText(shown + '…').width > 132) shown = shown.slice(0, -1);
        shown += '…';
    }
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(shown, 72, 128);
}

window.AmphetamineWidget = AmphetamineWidget;
// Pure state formatting is shared with the fixture tests.
AmphetamineWidget.formatRemaining = formatRemaining;
AmphetamineWidget.ERRORS = ERRORS;
}());