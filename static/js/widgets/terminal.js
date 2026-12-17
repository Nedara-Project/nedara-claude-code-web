'use strict';

import { store } from '../core.js';

const THEMES = {
    light: {
        background: '#fbfbfd', foreground: '#1d1d1f', cursor: '#d97757', cursorAccent: '#fbfbfd',
        selectionBackground: '#f3d6cb', black: '#1d1d1f', red: '#c9302c', green: '#2f8a3f', yellow: '#a66a00',
        blue: '#0a64c2', magenta: '#9a3fb5', cyan: '#0b7f8a', white: '#8e8e93', brightBlack: '#6e6e73',
        brightRed: '#e5484d', brightGreen: '#30a14e', brightYellow: '#c98a00', brightBlue: '#0a84ff',
        brightMagenta: '#b55fd0', brightCyan: '#13a3b0', brightWhite: '#3a3a3c',
    },
    dark: {
        background: '#111113', foreground: '#e8e8ea', cursor: '#e08a6d', cursorAccent: '#111113',
        selectionBackground: '#5a3a2f', black: '#2c2c2e', red: '#ff6b6b', green: '#5fd07a', yellow: '#f2c55c',
        blue: '#6cb6ff', magenta: '#d38cf0', cyan: '#5fd3dc', white: '#d1d1d6', brightBlack: '#7c7c80',
        brightRed: '#ff8a8a', brightGreen: '#7ee398', brightYellow: '#ffd97a', brightBlue: '#8ccaff',
        brightMagenta: '#e3a8f7', brightCyan: '#86e4ea', brightWhite: '#ffffff',
    },
};

let modules = null;

async function loadXterm() {
    if (!modules) {
        modules = Promise.all([import('../lib/xterm/xterm.mjs'), import('../lib/xterm/addon-fit.mjs')]);
    }
    const [{ Terminal }, { FitAddon }] = await modules;
    return { Terminal, FitAddon };
}

/**
 * xterm.js styles its DOM with <style> elements and `style` attributes, both
 * refused by the app's Content-Security-Policy (no 'unsafe-inline'). Styles set
 * through the CSSOM are allowed, so:
 * - the text xterm writes into its <style> elements is kept off the DOM and
 *   applied through a constructed stylesheet instead;
 * - setAttribute('style', …) becomes style.cssText.
 * Markup injected into the page still cannot carry styles.
 */
const mounted = new Set();
let shimInstalled = false;

function installCspShim() {
    if (shimInstalled) return;
    shimInstalled = true;
    const nativeText = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
    Object.defineProperty(HTMLStyleElement.prototype, 'textContent', {
        configurable: true,
        get() {
            return this.nccwCss ?? nativeText.get.call(this);
        },
        set(value) {
            if (!this.closest('.xterm')) {
                nativeText.set.call(this, value);
                return;
            }
            this.nccwCss = String(value ?? '');
            mounted.forEach((view) => view.sync());
        },
    });
    const nativeSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
        if (name === 'style' && this instanceof HTMLElement) {
            this.style.cssText = value;
            return;
        }
        nativeSetAttribute.call(this, name, value);
    };
}

function mirrorStyles(host) {
    installCspShim();
    const sheet = new CSSStyleSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    const view = {
        sync() {
            sheet.replaceSync([...host.querySelectorAll('style')].map((el) => el.nccwCss || '').join('\n'));
        },
        dispose() {
            mounted.delete(view);
            document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
        },
    };
    mounted.add(view);
    return view;
}

function currentTheme() {
    return document.documentElement.classList.contains('dark') ? THEMES.dark : THEMES.light;
}

/**
 * Shows the shell of a session in `host`. The shell runs on the server and
 * survives this view: dispose() only detaches. `onStatus(state, info)` reports
 * 'connecting', 'running', 'exited' or 'error'.
 */
export async function mountTerminal(host, sessionId, { onStatus = () => {} } = {}) {
    const { Terminal, FitAddon } = await loadXterm();
    const socket = store.socket;
    const styles = mirrorStyles(host);
    const term = new Terminal({
        fontFamily: '"SF Mono", ui-monospace, "JetBrains Mono", "Cascadia Code", Menlo, Consolas, "DejaVu Sans Mono", monospace',
        fontSize: 12.5,
        lineHeight: 1.15,
        cursorBlink: true,
        scrollback: 5000,
        theme: currentTheme(),
        allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    styles.sync();
    try {
        fit.fit();
    } catch (e) { /* hidden host */ }

    let disposed = false;
    let ready = false;
    let alive = false;
    let early = [];

    const onOutput = (data) => {
        if (data.session_id !== sessionId) return;
        if (!ready) early.push(data);
        else term.write(data.data);
    };
    const onExit = (data) => {
        if (data.session_id !== sessionId) return;
        alive = false;
        term.write(`\r\n\x1b[2m[Shell exited${data.code != null ? ` with code ${data.code}` : ''}]\x1b[0m\r\n`);
        onStatus('exited', data);
    };

    const attach = () => {
        if (disposed) return;
        ready = false;
        early = [];
        onStatus('connecting');
        socket.emit('term_attach', { session_id: sessionId, cols: term.cols, rows: term.rows }, (res) => {
            if (disposed) return;
            if (!res || res.error) {
                onStatus('error', { error: res?.error || 'No answer from the server.' });
                return;
            }
            term.reset();
            term.write(res.replay || '');
            // Live output that arrived before this answer and is not in the replay.
            for (const chunk of early) if (chunk.pos > res.pos) term.write(chunk.data);
            early = [];
            ready = true;
            alive = true;
            onStatus('running', res);
        });
    };

    socket.on('term_output', onOutput);
    socket.on('term_exit', onExit);
    socket.on('connect', attach);
    const input = term.onData((data) => {
        if (alive) socket.emit('term_input', { session_id: sessionId, data });
    });
    const resize = term.onResize(({ cols, rows }) => {
        if (alive) socket.emit('term_resize', { session_id: sessionId, cols, rows });
    });
    const resizeObserver = new ResizeObserver(() => {
        if (host.clientWidth && host.clientHeight) {
            try {
                fit.fit();
            } catch (e) { /* not laid out yet */ }
        }
    });
    resizeObserver.observe(host);
    const themeObserver = new MutationObserver(() => { term.options.theme = currentTheme(); });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    attach();

    return {
        get alive() {
            return alive;
        },
        restart() {
            if (!alive) attach();
        },
        kill() {
            if (alive) socket.emit('term_kill', { session_id: sessionId });
        },
        focus() {
            term.focus();
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            socket.off('term_output', onOutput);
            socket.off('term_exit', onExit);
            socket.off('connect', attach);
            socket.emit('term_detach', { session_id: sessionId });
            input.dispose();
            resize.dispose();
            resizeObserver.disconnect();
            themeObserver.disconnect();
            term.dispose();
            styles.dispose();
        },
    };
}
