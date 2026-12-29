import { StateEffect, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { encodeDataValue } from '../lib/markdown/data-attr';
import { parseWikiTarget } from '../lib/markdown/renderer';
import { t } from '../lib/i18n';
import { setTaskAtLine } from './commands';
import { followLink } from './live-links';

type SyntaxNode = ReturnType<typeof syntaxTree>['topNode'];

export interface InlineContext {
    focused: boolean;
    searching: boolean;
    covered: DecorationSet;
    raw: { from: number; to: number }[];
}

const pointerSettled = StateEffect.define<null>();
const TASK = /^(\[([ xX])\])(\s+|$)/;
const LIST_PREFIX = /^\s*(?:[-*+]|\d+[.)])(?:\s+(?:\[[ xX]\](?:\s+|$))?|$)/;
const SKIPPED = new Set(['HTMLBlock', 'CommentBlock', 'ProcessingInstructionBlock', 'Table', 'LinkReference', 'Image', 'Comment', 'ProcessingInstruction', 'HTMLTag']);
const SPANS: Record<string, string> = {
    StrongEmphasis: 'cm-live-strong', Emphasis: 'cm-live-em', Strikethrough: 'cm-md-strike', InlineCode: 'cm-live-code',
};
const LONG_ADDRESS = 32;

class BulletWidget extends WidgetType {
    constructor(readonly depth: number) { super(); }
    eq(other: BulletWidget) { return this.depth === other.depth; }
    toDOM() {
        const bullet = document.createElement('span');
        bullet.className = 'cm-live-bullet';
        bullet.dataset.level = String(this.depth % 3);
        return bullet;
    }
    ignoreEvent() { return false; }
}

class TaskWidget extends WidgetType {
    constructor(readonly checked: boolean, readonly label: string) { super(); }
    eq(other: TaskWidget) { return this.checked === other.checked && this.label === other.label; }
    toDOM(view: EditorView) {
        const host = document.createElement('span');
        host.className = 'cm-live-task ink-prose';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = this.checked;
        input.setAttribute('aria-label', this.label);
        input.addEventListener('mousedown', (event) => event.preventDefault());
        input.addEventListener('click', (event) => {
            event.preventDefault();
            setTaskAtLine(view, view.state.doc.lineAt(view.posAtDOM(host)).number, !this.checked);
        });
        host.append(input);
        return host;
    }
    ignoreEvent() { return true; }
}

class AddressWidget extends WidgetType {
    constructor(readonly address: string, readonly label: string) { super(); }
    eq(other: AddressWidget) { return this.address === other.address && this.label === other.label; }
    toDOM(view: EditorView) {
        const chip = document.createElement('span');
        chip.className = 'cm-live-address';
        const host = /^<?(?:https?:\/\/)?(?:www\.)?([^/?#>]+)/i.exec(this.address)?.[1] ?? '';
        chip.textContent = `${host.slice(0, LONG_ADDRESS)}…`;
        chip.title = this.label;
        chip.addEventListener('mousedown', (event) => {
            event.preventDefault();
            const from = view.posAtDOM(chip);
            view.dispatch({ selection: { anchor: from, head: from + this.address.length }, userEvent: 'select' });
            view.focus();
        });
        return chip;
    }
    ignoreEvent() { return true; }
}

function buildInline(view: EditorView, context: InlineContext): { decorations: DecorationSet; atomic: DecorationSet } {
    const { state } = view;
    const { doc } = state;
    const ranges: Range<Decoration>[] = [];
    const atomic: Range<Decoration>[] = [];
    const seen = new Set<string>();
    const reveal = context.searching;
    const touches = (from: number, to: number) => reveal
        || (context.focused && state.selection.ranges.some((range) => range.from <= to && range.to >= from));
    const lineTouched = (pos: number) => { const line = doc.lineAt(pos); return touches(line.from, line.to); };
    const mark = (from: number, to: number, cls: string, attributes?: Record<string, string>) => {
        if (from < to) ranges.push(Decoration.mark({ class: cls, attributes }).range(from, to));
    };
    const lineClass = (pos: number, cls: string, attributes?: Record<string, string>) => {
        const from = doc.lineAt(pos).from;
        const key = `${from}:${cls}`;
        if (seen.has(key)) return;
        seen.add(key);
        ranges.push(Decoration.line({ class: cls, attributes }).range(from));
    };
    const replace = (from: number, to: number, widget?: WidgetType, solid = false) => {
        if (from >= to || doc.lineAt(from).to < to) return;
        const range = Decoration.replace(widget ? { widget } : {}).range(from, to);
        ranges.push(range);
        if (solid) atomic.push(range);
    };
    const covered = (from: number, to: number) => {
        let hit = false;
        context.covered.between(from, to, (start, end) => { if (start <= from && end >= to) hit = true; });
        return hit || context.raw.some((range) => range.from <= from && range.to >= to);
    };
    const depthOf = (node: SyntaxNode) => {
        let depth = 0;
        for (let parent = node.parent; parent; parent = parent.parent) if (parent.name === 'ListItem') depth++;
        return depth;
    };

    for (const visible of view.visibleRanges) {
        const literal: { from: number; to: number }[] = [];
        const listLines = new Map<number, { depth: number; marker: boolean }>();
        const solidLines = new Set<number>();
        syntaxTree(state).iterate({ from: visible.from, to: visible.to, enter(ref) {
            const { name, from, to } = ref;
            if (name === 'Document') return true;
            const line = doc.lineAt(from);
            if (covered(Math.max(from, line.from), Math.min(to, line.to))) {
                if (to <= line.to || SKIPPED.has(name)) return false;
                return true;
            }
            if (SKIPPED.has(name)) { literal.push({ from, to }); return false; }
            if (name === 'FencedCode' || name === 'CodeBlock') {
                literal.push({ from, to });
                const last = doc.lineAt(Math.min(to, visible.to)).number;
                for (let n = doc.lineAt(Math.max(from, visible.from)).number; n <= last; n++) {
                    lineClass(doc.line(n).from, 'cm-md-codeblock-line');
                    solidLines.add(n);
                }
                return false;
            }
            const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
            if (heading) {
                lineClass(from, `cm-live-heading cm-live-h${heading[1]}`);
                if (name.startsWith('ATX') && !lineTouched(from)) {
                    for (const part of ref.node.getChildren('HeaderMark')) {
                        const opening = part.from === from;
                        const text = doc.sliceString(from, to);
                        const start = opening ? part.from : from + text.slice(0, part.from - from).trimEnd().length;
                        const stop = opening ? part.to + /^\s*/.exec(text.slice(part.to - from))![0].length : part.to;
                        if (opening && stop === to) continue;
                        replace(start, stop);
                    }
                }
                return true;
            }
            if (name === 'QuoteMark') {
                lineClass(from, 'cm-live-quote');
                if (!lineTouched(from)) replace(from, doc.sliceString(to, to + 1) === ' ' ? to + 1 : to);
                return false;
            }
            if (name === 'ListItem') {
                const depth = depthOf(ref.node);
                const last = doc.lineAt(Math.min(to, visible.to)).number;
                for (let n = doc.lineAt(Math.max(from, visible.from)).number; n <= last; n++)
                    listLines.set(n, { depth, marker: n === line.number });
                return true;
            }
            if (name === 'ListMark' && !reveal) {
                const rest = doc.sliceString(to, line.to);
                const space = /^\s+/.exec(rest)?.[0].length ?? 0;
                if (!space) return false;
                const task = TASK.exec(rest.slice(space));
                const ordered = /\d/.test(doc.sliceString(from, to));
                const content = to + space;
                if (ordered) mark(from, to, 'cm-live-ordinal');
                if (task) replace(ordered ? content : from, content + task[0].length,
                    new TaskWidget(task[2] !== ' ', t('common.task_list')), true);
                else if (!ordered) replace(from, to + Math.min(space, 4), new BulletWidget(depthOf(ref.node.parent!)), true);
                return false;
            }
            if (name in SPANS) {
                mark(from, to, SPANS[name]!);
                if (name === 'InlineCode') literal.push({ from, to });
                if (!touches(from, to)) for (let child = ref.node.firstChild; child; child = child.nextSibling)
                    if (/^(?:Emphasis|Strikethrough|Code)Mark$/.test(child.name)) replace(child.from, child.to);
                return true;
            }
            if (name === 'Escape') { if (!touches(from, to)) replace(from, from + 1); return false; }
            if (name === 'Autolink') {
                const url = ref.node.getChild('URL');
                if (!url) return false;
                literal.push({ from, to });
                mark(url.from, url.to, 'cm-live-link', { 'data-live-href': doc.sliceString(url.from, url.to) });
                if (!touches(from, to)) { replace(from, url.from); replace(url.to, to); }
                return false;
            }
            if (name === 'URL') {
                literal.push({ from, to });
                if (ref.node.parent?.name !== 'Link') mark(from, to, 'cm-live-link', { 'data-live-href': doc.sliceString(from, to) });
                return false;
            }
            if (name === 'Link') {
                const marks = ref.node.getChildren('LinkMark');
                const url = ref.node.getChild('URL');
                const open = marks[0];
                const close = marks[1];
                if (!url || !open || !close || close.from <= open.to) return true;
                const address = doc.sliceString(url.from, url.to);
                mark(open.to, close.from, 'cm-live-link', {
                    'data-live-href': address.replace(/^<|>$/g, ''), title: `${address.replace(/^<|>$/g, '')}\n${t('workspace.live_preview_hint')}`,
                });
                literal.push({ from: close.from, to });
                if (!touches(from, to)) { replace(from, open.to); replace(close.from, to); }
                else if (!reveal && address.length > LONG_ADDRESS
                    && !state.selection.ranges.some((range) => range.from < url.to && range.to > url.from))
                    replace(url.from, url.to, new AddressWidget(address, t('editor.link.show_address')));
                return true;
            }
            return true;
        } });

        for (const [number, item] of listLines) {
            const line = doc.line(number);
            if (!line.text.trim()) continue;
            lineClass(line.from, `cm-live-list${item.marker ? ' cm-live-item' : ''}`, { style: `--live-depth:${item.depth}` });
            const indent = /^\s*/.exec(line.text)![0].length;
            if (indent && !reveal && !solidLines.has(number)) replace(line.from, line.from + indent, undefined, true);
        }

        const isLiteral = (from: number, to: number) => literal.some((range) => range.from < to && range.to > from);
        for (let pos = visible.from; pos <= visible.to;) {
            const line = doc.lineAt(pos);
            pos = line.to + 1;
            if (!line.length || covered(line.from, line.to)) continue;
            for (const match of line.text.matchAll(/(?<!=)==(?!=|\s)([^=\n]+?)(?<!\s)==(?!=)/g)) {
                const from = line.from + match.index;
                const to = from + match[0].length;
                if (isLiteral(from, to)) continue;
                mark(from, to, 'cm-live-mark');
                if (!touches(from, to)) { replace(from, from + 2); replace(to - 2, to); }
            }
            for (const match of line.text.matchAll(/(?<!!)\[\[([^[\]\n]{1,200})\]\]/g)) {
                const from = line.from + match.index;
                const to = from + match[0].length;
                if (isLiteral(from, to)) continue;
                const target = parseWikiTarget(match[1]!.trim());
                mark(from, to, 'cm-live-wiki', { 'data-live-wiki': encodeDataValue(target.raw), title: t('workspace.live_preview_hint') });
                if (touches(from, to)) continue;
                const alias = target.alias ? match[1]!.indexOf('|') + 1 : 0;
                replace(from, from + 2 + alias);
                replace(to - 2, to);
            }
        }
    }
    return { decorations: Decoration.set(ranges, true), atomic: Decoration.set(atomic, true) };
}

const contentStart = (view: EditorView) => {
    const { main } = view.state.selection;
    const line = view.state.doc.lineAt(main.head);
    const prefix = LIST_PREFIX.exec(line.text)?.[0].length;
    return prefix ? { head: main.head, target: line.from + prefix } : null;
};

export function inlinePreview(context: (state: EditorState) => InlineContext): Extension {
    const plugin = ViewPlugin.fromClass(class {
        decorations: DecorationSet;
        atomic: DecorationSet;
        selecting = false;
        constructor(readonly view: EditorView) {
            ({ decorations: this.decorations, atomic: this.atomic } = buildInline(view, context(view.state)));
            view.contentDOM.addEventListener('mousedown', this.start, true);
            document.addEventListener('mouseup', this.finish);
            window.addEventListener('blur', this.finish);
        }
        start = (event: MouseEvent) => {
            if (event.button === 0 && !(event.target as HTMLElement).closest?.('.cm-live-address, .cm-live-table')) this.selecting = true;
        };
        finish = () => {
            if (!this.selecting) return;
            this.selecting = false;
            window.setTimeout(() => { if (this.view.dom.isConnected) this.view.dispatch({ effects: pointerSettled.of(null) }); }, 0);
        };
        update(update: ViewUpdate) {
            const parsed = syntaxTree(update.state) !== syntaxTree(update.startState);
            if (this.selecting && !update.docChanged && !update.viewportChanged && !parsed) return;
            const settled = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(pointerSettled)));
            if (!update.docChanged && !update.selectionSet && !update.viewportChanged && !parsed && !settled
                && context(update.state) === context(update.startState)) return;
            ({ decorations: this.decorations, atomic: this.atomic } = buildInline(update.view, context(update.state)));
        }
        destroy() {
            this.view.contentDOM.removeEventListener('mousedown', this.start, true);
            document.removeEventListener('mouseup', this.finish);
            window.removeEventListener('blur', this.finish);
        }
    }, {
        decorations: (value) => value.decorations,
        provide: (value) => EditorView.atomicRanges.of((view) => view.plugin(value)?.atomic ?? Decoration.none),
    });
    return [
        plugin,
        EditorView.domEventHandlers({ mousedown: (event) => event.button === 0 && followLink(event) }),
        EditorView.inputHandler.of((view, from, to, text) => {
            const line = view.state.doc.lineAt(from);
            if (from !== to || from !== line.to || /^\s/.test(text) || !/^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]$/.test(line.text)) return false;
            view.dispatch({ changes: { from, insert: ` ${text}` }, selection: { anchor: from + text.length + 1 }, scrollIntoView: true, userEvent: 'input.type' });
            return true;
        }),
        keymap.of([{ key: 'Home', run: (view) => {
            const start = contentStart(view);
            if (!start || start.head <= start.target) return false;
            const row = view.moveToLineBoundary(view.state.selection.main, false).head;
            if (row > start.target) return false;
            view.dispatch({ selection: { anchor: start.target }, scrollIntoView: true, userEvent: 'select' });
            return true;
        } }]),
    ];
}
