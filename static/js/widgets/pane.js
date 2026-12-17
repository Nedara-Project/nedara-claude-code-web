'use strict';

import {
    Nedara, api, basename, bus, download, escapeHtml, formatBytes, icon, relativeTime, remember, render, store,
    tildePath, toast, upload,
} from '../core.js';
import { openPrompt } from './dialogs.js';
import { mountTerminal } from './terminal.js';

const STATUS_STYLES = { M: 'text-warn', A: 'text-ok', D: 'text-bad', R: 'text-info', '??': 'text-ok', '?': 'text-ok' };
const TABS = ['changes', 'files', 'terminal', 'info'];
const BODY_CLASS = 'flex-1 overflow-y-auto p-4';
const TERMINAL_BODY_CLASS = 'flex-1 min-h-0 flex flex-col';

function diffLines(diff) {
    return diff.split('\n').map((line) => {
        let cls = '';
        if (line.startsWith('@@')) cls = 'hunk';
        else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) cls = 'text-ink-3';
        else if (line.startsWith('+')) cls = 'add';
        else if (line.startsWith('-')) cls = 'del';
        return `<div class="${cls}">${escapeHtml(line) || ' '}</div>`;
    }).join('');
}

function message(name, text) {
    return render('pane_message', { icon: icon(name, 'size-6'), text });
}

function parentOf(path) {
    return path.split('/').slice(0, -1).join('/');
}

function joinPath(folder, name) {
    return folder ? `${folder}/${name}` : name;
}

/**
 * The side pane of the active discussion: git changes, file manager, terminal
 * and session info. Each discussion keeps its own pane state (open tab, folder
 * shown), restored when its tab comes back.
 */
export function createPane() {
    return Nedara.createWidget({
        selector: '#pane',
        events: {
            'click [data-tab]': '_onTab',
            'change #pane-upload-input': '_onUploadInput',
            'dragover #pane-body': '_onDragOver',
            'dragleave #pane-body': '_onDragLeave',
            'drop #pane-body': '_onDrop',
            'keydown #file-editor': '_onEditorKeydown',
            'input #file-editor': '_onEditorInput',
        },

        start: function () {
            this.tab = null;
            this.sessionId = null;
            this.filePath = '';
            this.fileIsDir = true;
            this.states = new Map();
            this.terminal = null;
            this.editing = null;
            this.wide = remember('pane-wide') === '1';
            this.$selector.toggleClass('pane-wide', this.wide);
            bus.on('pane:toggle', (tab) => (this.tab === tab ? this.close() : this.show(tab)));
            bus.on('session:opened', (id) => this._switchSession(id));
            bus.on('session:loaded', (session) => this._restore(session.id));
            bus.on('tab:closed', (id) => this.states.delete(id));
            store.socket.on('term_exit', (data) => data.session_id === this.sessionId && this._terminalStatus('exited', data));
        },

        // ── Per-discussion state ───────────────────────────────────────────

        _saveState: function () {
            if (this.sessionId) {
                this.states.set(this.sessionId, { tab: this.tab, filePath: this.filePath, fileIsDir: this.fileIsDir });
            }
        },

        _switchSession: function (id) {
            if (id === this.sessionId) return;
            this._saveState();
            this._disposeTerminal();
            this.editing = null;
            this.sessionId = id;
            this.restored = null;
            if (!id) this.close({ keepState: true });
        },

        _restore: function (id) {
            // A discussion is reloaded in place now and then (live update gaps):
            // its pane, and above all its terminal, stays as it is.
            if (id !== this.sessionId || this.restored === id) return;
            this.restored = id;
            const state = this.states.get(id);
            if (state) {
                this.filePath = state.filePath;
                this.fileIsDir = state.fileIsDir;
                if (state.tab) this.show(state.tab, { keepPath: true });
                else this.close({ keepState: true });
            } else if (this.tab && this.tab !== 'terminal') {
                // A discussion opened for the first time keeps the pane as it is,
                // but never starts a shell on its own.
                this.show(this.tab, { keepPath: false });
            } else {
                this.close({ keepState: true });
            }
        },

        // ── Shell ──────────────────────────────────────────────────────────

        show: function (tab, { keepPath = true } = {}) {
            if (!store.currentId) return;
            if (!TABS.includes(tab)) tab = 'info';
            if (tab === 'terminal' && !store.config.terminal) tab = 'info';
            if (tab === 'files' && !store.config.file_viewer) tab = 'info';
            if (!keepPath) {
                this.filePath = '';
                this.fileIsDir = true;
            }
            if (this.editing && !this._confirmDiscard()) return;
            this._disposeTerminal();
            this.editing = null;
            const opening = !this.tab;
            this.tab = tab;
            store.pane = tab;
            this.$selector.html(render('pane_shell', {
                changes: String(tab === 'changes'), files: String(tab === 'files'),
                terminal: String(tab === 'terminal'), info: String(tab === 'info'),
                filesHidden: store.config.file_viewer ? '' : 'hidden',
                terminalHidden: store.config.terminal ? '' : 'hidden',
                refreshHidden: tab === 'terminal' ? 'hidden' : '',
                iconRefresh: icon('refresh'), iconClose: icon('close'),
                iconWide: icon(this.wide ? 'shrink' : 'expand'),
                wideLabel: this.wide ? 'Narrower pane' : 'Wider pane',
            }));
            this.$selector.removeClass('hidden').addClass('flex');
            if (opening) this.$selector.addClass('pane-enter');
            this.bodyEl = this.$selector.find('#pane-body').get(0);
            this.bodyEl.className = tab === 'terminal' ? TERMINAL_BODY_CLASS : BODY_CLASS;
            this._saveState();
            bus.emit('pane:changed');
            this._load();
        },

        close: function ({ keepState = false } = {}) {
            if (this.editing && !keepState && !this._confirmDiscard()) return;
            this._disposeTerminal();
            this.editing = null;
            this.tab = null;
            store.pane = null;
            if (!keepState) this._saveState();
            this.$selector.addClass('hidden').removeClass('flex', 'pane-enter');
            bus.emit('pane:changed');
        },

        _onTab: function (ev) {
            this.show(ev.currentTarget.dataset.tab);
        },

        _onRefresh: function () {
            if (this.editing && !this._confirmDiscard()) return;
            this.editing = null;
            this._load();
        },

        _onWide: function () {
            this.wide = !this.wide;
            remember('pane-wide', this.wide ? '1' : '0');
            this.$selector.toggleClass('pane-wide', this.wide);
            const button = this.$selector.find('[data-js-function="_onWide"]');
            button.html(icon(this.wide ? 'shrink' : 'expand'));
            button.attr('title', this.wide ? 'Narrower pane' : 'Wider pane');
        },

        _load: async function () {
            const id = store.currentId;
            if (this.tab === 'terminal') {
                this._loadTerminal(id);
                return;
            }
            this.bodyEl.innerHTML = `<div class="flex justify-center py-16 text-ink-3">${icon('spinner', 'size-5')}</div>`;
            try {
                if (this.tab === 'changes') await this._loadChanges(id);
                else if (this.tab === 'files') await this._loadFiles(id, this.filePath, this.fileIsDir !== false);
                else this._renderInfo();
            } catch (err) {
                if (id !== store.currentId) return;
                if (this.tab === 'files' && this.filePath) {
                    // The file or folder is gone: fall back to the session folder.
                    this.filePath = '';
                    this.fileIsDir = true;
                    toast(err.message, 'error');
                    this._load();
                    return;
                }
                this.bodyEl.innerHTML = message('alert', err.message);
            }
        },

        // ── Changes ────────────────────────────────────────────────────────

        _loadChanges: async function (id) {
            const data = await api(`/api/sessions/${id}/changes`);
            if (id !== store.currentId || this.tab !== 'changes') return;
            if (!data.repo) {
                this.bodyEl.innerHTML = message('diff', 'This folder is not a git repository.');
                return;
            }
            if (!data.files.length) {
                this.bodyEl.innerHTML = message('done', `No uncommitted changes on ${data.branch || 'this branch'}.`);
                return;
            }
            this.bodyEl.innerHTML = render('pane_changes', {
                iconBranch: `<span class="text-ink-3">${icon('branch', 'size-3.5')}</span>`,
                branch: data.branch || 'detached HEAD',
                root: tildePath(data.root),
                files: data.files.map((f) => render('change_row', { ...f, cls: STATUS_STYLES[f.status] || 'text-ink-2' })).join(''),
                diff: data.diff
                    ? `<div class="diff py-1.5 !max-h-none">${diffLines(data.diff)}</div>${data.truncated ? '<p class="text-[12px] text-ink-3">Diff truncated.</p>' : ''}`
                    : '',
            });
        },

        // ── Files ──────────────────────────────────────────────────────────

        _loadFiles: async function (id, path, isDir) {
            const manage = store.config.file_manager;
            if (isDir) {
                const data = await api(`/api/sessions/${id}/files?path=${encodeURIComponent(path)}`);
                if (id !== store.currentId || this.tab !== 'files') return;
                this.filePath = data.path;
                this.fileIsDir = true;
                this._saveState();
                const parts = data.path ? data.path.split('/') : [];
                let crumbs = render('crumb', { name: basename(store.sessions.get(id)?.cwd) || 'root', path: '' });
                parts.forEach((part, i) => {
                    crumbs += render('crumb', { name: part, path: parts.slice(0, i + 1).join('/') });
                });
                this.bodyEl.innerHTML = render('pane_files', {
                    crumbs,
                    toolsHidden: manage ? '' : 'hidden',
                    iconUpload: icon('upload'), iconFolderPlus: icon('folderPlus'), iconFilePlus: icon('filePlus'),
                    dropHint: manage ? 'Drop files here to upload them to this folder.' : '',
                    entries: data.entries.length
                        ? data.entries.map((e) => this._fileRow(e, manage)).join('')
                        : '<li class="px-3 py-6 text-center text-[13px] text-ink-3">Empty folder.</li>',
                });
                return;
            }
            const data = await api(`/api/sessions/${id}/files?file=${encodeURIComponent(path)}`);
            if (id !== store.currentId || this.tab !== 'files') return;
            this.fileData = data;
            this._renderFile(path, data);
        },

        _fileRow: function (entry, manage) {
            const meta = [];
            if (!entry.dir && entry.size != null) meta.push(formatBytes(entry.size));
            if (entry.mtime) meta.push(relativeTime(entry.mtime));
            const actions = entry.denied ? '' : [
                render('file_action', { action: 'mention', path: entry.path, dir: entry.dir ? '1' : '', icon: icon('at', 'size-3.5'), label: 'Mention in the message' }),
                entry.dir ? '' : render('file_action', { action: 'download', path: entry.path, dir: '', icon: icon('download', 'size-3.5'), label: 'Download' }),
                manage ? render('file_action', { action: 'rename', path: entry.path, dir: entry.dir ? '1' : '', icon: icon('pencil', 'size-3.5'), label: 'Rename' }) : '',
                manage ? render('file_action', { action: 'delete', path: entry.path, dir: entry.dir ? '1' : '', icon: icon('trash', 'size-3.5'), label: 'Delete' }) : '',
            ].join('');
            return render('file_row', {
                name: entry.name, path: entry.path, dir: entry.dir ? '1' : '',
                icon: icon(entry.dir ? 'folder' : (entry.denied ? 'lock' : 'file'), 'size-4'),
                cls: entry.denied ? 'text-ink-3' : '',
                meta: meta.join(' · '),
                actions,
            });
        },

        _renderFile: function (path, data) {
            const manage = store.config.file_manager;
            let content;
            if (data.binary) content = message('file', 'Binary file, not shown. Download it to open it.');
            else {
                content = render('code_block', { text: data.content, cls: '!max-h-none text-[12px]' });
                if (data.truncated) content += '<p class="text-[12px] text-ink-3">Only the beginning of the file is shown.</p>';
            }
            this.bodyEl.innerHTML = render('pane_file', {
                path, parent: parentOf(path), size: formatBytes(data.size),
                iconBack: icon('back'), iconAt: icon('at', 'size-4'), iconDownload: icon('download', 'size-4'),
                iconEdit: icon('pencil', 'size-4'),
                editHidden: manage && !data.binary && !data.truncated ? '' : 'hidden',
                content,
            });
        },

        _onFileClick: function (ev) {
            if (ev.target.closest('[data-file-action]')) return;
            if (this.editing && !this._confirmDiscard()) return;
            this.editing = null;
            const el = ev.currentTarget;
            this.filePath = el.dataset.path;
            this.fileIsDir = el.dataset.dir === '1';
            this._load();
        },

        _onFileAction: async function (ev) {
            ev.stopPropagation();
            const el = ev.currentTarget;
            const { action, path } = el.dataset;
            const isDir = el.dataset.dir === '1';
            const id = store.currentId;
            const name = basename(path);
            if (action === 'mention') {
                bus.emit('composer:insert', `\`${path}${isDir ? '/' : ''}\``);
                return;
            }
            if (action === 'download') {
                download(`/api/sessions/${id}/files/download?file=${encodeURIComponent(path)}`);
                return;
            }
            if (action === 'delete') {
                const what = isDir ? `the folder "${name}" and everything in it` : `"${name}"`;
                if (!window.confirm(`Delete ${what}? This cannot be undone.`)) return;
                await this._fileApi('delete', { file: path }, `Deleted ${name}.`);
                if (!this.fileIsDir) {
                    this.filePath = parentOf(path);
                    this.fileIsDir = true;
                }
                this._load();
                return;
            }
            if (action === 'rename') {
                openPrompt({
                    title: `Rename ${isDir ? 'folder' : 'file'}`, label: 'New name', value: name, confirm: 'Rename',
                    onConfirm: async (newName) => {
                        const result = await this._fileApi('rename', { file: path, name: newName });
                        if (!result) return false;
                        if (!this.fileIsDir && this.filePath === path) this.filePath = result.path;
                        this._load();
                        return true;
                    },
                });
            }
        },

        _fileApi: async function (action, body, success) {
            try {
                const result = await api(`/api/sessions/${store.currentId}/files/${action}`, { method: 'POST', body });
                if (success) toast(success, 'ok');
                return result;
            } catch (err) {
                toast(err.message, 'error');
                return null;
            }
        },

        _onNewFolder: function () {
            const folder = this.filePath;
            openPrompt({
                title: 'New folder', label: 'Folder name', value: '', confirm: 'Create',
                onConfirm: async (name) => {
                    const result = await this._fileApi('mkdir', { path: folder, name });
                    if (result) this._load();
                    return Boolean(result);
                },
            });
        },

        _onNewFile: function () {
            const folder = this.filePath;
            openPrompt({
                title: 'New file', label: 'File name', value: '', confirm: 'Create',
                onConfirm: async (name) => {
                    const result = await this._fileApi('create', { path: folder, name });
                    if (!result) return false;
                    this.filePath = result.path;
                    this.fileIsDir = false;
                    await this._load();
                    this._startEditing();
                    return true;
                },
            });
        },

        _onFileMention: function () {
            bus.emit('composer:insert', `\`${this.filePath}\``);
        },

        _onFileDownload: function () {
            download(`/api/sessions/${store.currentId}/files/download?file=${encodeURIComponent(this.filePath)}`);
        },

        // Editing a text file in place.

        _onFileEdit: function () {
            this._startEditing();
        },

        _startEditing: function () {
            const data = this.fileData;
            if (!data || data.binary || data.truncated || !store.config.file_manager) return;
            this.editing = { original: data.content, dirty: false };
            this.bodyEl.innerHTML = render('pane_file_edit', {
                path: this.filePath, iconBack: icon('back'),
            });
            const editor = this.bodyEl.querySelector('#file-editor');
            editor.value = data.content;
            editor.focus();
        },

        _onEditorInput: function () {
            if (this.editing) this.editing.dirty = true;
        },

        _onEditorKeydown: function (ev) {
            if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
                ev.preventDefault();
                this._onFileSave();
            } else if (ev.key === 'Tab' && !ev.shiftKey) {
                ev.preventDefault();
                document.execCommand('insertText', false, '    ');
            }
        },

        _confirmDiscard: function () {
            return !this.editing?.dirty || window.confirm('Discard your unsaved changes?');
        },

        _onFileCancel: function () {
            if (!this._confirmDiscard()) return;
            this.editing = null;
            this._renderFile(this.filePath, this.fileData);
        },

        _onFileSave: async function () {
            const editor = this.bodyEl.querySelector('#file-editor');
            if (!editor || !this.editing) return;
            const content = editor.value;
            const result = await this._fileApi('save', { file: this.filePath, content }, `Saved ${basename(this.filePath)}.`);
            if (!result) return;
            this.editing = null;
            this.fileData = { ...this.fileData, content, size: result.size };
            this._renderFile(this.filePath, this.fileData);
        },

        // Uploads into the folder shown.

        _onUpload: function () {
            this.$selector.find('#pane-upload-input').get(0)?.click();
        },

        _onUploadInput: function (ev) {
            const files = [...ev.currentTarget.files];
            ev.currentTarget.value = '';
            this._uploadFiles(files);
        },

        _canDrop: function (ev) {
            return this.tab === 'files' && this.fileIsDir && store.config.file_manager
                && [...(ev.dataTransfer?.types || [])].includes('Files');
        },

        _onDragOver: function (ev) {
            if (!this._canDrop(ev)) return;
            ev.preventDefault();
            ev.dataTransfer.dropEffect = 'copy';
            this.bodyEl.classList.add('drop-target');
        },

        _onDragLeave: function (ev) {
            if (!this.bodyEl.contains(ev.relatedTarget)) this.bodyEl.classList.remove('drop-target');
        },

        _onDrop: function (ev) {
            if (!this._canDrop(ev)) return;
            ev.preventDefault();
            this.bodyEl.classList.remove('drop-target');
            this._uploadFiles([...ev.dataTransfer.files]);
        },

        _uploadFiles: async function (files) {
            if (!files.length) return;
            const id = store.currentId;
            const folder = this.filePath;
            const limit = store.config.upload_max_mb * 1024 * 1024;
            let done = 0;
            for (const file of files) {
                if (file.size > limit) {
                    toast(`${file.name} is larger than ${store.config.upload_max_mb} MB.`, 'error');
                    continue;
                }
                const url = `/api/sessions/${id}/files/upload?path=${encodeURIComponent(folder)}`;
                try {
                    await upload(url, [file]);
                    done += 1;
                } catch (err) {
                    if (err.status === 409 && window.confirm(`"${file.name}" already exists here. Replace it?`)) {
                        try {
                            await upload(`${url}&overwrite=1`, [file]);
                            done += 1;
                        } catch (err2) {
                            toast(err2.message, 'error');
                        }
                    } else if (err.status !== 409) {
                        toast(err.message, 'error');
                    }
                }
            }
            if (done) toast(`${done} file${done > 1 ? 's' : ''} uploaded.`, 'ok');
            if (id === store.currentId && this.tab === 'files' && this.fileIsDir && this.filePath === folder) this._load();
        },

        // ── Terminal ───────────────────────────────────────────────────────

        _loadTerminal: async function (id) {
            const s = store.sessions.get(id);
            this.bodyEl.innerHTML = render('pane_terminal', {
                cwd: tildePath(s?.cwd || ''),
                iconPower: icon('power', 'size-3.5'),
                iconRefresh: icon('refresh', 'size-3.5'),
            });
            const host = this.bodyEl.querySelector('#term-host');
            try {
                const view = await mountTerminal(host, id, {
                    onStatus: (state, info) => this._terminalStatus(state, info),
                });
                if (this.tab !== 'terminal' || store.currentId !== id || !host.isConnected) {
                    view.dispose();
                    return;
                }
                this.terminal = view;
                view.focus();
            } catch (err) {
                host.innerHTML = message('alert', `The terminal could not load: ${err.message}`);
            }
        },

        _terminalStatus: function (state, info = {}) {
            const label = this.bodyEl?.querySelector('#term-status');
            if (!label || this.tab !== 'terminal') return;
            const texts = {
                connecting: 'Connecting…',
                running: `${info.shell || 'Shell'} · pid ${info.pid || '?'}`,
                exited: `Exited${info.code != null ? ` (code ${info.code})` : ''}`,
                error: info.error || 'Error',
            };
            label.textContent = texts[state] || state;
            const session = store.sessions.get(this.sessionId);
            if (session && session.terminal !== (state === 'running')) {
                session.terminal = state === 'running';
                bus.emit('sessions:changed');
            }
            label.className = `truncate ${state === 'error' ? 'text-bad' : ''}`;
            const dot = this.bodyEl.querySelector('#term-dot');
            dot.className = `dot ${state === 'running' ? 'dot-idle' : 'dot-held'}`;
            this.bodyEl.querySelector('[data-js-function="_onTerminalKill"]')?.classList.toggle('hidden', state !== 'running');
            this.bodyEl.querySelector('[data-js-function="_onTerminalRestart"]')?.classList.toggle('hidden', state === 'running' || state === 'connecting');
        },

        _onTerminalKill: function () {
            if (window.confirm('Stop this shell and everything running in it?')) this.terminal?.kill();
        },

        _onTerminalRestart: function () {
            this.terminal?.restart();
            this.terminal?.focus();
        },

        _disposeTerminal: function () {
            this.terminal?.dispose();
            this.terminal = null;
        },

        // ── Info ───────────────────────────────────────────────────────────

        _renderInfo: function () {
            const s = { ...store.sessions.get(store.currentId) };
            const rows = [
                ['Session', s.id, 'font-mono text-[12px]'],
                ['Folder', tildePath(s.cwd), 'font-mono text-[12px]'],
                ['Branch', s.branch || '—'],
                ['Started', s.created ? new Date(s.created).toLocaleString() : '—'],
                ['Last activity', new Date(s.updated * 1000).toLocaleString()],
                ['Model', s.model || 'Default'],
                ['Permissions', s.permission_mode || 'Default'],
                ['Size', formatBytes(s.size || 0)],
                ['Origin', s.parent_id ? 'Web copy' : (s.desktop ? 'Claude Desktop' : (s.web ? 'This web app' : 'Claude Code CLI'))],
                ['Held by', s.process ? `${s.process.entrypoint} · pid ${s.process.pid} · ${s.process.status || 'idle'}` : (s.run_state ? 'This server' : 'Nobody')],
                ['Terminal', s.terminal ? 'Running' : 'Not started'],
                ['Resume in a terminal', `claude --resume ${s.id}`, 'font-mono text-[12px]'],
            ];
            if (s.parent_id) {
                const parent = store.sessions.get(s.parent_id);
                rows.splice(1, 0, ['Copy of', `${parent ? parent.title : s.parent_id} (${s.parent_id})`]);
            }
            if (s.copies?.length) {
                rows.splice(1, 0, ['Web copies', s.copies.map((c) => c.id).join('\n'), 'font-mono text-[12px] whitespace-pre-line']);
            }
            this.bodyEl.innerHTML = render('pane_info', {
                rows: rows.map(([label, value, cls]) => render('info_row', { label, value, cls: cls || '' })).join(''),
            }) + '<p class="mt-4 px-1 text-[11.5px] text-ink-3">Nedara Claude Code Web is an independent Nedara Project, '
                + 'not affiliated with or endorsed by Anthropic.</p>';
        },
    });
}
