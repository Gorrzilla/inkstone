import { describe, expect, it } from 'vitest';
import { cellAt, cellText, cellTextStart, deleteColumn, deleteRow, editCell, insertColumn, insertRow, parseCells, parseTable, rangeMarkdown, writeCells, type TableChange } from './table-model';

const apply = (source: string, change: TableChange | null) =>
    change ? source.slice(0, change.from) + change.insert + source.slice(change.to) : source;
const TABLE = '| Tool   | Link |\n|--------|:----:|\n| Vice   |      |\n| Clamps | a\\|b |';

describe('table model', () => {
    it('reads padded cells and escaped pipes', () => {
        const model = parseTable(TABLE)!;
        expect([model.columns, model.rows.length]).toEqual([2, 3]);
        expect(cellText(model, 0, 0)).toBe('Tool');
        expect(cellText(model, 1, 1)).toBe('');
        expect(cellText(model, 2, 1)).toBe('a|b');
    });
    it('changes only the edited cell and leaves the rest of the source untouched', () => {
        const model = parseTable(TABLE)!;
        expect(apply(TABLE, editCell(model, 1, 0, 'Bench vice'))).toBe(TABLE.replace('Vice ', 'Bench vice '));
        const filled = apply(TABLE, editCell(model, 1, 1, 'x | y'));
        expect(filled.split('\n')[2]).toBe('| Vice   | x \\| y |');
        expect(cellText(parseTable(filled)!, 1, 1)).toBe('x | y');
        expect(editCell(model, 1, 0, 'Vice')).toBeNull();
    });
    it('reports where the edited text starts', () => {
        for (const [row, column] of [[0, 0], [1, 1], [2, 1]] as const) {
            const change = editCell(parseTable(TABLE)!, row, column, 'new')!;
            const next = apply(TABLE, change);
            expect(next.slice(change.textFrom, change.textFrom + 3)).toBe('new');
            expect(cellTextStart(parseTable(next)!, row, column)).toBe(change.textFrom);
        }
    });
    it('completes short rows and rows without outer pipes', () => {
        const source = 'a | b\n- | -\nc | d\n| e |';
        const cleared = apply(source, editCell(parseTable(source)!, 1, 0, ''));
        expect(cleared.split('\n')[2]).toBe('|  | d |');
        expect(cellText(parseTable(cleared)!, 1, 1)).toBe('d');
        const change = editCell(parseTable(source)!, 2, 1, 'f')!;
        const completed = apply(source, change);
        expect(completed.split('\n')[3]).toBe('| e | f |');
        expect(completed[change.textFrom]).toBe('f');
    });
    it('keeps a trailing backslash from swallowing the closing pipe', () => {
        const source = '|a|b|\n|-|-|\n|c|d|';
        const next = apply(source, editCell(parseTable(source)!, 1, 0, 'c\\'));
        expect(cellText(parseTable(next)!, 1, 0)).toBe('c\\');
        expect(cellText(parseTable(next)!, 1, 1)).toBe('d');
    });
    it('inserts and deletes rows and columns while preserving alignment', () => {
        const model = parseTable(TABLE)!;
        expect(insertRow(model, 1).split('\n')[2]).toBe('|  |  |');
        expect(insertRow(model, 3).split('\n')[4]).toBe('|  |  |');
        expect(deleteRow(model, 1)).not.toContain('Vice');
        expect(deleteRow(model, 0)).toBe(TABLE);
        const wider = parseTable(insertColumn(model, 1))!;
        expect(wider.columns).toBe(3);
        expect(wider.delimiter.text).toBe('| -------- | --- | :----: |');
        expect(cellText(wider, 2, 2)).toBe('a|b');
        expect(parseTable(deleteColumn(model, 0))!.delimiter.text).toBe('| :----: |');
    });
    it('locates cells by offset', () => {
        const model = parseTable(TABLE)!;
        expect(cellAt(model, 2)).toEqual({ row: 0, column: 0 });
        expect(cellAt(model, TABLE.indexOf('Clamps'))).toEqual({ row: 2, column: 0 });
        expect(cellAt(model, TABLE.length)).toEqual({ row: 2, column: 1 });
    });
    it('rejects text that is not a table', () => {
        expect(parseTable('| a | b |')).toBeNull();
        expect(parseTable('| a | b |\n| - |')).toBeNull();
    });
    it('copies a range as a valid table with its headings', () => {
        const model = parseTable(TABLE)!;
        expect(rangeMarkdown(model, { top: 2, left: 1, bottom: 2, right: 1 })).toBe('| Link |\n| :----: |\n| a\\|b |');
    });
    it('writes a grid over cells and grows the table to fit', () => {
        const next = parseTable(writeCells(parseTable(TABLE)!, 2, 1, [['x', 'y'], ['p|q', 'two\nlines']]))!;
        expect([next.columns, next.rows.length]).toEqual([3, 4]);
        expect([cellText(next, 1, 0), cellText(next, 2, 0), cellText(next, 2, 2)]).toEqual(['Vice', 'Clamps', 'y']);
        expect([cellText(next, 3, 1), cellText(next, 3, 2)]).toEqual(['p|q', 'two<br>lines']);
    });
    it('reads spreadsheet and Markdown clipboards but leaves prose alone', () => {
        const html = '<table><tr><td>a</td></tr></table>';
        expect(parseCells('a\tb\r\n"c\nd"\t"e""f"\r\n', html)).toEqual([['a', 'b'], ['c\nd', 'e"f']]);
        expect(parseCells('a\nb\n', html)).toEqual([['a'], ['b']]);
        expect(parseCells('| A |\n|---|\n| 1 |')).toEqual([['A'], ['1']]);
        expect(parseCells('two\nlines')).toBeNull();
    });
});
