// Selective Chat Export for SillyTavern
// Opens a picker listing every message in the current chat, lets you choose which
// ones to keep, and downloads them as a plain .txt file.

const MODULE_NAME = 'selective_chat_export';

const defaultSettings = {
    includeNames: true,
    includeTimestamps: false,
    includeNumbers: false,
    stripHtml: true,
    hideSystem: true,
    includeScSummary: false,
    separator: 'blank', // 'blank' | 'line' | 'none'
    newestFirst: false, // message order in the on-screen list only (file is always oldest → newest)
    // Saved "remove text between tags" rules. Each: { id, start, end, enabled }
    excludeRules: [],
};

function ctx() {
    return SillyTavern.getContext();
}

function getSettings() {
    const { extensionSettings } = ctx();
    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    for (const key of Object.keys(defaultSettings)) {
        if (extensionSettings[MODULE_NAME][key] === undefined) {
            extensionSettings[MODULE_NAME][key] = structuredClone(defaultSettings[key]);
        }
    }
    if (!Array.isArray(extensionSettings[MODULE_NAME].excludeRules)) {
        extensionSettings[MODULE_NAME].excludeRules = [];
    }
    return extensionSettings[MODULE_NAME];
}

function saveSettings() {
    ctx().saveSettingsDebounced();
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function stripHtml(text) {
    // Turn <br> and block closers into line breaks, then drop remaining tags.
    let out = String(text ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, '');
    const ta = document.createElement('textarea');
    ta.innerHTML = out; // decodes &amp; etc.
    return ta.value.replace(/\n{3,}/g, '\n\n').trim();
}

// ─── Message classification ──────────────────────────────────────────
// SillyTavern's /hide (used by you AND by Summaryception) works by setting
// is_system = true on an ordinary message. So is_system alone does NOT mean
// "system message". We split messages into:
//   • ghosted  – hidden by Summaryception (extra.sc_ghosted === true)
//   • hidden   – hidden by you with /hide or the eye icon
//   • system   – genuine SillyTavern system notices (help text, errors, etc.)
//   • normal   – everything else
// This extension never changes any of these flags; it only reads them.

const ST_SYSTEM_NAME = 'SillyTavern System';

function isSummaryceptionGhost(msg) {
    return msg?.extra?.sc_ghosted === true;
}

function isRealSystemMessage(msg) {
    if (!msg || isSummaryceptionGhost(msg)) return false;
    if (!msg.is_system) return false;
    if (msg.name === ST_SYSTEM_NAME) return true;
    // ST's built-in system notices carry an extra.type (help, generic, etc.).
    // Narrator (/sys) messages also use extra.type, but those are story content.
    const type = msg.extra?.type;
    return Boolean(type) && type !== 'narrator';
}

function isUserHidden(msg) {
    return Boolean(msg?.is_system || msg?.is_hidden) && !isSummaryceptionGhost(msg) && !isRealSystemMessage(msg);
}

// Kept for the "hide system messages" option: only real system notices.
function isSystemMessage(msg) {
    return isRealSystemMessage(msg);
}

// ─── Summaryception summary (read-only) ──────────────────────────────
// Summaryception stores snippets in chatMetadata.summaryception.layers.
// Order matches its own injection: deepest (oldest, most compressed) layer
// first, layer 0 (most recent detail) last.
function getSummaryceptionSnippets() {
    try {
        const store = ctx().chatMetadata?.summaryception;
        const layers = Array.isArray(store?.layers) ? store.layers : [];
        const snippets = [];
        for (let i = layers.length - 1; i >= 0; i--) {
            const layer = layers[i];
            if (!Array.isArray(layer)) continue;
            for (const sn of layer) {
                const text = typeof sn === 'string' ? sn : sn?.text;
                if (text && String(text).trim()) snippets.push(String(text).trim());
            }
        }
        return snippets;
    } catch {
        return [];
    }
}

function buildSummaryceptionBlock() {
    const snippets = getSummaryceptionSnippets();
    if (!snippets.length) return '';
    return '=== Story summary (Summaryception) ===\n'
        + snippets.map((t, i) => `${i + 1}. ${t}`).join('\n')
        + '\n=== End of summary ===\n\n';
}

function getChatTitle() {
    const c = ctx();
    try {
        if (c.groupId) {
            const group = c.groups?.find(g => g.id === c.groupId);
            if (group?.name) return group.name;
        }
        if (c.characterId !== undefined && c.characters?.[c.characterId]?.name) {
            return c.characters[c.characterId].name;
        }
    } catch { /* ignore */ }
    return 'chat';
}

function safeFilename(name) {
    return String(name).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'chat';
}

function defaultFilename() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
    return `${safeFilename(getChatTitle())}_${stamp}`;
}

// ─── "Remove text between tags" rules ───────────────────────────────
// Each enabled rule removes its start tag, its end tag and everything
// between them, in every exported message. Tags are matched as plain
// text (not regex) and capitals are ignored, so [plan] also matches [PLAN].
// A start tag with no end tag after it is left alone, so a missing
// closing tag can't wipe out the rest of a message.

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getActiveRules(settings) {
    return (settings.excludeRules || []).filter(r => r && r.enabled && r.start && r.end);
}

function applyExcludeRules(text, settings) {
    let out = String(text ?? '');
    const rules = getActiveRules(settings);
    if (!rules.length) return out;
    for (const rule of rules) {
        const re = new RegExp(`${escapeRegex(rule.start)}[\\s\\S]*?${escapeRegex(rule.end)}`, 'gi');
        out = out.replace(re, '');
    }
    // Tidy up the gaps left behind.
    return out
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

// Suggest a closing tag from an opening one: [plan] → [/plan], <think> → </think>, {x} → {/x}
function suggestEndTag(start) {
    const s = String(start || '').trim();
    const m = s.match(/^([[<{(])\s*([^\]>})\s/]+)([^\]>})]*)([\]>})])$/);
    if (!m) return '';
    return `${m[1]}/${m[2]}${m[4]}`;
}

// The message body exactly as it will appear in the file.
function getExportBody(msg, settings) {
    const cleaned = applyExcludeRules(msg?.mes, settings);
    return settings.stripHtml ? stripHtml(cleaned) : cleaned;
}

function formatMessage(msg, index, settings) {
    let body = getExportBody(msg, settings);
    const prefixParts = [];
    if (settings.includeNumbers) prefixParts.push(`#${index}`);
    if (settings.includeTimestamps && msg.send_date) prefixParts.push(`[${msg.send_date}]`);
    let header = prefixParts.join(' ');

    if (settings.includeNames) {
        const name = msg.name || (msg.is_user ? 'User' : 'Character');
        return header ? `${header} ${name}: ${body}` : `${name}: ${body}`;
    }
    return header ? `${header}\n${body}` : body;
}

function buildText(indices, settings) {
    const { chat } = ctx();
    const sep = settings.separator === 'line'
        ? '\n\n----------\n\n'
        : settings.separator === 'none' ? '\n' : '\n\n';
    const header = settings.includeScSummary ? buildSummaryceptionBlock() : '';
    // Messages that are empty after the tag rules are applied are left out.
    const kept = indices.filter(i => getExportBody(chat[i], settings).trim() !== '');
    return header + kept.map(i => formatMessage(chat[i], i, settings)).join(sep) + '\n';
}

function downloadText(text, filename) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename.endsWith('.txt') ? filename : `${filename}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildPickerElement(settings) {
    const { chat } = ctx();
    const root = document.createElement('div');
    root.className = 'sce-root';

    const switchRow = (key, label, desc, extraClass = '') => `
        <label class="sce-switch-row ${extraClass}">
            <span class="sce-switch-text">
                <span class="sce-switch-label">${label}</span>
                ${desc ? `<span class="sce-switch-desc">${desc}</span>` : ''}
            </span>
            <input type="checkbox" class="sce-opt sce-switch" data-key="${key}">
        </label>`;

    root.innerHTML = `
        <header class="sce-header">
            <div class="sce-header-icon"><i class="fa-solid fa-file-export"></i></div>
            <div class="sce-header-text">
                <div class="sce-title">Export Chat</div>
                <div class="sce-subtitle">${escapeHtml(getChatTitle())} · ${chat.length} messages</div>
            </div>
            <div class="sce-counter" aria-live="polite">
                <span class="sce-counter-num">0</span><span class="sce-counter-total">/${chat.length}</span>
            </div>
        </header>

        <div class="sce-progress"><div class="sce-progress-bar"></div></div>

        <section class="sce-controls">
            <div class="sce-search-wrap">
                <i class="fa-solid fa-magnifying-glass sce-search-icon"></i>
                <input type="search" class="sce-input sce-search" placeholder="Search messages or names" autocomplete="off">
            </div>

            <div class="sce-segment" role="group" aria-label="Selection">
                <button type="button" class="sce-seg-btn sce-all"><i class="fa-solid fa-check-double"></i><span>All</span></button>
                <button type="button" class="sce-seg-btn sce-none"><i class="fa-regular fa-square"></i><span>None</span></button>
                <button type="button" class="sce-seg-btn sce-invert"><i class="fa-solid fa-right-left"></i><span>Invert</span></button>
                <button type="button" class="sce-seg-btn sce-range-mode" aria-pressed="false" title="Tap two messages to select everything between them">
                    <i class="fa-solid fa-arrows-up-down"></i><span class="sce-range-label">Range</span>
                </button>
                <button type="button" class="sce-seg-btn sce-order" title="Switch between oldest first and newest first">
                    <i class="fa-solid fa-arrow-down-1-9 sce-order-icon"></i><span class="sce-order-label">Oldest</span>
                </button>
            </div>

            <div class="sce-chips" role="group" aria-label="Quick filters">
                <button type="button" class="sce-chip sce-user"><i class="fa-solid fa-user"></i> Only user</button>
                <button type="button" class="sce-chip sce-char"><i class="fa-solid fa-robot"></i> Only character</button>
                <button type="button" class="sce-chip sce-sc-only" title="Select only messages Summaryception has summarized"><i class="fa-solid fa-layer-group"></i> Only summarized</button>
                <button type="button" class="sce-chip sce-sc-skip" title="Deselect messages Summaryception has summarized"><i class="fa-solid fa-minus"></i> Skip summarized</button>
                <button type="button" class="sce-chip sce-hidden-skip" title="Deselect messages you hid yourself"><i class="fa-solid fa-eye-slash"></i> Skip my hidden</button>
            </div>

            <div class="sce-range-status" role="status"></div>
        </section>

        <div class="sce-list" role="list"></div>
        <div class="sce-empty">No messages match your search.</div>

        <details class="sce-panel">
            <summary><i class="fa-solid fa-hashtag"></i><span>Select by message number</span><i class="fa-solid fa-chevron-down sce-chevron"></i></summary>
            <div class="sce-panel-body">
                <div class="sce-number-range">
                    <label class="sce-field"><span>From</span><input type="number" inputmode="numeric" class="sce-input sce-from" min="0" value="0"></label>
                    <label class="sce-field"><span>To</span><input type="number" inputmode="numeric" class="sce-input sce-to" min="0" value="${Math.max(chat.length - 1, 0)}"></label>
                </div>
                <div class="sce-btn-row">
                    <button type="button" class="sce-btn sce-range-add"><i class="fa-solid fa-plus"></i> Add to selection</button>
                    <button type="button" class="sce-btn sce-range-only"><i class="fa-solid fa-crosshairs"></i> Select only these</button>
                </div>
            </div>
        </details>

        <details class="sce-panel">
            <summary><i class="fa-solid fa-sliders"></i><span>Export options</span><i class="fa-solid fa-chevron-down sce-chevron"></i></summary>
            <div class="sce-panel-body">
                ${switchRow('includeNames', 'Speaker names', 'Start each message with who said it')}
                ${switchRow('includeTimestamps', 'Timestamps', 'Add the date and time each message was sent')}
                ${switchRow('includeNumbers', 'Message numbers', 'Add #12 style numbers')}
                ${switchRow('stripHtml', 'Strip HTML', 'Remove formatting tags, keep the text')}
                ${switchRow('hideSystem', 'Hide system notices', 'Leave out SillyTavern’s own help and error messages')}
                ${switchRow('includeScSummary', 'Summaryception summary', 'Put the story summary at the top of the file', 'sce-sc-summary-opt')}
                <label class="sce-field sce-field-inline">
                    <span>Between messages</span>
                    <select class="sce-input sce-sep">
                        <option value="blank">Blank line</option>
                        <option value="line">Divider line</option>
                        <option value="none">Nothing</option>
                    </select>
                </label>
            </div>
        </details>

        <details class="sce-panel sce-rules-panel">
            <summary><i class="fa-solid fa-scissors"></i><span>Remove text between tags</span><span class="sce-rules-count"></span><i class="fa-solid fa-chevron-down sce-chevron"></i></summary>
            <div class="sce-panel-body">
                <p class="sce-rules-help">Everything from the start tag to the end tag, tags included, is cut out of every message in the file. Your tags are saved for next time, and every rule that’s on is used together.</p>
                <div class="sce-rules-list"></div>
                <div class="sce-rule-form">
                    <div class="sce-rule-fields">
                        <label class="sce-field"><span>Start tag</span><input type="text" class="sce-input sce-rule-start" placeholder="[plan]" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
                        <label class="sce-field"><span>End tag</span><input type="text" class="sce-input sce-rule-end" placeholder="[/plan]" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
                    </div>
                    <button type="button" class="sce-btn sce-rule-add"><i class="fa-solid fa-plus"></i> Add rule</button>
                </div>
                <div class="sce-rules-impact"></div>
            </div>
        </details>

        <details class="sce-panel sce-preview-panel">
            <summary><i class="fa-regular fa-eye"></i><span>Preview file</span><i class="fa-solid fa-chevron-down sce-chevron"></i></summary>
            <div class="sce-panel-body">
                <pre class="sce-preview-text"></pre>
            </div>
        </details>

        <footer class="sce-footer">
            <label class="sce-field sce-filename-field">
                <span>File name</span>
                <div class="sce-filename-wrap">
                    <input type="text" class="sce-input sce-filename" value="${escapeHtml(defaultFilename())}" autocomplete="off" spellcheck="false">
                    <span class="sce-ext">.txt</span>
                </div>
            </label>
            <button type="button" class="sce-btn sce-copy" title="Copy the selected messages to the clipboard"><i class="fa-regular fa-copy"></i> Copy text</button>
        </footer>
    `;

    const list = root.querySelector('.sce-list');
    const selected = new Set();
    chat.forEach((msg, i) => {
        if (!isSystemMessage(msg)) selected.add(i);
    });

    let lastClicked = null;

    function visibleRows() {
        return [...list.querySelectorAll('.sce-row')].filter(r => r.style.display !== 'none');
    }

    // Indices in display/export order (oldest first, or newest first).
    function orderedIndices() {
        const idx = chat.map((_, i) => i);
        return settings.newestFirst ? idx.reverse() : idx;
    }

    function renderList() {
        list.innerHTML = '';
        orderedIndices().forEach((i) => {
            const msg = chat[i];
            if (settings.hideSystem && isSystemMessage(msg)) return;
            const row = document.createElement('label');
            row.className = 'sce-row' + (msg.is_user ? ' sce-is-user' : ' sce-is-char')
                + (isSystemMessage(msg) ? ' sce-is-system' : '')
                + (isSummaryceptionGhost(msg) ? ' sce-is-ghost' : '')
                + (isUserHidden(msg) ? ' sce-is-hidden' : '');
            row.dataset.index = String(i);
            row.setAttribute('role', 'listitem');
            // Preview shows the text as it will be exported (tag rules applied).
            const cleanedFull = stripHtml(applyExcludeRules(msg.mes, settings));
            const preview = cleanedFull.replace(/\s+/g, ' ').slice(0, 260);
            const allRemoved = !cleanedFull.trim() && String(msg.mes ?? '').trim() !== '';
            const name = msg.name || (msg.is_user ? 'User' : 'Character');
            let badge = '';
            if (isSummaryceptionGhost(msg)) badge = '<span class="sce-badge sce-badge-ghost" title="Hidden from the AI by Summaryception. Still exported normally.">Summarized</span>';
            else if (isUserHidden(msg)) badge = '<span class="sce-badge sce-badge-hidden" title="You hid this message. Still exported normally.">Hidden</span>';
            else if (isSystemMessage(msg)) badge = '<span class="sce-badge">System</span>';
            row.innerHTML = `
                <input type="checkbox" class="sce-check" aria-label="Include message ${i}" ${selected.has(i) ? 'checked' : ''}>
                <span class="sce-avatar" aria-hidden="true">${escapeHtml(name.trim().charAt(0).toUpperCase() || '?')}</span>
                <span class="sce-body">
                    <span class="sce-meta">
                        <span class="sce-name">${escapeHtml(name)}</span>
                        ${badge}
                        <span class="sce-num">#${i}</span>
                    </span>
                    <span class="sce-preview">${allRemoved
                        ? '<em>(everything in this message is removed by your tag rules, so it will be skipped)</em>'
                        : (escapeHtml(preview) || '<em>(empty message)</em>') + (cleanedFull.length > 260 ? '…' : '')}</span>
                </span>`;
            row.classList.toggle('sce-selected', selected.has(i));
            list.appendChild(row);
        });
        applySearch();
        updateCount();
    }

    function syncChecks() {
        list.querySelectorAll('.sce-row').forEach(row => {
            const on = selected.has(Number(row.dataset.index));
            row.querySelector('.sce-check').checked = on;
            row.classList.toggle('sce-selected', on);
        });
        updateCount();
    }

    let rulesReady = false; // set once the tag-rules panel is built

    function updateCount() {
        if (rulesReady) updateRulesImpact();
        const effective = [...selected].filter(i => !(settings.hideSystem && isSystemMessage(chat[i])));
        const total = chat.length || 1;
        root.querySelector('.sce-counter-num').textContent = String(effective.length);
        root.querySelector('.sce-progress-bar').style.width = `${Math.round((effective.length / total) * 100)}%`;
        root.querySelector('.sce-counter').classList.toggle('sce-counter-zero', effective.length === 0);
        const ghosts = effective.filter(i => isSummaryceptionGhost(chat[i])).length;
        root.querySelector('.sce-counter').title = `${effective.length} of ${chat.length} messages selected`
            + (ghosts ? `, ${ghosts} summarized by Summaryception` : '');
        root.dispatchEvent(new CustomEvent('sce-count', { detail: effective.length }));
        refreshPreview();
    }

    function applySearch() {
        const q = root.querySelector('.sce-search').value.trim().toLowerCase();
        let shown = 0;
        list.querySelectorAll('.sce-row').forEach(row => {
            const msg = chat[Number(row.dataset.index)];
            const hay = `${msg.name || ''} ${msg.mes || ''}`.toLowerCase();
            const match = !q || hay.includes(q);
            row.style.display = match ? '' : 'none';
            if (match) shown++;
        });
        root.querySelector('.sce-empty').style.display = shown ? 'none' : '';
    }

    // Live preview of the file (only built while the panel is open).
    const previewPanel = root.querySelector('.sce-preview-panel');
    function refreshPreview() {
        if (!previewPanel?.open) return;
        const indices = getSelectedIndices();
        const pre = root.querySelector('.sce-preview-text');
        if (!indices.length) { pre.textContent = 'Nothing selected yet.'; return; }
        const text = buildText(indices, settings);
        pre.textContent = text.length > 4000 ? text.slice(0, 4000) + '\n\n… (preview shortened, the full text will be in the file)' : text;
    }
    previewPanel.addEventListener('toggle', refreshPreview);

    // ── Range mode: tap a start message, then an end message ──
    // Whatever the first tap does (tick or untick) is applied to every
    // message between the two taps, inclusive.
    let rangeMode = false;
    let rangeAnchor = null;      // index of the first tapped message
    let rangeAnchorState = true; // tick (true) or untick (false)
    const rangeBtn = root.querySelector('.sce-range-mode');
    const rangeStatus = root.querySelector('.sce-range-status');

    function applyRange(fromIdx, toIdx, state) {
        const rows = visibleRows().map(r => Number(r.dataset.index));
        const a = rows.indexOf(fromIdx);
        const b = rows.indexOf(toIdx);
        if (a === -1 || b === -1) return 0;
        const [lo, hi] = a < b ? [a, b] : [b, a];
        for (let k = lo; k <= hi; k++) {
            state ? selected.add(rows[k]) : selected.delete(rows[k]);
        }
        syncChecks();
        return hi - lo + 1;
    }

    function clearAnchor() {
        rangeAnchor = null;
        list.querySelectorAll('.sce-anchor').forEach(r => r.classList.remove('sce-anchor'));
    }

    function updateRangeUi() {
        rangeBtn.classList.toggle('sce-active', rangeMode);
        rangeBtn.setAttribute('aria-pressed', String(rangeMode));
        root.classList.toggle('sce-range-on', rangeMode);
        if (!rangeMode) {
            rangeStatus.innerHTML = '';
        } else if (rangeAnchor === null) {
            rangeStatus.innerHTML = '<i class="fa-solid fa-hand-pointer"></i><span>Range mode: tap the <b>first</b> message.</span>';
        } else {
            rangeStatus.innerHTML = `<i class="fa-solid fa-arrows-up-down"></i><span>From <b>#${rangeAnchor}</b>: tap the <b>last</b> message to ${rangeAnchorState ? 'select' : 'deselect'} everything between. Tap #${rangeAnchor} again to cancel.</span>`;
        }
    }

    rangeBtn.addEventListener('click', () => {
        rangeMode = !rangeMode;
        clearAnchor();
        updateRangeUi();
    });

    list.addEventListener('click', (e) => {
        const check = e.target.closest('.sce-check');
        if (!check) return;
        const row = check.closest('.sce-row');
        const idx = Number(row.dataset.index);
        const state = check.checked;

        if (rangeMode) {
            if (rangeAnchor === null) {
                // First tap: set the start of the range.
                rangeAnchor = idx;
                rangeAnchorState = state;
                state ? selected.add(idx) : selected.delete(idx);
                row.classList.add('sce-anchor');
                row.classList.toggle('sce-selected', state);
                updateCount();
            } else if (rangeAnchor === idx) {
                // Tapped the start again: cancel, restoring the box to how it
                // was before the first tap.
                rangeAnchorState ? selected.delete(idx) : selected.add(idx);
                syncChecks();
                clearAnchor();
            } else {
                // Second tap: fill in everything between.
                const count = applyRange(rangeAnchor, idx, rangeAnchorState);
                const lo = Math.min(rangeAnchor, idx), hi = Math.max(rangeAnchor, idx);
                toastr.info(`${rangeAnchorState ? 'Ticked' : 'Unticked'} ${count} messages (#${lo}–#${hi}).`);
                clearAnchor();
            }
            updateRangeUi();
            lastClicked = idx;
            return;
        }

        if (e.shiftKey && lastClicked !== null) {
            applyRange(lastClicked, idx, state);
        } else {
            state ? selected.add(idx) : selected.delete(idx);
            row.classList.toggle('sce-selected', state);
            updateCount();
        }
        lastClicked = idx;
    });

    // Bulk actions apply only to rows currently visible (respecting search filter).
    const visibleIdx = () => visibleRows().map(r => Number(r.dataset.index));
    root.querySelector('.sce-all').addEventListener('click', () => { visibleIdx().forEach(i => selected.add(i)); syncChecks(); });
    root.querySelector('.sce-none').addEventListener('click', () => { visibleIdx().forEach(i => selected.delete(i)); syncChecks(); });
    root.querySelector('.sce-invert').addEventListener('click', () => {
        visibleIdx().forEach(i => selected.has(i) ? selected.delete(i) : selected.add(i));
        syncChecks();
    });
    root.querySelector('.sce-user').addEventListener('click', () => {
        visibleIdx().forEach(i => chat[i].is_user ? selected.add(i) : selected.delete(i));
        syncChecks();
    });
    root.querySelector('.sce-char').addEventListener('click', () => {
        visibleIdx().forEach(i => !chat[i].is_user ? selected.add(i) : selected.delete(i));
        syncChecks();
    });

    const readRange = () => {
        let from = Number(root.querySelector('.sce-from').value);
        let to = Number(root.querySelector('.sce-to').value);
        if (Number.isNaN(from)) from = 0;
        if (Number.isNaN(to)) to = chat.length - 1;
        if (from > to) [from, to] = [to, from];
        return [Math.max(0, from), Math.min(chat.length - 1, to)];
    };
    root.querySelector('.sce-range-add').addEventListener('click', () => {
        const [from, to] = readRange();
        for (let i = from; i <= to; i++) selected.add(i);
        syncChecks();
    });
    root.querySelector('.sce-range-only').addEventListener('click', () => {
        const [from, to] = readRange();
        selected.clear();
        for (let i = from; i <= to; i++) selected.add(i);
        syncChecks();
    });

    root.querySelector('.sce-sc-only').addEventListener('click', () => {
        visibleIdx().forEach(i => isSummaryceptionGhost(chat[i]) ? selected.add(i) : selected.delete(i));
        syncChecks();
    });
    root.querySelector('.sce-sc-skip').addEventListener('click', () => {
        visibleIdx().forEach(i => { if (isSummaryceptionGhost(chat[i])) selected.delete(i); });
        syncChecks();
    });
    root.querySelector('.sce-hidden-skip').addEventListener('click', () => {
        visibleIdx().forEach(i => { if (isUserHidden(chat[i])) selected.delete(i); });
        syncChecks();
    });

    // Only show Summaryception controls when this chat actually uses it.
    const hasGhosts = chat.some(isSummaryceptionGhost);
    const hasHidden = chat.some(isUserHidden);
    const hasSummary = getSummaryceptionSnippets().length > 0;
    root.querySelector('.sce-sc-only').style.display = hasGhosts ? '' : 'none';
    root.querySelector('.sce-sc-skip').style.display = hasGhosts ? '' : 'none';
    root.querySelector('.sce-hidden-skip').style.display = hasHidden ? '' : 'none';
    root.querySelector('.sce-sc-summary-opt').style.display = hasSummary ? '' : 'none';

    root.querySelector('.sce-search').addEventListener('input', applySearch);

    root.querySelectorAll('.sce-opt').forEach(box => {
        const key = box.dataset.key;
        box.checked = Boolean(settings[key]);
        box.addEventListener('change', () => {
            settings[key] = box.checked;
            saveSettings();
            if (key === 'hideSystem') renderList(); else refreshPreview();
        });
    });
    // ── Tag rules panel ──
    const rulesList = root.querySelector('.sce-rules-list');
    const ruleStart = root.querySelector('.sce-rule-start');
    const ruleEnd = root.querySelector('.sce-rule-end');
    let endEditedByHand = false;

    function renderRules() {
        const rules = settings.excludeRules;
        rulesList.innerHTML = rules.length ? '' : '<div class="sce-rules-empty">No rules yet. Add one below, for example [plan] and [/plan].</div>';
        rules.forEach((rule) => {
            const item = document.createElement('div');
            item.className = 'sce-rule' + (rule.enabled ? '' : ' sce-rule-off');
            item.dataset.id = rule.id;
            item.innerHTML = `
                <input type="checkbox" class="sce-switch sce-rule-toggle" ${rule.enabled ? 'checked' : ''} aria-label="Use this rule">
                <span class="sce-rule-tags">
                    <code>${escapeHtml(rule.start)}</code><span class="sce-rule-dots">…</span><code>${escapeHtml(rule.end)}</code>
                </span>
                <button type="button" class="sce-icon-btn sce-rule-delete" title="Delete this rule" aria-label="Delete rule ${escapeHtml(rule.start)}"><i class="fa-solid fa-trash-can"></i></button>`;
            rulesList.appendChild(item);
        });
        const active = getActiveRules(settings).length;
        root.querySelector('.sce-rules-count').textContent = active ? `${active} on` : '';
        updateRulesImpact();
    }

    function updateRulesImpact() {
        const impact = root.querySelector('.sce-rules-impact');
        if (!getActiveRules(settings).length) { impact.textContent = ''; return; }
        let changed = 0, emptied = 0;
        for (const i of getSelectedIndices()) {
            const raw = String(chat[i].mes ?? '');
            const cleaned = applyExcludeRules(raw, settings);
            if (cleaned !== raw.trim()) changed++;
            if (raw.trim() && !(settings.stripHtml ? stripHtml(cleaned) : cleaned).trim()) emptied++;
        }
        impact.textContent = changed
            ? `Text will be removed from ${changed} selected message${changed === 1 ? '' : 's'}`
              + (emptied ? `, and ${emptied} will be skipped because nothing is left.` : '.')
            : 'None of the selected messages contain these tags.';
    }

    function rulesChanged() {
        saveSettings();
        renderRules();
        renderList();   // list previews show the cleaned text
    }

    // Typing a start tag fills in the matching end tag, until you edit the end tag yourself.
    ruleStart.addEventListener('input', () => {
        if (!endEditedByHand) ruleEnd.value = suggestEndTag(ruleStart.value);
    });
    ruleEnd.addEventListener('input', () => { endEditedByHand = ruleEnd.value.trim() !== ''; });

    function addRule() {
        const start = ruleStart.value.trim();
        const end = ruleEnd.value.trim();
        if (!start || !end) { toastr.warning('Type both a start tag and an end tag.'); return; }
        const dupe = settings.excludeRules.find(r => r.start.toLowerCase() === start.toLowerCase() && r.end.toLowerCase() === end.toLowerCase());
        if (dupe) {
            dupe.enabled = true;
            toastr.info('That rule was already saved, so it has been switched on.');
        } else {
            settings.excludeRules.push({ id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, start, end, enabled: true });
            toastr.success(`Saved: ${start} … ${end}`);
        }
        ruleStart.value = '';
        ruleEnd.value = '';
        endEditedByHand = false;
        rulesChanged();
    }
    root.querySelector('.sce-rule-add').addEventListener('click', addRule);
    [ruleStart, ruleEnd].forEach(inp => inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); addRule(); }
    }));

    rulesList.addEventListener('change', (e) => {
        if (!e.target.classList.contains('sce-rule-toggle')) return;
        const rule = settings.excludeRules.find(r => r.id === e.target.closest('.sce-rule').dataset.id);
        if (rule) { rule.enabled = e.target.checked; rulesChanged(); }
    });
    rulesList.addEventListener('click', (e) => {
        const del = e.target.closest('.sce-rule-delete');
        if (!del) return;
        const id = del.closest('.sce-rule').dataset.id;
        settings.excludeRules = settings.excludeRules.filter(r => r.id !== id);
        rulesChanged();
    });

    const sepSelect = root.querySelector('.sce-sep');
    sepSelect.value = settings.separator;
    sepSelect.addEventListener('change', () => { settings.separator = sepSelect.value; saveSettings(); refreshPreview(); });

    const getSelectedIndices = () => [...selected]
        .filter(i => i >= 0 && i < chat.length)
        .filter(i => !(settings.hideSystem && isSystemMessage(chat[i])))
        // The file is always in chat order (oldest → newest). The order
        // button only changes how the list is shown on screen.
        .sort((a, b) => a - b);

    // ── Order button: oldest first ⇄ newest first ──
    const orderBtn = root.querySelector('.sce-order');
    function updateOrderUi() {
        const newest = Boolean(settings.newestFirst);
        orderBtn.querySelector('.sce-order-label').textContent = newest ? 'Newest' : 'Oldest';
        orderBtn.querySelector('.sce-order-icon').className =
            `fa-solid ${newest ? 'fa-arrow-up-9-1' : 'fa-arrow-down-1-9'} sce-order-icon`;
        orderBtn.title = newest
            ? 'List shows newest first. Tap for oldest first. The file is always oldest to newest.'
            : 'List shows oldest first. Tap for newest first. The file is always oldest to newest.';
        orderBtn.setAttribute('aria-label', newest ? 'List order: newest first' : 'List order: oldest first');
    }
    orderBtn.addEventListener('click', () => {
        settings.newestFirst = !settings.newestFirst;
        saveSettings();
        clearAnchor();       // a half-finished range doesn't survive a re-order
        lastClicked = null;
        updateRangeUi();
        renderList();
        list.scrollTop = 0;
        updateOrderUi();
        toastr.info(settings.newestFirst ? 'List: newest first' : 'List: oldest first', '', { timeOut: 1500 });
    });
    updateOrderUi();

    root.querySelector('.sce-copy').addEventListener('click', async () => {
        const indices = getSelectedIndices();
        if (!indices.length) { toastr.warning('No messages selected.'); return; }
        try {
            await navigator.clipboard.writeText(buildText(indices, settings));
            toastr.success('Copied the selected messages.');
        } catch {
            toastr.error('Clipboard access was blocked by the browser.');
        }
    });

    rulesReady = true;
    renderRules();
    renderList();

    return {
        element: root,
        getSelectedIndices,
        getFilename: () => safeFilename(root.querySelector('.sce-filename').value || defaultFilename()),
    };
}

async function openExportPicker() {
    const c = ctx();
    if (!c.chat || c.chat.length === 0) {
        toastr.info('Open a chat first — there are no messages to export.');
        return;
    }
    const settings = getSettings();
    const picker = buildPickerElement(settings);

    const popup = new c.Popup(picker.element, c.POPUP_TYPE.CONFIRM, '', {
        wide: true,
        large: true,
        okButton: 'Download .txt',
        cancelButton: 'Cancel',
        allowVerticalScrolling: true,
    });

    // Styling hook + live count on the Download button.
    const dlg = popup.dlg || picker.element.closest('dialog');
    dlg?.classList.add('sce-popup');
    const okBtn = popup.okButton || dlg?.querySelector('.popup-button-ok');
    const setOkLabel = (n) => {
        if (!okBtn) return;
        okBtn.textContent = n === 1 ? 'Download 1 message' : `Download ${n} messages`;
        okBtn.classList.toggle('disabled', n === 0);
    };
    picker.element.addEventListener('sce-count', e => setOkLabel(e.detail));
    setOkLabel(picker.getSelectedIndices().length);

    const result = await popup.show();
    if (result !== c.POPUP_RESULT.AFFIRMATIVE) return;

    const indices = picker.getSelectedIndices();
    if (!indices.length) {
        toastr.warning('No messages were selected, so nothing was downloaded.');
        return;
    }
    const kept = indices.filter(i => getExportBody(c.chat[i], settings).trim() !== '').length;
    if (!kept) {
        toastr.warning('Every selected message was empty after your tag rules, so nothing was downloaded.');
        return;
    }
    downloadText(buildText(indices, settings), picker.getFilename());
    const skipped = indices.length - kept;
    toastr.success(`Exported ${kept} message${kept === 1 ? '' : 's'}.`
        + (skipped ? ` ${skipped} left out because your tag rules removed all their text.` : ''));
}

function addMenuButton() {
    if (document.getElementById('sce_menu_button')) return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return false;
    const item = document.createElement('div');
    item.id = 'sce_menu_button';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.title = 'Choose messages and download them as a .txt file';
    item.innerHTML = '<div class="fa-solid fa-file-export extensionsMenuExtensionButton"></div><span>Export selected messages</span>';
    item.addEventListener('click', openExportPicker);
    menu.appendChild(item);
    return true;
}

function registerSlashCommand() {
    const c = ctx();
    try {
        if (c.SlashCommandParser && c.SlashCommand) {
            c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({
                name: 'exportpick',
                callback: async () => { await openExportPicker(); return ''; },
                helpString: 'Opens a picker to choose chat messages and download them as a .txt file.',
            }));
        } else if (typeof c.registerSlashCommand === 'function') {
            c.registerSlashCommand('exportpick', async () => { await openExportPicker(); return ''; }, [],
                ' – choose chat messages and download them as a .txt file', true, true);
        }
    } catch (err) {
        console.warn('[Selective Chat Export] Could not register slash command:', err);
    }
}

function addSettingsPanel() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || document.getElementById('sce_settings')) return;
    const panel = document.createElement('div');
    panel.id = 'sce_settings';
    panel.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Selective Chat Export</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content sce-settings-body">
                <p class="sce-settings-text">Choose which messages from the current chat go into a .txt file. Works with Summaryception’s hidden messages.</p>
                <div class="menu_button menu_button_icon sce-open-from-settings">
                    <i class="fa-solid fa-file-export"></i><span>Open export picker</span>
                </div>
                <small class="sce-settings-hint">Also in the wand menu, or type <code>/exportpick</code>.</small>
            </div>
        </div>`;
    panel.querySelector('.sce-open-from-settings').addEventListener('click', openExportPicker);
    container.appendChild(panel);
}

jQuery(async () => {
    getSettings();
    addSettingsPanel();
    registerSlashCommand();
    if (!addMenuButton()) {
        // Wand menu may not exist yet on slow loads; try again once the app is ready.
        const { eventSource, event_types } = ctx();
        eventSource?.once?.(event_types.APP_READY, addMenuButton);
        setTimeout(addMenuButton, 2000);
    }
    console.log('[Selective Chat Export] loaded');
});
