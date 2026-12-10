const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createCanvas, Image, GlobalFonts } = require('@napi-rs/canvas');
const WebSocket = require('ws');
const { createBrowserFocus } = require('./browser-focus.cjs');

// Segoe UI lacks CJK glyphs; make Microsoft YaHei explicit for the widget font stack.
try { GlobalFonts.registerFromPath(path.join(process.env.SystemRoot || 'C:\\Windows', 'Fonts', 'msyh.ttc'), 'Microsoft YaHei'); } catch (_) {}

// Keep the widget rendering modules usable in both Node and the HTML preview.
function loadWidgets(api, bridgeUrl) {
    class LocalImage extends Image {
        set src(value) { super.src = fs.readFileSync(path.resolve(__dirname, value)); }
    }
    const timers = new Set();
    const browserFocus = createBrowserFocus();
    const environment = {
        ULANZI_FOCUS_BROWSER: browserFocus.focus,
        ULANZI_BRIDGE_URL: bridgeUrl, $UD: api, WebSocket, Image: LocalImage, fetch, URL, AbortController, console,
        setTimeout(fn, ms) { const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms); timers.add(timer); return timer; },
        clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
        setInterval(fn, ms) { const timer = setInterval(fn, ms); timers.add(timer); return timer; },
        clearInterval(timer) { clearInterval(timer); timers.delete(timer); },
        document: { createElement(type) {
            if (type !== 'canvas') throw new Error('Unsupported widget element: ' + type);
            return createCanvas(144, 144);
        } }
    };
    environment.window = environment;
    const context = vm.createContext(environment);
    for (const file of ['widgets/clash-traffic.js', 'widgets/ai-usage.js', 'widgets/agent-status.js', 'widgets/sound-switch.js', 'widgets/amphetamine.js', 'app.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), context, { filename: file });
    }
    return {
        getInstances: () => vm.runInContext('getAiUsageInstances()', context),
        dispose() {
            browserFocus.dispose();
            vm.runInContext('forEachInstance(instance => instance.destroy())', context);
            for (const timer of timers) clearTimeout(timer);
            timers.clear();
        }
    };
}
module.exports = { loadWidgets };
