import { Annotation, StateEffect, type EditorState } from '@codemirror/state';
import { EditorView, WidgetType, runScopeHandlers } from '@codemirror/view';
import { enhancePreview } from '../lib/markdown/enhance';
import { useSession } from '../store/session';
import { t, type MessageKey } from '../lib/i18n';
import { followLink } from './live-links';
import {
    cellAt, cellText, cellTextStart, deleteColumn, deleteRow, editCell, escapeCell, insertColumn, insertRow, parseTable, unescapeCell, type TableModel,
} from './table-model';

export const tableEdit = Annotation.define<boolean>();
export const reparse = StateEffect.define<boolean>();

interface CellPosition { row: number; column: number }
const controllers = new WeakMap<HTMLElement, TableController>();
const FORWARDED = /^(?:[bikezyfhBIKEZYFH]|[xX]|\/)$/;

const domText = (cell: HTMLElement) => (cell.textContent ?? '').replace(/[\r\n]+/g, ' ').replace(/\u00a0/g, ' ');

class TableController {
    model: TableModel;
    table!: HTMLTableElement;
    htmls: string[][] = [];
    active: CellPosition | null = null;
    updating = false;
    observer: ResizeObserver;

    constructor(readonly view: EditorView, readonly host: HTMLElement, public widget: TableWidget) {
        this.model = parseTable(widget.source)!;
        this.build();
        this.observer = new ResizeObserver(() => view.requestMeasure());
        this.observer.observe(host);
        host.addEventListener('mousedown', this.onMouseDown);
        host.addEventListener('focusin', this.onFocusIn);
        host.addEventListener('focusout', this.onFocusOut);
        host.addEventListener('input', this.onInput);
        host.addEventListener('beforeinput', this.onBeforeInput);
        host.addEventListener('keydown', this.onKeyDown);
        host.addEventListener('paste', this.onPaste);
        host.addEventListener('drop', this.onDrop);
        document.addEventListener('selectionchange', this.onSelectionChange);
    }

    destroy() {
        this.observer.disconnect();
        document.removeEventListener('selectionchange', this.onSelectionChange);
    }

    get start() { return this.view.posAtDOM(this.host); }
    cell(position: CellPosition): HTMLElement | null {
        return this.table.rows[position.row]?.cells[position.column] ?? null;
    }
    position(target: EventTarget | null): CellPosition | null {
        const cell = (target as HTMLElement | null)?.closest?.<HTMLTableCellElement>('td, th');
        if (!cell || !this.table.contains(cell)) return null;
        return { row: (cell.parentElement as HTMLTableRowElement).rowIndex, column: cell.cellIndex };
    }

    build() {
        const template = document.createElement('template');
        template.innerHTML = this.widget.html;
        const wrap = template.content.querySelector<HTMLElement>('.table-wrap')!;
        this.table = wrap.querySelector('table')!;
        this.htmls = [...this.table.rows].map((row) => [...row.cells].map((cell) => cell.innerHTML));
        for (const row of this.table.rows) for (const cell of row.cells) this.prepare(cell);
        const tools = document.createElement('div');
        tools.className = 'cm-live-table-tools';
        tools.contentEditable = 'false';
        const actions: [string, MessageKey, () => void][] = [
            ['add-row', 'editor.table.add_row', () => this.addRow()],
            ['add-column', 'editor.table.add_column', () => this.addColumn()],
            ['delete-row', 'editor.table.delete_row', () => this.removeRow()],
            ['delete-column', 'editor.table.delete_column', () => this.removeColumn()],
            ['delete-table', 'editor.table.delete_table', () => this.removeTable()],
        ];
        for (const [name, label, run] of actions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.tabIndex = -1;
            button.dataset.tableAction = name;
            button.textContent = t(label);
            button.addEventListener('mousedown', (event) => event.preventDefault());
            button.addEventListener('click', (event) => { event.preventDefault(); run(); });
            tools.append(button);
        }
        this.host.replaceChildren(wrap, tools);
        this.refreshTools();
        this.enhance(this.host);
    }

    prepare(cell: HTMLElement) {
        cell.contentEditable = 'plaintext-only';
        if (cell.contentEditable !== 'plaintext-only') cell.contentEditable = 'true';
        cell.setAttribute('role', 'textbox');
        cell.setAttribute('aria-label', t('editor.table.cell'));
        cell.spellcheck = useSession.getState().settings.editor.spellcheck;
    }

    enhance(root: HTMLElement) {
        const { math, mermaid } = useSession.getState().settings.preview;
        void enhancePreview(root, { math, mermaid, dark: document.documentElement.dataset.theme === 'dark', codeBlockCollapseLines: 0 })
            .catch(() => undefined).then(() => this.view.requestMeasure());
    }

    refreshTools() {
        const disabled: Record<string, boolean> = {
            'delete-row': !this.active || this.active.row === 0,
            'delete-column': !this.active || this.model.columns < 2,
        };
        this.host.querySelectorAll<HTMLButtonElement>('[data-table-action]').forEach((button) => {
            button.disabled = disabled[button.dataset.tableAction!] ?? false;
        });
    }

    update(widget: TableWidget) {
        this.updating = true;
        const rebuild = widget.revision !== this.widget.revision;
        this.widget = widget;
        this.model = parseTable(widget.source)!;
        const template = document.createElement('template');
        template.innerHTML = widget.html;
        const next = [...template.content.querySelectorAll('tr')].map((row) => [...row.cells].map((cell) => cell.innerHTML));
        const reshaped = next.length !== this.htmls.length || next.some((row, index) => row.length !== this.htmls[index]!.length);
        if (rebuild || reshaped) {
            const active = this.active;
            this.active = null;
            this.build();
            if (active) window.setTimeout(() => {
                if (document.activeElement === document.body && this.host.isConnected) this.focus(active, 'end');
            }, 0);
        } else {
            next.forEach((row, rowIndex) => row.forEach((html, column) => {
                const previous = this.htmls[rowIndex]![column];
                this.htmls[rowIndex]![column] = html;
                const cell = this.cell({ row: rowIndex, column })!;
                if (this.active?.row === rowIndex && this.active.column === column) {
                    const text = cellText(this.model, rowIndex, column);
                    if (domText(cell).trim() !== text) {
                        cell.textContent = text;
                        this.restoreCaret(cell);
                    }
                } else if (previous !== html) this.render(cell, html);
            }));
        }
        this.updating = false;
    }

    render(cell: HTMLElement, html: string) {
        cell.innerHTML = html;
        if (/data-math|<code/.test(html)) this.enhance(cell);
    }

    restoreCaret(cell: HTMLElement) {
        const head = this.view.state.selection.main.head;
        window.setTimeout(() => {
            if (document.activeElement !== cell || !this.active) return;
            const start = this.start + cellTextStart(this.model, this.active.row, this.active.column);
            this.setCaret(cell, Math.max(0, unescapeCell(this.view.state.sliceDoc(start, Math.max(start, head))).length));
        }, 0);
    }

    setCaret(cell: HTMLElement, offset: number) {
        const node = cell.firstChild;
        const selection = window.getSelection();
        if (node?.nodeType === Node.TEXT_NODE) selection?.collapse(node, Math.min(offset, node.textContent!.length));
        else selection?.collapse(cell, 0);
    }

    activate(position: CellPosition) {
        const cell = this.cell(position);
        if (!cell) return;
        if (this.active && (this.active.row !== position.row || this.active.column !== position.column)) this.deactivate();
        this.active = position;
        cell.classList.add('cm-live-cell-active');
        const text = cellText(this.model, position.row, position.column);
        if (cell.childElementCount || cell.textContent !== text) cell.textContent = text;
        this.refreshTools();
    }

    deactivate() {
        if (!this.active) return;
        const cell = this.cell(this.active);
        const html = this.htmls[this.active.row]?.[this.active.column];
        this.active = null;
        if (cell) {
            cell.classList.remove('cm-live-cell-active');
            if (html !== undefined) this.render(cell, html);
        }
        this.refreshTools();
    }

    focus(position: CellPosition, caret: 'start' | 'end' | 'all' | number = 'all') {
        const target = {
            row: Math.max(0, Math.min(position.row, this.table.rows.length - 1)),
            column: Math.max(0, Math.min(position.column, this.model.columns - 1)),
        };
        const cell = this.cell(target);
        if (!cell) return;
        this.activate(target);
        cell.focus({ preventScroll: true });
        if (caret === 'all') window.getSelection()?.selectAllChildren(cell);
        else this.setCaret(cell, caret === 'start' ? 0 : caret === 'end' ? Infinity : caret);
        if (typeof cell.scrollIntoView === 'function') cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    focusAt(position: number) {
        const at = cellAt(this.model, position - this.start);
        const start = this.start + cellTextStart(this.model, at.row, at.column);
        this.focus(at, position > start ? unescapeCell(this.view.state.sliceDoc(start, position)).length : 'start');
    }

    offsets(): { anchor: number; head: number } | null {
        const selection = window.getSelection();
        const cell = this.active && this.cell(this.active);
        if (!cell || !selection?.anchorNode || !cell.contains(selection.anchorNode) || !cell.contains(selection.focusNode)) return null;
        const measure = (node: Node, offset: number) => {
            const range = document.createRange();
            range.selectNodeContents(cell);
            range.setEnd(node, offset);
            return range.toString().length;
        };
        return { anchor: measure(selection.anchorNode, selection.anchorOffset), head: measure(selection.focusNode!, selection.focusOffset) };
    }

    documentSelection(textStart: number): { anchor: number; head: number } | null {
        const offsets = this.offsets();
        const cell = this.active && this.cell(this.active);
        if (!offsets || !cell) return null;
        const text = domText(cell);
        const lead = text.length - text.trimStart().length;
        const map = (offset: number) => textStart + escapeCell(text.trim().slice(0, Math.max(0, offset - lead))).length;
        return { anchor: map(offsets.anchor), head: map(offsets.head) };
    }

    onSelectionChange = () => {
        if (!this.active || this.updating || document.activeElement !== this.cell(this.active)) return;
        const selection = this.documentSelection(this.start + cellTextStart(this.model, this.active.row, this.active.column));
        const { main } = this.view.state.selection;
        if (!selection || (main.anchor === selection.anchor && main.head === selection.head)) return;
        if (Math.max(selection.anchor, selection.head) > this.view.state.doc.length) return;
        this.view.dispatch({ selection, annotations: tableEdit.of(true), userEvent: 'select' });
    };

    onInput = () => {
        const { active } = this;
        const cell = active && this.cell(active);
        if (!active || !cell) return;
        const change = editCell(this.model, active.row, active.column, domText(cell));
        if (!change) return;
        const start = this.start;
        this.view.dispatch({
            changes: { from: start + change.from, to: start + change.to, insert: change.insert },
            selection: this.documentSelection(start + change.textFrom) ?? { anchor: start + change.textFrom },
            annotations: tableEdit.of(true),
            userEvent: 'input.type.table',
        });
    };

    onBeforeInput = (event: InputEvent) => {
        if (/^format|^insert(?:Paragraph|LineBreak)$|^history/.test(event.inputType)) event.preventDefault();
    };

    insertText(text: string) {
        document.execCommand('insertText', false, text);
    }

    onPaste = (event: ClipboardEvent) => {
        event.preventDefault();
        event.stopPropagation();
        const text = event.clipboardData?.getData('text/plain').trim().replace(/\s*[\r\n]+\s*/g, ' ').replace(/\t/g, ' ');
        if (text) this.insertText(text);
    };

    onDrop = (event: DragEvent) => { event.preventDefault(); event.stopPropagation(); };

    onMouseDown = (event: MouseEvent) => {
        if (event.button !== 0) return;
        if (followLink(event)) return;
        const position = this.position(event.target);
        if (!position) {
            if (!(event.target as HTMLElement).closest('button, .table-wrap')) event.preventDefault();
            return;
        }
        if (this.active?.row === position.row && this.active.column === position.column) return;
        const cell = this.cell(position)!;
        if (!cell.childElementCount && cell.textContent === cellText(this.model, position.row, position.column)) return;
        event.preventDefault();
        this.focus(position, 'end');
        const from = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
        const point = from.caretPositionFromPoint?.(event.clientX, event.clientY);
        const range = point ? null : document.caretRangeFromPoint?.(event.clientX, event.clientY);
        const node = point?.offsetNode ?? range?.startContainer;
        if (node && cell.contains(node)) window.getSelection()?.collapse(node, point?.offset ?? range!.startOffset);
    };

    onFocusIn = (event: FocusEvent) => {
        const position = this.position(event.target);
        if (position && !this.updating) this.activate(position);
    };

    onFocusOut = (event: FocusEvent) => {
        if (this.updating || this.position(event.relatedTarget)) return;
        this.deactivate();
    };

    onKeyDown = (event: KeyboardEvent) => {
        const { active } = this;
        const cell = active && this.cell(active);
        if (!active || !cell || event.isComposing) return;
        if (event.ctrlKey || event.metaKey) {
            if (event.key.toLowerCase() === 'a' && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                window.getSelection()?.selectAllChildren(cell);
                return;
            }
            this.onSelectionChange();
            if (FORWARDED.test(event.key) && !(event.key.toLowerCase() === 'x' && !event.shiftKey) && runScopeHandlers(this.view, event, 'editor')) event.preventDefault();
            return;
        }
        if (event.altKey) return;
        const last = this.model.rows.length - 1;
        const handled = () => { event.preventDefault(); event.stopPropagation(); };
        const offsets = this.offsets();
        const caret = offsets && offsets.anchor === offsets.head ? offsets.head : null;
        if (event.key === 'Tab') {
            handled();
            if (event.shiftKey) this.step(active, -1);
            else if (active.row === last && active.column === this.model.columns - 1) this.addRow(0);
            else this.step(active, 1);
        } else if (event.key === 'Enter') {
            handled();
            if (event.shiftKey) this.insertText('<br>');
            else if (active.row === last) this.addRow(active.column);
            else this.focus({ row: active.row + 1, column: active.column });
        } else if (event.key === 'Escape') {
            handled();
            this.leave(1);
        } else if (event.key === 'ArrowUp' && this.atEdge(cell, -1)) {
            handled();
            if (active.row) this.focus({ row: active.row - 1, column: active.column }, 'end');
            else this.leave(-1);
        } else if (event.key === 'ArrowDown' && this.atEdge(cell, 1)) {
            handled();
            if (active.row < last) this.focus({ row: active.row + 1, column: active.column }, 'end');
            else this.leave(1);
        } else if (event.key === 'ArrowLeft' && !event.shiftKey && caret === 0) {
            handled();
            this.step(active, -1, 'end');
        } else if (event.key === 'ArrowRight' && !event.shiftKey && caret === domText(cell).length) {
            handled();
            this.step(active, 1, 'start');
        }
    };

    atEdge(cell: HTMLElement, direction: 1 | -1): boolean {
        const selection = window.getSelection();
        if (!selection?.rangeCount || !cell.textContent) return true;
        const caret = selection.getRangeAt(0).getClientRects()[0];
        if (!caret) return true;
        const contents = document.createRange();
        contents.selectNodeContents(cell);
        const box = contents.getBoundingClientRect();
        return direction < 0 ? caret.top - box.top < caret.height / 2 : box.bottom - caret.bottom < caret.height / 2;
    }

    step(from: CellPosition, direction: 1 | -1, caret: 'start' | 'end' | 'all' = 'all') {
        const index = from.row * this.model.columns + from.column + direction;
        if (index < 0) this.leave(-1);
        else if (index >= this.model.rows.length * this.model.columns) this.leave(1);
        else this.focus({ row: Math.floor(index / this.model.columns), column: index % this.model.columns }, caret);
    }

    leave(direction: 1 | -1) {
        const { view } = this;
        const from = this.start;
        const to = from + this.model.source.length;
        if (direction < 0) view.dispatch(from ? { selection: { anchor: from - 1 }, scrollIntoView: true }
            : { changes: { from: 0, insert: '\n' }, selection: { anchor: 0 }, effects: reparse.of(false), annotations: tableEdit.of(true), scrollIntoView: true, userEvent: 'input' });
        else view.dispatch(to < view.state.doc.length ? { selection: { anchor: to + 1 }, scrollIntoView: true }
            : { changes: { from: to, insert: '\n\n' }, selection: { anchor: to + 2 }, effects: reparse.of(false), annotations: tableEdit.of(true), scrollIntoView: true, userEvent: 'input' });
        view.focus();
    }

    restructure(source: string, focus: CellPosition) {
        const from = this.start;
        const next = parseTable(source);
        if (!next || source === this.model.source) return;
        this.deactivate();
        this.view.dispatch({
            changes: { from, to: from + this.model.source.length, insert: source },
            selection: { anchor: from + cellTextStart(next, focus.row, focus.column) },
            effects: reparse.of(false),
            annotations: tableEdit.of(true),
            userEvent: 'input.table',
        });
        this.focus(focus);
    }

    addRow(column = this.active?.column ?? 0) {
        const at = (this.active?.row ?? this.model.rows.length - 1) + 1;
        this.restructure(insertRow(this.model, at), { row: at, column });
    }
    addColumn() {
        const at = (this.active?.column ?? this.model.columns - 1) + 1;
        this.restructure(insertColumn(this.model, at), { row: this.active?.row ?? 0, column: at });
    }
    removeRow() {
        const { active } = this;
        if (active) this.restructure(deleteRow(this.model, active.row), { row: Math.min(active.row, this.model.rows.length - 2), column: active.column });
    }
    removeColumn() {
        const { active } = this;
        if (active) this.restructure(deleteColumn(this.model, active.column), { row: active.row, column: Math.min(active.column, this.model.columns - 2) });
    }
    removeTable() {
        const from = this.start;
        const { view } = this;
        this.active = null;
        view.dispatch({ changes: { from, to: from + this.model.source.length }, selection: { anchor: from }, effects: reparse.of(false), annotations: tableEdit.of(true), userEvent: 'delete' });
        view.focus();
    }
}

export class TableWidget extends WidgetType {
    constructor(readonly id: number, readonly html: string, readonly source: string, readonly revision: number) { super(); }
    eq(other: TableWidget) {
        return this.id === other.id && this.html === other.html && this.source === other.source && this.revision === other.revision;
    }
    toDOM(view: EditorView) {
        const host = document.createElement('div');
        host.className = 'ink-prose cm-live-block cm-live-table';
        host.dataset.font = useSession.getState().settings.appearance.proseFont;
        controllers.set(host, new TableController(view, host, this));
        return host;
    }
    updateDOM(dom: HTMLElement, _view: EditorView, previous?: WidgetType) {
        const controller = controllers.get(dom);
        if (!controller || (previous as TableWidget | undefined)?.id !== this.id) return false;
        dom.dataset.font = useSession.getState().settings.appearance.proseFont;
        controller.update(this);
        return true;
    }
    destroy(dom: HTMLElement) { controllers.get(dom)?.destroy(); controllers.delete(dom); }
    ignoreEvent() { return true; }
}

export function tableController(view: EditorView, from: number): TableController | null {
    for (const host of view.contentDOM.querySelectorAll<HTMLElement>('.cm-live-table')) {
        const controller = controllers.get(host);
        if (controller && controller.start === from) return controller;
    }
    return null;
}

export function isTableSource(state: EditorState, from: number, to: number): boolean {
    return parseTable(state.sliceDoc(from, to)) !== null;
}
