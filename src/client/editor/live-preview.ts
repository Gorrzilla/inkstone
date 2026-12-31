import { Prec, StateEffect, StateField, type EditorState, type Extension, type Range, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { foldEffect, unfoldEffect } from '@codemirror/language';
import { searchPanelOpen } from '@codemirror/search';
import { renderMarkdownBlocks, type Heading, type MarkdownBlock } from '../lib/markdown/renderer';
import { enhancePreview, renderPendingMermaid, toggleCodeBlockCollapse } from '../lib/markdown/enhance';
import { resolveNoteEmbeds } from '../lib/markdown/embeds';
import { useSession } from '../store/session';
import { t } from '../lib/i18n';
import { useUi } from '../store/ui';
import { selectMarkdownTab, moveMarkdownTabFocus } from '../features/preview/markdown-tabs';
import { inlinePreview, type InlineContext } from './live-inline';
import { foldAt, foldButton, headingSections, sectionFolding, type FoldStatus, type Section } from './live-folding';
import { followLink } from './live-links';
import { TableWidget, isTableSource, pasteTable, reparse as refresh, tableController, tableEdit } from './live-table';

const blockHeights = new Map<string, number>();
const focusChanged = StateEffect.define<boolean>();

class RenderedBlock extends WidgetType {
    constructor(readonly block: MarkdownBlock, readonly source: string, readonly revision: number, readonly title: string, readonly fold: FoldStatus, readonly section?: Section) { super(); }
    eq(other: RenderedBlock) {
        return this.block.html === other.block.html && this.block.startLine === other.block.startLine
            && this.block.endLine === other.block.endLine && this.revision === other.revision && this.title === other.title && this.fold === other.fold
            && this.section?.from === other.section?.from && this.section?.to === other.section?.to
            && (!this.block.html.includes('data-embed-target') || this.source === other.source);
    }
    get heightKey() { return this.block.html.replace(/data-(?:task-)?line="\d+"/g, ''); }
    get estimatedHeight() { return blockHeights.get(this.heightKey) ?? (this.block.endLine - this.block.startLine) * 27; }
    toDOM(view: EditorView) {
        const host = document.createElement('div');
        host.className = 'ink-prose cm-live-block';
        host.dataset.font = useSession.getState().settings.appearance.proseFont;
        host.innerHTML = this.block.html;
        host.title = t('workspace.live_preview_hint');
        const { section } = this;
        if (section) host.prepend(foldButton(view, this.fold, () => section));
        let alive = true;
        const observer = new ResizeObserver(() => {
            if (blockHeights.size > 1000) blockHeights.clear();
            if (host.offsetHeight) blockHeights.set(this.heightKey, host.offsetHeight);
            view.requestMeasure();
        });
        observer.observe(host);
        cleanup.set(host, () => { alive = false; observer.disconnect(); });
        const settings = useSession.getState().settings.preview;
        const dark = document.documentElement.dataset.theme === 'dark';
        const prepare = async () => {
            await resolveNoteEmbeds(host, { currentContent: this.source, currentTitle: this.title, isCurrent: () => alive });
            if (!alive) return;
            await enhancePreview(host, { math: settings.math, mermaid: settings.mermaid, dark, codeBlockCollapseLines: 0 });
            if (alive && settings.mermaid) await renderPendingMermaid(host, dark, { isCurrent: () => alive });
            if (alive) view.requestMeasure();
        };
        void prepare().catch(() => { if (alive) view.requestMeasure(); });
        host.addEventListener('click', (event) => {
            const target = event.target as HTMLElement;
            const checkbox = target.closest<HTMLInputElement>('input[data-task-line]');
            if (checkbox) {
                if (checkbox.disabled || checkbox.closest('.note-embed-body')) return;
                const n = Number(checkbox.dataset.taskLine) + 1;
                if (n > 0 && n <= view.state.doc.lines) {
                    const line = view.state.doc.line(n);
                    const match = /^(?:\s*>\s*)*\s*(?:[-+*]|\d+[.)])\s+\[([ xX])\]/.exec(line.text);
                    if (match) {
                        const pos = line.from + match[0].length - 2;
                        view.dispatch({ changes: { from: pos, to: pos + 1, insert: match[1] === ' ' ? 'x' : ' ' }, userEvent: 'input' });
                    }
                }
                return;
            }
            const collapse = target.closest<HTMLButtonElement>('[data-code-collapse]');
            if (collapse) { toggleCodeBlockCollapse(collapse); return; }
            const tab = target.closest<HTMLButtonElement>('[data-tab-button]');
            if (tab) { event.preventDefault(); selectMarkdownTab(tab); return; }
            const copy = target.closest<HTMLButtonElement>('[data-copy]');
            if (copy) {
                event.preventDefault();
                const code = copy.closest('.code-block')?.querySelector('pre')?.textContent ?? '';
                void navigator.clipboard?.writeText(code).then(() => useUi.getState().toast({ title: t('common.copied') }))
                    .catch(() => useUi.getState().toast({ title: t('preview.could_not_copy'), tone: 'danger' }));
                return;
            }
            if (target.closest('summary')) return;
            if (followLink(event)) return;
            event.preventDefault();
            // Preserve the source line under the pointer, including rows inside tables/lists.
            const mapped = target.closest<HTMLElement>('[data-line]');
            const n = Math.max(this.block.startLine + 1, Math.min(this.block.endLine, Number(mapped?.dataset.line ?? this.block.startLine) + 1));
            const line = view.state.doc.line(Math.min(n, view.state.doc.lines));
            view.dispatch({ selection: { anchor: line.from }, effects: focusChanged.of(true), userEvent: 'select.pointer' });
            view.focus();
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos !== null && pos >= line.from && pos <= view.state.doc.line(Math.min(this.block.endLine, view.state.doc.lines)).to)
                view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' });
        });
        host.addEventListener('keydown', (event) => {
            const tab = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-tab-button]');
            if (tab && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); moveMarkdownTabFocus(tab, event.key); }
        });
        return host;
    }
    destroy(dom: HTMLElement) { cleanup.get(dom)?.(); cleanup.delete(dom); }
    ignoreEvent() { return true; }
}
const cleanup = new WeakMap<HTMLElement, () => void>();

interface LiveBlock extends MarkdownBlock {
    id: number;
    stale: boolean;
    typing: boolean;
}

interface LiveState {
    blocks: LiveBlock[];
    headings: Heading[];
    sections: Section[];
    decorations: DecorationSet;
    tables: DecorationSet;
    inline: InlineContext;
    focused: boolean;
    typed: boolean;
    revision: number;
}

let nextId = 0;

function blockRange(state: EditorState, block: MarkdownBlock): { from: number; to: number } | null {
    if (block.startLine >= state.doc.lines || block.endLine <= block.startLine) return null;
    return { from: state.doc.line(block.startLine + 1).from, to: state.doc.line(Math.min(block.endLine, state.doc.lines)).to };
}

const selectionTouches = (state: EditorState, from: number, to: number) =>
    state.selection.ranges.some((range) => range.from <= to && range.to >= from);

function parseBlocks(state: EditorState, previous: LiveBlock[], editing: boolean) {
    const { blocks, headings } = renderMarkdownBlocks(state.doc.toString());
    const tables = new Map(previous.filter((block) => block.kind === 'table').map((block) => [block.startLine, block]));
    return { headings, blocks: blocks.map((block): LiveBlock => {
        const known = block.kind === 'table' ? tables.get(block.startLine) : undefined;
        const range = blockRange(state, block);
        return {
            ...block, id: known?.id ?? ++nextId, stale: false,
            typing: known ? known.typing : block.kind === 'table' && editing && range !== null && selectionTouches(state, range.from, range.to),
        };
    }) };
}

function present(state: EditorState, live: LiveState, title: string): LiveState {
    const sections = headingSections(state, live.blocks);
    const same = sections.length === live.sections.length && sections.every((section, index) => {
        const other = live.sections[index]!;
        return section.line === other.line && section.from === other.from && section.to === other.to;
    });
    live.sections = same ? live.sections : sections;
    const ranges: Range<Decoration>[] = [];
    const tables: Range<Decoration>[] = [];
    const raw: InlineContext['raw'] = [];
    const searching = searchPanelOpen(state);
    const source = state.doc.toString();
    for (const block of live.blocks) {
        const range = blockRange(state, block);
        if (!range || block.inline) continue;
        const { from, to } = range;
        if (block.kind === 'raw' || block.kind === 'table') raw.push(range);
        if (searching || from === to) continue;
        if (block.kind === 'table' && !block.typing && isTableSource(state, from, to)) {
            const table = Decoration.replace({ block: true, widget: new TableWidget(block.id, block.html, state.sliceDoc(from, to), live.revision) }).range(from, to);
            ranges.push(table);
            tables.push(table);
            continue;
        }
        const active = state.selection.ranges.some((selected) =>
            (live.focused || !selected.empty) && selected.from <= to && selected.to >= from);
        if (active || block.stale) continue;
        const section = block.kind === 'heading' ? live.sections.find((item) => item.line === block.startLine) : undefined;
        const fold = !section ? 'none' : foldAt(state, section.from) ? 'folded' : 'open';
        ranges.push(Decoration.replace({ block: true, widget: new RenderedBlock(block, source, live.revision, title, fold, section) }).range(from, to));
    }
    live.decorations = Decoration.set(ranges, true);
    live.tables = Decoration.set(tables, true);
    live.inline = { focused: live.focused, searching, covered: live.decorations, raw };
    return live;
}

function mapBlocks(blocks: LiveBlock[], tr: Transaction): { blocks: LiveBlock[]; tableTouched: boolean } {
    let tableTouched = false;
    const mapped = blocks.flatMap((block): LiveBlock[] => {
        const range = blockRange(tr.startState, block);
        if (!range) return [];
        const touched = tr.changes.touchesRange(range.from, range.to);
        if (touched === 'cover' && range.from < range.to) {
            if (block.kind === 'table' && tr.annotation(tableEdit)) return [{ ...block, stale: true }];
            return [];
        }
        if (touched && block.kind === 'table' && !block.typing && !tr.annotation(tableEdit)) tableTouched = true;
        const grows = touched && block.kind !== 'table';
        const startLine = tr.state.doc.lineAt(tr.changes.mapPos(range.from, grows ? -1 : 1)).number - 1;
        const endLine = tr.state.doc.lineAt(tr.changes.mapPos(range.to, grows ? 1 : -1)).number;
        const delta = startLine - block.startLine;
        return [{ ...block, startLine, endLine, stale: block.stale || Boolean(touched),
            html: delta ? block.html.replace(/(data-(?:task-)?line=")(\d+)(")/g, (_, before, line, after) => `${before}${Number(line) + delta}${after}`) : block.html }];
    });
    return { blocks: mapped, tableTouched };
}

/** Decorations change presentation only; all editing, undo, search and saving use Markdown. */
export function livePreview(onHeadings: (headings: Heading[]) => void, getTitle: () => string = () => '', foldKey: string | null = null): Extension {
    const field = StateField.define<LiveState>({
        create(state) {
            return present(state, {
                ...parseBlocks(state, [], false), sections: [], decorations: Decoration.none, tables: Decoration.none,
                inline: { focused: false, searching: false, covered: Decoration.none, raw: [] }, focused: false, typed: false, revision: 0,
            }, getTitle());
        },
        update(value, tr) {
            const focused = tr.effects.find((effect) => effect.is(focusChanged));
            const refreshed = tr.effects.find((effect) => effect.is(refresh));
            const folded = tr.effects.some((effect) => effect.is(foldEffect) || effect.is(unfoldEffect));
            const searchChanged = searchPanelOpen(tr.startState) !== searchPanelOpen(tr.state);
            if (!tr.docChanged && !tr.selection && !focused && !refreshed && !searchChanged && !folded) return value;
            // Keep typing synchronous and cheap. Reparse after a short idle window; never
            // display stale HTML for a block whose source was touched in the meantime.
            const mapped = tr.docChanged ? mapBlocks(value.blocks, tr) : { blocks: value.blocks, tableTouched: false };
            const next: LiveState = {
                ...value, blocks: mapped.blocks,
                focused: focused ? focused.value : value.focused,
                typed: tr.docChanged ? !tr.annotation(tableEdit) && !tr.isUserEvent('input.insert') && !tr.isUserEvent('input.paste') && (tr.isUserEvent('input') || tr.isUserEvent('delete')) : value.typed,
                revision: value.revision + (refreshed?.value ? 1 : 0),
            };
            if (refreshed || mapped.tableTouched) Object.assign(next, parseBlocks(tr.state, mapped.blocks, next.focused && next.typed));
            next.blocks = next.blocks.map((block) => {
                if (!block.typing) return block;
                const range = blockRange(tr.state, block);
                return next.focused && range && selectionTouches(tr.state, range.from, range.to) ? block : { ...block, typing: false };
            });
            return present(tr.state, next, getTitle());
        },
        provide: (field) => [
            EditorView.decorations.from(field, (value) => value.decorations),
            EditorView.atomicRanges.of((view) => view.state.field(field, false)?.tables ?? Decoration.none),
        ],
    });
    const tableRange = (state: EditorState, matches: (from: number, to: number) => boolean) => {
        let found: { from: number; to: number } | null = null;
        state.field(field).tables.between(0, state.doc.length, (from, to) => { if (matches(from, to)) found = { from, to }; });
        return found as { from: number; to: number } | null;
    };
    const enterTable = (view: EditorView, matches: (from: number, to: number) => boolean, end: boolean): boolean => {
        const table = view.state.selection.main.empty ? tableRange(view.state, matches) : null;
        const controller = table && tableController(view, table.from);
        if (!controller) return false;
        controller.focus({ row: end ? Infinity : 0, column: end ? Infinity : 0 }, end ? 'end' : 'start');
        return true;
    };
    const vertical = (forward: boolean) => (view: EditorView) => {
        const { main } = view.state.selection;
        const line = view.state.doc.lineAt(main.head);
        const target = view.moveVertically(main, forward).head;
        if (target >= line.from && target <= line.to && target !== main.head && target !== (forward ? line.to : line.from)) return false;
        return enterTable(view, (from, to) => forward ? from === line.to + 1 : to === line.from - 1, !forward);
    };
    return [field, EditorView.editorAttributes.of(() => ({ 'data-prose-font': useSession.getState().settings.appearance.proseFont })), inlinePreview((state) => state.field(field).inline), sectionFolding((state) => state.field(field).sections, foldKey),
    Prec.high(EditorView.domEventHandlers({ paste: pasteTable })),
    Prec.high(keymap.of([
        { key: 'ArrowDown', run: vertical(true) },
        { key: 'ArrowUp', run: vertical(false) },
        { key: 'ArrowRight', run: (view) => enterTable(view, (from) => from === view.state.selection.main.head + 1, false) },
        { key: 'ArrowLeft', run: (view) => enterTable(view, (_from, to) => to === view.state.selection.main.head - 1, true) },
        { key: 'Delete', run: (view) => enterTable(view, (from) => from === view.state.selection.main.head + 1, false) },
        { key: 'Backspace', run: (view) => enterTable(view, (_from, to) => to === view.state.selection.main.head - 1 || to === view.state.selection.main.head, true) },
    ])),
    EditorView.inputHandler.of((view, from, to, text) => {
        if (from !== to || /^\s*$/.test(text)) return false;
        const line = view.state.doc.lineAt(from);
        const after = tableRange(view.state, (_start, end) => end === from || (!line.text.trim() && end === line.from - 1));
        const before = after ? null : tableRange(view.state, (start) => start === from);
        if (before) {
            view.dispatch({ changes: { from, insert: `${text}\n\n` }, selection: { anchor: from + text.length }, effects: refresh.of(false), scrollIntoView: true, userEvent: 'input.type' });
            return true;
        }
        if (!after || text.startsWith('|')) return false;
        const insert = `${after.to === from ? '\n\n' : '\n'}${text}`;
        view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, effects: refresh.of(false), scrollIntoView: true, userEvent: 'input.type' });
        return true;
    }),
    ViewPlugin.fromClass(class {
        timer = 0;
        parseTimer = 0;
        caretTimer = 0;
        observer: MutationObserver;
        unsubscribe: () => void;
        constructor(readonly view: EditorView) {
            const refreshView = () => {
                window.clearTimeout(this.timer);
                this.timer = window.setTimeout(() => view.dispatch({ effects: refresh.of(true) }), 0);
            };
            this.observer = new MutationObserver(refreshView);
            this.observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'lang'] });
            this.unsubscribe = useSession.subscribe((state, previous) => {
                if (state.settings.preview !== previous.settings.preview || state.settings.appearance !== previous.settings.appearance) refreshView();
            });
            queueMicrotask(() => { const value = view.state.field(field, false); if (value) onHeadings(value.headings); });
        }
        update(update: ViewUpdate) {
            if (update.docChanged) {
                clearTimeout(this.parseTimer);
                this.parseTimer = window.setTimeout(() => this.view.dispatch({ effects: refresh.of(false) }), 90);
            }
            if ((update.selectionSet || update.focusChanged || update.state.field(field).tables !== update.startState.field(field).tables) && this.caretTable(update.state)) {
                clearTimeout(this.caretTimer);
                this.caretTimer = window.setTimeout(() => {
                    const table = this.caretTable(this.view.state);
                    const controller = table && this.view.hasFocus && tableController(this.view, table.from);
                    if (!controller) return;
                    const { head } = this.view.state.selection.main;
                    if (head === table.to) controller.leave(1);
                    else if (head === table.from && head > 0) controller.leave(-1);
                    else controller.focusAt(head);
                }, 0);
            }
            const headings = update.state.field(field).headings;
            queueMicrotask(() => { if (this.view.state.field(field, false)) onHeadings(headings); });
        }
        caretTable(state: EditorState) {
            const { main } = state.selection;
            return tableRange(state, (from, to) => main.empty ? main.head >= from && main.head <= to : main.from > from && main.to < to);
        }
        destroy() { clearTimeout(this.timer); clearTimeout(this.parseTimer); clearTimeout(this.caretTimer); this.observer.disconnect(); this.unsubscribe(); }
    }), EditorView.domEventHandlers({
        focus(_event, view) { view.dispatch({ effects: focusChanged.of(true) }); },
        blur(_event, view) { view.dispatch({ effects: focusChanged.of(false) }); },
    })];
}
