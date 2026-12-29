import { EditorState, Prec, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { codeFolding, foldEffect, foldedRanges, unfoldEffect } from '@codemirror/language';
import type { MarkdownBlock } from '../lib/markdown/renderer';
import { t } from '../lib/i18n';

export interface Section { line: number; from: number; to: number }
export type FoldStatus = 'none' | 'open' | 'folded';

export const foldStateKey = (userId: string, noteId: string) => `inkstone:folded-headings:${userId}:${noteId}`;

export function headingSections(state: EditorState, blocks: readonly MarkdownBlock[]): Section[] {
    const doc = state.doc;
    const headings = blocks.filter((block) => block.kind === 'heading' && block.endLine <= doc.lines);
    return headings.flatMap((block, index) => {
        const next = headings.slice(index + 1).find((other) => other.level <= block.level);
        let last = next ? next.startLine : doc.lines;
        while (last > block.endLine && !doc.line(last).text.trim()) last--;
        if (last <= block.endLine) return [];
        return [{ line: block.startLine, from: doc.line(block.endLine).to, to: doc.line(last).to }];
    });
}

export function foldAt(state: EditorState, from: number): { from: number; to: number } | null {
    let found: { from: number; to: number } | null = null;
    foldedRanges(state).between(from, from, (start, end) => { if (start === from) found = { from: start, to: end }; });
    return found;
}

export function toggleSection(view: EditorView, section: Section): void {
    const folded = foldAt(view.state, section.from);
    if (folded) { view.dispatch({ effects: unfoldEffect.of(folded) }); return; }
    const hidden = view.state.selection.ranges.some((range) => range.to > section.from && range.from <= section.to);
    view.dispatch({
        effects: foldEffect.of({ from: section.from, to: section.to }),
        selection: hidden ? { anchor: section.from } : undefined,
    });
}

export function foldButton(view: EditorView, status: FoldStatus, current: (button: HTMLElement) => Section | undefined): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.tabIndex = -1;
    button.contentEditable = 'false';
    button.className = 'cm-live-fold';
    button.setAttribute('aria-expanded', String(status !== 'folded'));
    button.setAttribute('aria-label', t(status === 'folded' ? 'editor.fold.expand' : 'editor.fold.collapse'));
    button.addEventListener('mousedown', (event) => { event.preventDefault(); event.stopPropagation(); });
    button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const section = current(button);
        if (section) toggleSection(view, section);
    });
    return button;
}

class FoldWidget extends WidgetType {
    constructor(readonly status: FoldStatus, readonly label: string, readonly sections: (state: EditorState) => Section[]) { super(); }
    eq(other: FoldWidget) { return this.status === other.status && this.label === other.label; }
    toDOM(view: EditorView) {
        return foldButton(view, this.status, (button) => {
            const line = view.state.doc.lineAt(view.posAtDOM(button)).number - 1;
            return this.sections(view.state).find((section) => section.line === line);
        });
    }
    ignoreEvent() { return true; }
}

function readFolds(key: string | null): number[] {
    if (!key) return [];
    try {
        const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
        return Array.isArray(value) ? value.filter((line): line is number => Number.isInteger(line)) : [];
    } catch {
        return [];
    }
}

function writeFolds(key: string | null, lines: number[]): void {
    if (!key) return;
    try {
        if (lines.length) localStorage.setItem(key, JSON.stringify(lines));
        else localStorage.removeItem(key);
    } catch {
        return;
    }
}

export function sectionFolding(sections: (state: EditorState) => Section[], key: string | null): Extension {
    const unfold = (view: EditorView, matches: (from: number, to: number) => boolean): boolean => {
        const effects: ReturnType<typeof unfoldEffect.of>[] = [];
        foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => { if (matches(from, to)) effects.push(unfoldEffect.of({ from, to })); });
        if (effects.length) view.dispatch({ effects });
        return effects.length > 0;
    };
    const caret = (view: EditorView) => view.state.selection.main.empty ? view.state.selection.main.head : -1;
    return [
        EditorState.transactionFilter.of((tr) => {
            if (!tr.selection || tr.docChanged || !tr.selection.main.empty || tr.selection.ranges.length > 1) return tr;
            const { head } = tr.selection.main;
            let anchor = head;
            foldedRanges(tr.startState).between(head, head, (from, to) => {
                if (to === head && from < to) anchor = from;
            });
            return anchor === head ? tr : [tr, { selection: { anchor }, sequential: true }];
        }),
        codeFolding({
            placeholderDOM: (_view, onclick) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.tabIndex = -1;
                button.className = 'cm-live-folded';
                button.textContent = '…';
                button.setAttribute('aria-label', t('editor.fold.expand'));
                button.onclick = onclick;
                return button;
            },
        }),
        Prec.highest(keymap.of([
            { key: 'Enter', run: (view) => { unfold(view, (from) => from === caret(view)); return false; } },
            { key: 'ArrowRight', run: (view) => {
                const fold = foldAt(view.state, caret(view));
                if (!fold) return false;
                if (fold.to < view.state.doc.length) view.dispatch({ selection: { anchor: fold.to + 1 }, scrollIntoView: true, userEvent: 'select' });
                return true;
            } },
            { key: 'Delete', run: (view) => unfold(view, (from) => from === caret(view)) },
            { key: 'Backspace', run: (view) => unfold(view, (_from, to) => to === caret(view) - 1) },
        ])),
        ViewPlugin.fromClass(class {
            decorations: DecorationSet;
            saved = '';
            restored = false;
            alive = true;
            constructor(view: EditorView) {
                this.decorations = this.build(view.state);
                this.restore(view);
            }
            restore(view: EditorView) {
                queueMicrotask(() => {
                    if (!this.alive || this.restored || !sections(view.state).length) return;
                    const lines = new Set(readFolds(key));
                    this.saved = JSON.stringify([...lines]);
                    this.restored = true;
                    const effects = sections(view.state).filter((section) => lines.has(section.line))
                        .map(({ from, to }) => foldEffect.of({ from, to }));
                    if (effects.length) view.dispatch({ effects });
                });
            }
            update(update: ViewUpdate) {
                const changed = foldedRanges(update.state) !== foldedRanges(update.startState);
                if (!changed && sections(update.state) === sections(update.startState) && !update.docChanged) return;
                this.decorations = this.build(update.state);
                if (!this.restored) this.restore(update.view);
                if (!this.restored || (!changed && !update.docChanged)) return;
                const lines: number[] = [];
                foldedRanges(update.state).between(0, update.state.doc.length, (from) => { lines.push(update.state.doc.lineAt(from).number - 1); });
                const next = JSON.stringify(lines);
                if (next !== this.saved) { this.saved = next; writeFolds(key, lines); }
            }
            build(state: EditorState): DecorationSet {
                const ranges: Range<Decoration>[] = [];
                for (const section of sections(state)) {
                    if (section.line >= state.doc.lines) continue;
                    const status = foldAt(state, section.from) ? 'folded' : 'open';
                    const label = t(status === 'folded' ? 'editor.fold.expand' : 'editor.fold.collapse');
                    ranges.push(Decoration.widget({ widget: new FoldWidget(status, label, sections), side: -1 })
                        .range(state.doc.line(section.line + 1).from));
                }
                return Decoration.set(ranges, true);
            }
            destroy() { this.alive = false; }
        }, { decorations: (plugin) => plugin.decorations }),
    ];
}
