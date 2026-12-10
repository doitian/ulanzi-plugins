// Amphetamine route: queries and toggles the macOS session through AppleScript; server.cjs owns HTTP.
const { execFile } = require('node:child_process');
const fs = require('node:fs');

const APP_PATH = '/Applications/Amphetamine.app';
const STATUS_SCRIPT = 'tell application "Amphetamine" to return ((session is active) as text) & "|" & ((session time remaining) as text) & "|" & ((session is Trigger) as text)';
const COMMAND_TIMEOUT = 5000;
const APPLESCRIPT_TIMEOUT = 15000;
const CACHE_MS = 1000;
const ERROR_CODES = new Set(['unsupported', 'not_installed', 'timeout', 'command_failed', 'permission_denied', 'invalid_response']);

function safeError(error) {
    if (ERROR_CODES.has(error && error.message)) return error.message;
    const detail = String((error && (error.stderr || error.message)) || '');
    return /-1743|not authorized/i.test(detail) ? 'permission_denied' : 'command_failed';
}

function parseStatus(stdout) {
    const parts = String(stdout).trim().split('|');
    if (parts.length !== 3) throw new Error('invalid_response');
    const [active, remaining, trigger] = parts.map(part => part.trim());
    if (active !== 'true' && active !== 'false') throw new Error('invalid_response');
    if (!/^-?\d+$/.test(remaining)) throw new Error('invalid_response');
    if (trigger !== 'true' && trigger !== 'false') throw new Error('invalid_response');
    return { active: active === 'true', remaining: Number(remaining), trigger: trigger === 'true' };
}

function execText(exec, file, args) {
    return new Promise((resolve, reject) => {
        exec(file, args, { timeout: APPLESCRIPT_TIMEOUT, encoding: 'utf8', maxBuffer: 1 << 16 }, (error, stdout, stderr) => {
            if (error) {
                if (error.killed) return reject(new Error('timeout'));
                const detail = String(stderr || error.stderr || '');
                return reject(Object.assign(new Error('command_failed'), {
                    stderr: detail, message: 'command_failed ' + String(error.message || '') + ' ' + detail
                }));
            }
            resolve(stdout);
        });
    });
}

function createAmphetamineRoutes({ exec = execFile, platform = process.platform, exists = fs.existsSync, now = Date.now, cacheMs = CACHE_MS } = {}) {
    let cache = null;
    let queue = Promise.resolve();

    // Every reading has the same shape so widgets can render without guessing which fields exist.
    function reading(error, installed = true) {
        return { installed, active: false, remaining: -3, trigger: false, error };
    }

    async function query() {
        if (platform !== 'darwin') return reading('unsupported', false);
        if (!exists(APP_PATH)) return reading('not_installed', false);
        try {
            // Never launch Amphetamine just to read its state.
            if (!await isRunning()) return reading(null);
            const parsed = parseStatus(await execText(exec, 'osascript', ['-e', STATUS_SCRIPT]));
            return Object.assign({ installed: true, error: null }, parsed);
        } catch (error) {
            return reading(safeError(error));
        }
    }

    // pgrep exits with status 1 when nothing matches, which execFile reports as an error.
    let runningCheck = null;
    function isRunning() {
        if (!runningCheck) {
            runningCheck = new Promise((resolve, reject) => {
                exec('pgrep', ['-x', 'Amphetamine'], { timeout: COMMAND_TIMEOUT, encoding: 'utf8' }, (error) => {
                    if (!error) return resolve(true);
                    if (error.code === 1) return resolve(false);
                    if (error.killed) return reject(new Error('timeout'));
                    reject(new Error('command_failed'));
                });
            }).finally(() => { runningCheck = null; });
        }
        return runningCheck;
    }

    async function status() {
        if (cache && now() - cache.readAt < cacheMs) return cache.body;
        const body = await query();
        cache = { body, readAt: now() };
        return body;
    }

    function enqueue(task) {
        const result = queue.then(task, task);
        queue = result.then(() => undefined, () => undefined);
        return result;
    }

    async function toggle() {
        return enqueue(async () => {
            cache = null;
            const before = await query();
            if (before.error) return { ok: false, error: before.error, status: before };
            const command = before.active ? 'end session' : 'start new session';
            try {
                await execText(exec, 'osascript', ['-e', 'tell application "Amphetamine" to ' + command]);
            } catch (error) {
                const failed = safeError(error);
                cache = null;
                return { ok: false, error: failed, status: await status() };
            }
            cache = null;
            const after = await query();
            cache = { body: after, readAt: now() };
            return { ok: !after.error, error: after.error, status: after };
        });
    }

    return { status, toggle };
}

module.exports = { createAmphetamineRoutes, parseStatus, APP_PATH };