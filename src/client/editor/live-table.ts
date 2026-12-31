import { Annotation, StateEffect, type EditorState } from '@codemirror/state';
import { EditorView, WidgetType, runScopeHandlers } from '@codemirror/view';
import { enhancePreview } from '../lib/markdown/enhance';
import { useSession } from '../store/session';
import { useUi } from '../store/ui';
import { t, type MessageKey } from '../lib/i18n';
import { followLink } from './live-links';
import {
    cellAt, cellText, cellTextStart, deleteColumn, deleteRow, editCell, escapeCell, insertColumn, insertRow, parseCells, parseTable, rangeMarkdown, readCells,
    tableMarkdown, unescapeCell, writeCells, type CellRange, type TableModel,
} from './table-model';

export const tableEdit = Annotation.define<boolean>();
export const reparse = StateEffect.define<boolean>();

interface CellPosition { row: number; column: number }
const controllers = new WeakMap<HTMLElement, TableController>();
const heights = new Map<number, number>();
const CELLS_MIME = 'application/x-inkstone-cells';
const FORWARDED = /^(?:[bikezyfhBIKEZYFH]|[xX]|\/)$/;

function clipboardCells(clipboard: DataTransfer): string[][] | null {
    try {
        const cells: unknown = JSON.parse(clipboard.getData(CELLS_MIME));
        if (Array.isArray(cells) && cells.length && cells.every((row) => Array.isArray(row) && row.length && row.every((cell) => typeof cell === 'string'))) return cells;
    } catch { return parseCells(clipboard.getData('text/plain'), clipboard.getData('text/html')); }
    return null;
}

const domText = (cell: HTMLElement) => (cell.textContent ?? '').replace(/[\r\n]+/g, ' ').replace(/\u00a0/g, ' ');

class TableController {
    model: TableModel;
    table!: HTMLTableElement;
    htmls: string[][] = [];
    active: CellPosition | null = null;
    range: { anchor: CellPosition; head: CellPosition } | null = null;
    updating = false;
    offset: number | null = null;
    stopDrag: (() => void) | null = null;
    observer: ResizeObserver;

    constructor(readonly view: EditorView, readonly host: HTMLElement, public widget: TableWidget) {
        this.model = parseTable(widget.source)!;
        this.build();
        this.observer = new ResizeObserver(() => {
            if (host.offsetHeight) heights.set(this.widget.id, host.offsetHeight);
            view.requestMeasure();
        });
        this.observer.observe(host);
        host.addEventListener('mousedown', this.onMouseDown);
        host.addEventListener('focusin', this.onFocusIn);
        host.addEventListener('focusout', this.onFocusOut);
        host.addEventListener('input', this.onInput);
        host.addEventListener('beforeinput', this.onBeforeInput);
        host.addEventListener('keydown', this.onKeyDown);
        host.addEventListener('copy', this.onCopy);
        host.addEventListener('cut', this.onCopy);
        host.addEventListener('paste', this.onPaste);
        host.addEventListener('drop', this.onDrop);
        document.addEventListener('selectionchange', this.onSelectionChange);
    }

    destroy() {
        this.stopDrag?.();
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
            ['copy', 'editor.table.copy_table', () => this.copy()],
            ['select-column', 'editor.table.select_column', () => this.selectColumn()],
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
        const range = this.bounds();
        const disabled: Record<string, boolean> = {
            'select-column': !range,
            'delete-row': !range || range.bottom === 0,
            'delete-column': !range || range.right - range.left + 1 >= this.model.columns,
        };
        this.host.querySelectorAll<HTMLButtonElement>('[data-table-action]').forEach((button) => {
            button.disabled = disabled[button.dataset.tableAction!] ?? false;
            if (button.dataset.tableAction === 'copy') button.textContent = t(this.range ? 'editor.table.copy_selection' : 'editor.table.copy_table');
        });
    }

    bounds(): CellRange | null {
        if (!this.active) return null;
        const { anchor, head } = this.range ?? { anchor: this.active, head: this.active };
        return {
            top: Math.min(anchor.row, head.row), bottom: Math.max(anchor.row, head.row),
            left: Math.min(anchor.column, head.column), right: Math.max(anchor.column, head.column),
        };
    }

    paintRange() {
        const range = this.range && this.bounds();
        this.host.classList.toggle('cm-live-table-ranged', Boolean(range));
        [...this.table.rows].forEach((row, rowIndex) => [...row.cells].forEach((cell, column) => {
            cell.classList.toggle('cm-live-cell-selected', Boolean(range && rowIndex >= range.top && rowIndex <= range.bottom && column >= range.left && column <= range.right));
        }));
        this.refreshTools();
    }

    select(head: CellPosition, anchor = this.range?.anchor ?? this.active) {
        if (!anchor) return;
        const limit = ({ row, column }: CellPosition) => ({
            row: Math.max(0, Math.min(row, this.model.rows.length - 1)), column: Math.max(0, Math.min(column, this.model.columns - 1)),
        });
        const next = { anchor: limit(anchor), head: limit(head) };
        if (this.active?.row !== next.anchor.row || this.active.column !== next.anchor.column) this.focus(next.anchor, 'start');
        this.range = next;
        const cell = this.cell(next.anchor);
        if (cell) this.setCaret(cell, 0);
        this.paintRange();
    }

    clearRange() {
        if (!this.range) return;
        this.range = null;
        this.paintRange();
    }

    selectColumn() {
        const range = this.bounds();
        if (range) this.select({ row: Infinity, column: range.right }, { row: 0, column: range.left });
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
        if (this.range) {
            const { anchor, head } = this.range;
            if (!this.active || !this.cell(anchor) || !this.cell(head)) this.range = null;
            this.paintRange();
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
        this.clearRange();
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
        this.clearRange();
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
        this.holdPosition();
    };

    cellOffset(): number | null {
        const cell = this.active && this.cell(this.active);
        return cell ? cell.getBoundingClientRect().top - this.host.getBoundingClientRect().top : null;
    }

    holdPosition() {
        const offset = this.cellOffset();
        if (this.offset !== null && offset !== null && Math.abs(offset - this.offset) > 1) this.view.scrollDOM.scrollTop += offset - this.offset;
        this.offset = null;
    }

    onBeforeInput = (event: InputEvent) => {
        this.clearRange();
        this.offset = this.cellOffset();
        if (/^format|^insert(?:Paragraph|LineBreak)$|^history/.test(event.inputType)) event.preventDefault();
    };

    insertText(text: string) {
        document.execCommand('insertText', false, text);
    }

    fillClipboard(clipboard: DataTransfer, range: CellRange) {
        const cells = readCells(this.model, range);
        const rows = this.htmls.slice(range.top, range.bottom + 1).map((row) => `<tr>${row.slice(range.left, range.right + 1).map((html) => `<td>${html}</td>`).join('')}</tr>`);
        clipboard.setData('text/plain', cells.length === 1 && cells[0]!.length === 1 ? cells[0]![0]! : rangeMarkdown(this.model, range));
        clipboard.setData('text/html', `<table><tbody>${rows.join('')}</tbody></table>`);
        clipboard.setData(CELLS_MIME, JSON.stringify(cells));
    }

    onCopy = (event: ClipboardEvent) => {
        const range = this.range && this.bounds();
        if (!range || !event.clipboardData) return;
        event.preventDefault();
        event.stopPropagation();
        this.fillClipboard(event.clipboardData, range);
        if (event.type === 'cut') this.clearCells(range);
    };

    copy() {
        const range = (this.range && this.bounds()) ?? { top: 0, left: 0, bottom: this.model.rows.length - 1, right: this.model.columns - 1 };
        const { toast } = useUi.getState();
        const listener = (event: ClipboardEvent) => {
            if (!event.clipboardData) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            this.fillClipboard(event.clipboardData, range);
        };
        document.addEventListener('copy', listener, true);
        const copied = document.execCommand('copy');
        document.removeEventListener('copy', listener, true);
        void (copied ? Promise.resolve() : navigator.clipboard.writeText(rangeMarkdown(this.model, range)))
            .then(() => toast({ title: t('common.copied') }))
            .catch(() => toast({ title: t('preview.could_not_copy'), tone: 'danger' }));
    }

    clearCells(range: CellRange) {
        const focus = { row: range.top, column: range.left };
        const head = { row: range.bottom, column: range.right };
        this.restructure(writeCells(this.model, range.top, range.left, readCells(this.model, range).map((row) => row.map(() => ''))), focus);
        this.select(head, focus);
    }

    pasteCells(cells: string[][]) {
        const range = this.bounds();
        if (!range) return;
        const fill = cells.length === 1 && cells[0]!.length === 1;
        const values = fill ? readCells(this.model, range).map((row) => row.map(() => cells[0]![0]!)) : cells;
        const focus = { row: range.top, column: range.left };
        this.restructure(writeCells(this.model, range.top, range.left, values), focus);
        this.select({ row: range.top + values.length - 1, column: range.left + Math.max(...values.map((row) => row.length)) - 1 }, focus);
    }

    onPaste = (event: ClipboardEvent) => {
        event.preventDefault();
        event.stopPropagation();
        if (!event.clipboardData) return;
        const text = event.clipboardData.getData('text/plain').trim().replace(/\s*[\r\n]+\s*/g, ' ').replace(/\t/g, ' ');
        const cells = clipboardCells(event.clipboardData) ?? (this.range && text ? [[text]] : null);
        if (cells && (this.range || cells.length > 1 || cells[0]!.length > 1)) this.pasteCells(cells);
        else if (cells?.[0]?.[0] ?? text) this.insertText(cells?.[0]?.[0] ?? text);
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
        if (event.shiftKey && this.active) {
            event.preventDefault();
            this.select(position);
            return;
        }
        this.clearRange();
        this.startDrag(position);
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

    startDrag(anchor: CellPosition) {
        this.stopDrag?.();
        const move = (event: MouseEvent) => {
            if (!(event.buttons & 1)) { this.stopDrag?.(); return; }
            const head = this.position(event.target);
            if (!head || (!this.range && head.row === anchor.row && head.column === anchor.column)) return;
            event.preventDefault();
            if (this.range?.head.row !== head.row || this.range.head.column !== head.column) this.select(head, anchor);
        };
        const stop = () => {
            document.removeEventListener('mousemove', move);
            document.removeEventListener('mouseup', stop);
            this.stopDrag = null;
        };
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', stop);
        this.stopDrag = stop;
    }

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
                const selected = this.offsets();
                const whole = selected && Math.abs(selected.anchor - selected.head) === domText(cell).length;
                if (this.range || whole) this.select({ row: Infinity, column: Infinity }, { row: 0, column: 0 });
                else window.getSelection()?.selectAllChildren(cell);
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
        const arrow = ({ ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] } as Record<string, [number, number]>)[event.key];
        if (event.shiftKey && arrow) {
            const edge = arrow[0] ? this.atEdge(cell, arrow[0] as 1 | -1) : offsets?.head === (arrow[1] < 0 ? 0 : domText(cell).length);
            if (!this.range && !edge) return;
            handled();
            const { row, column } = this.range?.head ?? active;
            this.select({ row: row + arrow[0], column: column + arrow[1] });
            return;
        }
        if (this.range && (event.key === 'Escape' || event.key === 'Delete' || event.key === 'Backspace')) {
            handled();
            if (event.key === 'Escape') this.clearRange();
            else this.clearCells(this.bounds()!);
            return;
        }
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
        const range = this.bounds();
        if (!active || !range) return;
        const top = Math.max(1, range.top);
        let source = this.model.source;
        for (let row = range.bottom; row >= top; row--) source = deleteRow(parseTable(source)!, row);
        this.restructure(source, { row: Math.min(top, this.model.rows.length - (range.bottom - top + 1) - 1), column: active.column });
    }
    removeColumn() {
        const { active } = this;
        const range = this.bounds();
        if (!active || !range) return;
        let source = this.model.source;
        for (let column = range.right; column >= range.left; column--) source = deleteColumn(parseTable(source)!, column);
        this.restructure(source, { row: active.row, column: Math.min(range.left, this.model.columns - (range.right - range.left + 1) - 1) });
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
    get estimatedHeight() { return heights.get(this.id) ?? this.source.split('\n').length * 38; }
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

export function pasteTable(event: ClipboardEvent, view: EditorView): boolean {
    const cells = event.clipboardData && !event.clipboardData.files.length && clipboardCells(event.clipboardData);
    if (!cells || (cells.length === 1 && cells[0]!.length === 1)) return false;
    event.preventDefault();
    const text = event.clipboardData!.getData('text/plain').trim();
    const table = parseTable(text) ? text : tableMarkdown(cells);
    const { from, to } = view.state.selection.main;
    const { doc } = view.state;
    const first = doc.lineAt(from);
    const last = doc.lineAt(to);
    const before = doc.sliceString(first.from, from).trim() ? '\n\n' : first.number > 1 && doc.line(first.number - 1).text.trim() ? '\n' : '';
    const after = doc.sliceString(to, last.to).trim() ? '\n\n' : last.number === doc.lines ? '\n\n' : doc.line(last.number + 1).text.trim() ? '\n' : '';
    const insert = before + table + after;
    const end = from + insert.length;
    view.dispatch({
        changes: { from, to, insert }, selection: { anchor: after ? end : Math.min(end + 1, doc.length + insert.length - (to - from)) },
        effects: reparse.of(false), scrollIntoView: true, userEvent: 'input.paste',
    });
    return true;
}
