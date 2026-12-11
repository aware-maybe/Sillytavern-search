/*
 * Preset & Chat Search — a SillyTavern UI extension
 *
 *  1. Adds a search button next to every preset dropdown (Chat Completion, Text Completion,
 *     KoboldAI, NovelAI, Context / Instruct / System Prompt / Reasoning templates, Connection
 *     profiles, plus any extra <select> you list in the settings).
 *  2. Adds a filter box to the Chat Completion Prompt Manager (searches names and contents).
 *  3. Adds a filter box at the top of the AI Response Configuration panel (filters sliders/settings).
 *  4. Adds a chat search panel (wand menu, Ctrl+Shift+F, or /chatsearch) that searches the
 *     current chat or every chat with the current character / group and jumps to the message.
 *
 * Everything goes through SillyTavern.getContext(), so the extension does not depend on the
 * folder it is installed into and does not import SillyTavern's internal modules.
 */

const MODULE = 'presetChatSearch';
const LOG = '[Preset & Chat Search]';

const DEFAULTS = Object.freeze({
    presetSearch: true,
    promptFilter: true,
    promptContent: true,
    settingsFilter: true,
    chatSearch: true,
    hotkey: true,
    extraSelectors: '',
    caseSensitive: false,
    useRegex: false,
    wholeWord: false,
    includeUser: true,
    includeChar: true,
    includeSystem: true,
    includeSwipes: false,
    newestFirst: true,
    scope: 'current',
    maxResults: 300,
    snippetChars: 60,
    lastQuery: '',
    lastReplace: '',
});

/** Preset dropdowns that get a search button. Missing ones are skipped silently. */
const PRESET_SELECTS = [
    ['#settings_preset_openai', 'Chat Completion presets'],
    ['#settings_preset_textgenerationwebui', 'Text Completion presets'],
    ['#settings_preset', 'KoboldAI presets'],
    ['#settings_preset_novel', 'NovelAI presets'],
    ['#context_presets', 'Context templates'],
    ['#instruct_presets', 'Instruct templates'],
    ['#sysprompt_select', 'System prompts'],
    ['#reasoning_select', 'Reasoning templates'],
    ['#connection_profiles', 'Connection profiles'],
];

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const getCtx = () => SillyTavern.getContext();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const terms = (q) => String(q ?? '').toLowerCase().split(/\s+/).filter(Boolean);

function debounce(fn, ms) {
    let t = null;
    const wrapped = (...args) => {
        clearTimeout(t);
        t = setTimeout(() => { t = null; fn(...args); }, ms);
    };
    wrapped.cancel = () => { clearTimeout(t); t = null; };
    wrapped.pending = () => t !== null;
    return wrapped;
}

function toast(type, msg) {
    try { window.toastr?.[type]?.(msg, 'Search'); } catch { /* ignore */ }
}

function settings() {
    const ctx = getCtx();
    if (!ctx.extensionSettings[MODULE] || typeof ctx.extensionSettings[MODULE] !== 'object') {
        ctx.extensionSettings[MODULE] = {};
    }
    const s = ctx.extensionSettings[MODULE];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (s[k] === undefined) s[k] = v;
    }
    return s;
}

function saveSettings() {
    try { getCtx().saveSettingsDebounced(); } catch (e) { console.warn(LOG, 'save failed', e); }
}

function getEventTypes() {
    const ctx = getCtx();
    return ctx.eventTypes || ctx.event_types || {};
}

/* ------------------------------------------------------------------ */
/* Text matching                                                       */
/* ------------------------------------------------------------------ */

/** Builds a global RegExp from the query and options. Throws on an invalid user regex. */
function buildMatcher(query, opts) {
    if (!query) return null;
    const flags = 'g' + (opts.caseSensitive ? '' : 'i');
    const src = opts.useRegex ? query : escapeRegex(query);
    if (opts.wholeWord) {
        try {
            return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${src})(?![\\p{L}\\p{N}_])`, flags + 'u');
        } catch {
            return new RegExp(`\\b(?:${src})\\b`, flags);
        }
    }
    return new RegExp(src, flags);
}

/** Returns [start, end] pairs for every non-empty match. */
function findAll(text, re, limit = 1000) {
    const out = [];
    if (!re || !text) return out;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null && out.length < limit) {
        if (m[0].length === 0) { re.lastIndex++; continue; }
        out.push([m.index, m.index + m[0].length]);
    }
    re.lastIndex = 0;
    return out;
}

function makeSnippet(text, ranges, ctxChars) {
    const [s0, e0] = ranges[0];
    const start = Math.max(0, s0 - ctxChars);
    const end = Math.min(text.length, e0 + ctxChars * 2);
    let html = start > 0 ? '… ' : '';
    let pos = start;
    for (const [a, b] of ranges) {
        if (a < pos) continue;
        if (b > end) break;
        html += escapeHtml(text.slice(pos, a)) + '<mark>' + escapeHtml(text.slice(a, b)) + '</mark>';
        pos = b;
    }
    html += escapeHtml(text.slice(pos, end)) + (end < text.length ? ' …' : '');
    return html.replace(/\s*\n\s*/g, ' ↵ ');
}

/** Whether the search options include this message (user, character, system / hidden). */
function includedByFilters(m, s) {
    if (!m || typeof m !== 'object') return false;
    if (m.is_system) return !!s.includeSystem;
    return m.is_user ? !!s.includeUser : !!s.includeChar;
}

/** Searches an array of chat messages. Index in the array == mesid in the DOM. */
function searchMessages(messages, re, s) {
    const results = [];
    if (!Array.isArray(messages)) return results;
    messages.forEach((m, i) => {
        if (!m || typeof m !== 'object') return;
        const isSystem = !!m.is_system;
        const isUser = !!m.is_user;
        if (isSystem && !s.includeSystem) return;
        if (!isSystem && isUser && !s.includeUser) return;
        if (!isSystem && !isUser && !s.includeChar) return;

        const text = String(m.mes ?? '');
        let ranges = findAll(text, re);
        let usedText = text;
        let swipe = null;
        if (!ranges.length && s.includeSwipes && Array.isArray(m.swipes)) {
            for (let k = 0; k < m.swipes.length; k++) {
                if (k === m.swipe_id) continue;
                const t = String(m.swipes[k] ?? '');
                const r = findAll(t, re);
                if (r.length) { ranges = r; usedText = t; swipe = k; break; }
            }
        }
        if (!ranges.length) return;
        results.push({
            mesId: i,
            name: m.name || (isUser ? 'You' : 'Character'),
            isUser,
            isSystem,
            date: m.send_date,
            count: ranges.length,
            swipe,
            snippet: makeSnippet(usedText, ranges, Number(s.snippetChars) || 60),
        });
    });
    return results;
}

function formatDate(value) {
    if (value === undefined || value === null || value === '') return '';
    try {
        const ctx = getCtx();
        if (typeof ctx.timestampToMoment === 'function') {
            const m = ctx.timestampToMoment(value);
            if (m && typeof m.isValid === 'function' && m.isValid()) return m.format('lll');
        }
    } catch { /* fall through */ }
    return String(value).slice(0, 24);
}

/* ------------------------------------------------------------------ */
/* 1. Preset dropdown search                                           */
/* ------------------------------------------------------------------ */

let presetPop = null;

function getPresetSelectors() {
    const extra = String(settings().extraSelectors || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((sel) => [sel, sel]);
    return [...PRESET_SELECTS, ...extra];
}

function ensurePresetButtons() {
    if (!settings().presetSearch) {
        document.querySelectorAll('.stps-preset-btn').forEach((b) => b.remove());
        return;
    }
    for (const [sel, label] of getPresetSelectors()) {
        let nodes;
        try { nodes = document.querySelectorAll(sel); } catch { continue; }
        nodes.forEach((select) => {
            if (!(select instanceof HTMLSelectElement)) return;
            if (select._stpsBtn && select._stpsBtn.isConnected) return;
            const btn = document.createElement('div');
            btn.className = 'menu_button menu_button_icon fa-solid fa-magnifying-glass stps-preset-btn';
            btn.title = `Search ${label}`;
            btn.setAttribute('role', 'button');
            btn.tabIndex = 0;
            const open = (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (presetPop && presetPop.select === select) { closePresetPicker(); return; }
                openPresetPicker(select, btn, label);
            };
            btn.addEventListener('click', open);
            btn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); });
            const next = select.nextElementSibling;
            const anchor = next && next.classList && next.classList.contains('select2-container') ? next : select;
            anchor.insertAdjacentElement('afterend', btn);
            select._stpsBtn = btn;
        });
    }
}

function closePresetPicker() {
    if (!presetPop) return;
    document.removeEventListener('pointerdown', presetPop.onOutside, true);
    document.removeEventListener('scroll', presetPop.onScroll, true);
    window.removeEventListener('resize', presetPop.onScroll);
    presetPop.el.remove();
    presetPop = null;
}

function openPresetPicker(select, anchor, label) {
    closePresetPicker();

    const el = document.createElement('div');
    el.className = 'stps-pop';
    el.innerHTML = `
        <div class="stps-pop-head">
            <input class="text_pole stps-input" type="search" autocomplete="off" spellcheck="false" placeholder="Search ${escapeHtml(label)}…">
            <span class="stps-pop-count"></span>
        </div>
        <div class="stps-pop-list" role="listbox"></div>`;
    document.body.appendChild(el);

    const input = el.querySelector('input');
    const list = el.querySelector('.stps-pop-list');
    const countEl = el.querySelector('.stps-pop-count');
    const options = Array.from(select.options)
        .map((o, i) => ({
            i,
            text: (o.textContent || '').trim(),
            group: o.parentElement && o.parentElement.tagName === 'OPTGROUP' ? o.parentElement.label : '',
            disabled: o.disabled,
        }))
        .filter((o) => o.text);

    let visible = [];
    let active = 0;

    const highlight = (text, ts) => {
        if (!ts.length) return escapeHtml(text);
        const re = new RegExp(ts.map(escapeRegex).join('|'), 'gi');
        const ranges = findAll(text, re);
        if (!ranges.length) return escapeHtml(text);
        let out = '';
        let pos = 0;
        for (const [a, b] of ranges) {
            out += escapeHtml(text.slice(pos, a)) + '<mark>' + escapeHtml(text.slice(a, b)) + '</mark>';
            pos = b;
        }
        return out + escapeHtml(text.slice(pos));
    };

    const render = () => {
        const ts = terms(input.value);
        visible = options.filter((o) => {
            const hay = (o.text + ' ' + o.group).toLowerCase();
            return ts.every((t) => hay.includes(t));
        });
        if (active >= visible.length) active = Math.max(0, visible.length - 1);
        countEl.textContent = `${visible.length}/${options.length}`;
        if (!visible.length) {
            list.innerHTML = '<div class="stps-empty">No matches</div>';
            return;
        }
        list.innerHTML = visible.map((o, idx) => `
            <div class="stps-pop-item${idx === active ? ' active' : ''}${o.i === select.selectedIndex ? ' selected' : ''}${o.disabled ? ' disabled' : ''}"
                 role="option" data-idx="${idx}">
                <span class="stps-pop-check fa-solid fa-check"></span>
                <span class="stps-pop-text">${highlight(o.text, ts)}</span>
                ${o.group ? `<span class="stps-pop-group">${escapeHtml(o.group)}</span>` : ''}
            </div>`).join('');
    };

    const scrollActive = () => {
        const item = list.querySelector('.stps-pop-item.active');
        if (item) item.scrollIntoView({ block: 'nearest' });
    };

    const choose = (o) => {
        if (!o || o.disabled) return;
        closePresetPicker();
        if (select.selectedIndex === o.i) return;
        select.selectedIndex = o.i;
        // A native bubbling event reaches jQuery handlers, delegated handlers and select2.
        select.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const position = () => {
        const r = anchor.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const width = Math.min(380, vw - 16);
        el.style.width = width + 'px';
        let left = r.right - width;
        left = Math.max(8, Math.min(left, vw - width - 8));
        el.style.left = left + 'px';
        const h = el.offsetHeight;
        let top = r.bottom + 4;
        if (top + h > vh - 8 && r.top - 4 - h > 8) top = r.top - 4 - h;
        top = Math.max(8, Math.min(top, vh - h - 8));
        el.style.top = top + 'px';
    };

    list.addEventListener('pointerdown', (e) => e.preventDefault()); // keep focus in the input
    list.addEventListener('click', (e) => {
        const item = e.target.closest('.stps-pop-item');
        if (item) choose(visible[Number(item.dataset.idx)]);
    });
    input.addEventListener('input', () => { active = 0; render(); position(); });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, visible.length - 1); render(); scrollActive(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); render(); scrollActive(); }
        else if (e.key === 'Enter') { e.preventDefault(); choose(visible[active]); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePresetPicker(); anchor.focus?.(); }
    });

    const onOutside = (e) => {
        if (!el.contains(e.target) && e.target !== anchor) closePresetPicker();
    };
    let raf = 0;
    const onScroll = (e) => {
        if (e && e.target && el.contains(e.target)) return;
        if (!anchor.isConnected) { closePresetPicker(); return; }
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(position);
    };
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);

    presetPop = { el, select, onOutside, onScroll };

    active = Math.max(0, options.findIndex((o) => o.i === select.selectedIndex));
    render();
    position();
    scrollActive();
    input.focus({ preventScroll: true });
}

/* ------------------------------------------------------------------ */
/* 2. Prompt Manager filter                                             */
/* ------------------------------------------------------------------ */

let promptFilterValue = '';

function ensurePromptFilter() {
    const s = settings();
    const list = document.getElementById('completion_prompt_manager_list');
    let box = document.getElementById('stps_prompt_filter');

    if (!s.promptFilter) {
        if (box) box.remove();
        document.querySelectorAll('.stps-pm-hidden').forEach((el) => el.classList.remove('stps-pm-hidden'));
        return;
    }
    if (!list) return;

    if (!box || box.nextElementSibling !== list) {
        if (box) box.remove();
        box = document.createElement('div');
        box.id = 'stps_prompt_filter';
        box.className = 'stps-filter-box';
        box.innerHTML = `
            <i class="fa-solid fa-filter"></i>
            <input class="text_pole stps-input" type="search" autocomplete="off" spellcheck="false" placeholder="Filter prompts (name or content)…">
            <span class="stps-filter-count"></span>`;
        const input = box.querySelector('input');
        input.value = promptFilterValue;
        input.addEventListener('input', () => { promptFilterValue = input.value; applyPromptFilter(); });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; promptFilterValue = ''; applyPromptFilter(); }
        });
        list.before(box);
    }
    applyPromptFilter();
}

function applyPromptFilter() {
    const list = document.getElementById('completion_prompt_manager_list');
    const box = document.getElementById('stps_prompt_filter');
    if (!list || !box) return;
    const s = settings();
    const ts = terms(promptFilterValue);
    let contentMap = new Map();
    if (s.promptContent) {
        try {
            const prompts = getCtx().chatCompletionSettings?.prompts;
            if (Array.isArray(prompts)) contentMap = new Map(prompts.map((p) => [p.identifier, `${p.name || ''}\n${p.content || ''}`]));
        } catch { /* ignore */ }
    }
    let total = 0;
    let shown = 0;
    list.querySelectorAll('li[data-pm-identifier]').forEach((li) => {
        total++;
        const id = li.getAttribute('data-pm-identifier') || '';
        const nameEl = li.querySelector('.completion_prompt_manager_prompt_name');
        const name = (nameEl ? nameEl.textContent : li.textContent) || '';
        const hay = `${name} ${id} ${contentMap.get(id) || ''}`.toLowerCase();
        const ok = !ts.length || ts.every((t) => hay.includes(t));
        li.classList.toggle('stps-pm-hidden', !ok);
        if (ok) shown++;
    });
    const countEl = box.querySelector('.stps-filter-count');
    const txt = ts.length ? `${shown}/${total}` : '';
    // Only write when it changes, so the MutationObserver does not loop.
    if (countEl && countEl.textContent !== txt) countEl.textContent = txt;
}

function watchPromptManager() {
    const root = document.getElementById('completion_prompt_manager');
    if (!root || root._stpsObserver) return;
    const obs = new MutationObserver(debounce(ensurePromptFilter, 60));
    obs.observe(root, { childList: true, subtree: true });
    root._stpsObserver = obs;
}

/* ------------------------------------------------------------------ */
/* 3. AI Response Configuration (left panel) settings filter           */
/* ------------------------------------------------------------------ */

let settingsFilterValue = '';

function ensureSettingsFilter() {
    const s = settings();
    const panel = document.getElementById('left-nav-panel');
    let box = document.getElementById('stps_settings_filter');
    if (!s.settingsFilter) {
        if (box) { settingsFilterValue = ''; applySettingsFilter(); box.remove(); }
        return;
    }
    if (!panel || box) return;
    const host = panel.querySelector('.scrollableInner') || panel;
    box = document.createElement('div');
    box.id = 'stps_settings_filter';
    box.className = 'stps-filter-box';
    box.innerHTML = `
        <i class="fa-solid fa-magnifying-glass"></i>
        <input class="text_pole stps-input" type="search" autocomplete="off" spellcheck="false" placeholder="Find a setting (e.g. temperature, top p, context)…">
        <span class="stps-filter-count"></span>`;
    const input = box.querySelector('input');
    const run = debounce(() => { settingsFilterValue = input.value; applySettingsFilter(); }, 120);
    input.addEventListener('input', run);
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; run.cancel(); settingsFilterValue = ''; applySettingsFilter(); }
    });
    host.prepend(box);
}

function applySettingsFilter() {
    const panel = document.getElementById('left-nav-panel');
    if (!panel) return;
    panel.querySelectorAll('.stps-sf-hidden').forEach((el) => el.classList.remove('stps-sf-hidden'));
    panel.querySelectorAll('.stps-force-open').forEach((el) => el.classList.remove('stps-force-open'));
    const countEl = document.querySelector('#stps_settings_filter .stps-filter-count');
    const ts = terms(settingsFilterValue);
    if (!ts.length) { if (countEl) countEl.textContent = ''; return; }

    const blocks = Array.from(panel.querySelectorAll('.range-block')).filter((b) => !b.closest('#stps_settings_filter'));
    const titleOf = (b) => {
        let t = b.getAttribute('title') || '';
        b.querySelectorAll('.range-block-title').forEach((el) => {
            if (el.closest('.range-block') === b) t += ' ' + (el.textContent || '') + ' ' + (el.getAttribute('title') || '');
        });
        return t.toLowerCase();
    };
    const matched = blocks.filter((b) => {
        const t = titleOf(b);
        return ts.every((x) => t.includes(x));
    });
    const keep = new Set();
    for (const m of matched) {
        keep.add(m);
        m.querySelectorAll('.range-block').forEach((d) => keep.add(d));
        let p = m.parentElement && m.parentElement.closest('.range-block');
        while (p && panel.contains(p)) { keep.add(p); p = p.parentElement && p.parentElement.closest('.range-block'); }
        let d = m.closest('.inline-drawer-content');
        while (d && panel.contains(d)) { d.classList.add('stps-force-open'); d = d.parentElement && d.parentElement.closest('.inline-drawer-content'); }
    }
    for (const b of blocks) if (!keep.has(b)) b.classList.add('stps-sf-hidden');
    const visibleCount = matched.filter((m) => m.offsetParent !== null).length;
    if (countEl) countEl.textContent = visibleCount ? String(visibleCount) : 'none';
}

/* ------------------------------------------------------------------ */
/* 4. Chat search panel                                                */
/* ------------------------------------------------------------------ */

const state = {
    panel: null,
    results: [],
    current: -1,
    searchToken: 0,
    lastChatKey: null,
    fileCache: new Map(),
};

function currentChatKey() {
    try {
        const ctx = getCtx();
        const id = typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx.chatId;
        return id ? `${ctx.groupId ? 'g' : 'c'}:${ctx.groupId || ctx.characters?.[ctx.characterId]?.avatar || ''}:${id}` : null;
    } catch { return null; }
}

function buildPanel() {
    if (state.panel) return state.panel;
    const s = settings();
    const el = document.createElement('div');
    el.id = 'stps_panel';
    el.className = 'stps-panel';
    el.hidden = true;
    el.innerHTML = `
        <div class="stps-row">
            <i class="fa-solid fa-magnifying-glass stps-dim"></i>
            <input id="stps_query" class="text_pole stps-input" type="search" autocomplete="off" spellcheck="false" placeholder="Search messages…">
            <span id="stps_count" class="stps-count"></span>
            <div id="stps_prev" class="menu_button menu_button_icon fa-solid fa-chevron-up" title="Previous result (Shift+Enter)"></div>
            <div id="stps_next" class="menu_button menu_button_icon fa-solid fa-chevron-down" title="Next result (Enter)"></div>
            <div id="stps_toggle_replace" class="menu_button menu_button_icon fa-solid fa-right-left" title="Replace"></div>
            <div id="stps_toggle_opts" class="menu_button menu_button_icon fa-solid fa-sliders" title="Search options"></div>
            <div id="stps_close" class="menu_button menu_button_icon fa-solid fa-xmark" title="Close (Esc)"></div>
        </div>
        <div id="stps_replace_box" class="stps-replace" hidden>
            <div class="stps-row">
                <i class="fa-solid fa-pen stps-dim"></i>
                <input id="stps_replace" class="text_pole stps-input" type="text" autocomplete="off" spellcheck="false" placeholder="Replace with…">
            </div>
            <div class="stps-replace-actions">
                <button type="button" id="stps_replace_one" class="menu_button stps-text-btn" title="Replace the selected match, then go to the next one">Replace</button>
                <button type="button" id="stps_replace_all" class="menu_button stps-text-btn" title="Replace every match in this chat">Replace all</button>
                <button type="button" id="stps_undo" class="menu_button stps-text-btn" title="Put back what the last replace changed" hidden><i class="fa-solid fa-rotate-left"></i> Undo</button>
            </div>
            <div id="stps_replace_note" class="stps-replace-note"></div>
        </div>
        <div id="stps_opts" class="stps-opts" hidden>
            <label class="stps-scope">Search in
                <select id="stps_scope" class="text_pole">
                    <option value="current">This chat</option>
                    <option value="all">All chats with this character / group</option>
                </select>
            </label>
            <div class="stps-checks">
                <label class="checkbox_label"><input type="checkbox" data-opt="caseSensitive">Match case</label>
                <label class="checkbox_label"><input type="checkbox" data-opt="wholeWord">Whole word</label>
                <label class="checkbox_label"><input type="checkbox" data-opt="useRegex">Regex</label>
                <label class="checkbox_label"><input type="checkbox" data-opt="newestFirst">Newest first</label>
                <label class="checkbox_label"><input type="checkbox" data-opt="includeUser">User messages</label>
                <label class="checkbox_label"><input type="checkbox" data-opt="includeChar">Character messages</label>
                <label class="checkbox_label"><input type="checkbox" data-opt="includeSystem">System / hidden</label>
                <label class="checkbox_label"><input type="checkbox" data-opt="includeSwipes">Other swipes</label>
            </div>
        </div>
        <div id="stps_status" class="stps-status"></div>
        <div id="stps_results" class="stps-results"></div>`;
    document.body.appendChild(el);
    state.panel = el;

    const q = el.querySelector('#stps_query');
    q.value = s.lastQuery || '';

    const runSoon = debounce(() => runSearch(), 250);
    q.addEventListener('input', () => {
        settings().lastQuery = q.value;
        saveSettings();
        runSoon();
    });
    q.addEventListener('keydown', async (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            if (runSoon.pending()) { runSoon.cancel(); await runSearch(); }
            step(e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape') {
            e.preventDefault();
            closePanel();
        }
    });
    el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && e.target !== q) { e.preventDefault(); closePanel(); }
    });

    el.querySelector('#stps_prev').addEventListener('click', () => step(-1));
    el.querySelector('#stps_next').addEventListener('click', () => step(1));
    el.querySelector('#stps_close').addEventListener('click', closePanel);
    el.querySelector('#stps_toggle_opts').addEventListener('click', () => {
        const opts = el.querySelector('#stps_opts');
        opts.hidden = !opts.hidden;
        el.querySelector('#stps_toggle_opts').classList.toggle('stps-on', !opts.hidden);
    });

    const replaceBox = el.querySelector('#stps_replace_box');
    const replaceInput = el.querySelector('#stps_replace');
    replaceInput.value = s.lastReplace || '';
    el.querySelector('#stps_toggle_replace').addEventListener('click', () => {
        replaceBox.hidden = !replaceBox.hidden;
        el.querySelector('#stps_toggle_replace').classList.toggle('stps-on', !replaceBox.hidden);
        if (!replaceBox.hidden) { updateReplaceUi(); replaceInput.focus(); }
    });
    replaceInput.addEventListener('input', () => { settings().lastReplace = replaceInput.value; saveSettings(); });
    replaceInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); replaceOne(); }
        else if (e.key === 'Escape') { e.preventDefault(); closePanel(); }
    });
    el.querySelector('#stps_replace_one').addEventListener('click', () => replaceOne());
    el.querySelector('#stps_replace_all').addEventListener('click', () => replaceAll());
    el.querySelector('#stps_undo').addEventListener('click', () => undoReplace());

    const scope = el.querySelector('#stps_scope');
    scope.value = s.scope === 'all' ? 'all' : 'current';
    scope.addEventListener('change', () => { settings().scope = scope.value; saveSettings(); runSearch(); });

    el.querySelectorAll('input[data-opt]').forEach((cb) => {
        cb.checked = !!s[cb.dataset.opt];
        cb.addEventListener('change', () => { settings()[cb.dataset.opt] = cb.checked; saveSettings(); runSearch(); });
    });

    el.querySelector('#stps_results').addEventListener('click', (e) => {
        const item = e.target.closest('.stps-result');
        if (item) goTo(Number(item.dataset.idx));
    });

    return el;
}

function openPanel(query) {
    if (!settings().chatSearch) { toast('info', 'Chat search is turned off in the extension settings.'); return; }
    const el = buildPanel();
    el.hidden = false;
    const q = el.querySelector('#stps_query');
    if (typeof query === 'string' && query.trim()) {
        q.value = query.trim();
        settings().lastQuery = q.value;
        saveSettings();
    }
    q.focus();
    q.select();
    runSearch();
}

function closePanel() {
    if (state.panel) state.panel.hidden = true;
    clearHighlight();
}

function togglePanel() {
    if (state.panel && !state.panel.hidden) closePanel();
    else openPanel();
}

function setStatus(html) {
    const st = state.panel?.querySelector('#stps_status');
    if (st && st.innerHTML !== html) st.innerHTML = html;
}

function updateCount() {
    const c = state.panel?.querySelector('#stps_count');
    if (!c) return;
    const n = state.results.length;
    c.textContent = n ? `${state.current >= 0 ? state.current + 1 : 0}/${n}` : (state.panel.querySelector('#stps_query').value ? '0' : '');
}

async function listChatsForScope() {
    const ctx = getCtx();
    const headers = ctx.getRequestHeaders();
    if (ctx.groupId) {
        const group = (ctx.groups || []).find((g) => String(g.id) === String(ctx.groupId));
        const ids = Array.isArray(group?.chats) ? group.chats : [];
        return ids.map((id) => ({ type: 'group', groupId: group.id, file: String(id), key: `g:${group.id}:${id}` }));
    }
    const ch = ctx.characters?.[ctx.characterId];
    if (!ch) return [];
    const res = await fetch('/api/characters/chats', {
        method: 'POST',
        headers,
        body: JSON.stringify({ avatar_url: ch.avatar, simple: true }),
    });
    if (!res.ok) throw new Error(`Could not list chats (HTTP ${res.status})`);
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    const names = [...new Set(data.map((x) => String(x?.file_name || '').replace(/\.jsonl$/i, '')).filter(Boolean))];
    return names.map((file) => ({ type: 'char', avatar: ch.avatar, chName: ch.name, file, key: `c:${ch.avatar}:${file}` }));
}

async function loadChatFile(entry) {
    if (state.fileCache.has(entry.key)) return state.fileCache.get(entry.key);
    const ctx = getCtx();
    const isGroup = entry.type === 'group';
    const res = await fetch(isGroup ? '/api/chats/group/get' : '/api/chats/get', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify(isGroup ? { id: entry.file } : { ch_name: entry.chName, file_name: entry.file, avatar_url: entry.avatar }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let data = await res.json();
    if (!Array.isArray(data)) data = [];
    // The first line of a chat file is a metadata header without "mes"; ST drops it when loading.
    if (data.length && data[0] && typeof data[0] === 'object' && !('mes' in data[0])) data = data.slice(1);
    state.fileCache.set(entry.key, data);
    return data;
}

async function runSearch() {
    const panel = state.panel;
    if (!panel || panel.hidden) return;
    const token = ++state.searchToken;
    const s = settings();
    const query = panel.querySelector('#stps_query').value;
    const resultsEl = panel.querySelector('#stps_results');

    // Remember the selected result so a refresh (new message, chat switch) keeps it selected.
    const prev = state.results[state.current];
    const prevId = prev ? `${prev.ck}#${prev.mesId}` : null;
    if (query !== state.lastSearchQuery) clearHighlight();
    state.lastSearchQuery = query;
    state.results = [];
    state.current = -1;

    if (!query) {
        resultsEl.innerHTML = '';
        setStatus('');
        updateCount();
        updateReplaceUi();
        return;
    }

    let re;
    try {
        re = buildMatcher(query, s);
    } catch (e) {
        resultsEl.innerHTML = '';
        setStatus(`<span class="stps-error">Invalid regex: ${escapeHtml(e.message)}</span>`);
        updateCount();
        return;
    }

    const ctx = getCtx();
    const max = Math.max(10, Number(s.maxResults) || 300);
    const liveKey = currentChatKey();
    let all = [];
    let truncated = false;

    if (s.scope === 'all' && (ctx.groupId || ctx.characterId !== undefined)) {
        let entries = [];
        try {
            setStatus('<i class="fa-solid fa-spinner fa-spin"></i> Listing chats…');
            entries = await listChatsForScope();
        } catch (e) {
            if (token !== state.searchToken) return;
            setStatus(`<span class="stps-error">${escapeHtml(e.message)}</span>`);
            return;
        }
        if (token !== state.searchToken) return;
        if (liveKey && !entries.some((e) => e.key === liveKey)) {
            entries.unshift({ key: liveKey, live: true, file: ctx.getCurrentChatId?.() || 'Current chat' });
        }
        let done = 0;
        let failed = 0;
        const perChat = new Map();
        const queue = entries.slice();
        const worker = async () => {
            while (queue.length) {
                const entry = queue.shift();
                try {
                    const msgs = entry.key === liveKey ? ctx.chat : await loadChatFile(entry);
                    perChat.set(entry.key, searchMessages(msgs, re, s).map((r) => ({ ...r, chat: entry, live: entry.key === liveKey, ck: entry.key })));
                } catch (e) {
                    failed++;
                    console.warn(LOG, 'could not read chat', entry.file, e);
                }
                done++;
                if (token === state.searchToken && done % 3 === 0) {
                    setStatus(`<i class="fa-solid fa-spinner fa-spin"></i> Searching ${done}/${entries.length} chats…`);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(4, entries.length || 1) }, worker));
        if (token !== state.searchToken) return;

        // Current chat first, then the others in the order the server listed them (newest file name last → reverse).
        const order = entries.map((e) => e.key);
        const sortedKeys = [liveKey, ...order.filter((k) => k !== liveKey).reverse()].filter((k) => perChat.has(k));
        for (const k of sortedKeys) {
            let list = perChat.get(k);
            if (s.newestFirst) list = list.slice().reverse();
            all.push(...list);
        }
        const chatsWithHits = sortedKeys.filter((k) => perChat.get(k).length).length;
        if (all.length > max) { all = all.slice(0, max); truncated = true; }
        setStatus(`${all.length}${truncated ? '+' : ''} result${all.length === 1 ? '' : 's'} in ${chatsWithHits} of ${entries.length} chat${entries.length === 1 ? '' : 's'}${failed ? ` · <span class="stps-error">${failed} could not be read</span>` : ''}`);
    } else {
        all = searchMessages(ctx.chat, re, s).map((r) => ({ ...r, live: true, chat: null, ck: liveKey }));
        if (s.newestFirst) all.reverse();
        if (all.length > max) { all = all.slice(0, max); truncated = true; }
        const total = all.reduce((n, r) => n + r.count, 0);
        setStatus(all.length ? `${total} match${total === 1 ? '' : 'es'} in ${all.length}${truncated ? '+' : ''} message${all.length === 1 ? '' : 's'}` : 'No matches in this chat');
    }

    state.results = all;
    if (prevId) state.current = all.findIndex((r) => `${r.ck}#${r.mesId}` === prevId);
    renderResults();
    updateCount();
    updateReplaceUi();
}

function renderResults() {
    const resultsEl = state.panel.querySelector('#stps_results');
    const multi = state.results.some((r) => r.chat);
    let lastChat = null;
    const html = [];
    state.results.forEach((r, idx) => {
        if (multi) {
            const key = r.live ? '__live__' : r.chat?.key;
            if (key !== lastChat) {
                lastChat = key;
                const label = r.live ? `${escapeHtml(r.chat?.file || 'Current chat')} <span class="stps-tag">current</span>` : escapeHtml(r.chat?.file || '');
                html.push(`<div class="stps-chat-head"><i class="fa-solid fa-comments"></i> ${label}</div>`);
            }
        }
        const role = r.isSystem ? '<span class="stps-badge sys">hidden/system</span>' : (r.isUser ? '<span class="stps-badge user">user</span>' : '<span class="stps-badge char">char</span>');
        html.push(`
            <div class="stps-result${idx === state.current ? ' active' : ''}" data-idx="${idx}" tabindex="0">
                <div class="stps-meta">
                    ${role}
                    <b class="stps-name">${escapeHtml(r.name)}</b>
                    <span class="stps-id">#${r.mesId}</span>
                    ${r.swipe !== null ? `<span class="stps-tag">swipe ${r.swipe + 1}</span>` : ''}
                    ${r.count > 1 ? `<span class="stps-tag">×${r.count}</span>` : ''}
                    <span class="stps-date">${escapeHtml(formatDate(r.date))}</span>
                </div>
                <div class="stps-snippet">${r.snippet}</div>
            </div>`);
    });
    resultsEl.innerHTML = html.join('');
}

function markActive() {
    const resultsEl = state.panel?.querySelector('#stps_results');
    if (!resultsEl) return;
    resultsEl.querySelectorAll('.stps-result.active').forEach((x) => x.classList.remove('active'));
    const item = resultsEl.querySelector(`.stps-result[data-idx="${state.current}"]`);
    if (item) {
        item.classList.add('active');
        item.scrollIntoView({ block: 'nearest' });
    }
    updateCount();
}

function step(dir) {
    const n = state.results.length;
    if (!n) return;
    const next = state.current < 0 ? (dir > 0 ? 0 : n - 1) : (state.current + dir + n) % n;
    goTo(next);
}

async function goTo(idx) {
    const r = state.results[idx];
    if (!r) return;
    state.current = idx;
    markActive();

    if (!r.live && r.chat) {
        try {
            setStatus(`<i class="fa-solid fa-spinner fa-spin"></i> Opening ${escapeHtml(r.chat.file)}…`);
            const ctx = getCtx();
            state.suppressRerun = true;
            if (r.chat.type === 'group') await ctx.openGroupChat(r.chat.groupId, r.chat.file);
            else await ctx.openCharacterChat(r.chat.file);
            await sleep(250);
        } catch (e) {
            state.suppressRerun = false;
            setStatus(`<span class="stps-error">Could not open that chat: ${escapeHtml(e.message || e)}</span>`);
            return;
        }
        state.suppressRerun = false;
        // Re-run so the opened chat becomes the live one; runSearch keeps this result selected.
        await runSearch();
        markActive();
    }

    let re = null;
    try { re = buildMatcher(state.panel.querySelector('#stps_query').value, settings()); } catch { /* ignore */ }
    await jumpToMessage(r.mesId, re);
}

/* ------------------------------------------------------------------ */
/* Replacing                                                           */
/* ------------------------------------------------------------------ */

/**
 * Builds the text a match is replaced with. With Regex on, the replacement can use
 * $1, $<name>, $& and $$ like JavaScript's String.replace; otherwise it is used as typed.
 */
function expandReplacement(replacement, match, useRegex) {
    if (!useRegex) return replacement;
    const groups = match.groups || {};
    return replacement.replace(/\$(\$|&|<([^>]*)>|(\d{1,2}))/g, (all, what, name, num) => {
        if (what === '$') return '$';
        if (what === '&') return match[0];
        if (name !== undefined) return groups[name] ?? '';
        let n = Number(num);
        // "$12" with only one group means group 1 followed by "2".
        if (n >= match.length && num.length === 2) {
            n = Number(num[0]);
            return n > 0 && n < match.length ? (match[n] ?? '') + num[1] : all;
        }
        return n > 0 && n < match.length ? (match[n] ?? '') : all;
    });
}

/** Replaces matches of re in text: all of them, or only the first when limit is 1. Returns the new text and how many changed. */
function replaceIn(text, re, replacement, useRegex, limit = Infinity) {
    let out = '';
    let pos = 0;
    let count = 0;
    re.lastIndex = 0;
    let m;
    while (count < limit && (m = re.exec(text)) !== null) {
        if (m[0].length === 0) { re.lastIndex++; continue; }
        out += text.slice(pos, m.index) + expandReplacement(replacement, m, useRegex);
        pos = m.index + m[0].length;
        count++;
    }
    re.lastIndex = 0;
    return { text: out + text.slice(pos), count };
}

function replaceInputs() {
    const panel = state.panel;
    const s = settings();
    const query = panel.querySelector('#stps_query').value;
    const replacement = panel.querySelector('#stps_replace').value;
    let re = null;
    try { re = buildMatcher(query, s); } catch { re = null; }
    return { s, query, replacement, re };
}

/** The live chat's results, which are the only ones replace can change. */
function liveResults() {
    return state.results.filter((r) => r.live);
}

function updateReplaceUi() {
    const panel = state.panel;
    if (!panel) return;
    const box = panel.querySelector('#stps_replace_box');
    if (box.hidden) return;
    const live = liveResults();
    const others = state.results.length - live.length;
    const total = live.reduce((n, r) => n + r.count, 0);
    panel.querySelector('#stps_replace_one').disabled = !live.length;
    panel.querySelector('#stps_replace_all').disabled = !live.length;
    panel.querySelector('#stps_replace_all').textContent = total ? `Replace all (${total})` : 'Replace all';
    const undo = panel.querySelector('#stps_undo');
    undo.hidden = !(state.undo && state.undo.chatKey === currentChatKey());
    const note = panel.querySelector('#stps_replace_note');
    const notes = [];
    if (others) notes.push('Replace only changes this chat. Open another chat to replace there.');
    if (settings().useRegex) notes.push('Regex is on: use $1, $2… for groups and $& for the whole match.');
    note.textContent = notes.join(' ');
    note.hidden = !notes.length;
}

/** Remembers a message as it was, once per replace, so Undo can put it back. */
function snapshot(undo, mesId) {
    if (undo.items.has(mesId)) return;
    const m = getCtx().chat[mesId];
    undo.items.set(mesId, {
        mes: m.mes,
        swipes: Array.isArray(m.swipes) ? m.swipes.slice() : undefined,
        displayText: m.extra?.display_text,
    });
}

/**
 * Changes one message: its shown text, plus its other swipes when "Other swipes" is on.
 * limit 1 changes only the first match (in the shown text if it has one, else in the first swipe that does).
 */
function replaceInMessage(mesId, re, replacement, s, undo, limit = Infinity) {
    const m = getCtx().chat[mesId];
    if (!m || typeof m !== 'object') return 0;
    let changed = 0;
    const shown = replaceIn(String(m.mes ?? ''), re, replacement, s.useRegex, limit);
    if (shown.count) {
        snapshot(undo, mesId);
        m.mes = shown.text;
        if (Array.isArray(m.swipes) && Number.isInteger(m.swipe_id) && m.swipe_id in m.swipes) m.swipes[m.swipe_id] = m.mes;
        changed += shown.count;
    }
    if (s.includeSwipes && Array.isArray(m.swipes)) {
        for (let k = 0; k < m.swipes.length && changed < limit; k++) {
            if (k === m.swipe_id) continue;
            const other = replaceIn(String(m.swipes[k] ?? ''), re, replacement, s.useRegex, limit - changed);
            if (!other.count) continue;
            snapshot(undo, mesId);
            m.swipes[k] = other.text;
            changed += other.count;
        }
    }
    return changed;
}

/** Shows the changed messages, tells other extensions, and saves the chat. */
async function commitMessages(ids) {
    const ctx = getCtx();
    const ev = getEventTypes();
    state.suppressRerun = true;
    try {
        for (const id of ids) {
            const m = ctx.chat[id];
            if (!m) continue;
            // The text other extensions showed in place of the message is out of date now.
            if (m.extra && typeof m.extra === 'object') delete m.extra.display_text;
            try { if (ev.MESSAGE_EDITED) await ctx.eventSource.emit(ev.MESSAGE_EDITED, id); } catch (e) { console.warn(LOG, e); }
            try { if (getMesEl(id) && typeof ctx.updateMessageBlock === 'function') ctx.updateMessageBlock(id, m); } catch (e) { console.warn(LOG, e); }
            try { if (ev.MESSAGE_UPDATED) await ctx.eventSource.emit(ev.MESSAGE_UPDATED, id); } catch (e) { console.warn(LOG, e); }
        }
        await ctx.saveChat();
    } finally {
        state.suppressRerun = false;
    }
}

function newUndo() {
    return { chatKey: currentChatKey(), items: new Map() };
}

/** Replaces the first match in the selected result's message, then selects the next match. */
async function replaceOne() {
    if (state.replacing) return;
    const { s, replacement, re } = replaceInputs();
    if (!re) return;
    const live = liveResults();
    if (!live.length) return;
    let r = state.results[state.current];
    if (!r || !r.live) r = live[0];
    const idx = state.results.indexOf(r);

    state.replacing = true;
    try {
        // A single replace adds to the last one's undo while you stay in the same chat.
        const undo = state.undo && state.undo.chatKey === currentChatKey() && state.undo.single ? state.undo : { ...newUndo(), single: true };
        const n = replaceInMessage(r.mesId, re, replacement, s, undo, 1);
        if (!n) { await runSearch(); return; }
        state.undo = undo;
        await commitMessages([r.mesId]);
        await runSearch();
        // Stay on this message while it still has matches; otherwise move on to the one that took its place.
        if (state.current < 0 && state.results.length) state.current = Math.min(idx, state.results.length - 1);
        markActive();
        if (state.current >= 0) {
            const next = state.results[state.current];
            if (next.live) await jumpToMessage(next.mesId, re);
        }
    } catch (e) {
        console.error(LOG, e);
        toast('error', `Could not replace: ${e.message || e}`);
    } finally {
        state.replacing = false;
        updateReplaceUi();
    }
}

/** Replaces every match in the current chat, after asking. */
async function replaceAll() {
    if (state.replacing) return;
    const { s, query, replacement, re } = replaceInputs();
    if (!re) return;
    const ctx = getCtx();
    // Every match in the chat, not only the results shown (those stop at the result limit).
    const hits = searchMessages(ctx.chat, re, { ...s, includeSwipes: false });
    let total = hits.reduce((n, r) => n + r.count, 0);
    let swipeHits = 0;
    if (s.includeSwipes) {
        for (const m of ctx.chat) {
            if (!includedByFilters(m, s) || !Array.isArray(m.swipes)) continue;
            m.swipes.forEach((t, k) => { if (k !== m.swipe_id) swipeHits += findAll(String(t ?? ''), re).length; });
        }
    }
    total += swipeHits;
    if (!total) { toast('info', 'Nothing to replace in this chat.'); return; }

    const what = `<b>${total}</b> match${total === 1 ? '' : 'es'} of <q>${escapeHtml(query)}</q>`;
    const withWhat = replacement ? `with <q>${escapeHtml(replacement)}</q>` : 'with nothing (they will be deleted)';
    const message = `<h3>Replace all?</h3><p>This changes ${what} in this chat ${withWhat}${swipeHits ? `, including ${swipeHits} in other swipes` : ''}.</p><p>You can undo it from the search panel until you replace again.</p>`;
    let ok = false;
    try {
        if (ctx.Popup && ctx.POPUP_TYPE) ok = await new ctx.Popup(message, ctx.POPUP_TYPE.CONFIRM, '', { okButton: 'Replace all', cancelButton: 'Cancel' }).show();
        else ok = window.confirm(`Replace ${total} matches in this chat?`);
    } catch { ok = window.confirm(`Replace ${total} matches in this chat?`); }
    if (!ok) return;

    state.replacing = true;
    try {
        const undo = newUndo();
        const ids = [];
        let done = 0;
        for (let i = 0; i < ctx.chat.length; i++) {
            // Same message filters as the search (user, character, system).
            if (!includedByFilters(ctx.chat[i], s)) continue;
            const n = replaceInMessage(i, re, replacement, s, undo);
            if (n) { ids.push(i); done += n; }
        }
        state.undo = undo;
        await commitMessages(ids);
        toast('success', `Replaced ${done} match${done === 1 ? '' : 'es'} in ${ids.length} message${ids.length === 1 ? '' : 's'}.`);
        clearHighlight();
        await runSearch();
    } catch (e) {
        console.error(LOG, e);
        toast('error', `Could not replace: ${e.message || e}`);
    } finally {
        state.replacing = false;
        updateReplaceUi();
    }
}

/** Puts back every message the last replace changed. */
async function undoReplace() {
    const undo = state.undo;
    if (!undo || undo.chatKey !== currentChatKey() || state.replacing) return;
    const ctx = getCtx();
    state.replacing = true;
    try {
        const ids = [];
        for (const [id, before] of undo.items) {
            const m = ctx.chat[id];
            if (!m) continue;
            m.mes = before.mes;
            if (before.swipes) m.swipes = before.swipes.slice();
            ids.push(id);
        }
        state.undo = null;
        await commitMessages(ids);
        // Restore other extensions' display text after the edit events have run.
        for (const [id, before] of undo.items) {
            const m = ctx.chat[id];
            if (m && before.displayText !== undefined) {
                m.extra = m.extra && typeof m.extra === 'object' ? m.extra : {};
                m.extra.display_text = before.displayText;
                try { if (getMesEl(id)) ctx.updateMessageBlock(id, m); } catch { /* shown as plain text */ }
            }
        }
        if (undo.items.size && [...undo.items.values()].some((b) => b.displayText !== undefined)) await ctx.saveChat();
        toast('success', `Put back ${ids.length} message${ids.length === 1 ? '' : 's'}.`);
        await runSearch();
    } catch (e) {
        console.error(LOG, e);
        toast('error', `Could not undo: ${e.message || e}`);
    } finally {
        state.replacing = false;
        updateReplaceUi();
    }
}

/* ------------------------------------------------------------------ */
/* Jumping and highlighting                                            */
/* ------------------------------------------------------------------ */

const getMesEl = (id) => document.querySelector(`#chat .mes[mesid="${id}"]`);

async function ensureRendered(mesId) {
    let el = getMesEl(mesId);
    if (el) return el;
    const ctx = getCtx();

    // SillyTavern 1.13+ has /chat-jump, which loads older messages as needed.
    const hasChatJump = !!ctx.SlashCommandParser?.commands?.['chat-jump'];
    if (hasChatJump && typeof ctx.executeSlashCommandsWithOptions === 'function') {
        try {
            await ctx.executeSlashCommandsWithOptions(`/chat-jump ${mesId}`, { handleParserErrors: true, handleExecutionErrors: true });
        } catch (e) { console.debug(LOG, '/chat-jump failed', e); }
        for (let i = 0; i < 20 && !el; i++) { await sleep(50); el = getMesEl(mesId); }
        if (el) return el;
    }

    // Fallback for older versions: press "Show more messages" until the message is rendered.
    for (let guard = 0; guard < 500 && !el; guard++) {
        const btn = document.getElementById('show_more_messages');
        if (!btn) break;
        const before = document.querySelectorAll('#chat .mes').length;
        btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        btn.click();
        let waited = 0;
        while (document.querySelectorAll('#chat .mes').length === before && waited < 60) { await sleep(50); waited++; }
        if (document.querySelectorAll('#chat .mes').length === before) break;
        el = getMesEl(mesId);
    }
    return el;
}

async function jumpToMessage(mesId, re) {
    const ctx = getCtx();
    if (!Array.isArray(ctx.chat) || mesId < 0 || mesId >= ctx.chat.length) {
        toast('warning', `Message #${mesId} is not in this chat any more.`);
        return;
    }
    const el = await ensureRendered(mesId);
    if (!el) {
        toast('warning', `Could not display message #${mesId}.`);
        return;
    }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('stps-flash');
    void el.offsetWidth; // restart the animation
    el.classList.add('stps-flash');
    setTimeout(() => el.classList.remove('stps-flash'), 2200);
    highlightIn(el, re);
}

function highlightIn(el, re) {
    clearHighlight();
    if (!re || typeof Highlight === 'undefined' || !window.CSS || !CSS.highlights) return;
    const root = el.querySelector('.mes_text') || el;
    const ranges = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
        for (const [a, b] of findAll(node.nodeValue, re, 200)) {
            const r = new Range();
            r.setStart(node, a);
            r.setEnd(node, b);
            ranges.push(r);
        }
    }
    if (ranges.length) CSS.highlights.set('stps-match', new Highlight(...ranges));
}

function clearHighlight() {
    try { if (window.CSS && CSS.highlights) CSS.highlights.delete('stps-match'); } catch { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* Settings panel, menu entry, hotkey, slash command, events           */
/* ------------------------------------------------------------------ */

function addSettingsUi() {
    if (document.getElementById('stps_settings')) return;
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return;
    const s = settings();
    const wrap = document.createElement('div');
    wrap.id = 'stps_settings';
    wrap.className = 'stps-settings';
    wrap.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Preset &amp; Chat Search</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content"><div class="stps-settings-body">
                <label class="checkbox_label"><input type="checkbox" data-set="presetSearch">Search button next to preset dropdowns</label>
                <label class="checkbox_label"><input type="checkbox" data-set="promptFilter">Filter box in the Prompt Manager</label>
                <label class="checkbox_label stps-indent"><input type="checkbox" data-set="promptContent">Also match prompt contents, not just names</label>
                <label class="checkbox_label"><input type="checkbox" data-set="settingsFilter">Setting finder at the top of the AI Response Configuration panel</label>
                <label class="checkbox_label"><input type="checkbox" data-set="chatSearch">Chat search (wand menu and /chatsearch)</label>
                <label class="checkbox_label stps-indent"><input type="checkbox" data-set="hotkey">Open chat search with Ctrl+Shift+F</label>
                <div class="stps-set-row">
                    <label for="stps_max">Max results</label>
                    <input id="stps_max" class="text_pole" type="number" min="10" max="5000" step="10" data-num="maxResults">
                    <label for="stps_snip">Snippet context (chars)</label>
                    <input id="stps_snip" class="text_pole" type="number" min="10" max="400" step="10" data-num="snippetChars">
                </div>
                <label for="stps_extra">Extra dropdowns to make searchable (one CSS selector per line, e.g. <code>#themes</code>)</label>
                <textarea id="stps_extra" class="text_pole" rows="3" placeholder="#themes&#10;#world_editor_select"></textarea>
                <div class="menu_button" id="stps_open_btn"><i class="fa-solid fa-magnifying-glass"></i>&nbsp;Open chat search</div>
            </div></div>
        </div>`;
    wrap.querySelector('.stps-settings-body').append(buildStarkitLookControls());
    host.appendChild(wrap);

    wrap.querySelectorAll('input[data-set]').forEach((cb) => {
        cb.checked = !!s[cb.dataset.set];
        cb.addEventListener('change', () => {
            settings()[cb.dataset.set] = cb.checked;
            saveSettings();
            refreshAll();
        });
    });
    wrap.querySelectorAll('input[data-num]').forEach((inp) => {
        inp.value = s[inp.dataset.num];
        inp.addEventListener('change', () => {
            const v = Number(inp.value);
            if (Number.isFinite(v) && v > 0) { settings()[inp.dataset.num] = v; saveSettings(); runSearch(); }
        });
    });
    const extra = wrap.querySelector('#stps_extra');
    extra.value = s.extraSelectors || '';
    extra.addEventListener('change', () => { settings().extraSelectors = extra.value; saveSettings(); ensurePresetButtons(); });
    wrap.querySelector('#stps_open_btn').addEventListener('click', () => openPanel());
}

function addWandMenuItem() {
    const menu = document.getElementById('extensionsMenu');
    const existing = document.getElementById('stps_wand_item');
    if (!settings().chatSearch) { if (existing) existing.remove(); return; }
    if (!menu || existing) return;
    const item = document.createElement('div');
    item.id = 'stps_wand_item';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.title = 'Search this chat and jump to messages';
    item.innerHTML = '<div class="fa-solid fa-magnifying-glass extensionsMenuExtensionButton"></div><span>Search Chat</span>';
    item.addEventListener('click', () => openPanel());
    menu.appendChild(item);
}

function onGlobalKeydown(e) {
    // Esc closes the panel when focus is inside it or nowhere in particular (e.g. after a result re-rendered).
    if (e.key === 'Escape' && state.panel && !state.panel.hidden) {
        const a = document.activeElement;
        if (!a || a === document.body || state.panel.contains(a)) { e.preventDefault(); closePanel(); return; }
    }
    const s = settings();
    if (!s.chatSearch || !s.hotkey) return;
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === 'F' || e.key === 'f' || e.code === 'KeyF')) {
        e.preventDefault();
        togglePanel();
    }
}

function registerSlashCommand() {
    const ctx = getCtx();
    const callback = async (_args, value) => {
        openPanel(Array.isArray(value) ? value.join(' ') : String(value ?? ''));
        return '';
    };
    try {
        if (ctx.SlashCommandParser?.addCommandObject && ctx.SlashCommand?.fromProps) {
            const unnamed = [];
            if (ctx.SlashCommandArgument?.fromProps && ctx.ARGUMENT_TYPE) {
                unnamed.push(ctx.SlashCommandArgument.fromProps({
                    description: 'text to search for',
                    typeList: [ctx.ARGUMENT_TYPE.STRING],
                    isRequired: false,
                }));
            }
            ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({
                name: 'chatsearch',
                aliases: ['csearch'],
                callback,
                returns: 'nothing',
                unnamedArgumentList: unnamed,
                helpString: 'Opens the chat search panel, optionally searching for the given text. Example: <code>/chatsearch dragon</code>',
            }));
        } else if (typeof ctx.registerSlashCommand === 'function') {
            ctx.registerSlashCommand('chatsearch', callback, ['csearch'], 'Opens the chat search panel.');
        }
    } catch (e) {
        console.warn(LOG, 'could not register /chatsearch', e);
    }
}

function refreshAll() {
    try { ensurePresetButtons(); } catch (e) { console.warn(LOG, e); }
    try { watchPromptManager(); ensurePromptFilter(); } catch (e) { console.warn(LOG, e); }
    try { ensureSettingsFilter(); } catch (e) { console.warn(LOG, e); }
    try { addWandMenuItem(); } catch (e) { console.warn(LOG, e); }
    if (!settings().chatSearch) closePanel();
}

function bindEvents() {
    const ctx = getCtx();
    const ev = getEventTypes();
    const es = ctx.eventSource;
    if (!es || typeof es.on !== 'function') return;

    const rerun = debounce(() => {
        if (state.panel && !state.panel.hidden && !state.suppressRerun) runSearch();
    }, 400);

    const on = (name, fn) => { if (name) es.on(name, fn); };

    on(ev.APP_READY, () => refreshAll());
    on(ev.SETTINGS_LOADED, () => refreshAll());
    on(ev.MAIN_API_CHANGED, () => setTimeout(refreshAll, 50));
    on(ev.PRESET_CHANGED, () => setTimeout(refreshAll, 50));
    on(ev.CHAT_CHANGED, () => {
        // The chat we just left may have changed while it was open: drop its cached copy.
        if (state.lastChatKey) state.fileCache.delete(state.lastChatKey);
        state.lastChatKey = currentChatKey();
        clearHighlight();
        rerun();
    });
    for (const name of ['MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_UPDATED']) {
        on(ev[name], () => rerun());
    }
}

/* ---------- Starkit look ----------
 * Three looks: Space Age (the default), Cosmic Arcade, and Classic, which follows your
 * SillyTavern theme. This extension has two choices of its own, which change only this extension:
 *   panelStyle  its settings panel
 *   style       everything outside it (the search panel, preset popover and filter boxes)
 * They are saved in extensionSettings.starkit.ships.stps. The Starkit Hangar's choices are
 * saved at the top of extensionSettings.starkit and set every Starkit extension at once: they
 * clear each extension's own choice, and a choice left unset here follows the Hangar.
 * Cosmic Arcade is built on Space Age: both put the Space Age class on <body>, and Arcade adds
 * its own class, which recolours and reshapes the Space Age rules.
 * Every copy of the controls listens for "starkit:look" to stay in step. */
const STARKIT_ID = 'stps';
const STARKIT_LOOKS = [
    { key: 'panelStyle', cls: 'stps-space-age-panels', arcade: 'stps-arcade-panels', label: 'Settings panel', hint: 'These settings' },
    { key: 'style', cls: 'stps-space-age', arcade: 'stps-arcade', label: 'Outside the panel', hint: 'The search panel, preset popover and filter boxes' },
];
const STARKIT_THEMES = [
    { value: 'space-age', name: 'Space Age', note: "Retro '72 sunset stripes" },
    { value: 'arcade', name: 'Cosmic Arcade', note: 'Neon, pixel type and scanlines' },
    { value: 'classic', name: 'Classic', note: 'Follows your SillyTavern theme' },
];

function normalizeStarkitLook(value) {
    return value === 'classic' || value === 'arcade' ? value : 'space-age';
}

function getStarkitLook(key) {
    const all = SillyTavern.getContext().extensionSettings?.starkit ?? {};
    const own = all.ships?.[STARKIT_ID] ?? {};
    // Before there were two switches, "style" set both; the panels follow it until set on their own.
    const value = own[key] ?? (key === 'panelStyle' ? (all.panelStyle ?? all.style) : all.style);
    return normalizeStarkitLook(value);
}

function applyStarkitStyle() {
    try {
        for (const look of STARKIT_LOOKS) {
            const value = getStarkitLook(look.key);
            document.body.classList.toggle(look.cls, value !== 'classic');
            document.body.classList.toggle(look.arcade, value === 'arcade');
        }
    } catch { /* keep the current look */ }
}

// The Hangar, or this extension's own controls, changed a look.
document.addEventListener('starkit:look', applyStarkitStyle);

function setStarkitLook(key, value) {
    const c = SillyTavern.getContext();
    const isObject = v => v && typeof v === 'object';
    if (!isObject(c.extensionSettings.starkit)) c.extensionSettings.starkit = {};
    const all = c.extensionSettings.starkit;
    if (!isObject(all.ships)) all.ships = {};
    if (!isObject(all.ships[STARKIT_ID])) all.ships[STARKIT_ID] = {};
    all.ships[STARKIT_ID][key] = normalizeStarkitLook(value);
    c.saveSettingsDebounced();
    document.dispatchEvent(new CustomEvent('starkit:look'));
}

/** Three colour dots that preview a look. */
function starkitSwatch(value) {
    return `<span class="starkit-sw starkit-sw-${value}" aria-hidden="true"><i></i><i></i><i></i></span>`;
}

/** The two Look dropdowns, ready to drop into a settings drawer. */
function buildStarkitLookControls() {
    const box = document.createElement('div');
    box.className = 'starkit-look';
    let openKey = null;
    const paint = () => {
        box.innerHTML = '<div class="starkit-look-title">Look <small>this extension only</small></div>' + STARKIT_LOOKS.map(look => {
            const current = getStarkitLook(look.key);
            const theme = STARKIT_THEMES.find(t => t.value === current);
            const open = openKey === look.key;
            const options = STARKIT_THEMES.map(t => `
                <button type="button" role="option" class="starkit-dd-opt${t.value === current ? ' is-on' : ''}" data-key="${look.key}" data-value="${t.value}" aria-selected="${t.value === current}">
                    ${starkitSwatch(t.value)}<span class="starkit-dd-text"><b>${t.name}</b><small>${t.note}</small></span><i class="fa-solid fa-check starkit-dd-check" aria-hidden="true"></i>
                </button>`).join('');
            return `<div class="starkit-look-row">
                <div class="starkit-look-text"><span>${look.label}</span><small>${look.hint}</small></div>
                <div class="starkit-dd${open ? ' is-open' : ''}">
                    <button type="button" class="starkit-dd-btn" data-toggle="${look.key}" aria-haspopup="listbox" aria-expanded="${open}" aria-label="${look.label}: ${theme.name}">
                        ${starkitSwatch(current)}<span class="starkit-dd-name">${theme.name}</span><i class="fa-solid fa-chevron-down starkit-dd-chev" aria-hidden="true"></i>
                    </button>
                    <div class="starkit-dd-menu" role="listbox" aria-label="${look.label}"${open ? '' : ' hidden'}>${options}</div>
                </div>
            </div>`;
        }).join('');
    };
    box.addEventListener('click', event => {
        const toggle = event.target.closest('.starkit-dd-btn');
        if (toggle) {
            openKey = openKey === toggle.dataset.toggle ? null : toggle.dataset.toggle;
            paint();
            box.querySelector('.starkit-dd.is-open .starkit-dd-opt.is-on')?.focus();
            return;
        }
        const option = event.target.closest('.starkit-dd-opt');
        if (option) {
            openKey = null;
            setStarkitLook(option.dataset.key, option.dataset.value);
            box.querySelector(`.starkit-dd-btn[data-toggle="${option.dataset.key}"]`)?.focus();
        }
    });
    box.addEventListener('keydown', event => {
        if (event.key === 'Escape' && openKey) {
            const key = openKey;
            openKey = null;
            paint();
            box.querySelector(`.starkit-dd-btn[data-toggle="${key}"]`)?.focus();
            event.stopPropagation();
        }
    });
    // A tap anywhere else closes an open list.
    document.addEventListener('click', event => {
        // A tap on this box's own button redraws it, so its target is no longer on the page: skip those.
        if (openKey && event.target.isConnected && !box.contains(event.target)) { openKey = null; paint(); }
    });
    document.addEventListener('starkit:look', paint);
    paint();
    return box;
}

function boot() {
    try {
        applyStarkitStyle();
        settings();
        addSettingsUi();
        refreshAll();
        bindEvents();
        registerSlashCommand();
        document.addEventListener('keydown', onGlobalKeydown);
        state.lastChatKey = currentChatKey();
        // Some dropdowns (connection profiles, extra selectors) appear after other extensions load.
        setInterval(() => {
            try {
                ensurePresetButtons();
                watchPromptManager();
                ensureSettingsFilter();
                addWandMenuItem();
            } catch { /* ignore */ }
        }, 2500);
        console.log(LOG, 'loaded');
    } catch (e) {
        console.error(LOG, 'failed to initialise', e);
    }
}

// A plain (non-async) callback works with every jQuery version; fall back to DOM events without jQuery.
if (typeof window.jQuery === 'function') {
    window.jQuery(() => boot());
} else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
    boot();
}
