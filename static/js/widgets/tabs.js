'use strict';

import { Nedara, basename, bus, icon, isBusy, remember, render, store, tildePath } from '../core.js';

const NEW = 'new';
const MAX_TABS = 24;

function hashFor(id) {
    return id === NEW ? '#/new' : `#/s/${id}`;
}

function loadTabs() {
    try {
        const saved = JSON.parse(remember('tabs') || '{}');
        const tabs = Array.isArray(saved.tabs) ? saved.tabs.filter((id) => id === NEW || /^[0-9a-f-]{36}$/.test(id)) : [];
        return { tabs: [...new Set(tabs)].slice(0, MAX_TABS), active: saved.active || null };
    } catch (e) {
        return { tabs: [], active: null };
    }
}

/**
 * Open discussions as tabs above the conversation. The URL hash stays the
 * source of truth for the active one; the list and the last active tab are
 * kept in localStorage so a reload brings them back.
 */
export function createTabs() {
    return Nedara.createWidget({
        selector: '#tabbar',
        events: {
            'click [data-tab-id]': '_onTabClick',
            'auxclick [data-tab-id]': '_onTabAuxClick',
        },

        start: function () {
            const saved = loadTabs();
            // Sessions that no longer exist (or are hidden) do not come back.
            this.tabs = saved.tabs.filter((id) => id === NEW || store.sessions.has(id));
            this.active = null;
            const hash = window.location.hash.replace(/^#\/?/, '');
            if (!hash && saved.active && this.tabs.includes(saved.active) && saved.active !== NEW) {
                history.replaceState(null, '', hashFor(saved.active));
            }
            bus.on('route', (route) => this._onRoute(route));
            bus.on('sessions:changed', () => this.render());
            document.addEventListener('keydown', (ev) => {
                const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
                    || document.activeElement?.closest?.('.xterm');
                if (typing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
                if (ev.key === '[' || ev.key === ']') {
                    ev.preventDefault();
                    this._cycle(ev.key === ']' ? 1 : -1);
                }
            });
        },

        _save: function () {
            remember('tabs', JSON.stringify({ tabs: this.tabs, active: this.active }));
        },

        _onRoute: function (route) {
            const id = route.name === 'session' ? route.id : NEW;
            if (!this.tabs.includes(id)) {
                const at = this.tabs.indexOf(this.active);
                if (route.fresh && this.active === NEW && at >= 0) {
                    // The new-session tab becomes the session it just started.
                    this.tabs.splice(at, 1, id);
                } else {
                    this.tabs.splice(at >= 0 ? at + 1 : this.tabs.length, 0, id);
                }
                // Too many tabs: drop the oldest ones that are not active.
                while (this.tabs.length > MAX_TABS) {
                    const victim = this.tabs.find((t) => t !== id);
                    this.tabs.splice(this.tabs.indexOf(victim), 1);
                }
            }
            this.active = id;
            this._save();
            this.render();
            this.$selector.find('[aria-selected="true"]').get(0)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        },

        _tabData: function (id) {
            if (id === NEW) {
                return { title: 'New session', tooltip: 'Start a new session', status: icon('new', 'size-3.5 shrink-0 text-ink-3') };
            }
            const s = store.sessions.get(id);
            let status = '';
            if (s?.pending) {
                status = '<span class="tab-badge" title="Waiting for your answer">!</span>';
            } else if (isBusy(s)) {
                status = '<span class="dot dot-busy" title="Working"></span>';
            } else if (s?.run_state === 'idle') {
                status = '<span class="dot dot-idle" title="Connected here"></span>';
            }
            if (s?.terminal) status += `<span class="text-ink-3 shrink-0" title="Terminal running">${icon('terminal', 'size-3')}</span>`;
            return {
                title: s?.title || 'Session',
                tooltip: s ? `${s.title}\n${tildePath(s.cwd)}` : id,
                folder: s ? basename(s.cwd) : '',
                status,
            };
        },

        render: function () {
            const tabs = this.tabs.map((id) => {
                const data = this._tabData(id);
                return render('tab_item', {
                    id,
                    title: data.title,
                    tooltip: data.tooltip,
                    status: data.status,
                    selected: String(id === this.active),
                    iconClose: icon('close', 'size-3'),
                });
            }).join('');
            this.$selector.html(render('tab_bar', {
                tabs,
                iconNew: icon('plus', 'size-4'),
                newHidden: store.config.read_only ? 'hidden' : '',
            }));
        },

        _onTabClick: function (ev) {
            const id = ev.currentTarget.dataset.tabId;
            if (ev.target.closest('[data-tab-close]')) {
                ev.preventDefault();
                this.close(id);
                return;
            }
            if (id !== this.active) window.location.hash = hashFor(id);
        },

        _onTabAuxClick: function (ev) {
            if (ev.button === 1) {
                ev.preventDefault();
                this.close(ev.currentTarget.dataset.tabId);
            }
        },

        _onNewTab: function () {
            window.location.hash = '#/new';
        },

        _cycle: function (step) {
            if (this.tabs.length < 2) return;
            const at = this.tabs.indexOf(this.active);
            window.location.hash = hashFor(this.tabs[(at + step + this.tabs.length) % this.tabs.length]);
        },

        close: function (id) {
            const at = this.tabs.indexOf(id);
            if (at < 0) return;
            this.tabs.splice(at, 1);
            bus.emit('tab:closed', id);
            if (id !== this.active) {
                this._save();
                this.render();
                return;
            }
            const next = this.tabs[at] || this.tabs[at - 1];
            if (!next) this.tabs = [NEW];
            this._save();
            if (window.location.hash === hashFor(next || NEW)) this._onRoute({ name: 'new' });
            else window.location.hash = hashFor(next || NEW);
        },
    });
}
