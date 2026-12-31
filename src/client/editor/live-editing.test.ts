import { EditorState } from '@codemirror/state';
import { history, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { foldedRanges } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n, setLocaleAsync } from '../lib/i18n';
import { renderMarkdownBlocks } from '../lib/markdown/renderer';
import { livePreview } from './live-preview';

let view: EditorView;
beforeEach(async () => {
    await initI18n();
    await setLocaleAsync('en-US', false);
    localStorage.clear();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
});
afterEach(() => {
    view?.destroy();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(Range.prototype, 'getClientRects');
    Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
});

function editor(doc: string, foldKey: string | null = null) {
    view = new EditorView({ parent: document.body, state: EditorState.create({
        doc, extensions: [history(), markdown({ base: markdownLanguage, addKeymap: false }), livePreview(() => {}, () => '', foldKey)],
    }) });
    return view;
}
const source = () => view.state.doc.toString();
const line = (index: number) => view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')[index]!.textContent;
const cell = (row: number, column: number) => view.dom.querySelector<HTMLTableElement>('.cm-live-table table')!.rows[row]!.cells[column]!;
const folds = () => { let count = 0; foldedRanges(view.state).between(0, view.state.doc.length, () => { count++; }); return count; };
function focus(target: HTMLElement) {
    target.tabIndex = -1;
    target.focus();
}
function edit(target: HTMLElement, text: string) {
    focus(target);
    target.textContent = text;
    target.dispatchEvent(new Event('input', { bubbles: true }));
}
function action(name: string) { view.dom.querySelector<HTMLButtonElement>(`[data-table-action="${name}"]`)!.click(); }

const LIST = '- [ ] [Brush](https://example.com/a/very/long/address/that/used/to/fill/the/screen)\n- [x] **Lock**\n- plain';
const TABLE = '| Tool   | Link |\n|--------|------|\n| Vice   |      |\n| Clamps | **x** |';
const SECTIONS = '# One\n\ntext\n\n## Two\n\nhidden\n\n## Three\n\nend';

describe('inline editing', () => {
    it('keeps other list items rendered while one is edited', () => {
        editor(LIST);
        view.focus();
        view.dispatch({ selection: { anchor: source().indexOf('Lock') } });
        expect(line(0)).toBe('Brush');
        expect(line(1)).toBe('**Lock**');
        expect(line(2)).toBe('plain');
        expect(view.dom.querySelectorAll('.cm-live-task')).toHaveLength(2);
    });
    it('abbreviates the address of the link being edited', () => {
        editor(LIST);
        view.focus();
        view.dispatch({ selection: { anchor: source().indexOf('Brush') + 2 } });
        expect(line(0)).toBe('[Brush](example.com…)');
        view.dispatch({ selection: { anchor: source().indexOf('/very') } });
        expect(line(0)).toContain('/very/long/address');
    });
    it('toggles a task from its checkbox', () => {
        editor(LIST);
        view.dom.querySelector<HTMLInputElement>('.cm-live-task input')!.click();
        expect(source().startsWith('- [x] [Brush]')).toBe(true);
    });
    it('falls back to full rendering for content without an inline form', () => {
        const kinds = (text: string) => renderMarkdownBlocks(text).blocks.map((block) => block.inline);
        expect(kinds('# Title\n\ntext **b** [a](https://b.c) [[Note]] #tag \\*\n\n- [ ] one\n  1. two')).toEqual([true, true, true]);
        expect(kinds('$x$\n\n![a](b.png)\n\n%%c%% d\n\n> q\n\na<br>b')).toEqual([false, false, false, false, false]);
    });
});

describe('table editing', () => {
    it('stays a table while a cell is edited and changes only that cell', () => {
        editor(`Intro\n\n${TABLE}`);
        edit(cell(1, 0), 'Bench | vice');
        expect(source()).toBe(`Intro\n\n${TABLE.replace('Vice ', 'Bench \\| vice ')}`);
        expect(cell(1, 0).textContent).toBe('Bench | vice');
        expect(undo(view)).toBe(true);
        expect(source()).toBe(`Intro\n\n${TABLE}`);
        expect(cell(1, 0).textContent).toBe('Vice');
    });
    it('shows Markdown only in the focused cell', () => {
        editor(TABLE);
        expect(cell(2, 1).innerHTML).toBe('<strong>x</strong>');
        focus(cell(2, 1));
        expect(cell(2, 1).textContent).toBe('**x**');
        focus(cell(1, 0));
        expect(cell(2, 1).innerHTML).toBe('<strong>x</strong>');
    });
    it('keeps the edited cell when text is added above the table', () => {
        editor(TABLE);
        const target = cell(1, 1);
        edit(target, 'shop');
        view.dispatch({ changes: { from: 0, insert: 'Top\n\n' } });
        expect(cell(1, 1)).toBe(target);
        edit(target, 'shop 2');
        expect(source()).toContain('Top\n\n| Tool');
        expect(source()).toContain('| shop 2 |');
    });
    it('adds and removes rows, columns and the table', () => {
        editor(`${TABLE}\n\nAfter`);
        focus(cell(1, 0));
        action('add-row');
        expect(source().split('\n')[3]).toBe('|  |  |');
        action('delete-row');
        expect(source()).toBe(`${TABLE}\n\nAfter`);
        focus(cell(0, 0));
        action('add-column');
        expect(source().split('\n')[1]).toBe('| -------- | --- | ------ |');
        action('delete-column');
        expect(source().split('\n')[0]).toBe('| Tool | Link |');
        action('delete-table');
        expect(source()).toBe('\n\nAfter');
    });
});

describe('collapsible headings', () => {
    const button = (index: number) => view.dom.querySelectorAll<HTMLButtonElement>('.cm-live-fold')[index]!;
    it('hides a section up to the next heading of the same level without changing the note', async () => {
        editor(SECTIONS);
        await Promise.resolve();
        button(1).click();
        expect(view.contentDOM.textContent).not.toContain('hidden');
        expect(view.contentDOM.textContent).toContain('Three');
        expect(source()).toBe(SECTIONS);
        button(1).click();
        expect(view.contentDOM.textContent).toContain('hidden');
    });
    it('keeps the caret on the visible heading of a collapsed section', async () => {
        editor(SECTIONS);
        await Promise.resolve();
        button(1).click();
        view.dispatch({ selection: { anchor: SECTIONS.indexOf('hidden') + 6 } });
        expect(view.state.selection.main.head).toBe(SECTIONS.indexOf('## Two') + 6);
    });
    it('remembers collapsed sections', async () => {
        editor(SECTIONS, 'folds');
        await Promise.resolve();
        button(1).click();
        expect(localStorage.getItem('folds')).toBe('[4]');
        view.destroy();
        editor(SECTIONS, 'folds');
        await Promise.resolve();
        expect(folds()).toBe(1);
        button(1).click();
        expect(localStorage.getItem('folds')).toBeNull();
    });
    it('keeps the measured size of a table while it is edited', () => {
        editor(TABLE);
        const widgets = () => {
            const found: number[] = [];
            for (const set of view.state.facet(EditorView.decorations)) if (typeof set !== 'function') set.between(0, view.state.doc.length, (_from, _to, value) => {
                if (value.spec.widget) found.push(value.spec.widget.estimatedHeight);
            });
            return found;
        };
        expect(Math.min(...widgets())).toBeGreaterThan(100);
        edit(cell(1, 0), 'Bench vice');
        expect(Math.min(...widgets())).toBeGreaterThan(100);
    });
});
