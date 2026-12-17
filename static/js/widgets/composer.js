'use strict';

import {
    Nedara, api, basename, bus, formatBytes, icon, isBusy, remember, render, store, tildePath, toast, upload,
} from '../core.js';
import { openFolderPicker } from './dialogs.js';

const MODE_LABELS = {
    default: 'Ask before acting',
    acceptEdits: 'Accept edits',
    plan: 'Plan mode',
    auto: 'Auto',
    dontAsk: "Don't ask",
    bypassPermissions: 'Bypass permissions',
};
const MODE_DESCRIPTIONS = {
    default: 'Asks before editing files or running commands',
    acceptEdits: 'Edits files freely, asks for the rest',
    plan: 'Explores and proposes a plan, changes nothing',
    auto: 'A classifier approves or denies each action',
    dontAsk: 'Denies anything not pre-approved',
    bypassPermissions: 'Runs everything without asking',
};
const EFFORT_DESCRIPTIONS = {
    low: 'Fastest answers, minimal thinking',
    medium: 'Balanced',
    high: 'Thinks things through',
    xhigh: 'Deeper reasoning for hard tasks',
    max: 'Most thorough, slowest',
};
const PICKER_TITLES = { model: 'Model', effort: 'Effort', mode: 'Permissions' };
const THUMB_MAX_BYTES = 5 * 1024 * 1024;
let attachmentKeys = 0;

function modelLabel(id) {
    const match = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id);
    if (!match) return id;
    return `${match[1][0].toUpperCase()}${match[1].slice(1)} ${match[2]}.${match[3]}`;
}


export function createComposer() {
    return Nedara.createWidget({
        selector: '#composer',
        events: {
            'submit #composer-form': '_onSubmit',
            'keydown #composer-input': '_onKeydown',
            'input #composer-input': '_onInput',
            'click [data-picker]': '_onPickerToggle',
            'click .picker-option': '_onPickerChoose',
            'keydown .picker-menu': '_onPickerKeydown',
            'change #composer-file': '_onFileInput',
            'paste #composer-input': '_onPaste',
        },

        start: function () {
            this.mode = 'new';
            this.session = null;
            this.cwd = remember('cwd') || store.config.roots[0];
            this.sending = false;
            this.attachments = [];
            this.drafts = new Map();
            this.contextKey = null;
            this._buildChoices();
            this._render();
            bus.on('composer:context', (ctx) => this._setContext(ctx));
            bus.on('composer:send', (text) => this.sendText(text));
            bus.on('composer:attach', (files) => this.addFiles(files));
            bus.on('composer:insert', (text) => this._insert(text));
            bus.on('tab:closed', (id) => this._dropDraft(id));
            document.addEventListener('click', (ev) => {
                if (!ev.target.closest?.('[data-picker], .picker-menu')) this._closePicker();
            });
        },

        _buildChoices: function () {
            const cfg = store.config;
            const effortLabel = (e) => `${e[0].toUpperCase()}${e.slice(1)}`;
            this.choices = {
                model: [{ value: '', label: 'Default model', short: 'Default model' },
                    ...cfg.models.map((m) => ({ value: m, label: modelLabel(m), short: modelLabel(m) }))],
                effort: [{ value: '', label: 'Default effort', short: 'Default effort' },
                    ...cfg.efforts.map((e) => ({
                        value: e, label: effortLabel(e), short: `${effortLabel(e)} effort`, description: EFFORT_DESCRIPTIONS[e],
                    }))],
                mode: cfg.permission_modes.map((m) => ({
                    value: m, label: MODE_LABELS[m] || m, short: MODE_LABELS[m] || m, description: MODE_DESCRIPTIONS[m],
                })),
            };
            const savedMode = remember('mode');
            this.prefs = {
                model: this._valid('model', remember('model')),
                effort: this._valid('effort', remember('effort')),
                mode: cfg.permission_modes.includes(savedMode) ? savedMode : cfg.default_permission_mode,
            };
        },

        _valid: function (name, value) {
            return this.choices[name].some((c) => c.value === value) ? value : '';
        },

        _syncPickers: function () {
            this.$selector.find('[data-picker]').each((i, el) => {
                const choice = this.choices[el.dataset.picker].find((c) => c.value === this.prefs[el.dataset.picker]);
                el.querySelector('span').textContent = choice ? choice.short : '';
            });
        },

        _onPickerToggle: function (ev) {
            const button = ev.currentTarget;
            const name = button.dataset.picker;
            const wasOpen = button.getAttribute('aria-expanded') === 'true';
            this._closePicker();
            if (wasOpen) return;
            const options = this.choices[name].map((c) => render('picker_option', {
                value: c.value, label: c.label, description: c.description || '',
                descriptionHidden: c.description ? '' : 'hidden',
                selected: String(c.value === this.prefs[name]), check: icon('check', 'size-4'),
            })).join('');
            const form = this.$selector.find('#composer-form').get(0);
            form.insertAdjacentHTML('beforeend', render('picker_menu', { title: PICKER_TITLES[name], options }));
            const menu = form.lastElementChild;
            menu.dataset.for = name;
            // Align the menu with its button, kept inside the composer.
            const left = Math.max(0, Math.min(button.offsetLeft, form.clientWidth - menu.offsetWidth));
            menu.style.left = `${left}px`;
            button.setAttribute('aria-expanded', 'true');
            (menu.querySelector('[aria-selected="true"]') || menu.querySelector('.picker-option')).focus();
        },

        _closePicker: function () {
            this.$selector.find('.picker-menu').each((i, el) => el.remove());
            this.$selector.find('[data-picker]').attr('aria-expanded', 'false');
        },

        _onPickerKeydown: function (ev) {
            const items = [...ev.currentTarget.querySelectorAll('.picker-option')];
            const index = items.indexOf(document.activeElement);
            if (ev.key === 'Escape') {
                ev.preventDefault();
                const name = ev.currentTarget.dataset.for;
                this._closePicker();
                this.$selector.find(`[data-picker="${name}"]`).get(0)?.focus();
            } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
                ev.preventDefault();
                const next = (index + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
                items[next].focus();
            }
        },

        _onPickerChoose: async function (ev) {
            const name = ev.currentTarget.closest('.picker-menu').dataset.for;
            const value = ev.currentTarget.dataset.value;
            this._closePicker();
            this.prefs[name] = value;
            remember(name, value);
            this._syncPickers();
            if (name === 'mode') await this._applyMode(value);
        },

        _render: function () {
            const cfg = store.config;
            this.$selector.html(render('composer_shell', {
                placeholder: cfg.read_only ? 'This instance is read-only' : 'Ask Claude to do something…',
                folderHidden: '',
                folder: basename(this.cwd),
                iconFolder: icon('folder', 'size-3.5'),
                iconAttach: icon('paperclip', 'size-4'),
                attachHidden: cfg.read_only ? 'hidden' : '',
                chevron: icon('down', 'size-3 shrink-0 opacity-60'),
                iconSend: icon('send', 'size-4'),
                hint: 'Enter to send · Shift + Enter for a new line',
            }));
            this.input = this.$selector.find('#composer-input').get(0);
            this.sendButton = this.$selector.find('#composer-send').get(0);
            this.attachmentsEl = this.$selector.find('#composer-attachments').get(0);
            this._syncPickers();
            if (cfg.read_only) {
                this.input.disabled = true;
                this.sendButton.disabled = true;
            }
        },

        _setContext: function (ctx) {
            const previous = this.session?.id;
            this.mode = ctx.mode;
            this.session = ctx.session || null;
            this._switchDraft(this.mode === 'new' ? 'new' : this.session?.id);
            const folderButton = this.$selector.find('#composer-folder');
            folderButton.toggleClass('hidden', this.mode !== 'new');
            if (this.mode === 'new') {
                folderButton.find('span').text(basename(this.cwd));
                folderButton.attr('title', tildePath(this.cwd));
            }
            if (this.session && this.session.id !== previous && this.session.permission_mode
                && store.config.permission_modes.includes(this.session.permission_mode)) {
                this.prefs.mode = this.session.permission_mode;
                this._syncPickers();
            }
            this._syncButton();
            if (this.session?.id !== previous && window.matchMedia('(pointer: fine)').matches) {
                this.input.focus();
            }
        },

        _busy: function () {
            return this.mode === 'session' && isBusy(store.sessions.get(this.session?.id) || this.session);
        },

        _held: function () {
            const s = store.sessions.get(this.session?.id) || this.session;
            return this.mode === 'session' && Boolean(s?.process) && !s?.run_state;
        },

        _syncButton: function () {
            if (store.config.read_only) return;
            const busy = this._busy();
            this.sendButton.innerHTML = busy ? icon('stop', 'size-4') : icon('send', 'size-4');
            this.sendButton.setAttribute('aria-label', busy ? 'Stop' : 'Send');
            const uploading = this.attachments.some((a) => a.state === 'uploading');
            const ready = this.attachments.some((a) => a.state === 'ready');
            this.sendButton.disabled = !busy && (this.sending || uploading || (!this.input.value.trim() && !ready));
            this.input.placeholder = this._held()
                ? 'Reply to continue in a copy…'
                : (this.mode === 'new' ? 'Describe the task…' : 'Reply to Claude…');
        },

        _onInput: function () {
            this.input.style.height = 'auto';
            this.input.style.height = `${Math.min(this.input.scrollHeight, window.innerHeight * 0.4)}px`;
            this._syncButton();
        },

        _onKeydown: function (ev) {
            if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && window.matchMedia('(pointer: fine)').matches) {
                ev.preventDefault();
                this.$selector.find('#composer-form').get(0).requestSubmit();
            } else if (ev.key === 'Escape' && this._busy()) {
                this._interrupt();
            }
        },

        _applyMode: async function (mode) {
            const s = store.sessions.get(this.session?.id);
            if (this.mode === 'session' && s?.run_state) {
                try {
                    await api(`/api/sessions/${this.session.id}/mode`, { method: 'POST', body: { mode } });
                    toast(`Permission mode: ${MODE_LABELS[mode] || mode}`, 'ok');
                } catch (err) {
                    toast(err.message, 'error');
                }
            }
        },

        _onPickFolder: function () {
            openFolderPicker(this.cwd, (path) => {
                this.cwd = path;
                remember('cwd', path);
                this._setContext({ mode: 'new' });
            });
        },

        _interrupt: async function () {
            try {
                await api(`/api/sessions/${this.session.id}/interrupt`, { method: 'POST' });
            } catch (err) {
                toast(err.message, 'error');
            }
        },

        _onSubmit: function (ev) {
            ev.preventDefault();
            if (this._busy()) {
                this._interrupt();
                return;
            }
            const prompt = this.input.value.trim();
            if (this.attachments.some((a) => a.state === 'uploading')) {
                toast('Wait for the attachments to finish uploading.', 'error');
                return;
            }
            if (prompt || this.attachments.length) this.sendText(prompt, { fromInput: true });
        },

        /** Sends a prompt to the current (or a new) session; also used by turn-summary buttons. */
        sendText: async function (prompt, { fromInput = false } = {}) {
            if (this.sending || store.config.read_only) return;
            if (this._busy()) {
                toast('Claude is still working on this session.', 'error');
                bus.emit('composer:failed');
                return;
            }
            const body = {
                prompt,
                model: this.prefs.model,
                effort: this.prefs.effort,
                permission_mode: this.prefs.mode,
            };
            const fork = this._held();
            const sentAttachments = fromInput ? this.attachments.filter((a) => a.state === 'ready') : [];
            if (sentAttachments.length) body.attachments = sentAttachments.map((a) => a.id);
            if (this.mode === 'new') body.cwd = this.cwd;
            else Object.assign(body, { session_id: this.session.id, fork });

            this.sending = true;
            this._syncButton();
            try {
                const result = await api('/api/send', { method: 'POST', body });
                if (fromInput) {
                    this.input.value = '';
                    // Sent attachments now belong to the transcript: keep their files.
                    this.attachments = this.attachments.filter((a) => !sentAttachments.includes(a));
                    this._renderAttachments();
                    this._onInput();
                }
                if (this.mode === 'new' || result.session_id !== this.session?.id) {
                    if (fork) toast('Continuing in a copy of this session.', 'ok');
                    window.location.hash = `#/s/${result.session_id}?fresh=1`;
                }
            } catch (err) {
                toast(err.message, 'error');
                bus.emit('composer:failed');
            } finally {
                this.sending = false;
                this._syncButton();
            }
        },

        // ── Drafts: each tab keeps its unsent text and attachments ─────────

        _switchDraft: function (key) {
            if (key === this.contextKey) return;
            if (this.contextKey) {
                if (this.input.value || this.attachments.length) {
                    this.drafts.set(this.contextKey, { text: this.input.value, attachments: this.attachments });
                } else {
                    this.drafts.delete(this.contextKey);
                }
            }
            this.contextKey = key;
            const draft = this.drafts.get(key);
            this.input.value = draft?.text || '';
            this.attachments = draft?.attachments || [];
            this._renderAttachments();
            this._onInput();
        },

        _dropDraft: function (key) {
            const draft = this.drafts.get(key);
            if (!draft) return;
            this.drafts.delete(key);
            draft.attachments.forEach((a) => this._discard(a));
        },

        _insert: function (text) {
            const input = this.input;
            const start = input.selectionStart ?? input.value.length;
            const end = input.selectionEnd ?? input.value.length;
            const before = input.value.slice(0, start);
            const pad = before && !/\s$/.test(before) ? ' ' : '';
            input.setRangeText(`${pad}${text} `, start, end, 'end');
            input.focus();
            this._onInput();
        },

        // ── Attachments ────────────────────────────────────────────────────

        _onAttach: function () {
            this.$selector.find('#composer-file').get(0)?.click();
        },

        _onFileInput: function (ev) {
            const files = [...ev.currentTarget.files];
            ev.currentTarget.value = '';
            this.addFiles(files);
        },

        _onPaste: function (ev) {
            const files = [...(ev.clipboardData?.files || [])];
            if (!files.length) return;
            ev.preventDefault();
            // Pasted screenshots are all called image.png: number them.
            this.addFiles(files.map((file, i) => (file.name === 'image.png' && file.type === 'image/png'
                ? new File([file], `pasted-${Date.now()}${files.length > 1 ? `-${i + 1}` : ''}.png`, { type: file.type })
                : file)));
        },

        /** Uploads files right away; they are sent with the next message. */
        addFiles: function (files) {
            if (store.config.read_only || !files?.length) return;
            const limit = store.config.upload_max_mb * 1024 * 1024;
            for (const file of files) {
                if (file.size > limit) {
                    toast(`${file.name} is larger than ${store.config.upload_max_mb} MB.`, 'error');
                    continue;
                }
                const item = { key: `a${++attachmentKeys}`, name: file.name, size: file.size, state: 'uploading', thumb: '' };
                this.attachments.push(item);
                if (file.type.startsWith('image/') && file.size <= THUMB_MAX_BYTES) {
                    const reader = new FileReader();
                    reader.onload = () => {
                        item.thumb = String(reader.result);
                        this._renderAttachments();
                    };
                    reader.readAsDataURL(file);
                }
                this._upload(item, file);
            }
            this._renderAttachments();
            this._syncButton();
            this.input.focus();
        },

        _upload: async function (item, file) {
            try {
                const { files } = await upload('/api/uploads', [file]);
                Object.assign(item, { id: files[0].id, state: 'ready', inline: files[0].inline });
                // Removed while uploading: the file is not needed any more.
                if (!this._owned(item)) this._discard(item);
            } catch (err) {
                item.state = 'error';
                toast(`${file.name}: ${err.message}`, 'error');
                this._remove(item);
            }
            this._renderAttachments();
            this._syncButton();
        },

        _owned: function (item) {
            return this.attachments.includes(item) || [...this.drafts.values()].some((d) => d.attachments.includes(item));
        },

        _discard: function (item) {
            if (item.id) api(`/api/uploads/${item.id}/discard`, { method: 'POST' }).catch(() => {});
        },

        _remove: function (item) {
            this.attachments = this.attachments.filter((a) => a !== item);
            for (const draft of this.drafts.values()) draft.attachments = draft.attachments.filter((a) => a !== item);
        },

        _onRemoveAttachment: function (ev) {
            const item = this.attachments.find((a) => a.key === ev.currentTarget.dataset.key);
            if (!item) return;
            this._remove(item);
            this._discard(item);
            this._renderAttachments();
            this._syncButton();
        },

        _renderAttachments: function () {
            const el = this.attachmentsEl;
            if (!el) return;
            el.classList.toggle('hidden', !this.attachments.length);
            el.innerHTML = this.attachments.map((a) => render('composer_attachment', {
                key: a.key,
                name: a.name,
                meta: a.state === 'uploading' ? 'Uploading…' : formatBytes(a.size),
                preview: a.thumb
                    ? `<img src="${a.thumb}" alt="" class="size-8 rounded-md object-cover shrink-0">`
                    : `<span class="flex items-center justify-center size-8 rounded-md bg-fill text-ink-3 shrink-0">${icon(a.state === 'uploading' ? 'spinner' : 'file', 'size-4')}</span>`,
                iconClose: icon('close', 'size-3'),
                state: a.state,
            })).join('');
        },
    });
}
