export interface TableCell {
    from: number;
    to: number;
}

export interface TableRow {
    from: number;
    text: string;
    indent: string;
    enclosed: boolean;
    cells: TableCell[];
}

export interface TableModel {
    source: string;
    columns: number;
    rows: TableRow[];
    delimiter: TableRow;
}

export interface TableChange {
    from: number;
    to: number;
    insert: string;
    textFrom: number;
}

const DELIMITER = /^:?-+:?$/;

export const escapeCell = (text: string) => text.replace(/\|/g, '\\|');
export const unescapeCell = (text: string) => text.replace(/\\\|/g, '|');

function parseRow(text: string, from: number): TableRow {
    const indent = /^[ \t]*/.exec(text)![0];
    const end = text.trimEnd().length;
    const pipes: number[] = [];
    for (let index = indent.length; index < end; index++)
        if (text[index] === '|' && text[index - 1] !== '\\') pipes.push(index);
    const leading = pipes[0] === indent.length;
    const trailing = pipes.length > (leading ? 1 : 0) && pipes[pipes.length - 1] === end - 1;
    const bounds = [...(leading ? [] : [indent.length - 1]), ...pipes, ...(trailing ? [] : [end])];
    return {
        from, text, indent, enclosed: leading && trailing,
        cells: bounds.slice(1).map((to, index) => ({ from: from + bounds[index]! + 1, to: from + to })),
    };
}

export function parseTable(source: string): TableModel | null {
    let offset = 0;
    const lines = source.split('\n').map((text) => {
        const row = parseRow(text, offset);
        offset += text.length + 1;
        return row;
    });
    const [header, delimiter, ...body] = lines;
    if (!header || !delimiter || header.cells.length !== delimiter.cells.length) return null;
    if (!delimiter.cells.every((cell) => DELIMITER.test(source.slice(cell.from, cell.to).trim()))) return null;
    return { source, columns: header.cells.length, rows: [header, ...body], delimiter };
}

function rawCells(model: TableModel, row: TableRow): string[] {
    const cells = row.cells.map((cell) => model.source.slice(cell.from, cell.to).trim());
    while (cells.length < model.columns) cells.push('');
    return cells;
}

const joinRow = (indent: string, cells: string[]) => `${indent}| ${cells.join(' | ')} |`;

export function cellText(model: TableModel, row: number, column: number): string {
    const cell = model.rows[row]?.cells[column];
    return cell ? unescapeCell(model.source.slice(cell.from, cell.to).trim()) : '';
}

export function cellTextStart(model: TableModel, row: number, column: number): number {
    const line = model.rows[row];
    const cell = line?.cells[column];
    if (!cell) return line ? line.from + line.text.length : 0;
    const inner = model.source.slice(cell.from, cell.to);
    return inner.trim() ? cell.from + inner.length - inner.trimStart().length : cell.from + Math.min(1, inner.length);
}

export function cellAt(model: TableModel, offset: number): { row: number; column: number } {
    const delimited = offset >= model.delimiter.from && offset <= model.delimiter.from + model.delimiter.text.length;
    const found = delimited ? 0 : model.rows.findIndex((row) => offset <= row.from + row.text.length);
    const row = found < 0 ? model.rows.length - 1 : found;
    const line = delimited ? model.delimiter : model.rows[row]!;
    const column = line.cells.findIndex((cell) => offset <= cell.to);
    return { row, column: Math.min(model.columns - 1, column < 0 ? line.cells.length - 1 : column) };
}

export function editCell(model: TableModel, row: number, column: number, text: string): TableChange | null {
    const line = model.rows[row];
    if (!line || column >= model.columns) return null;
    let insert = escapeCell(text.trim());
    const cell = line.cells[column];
    if (!cell || !line.enclosed) {
        const cells = rawCells(model, line);
        if (cells[column] === insert) return null;
        cells[column] = insert;
        const prefix = `${line.indent}| ${cells.slice(0, column).map((value) => `${value} | `).join('')}`;
        return { from: line.from, to: line.from + line.text.length, insert: joinRow(line.indent, cells), textFrom: line.from + prefix.length };
    }
    const inner = model.source.slice(cell.from, cell.to);
    const current = inner.trim();
    if (current === insert) return null;
    if (!current) return { from: cell.from, to: cell.to, insert: ` ${insert} `, textFrom: cell.from + 1 };
    const from = cell.from + inner.length - inner.trimStart().length;
    const to = from + current.length;
    if (insert.endsWith('\\') && to === cell.to) insert += ' ';
    return { from, to, insert, textFrom: from };
}

function rebuild(model: TableModel, transform: (cells: string[], delimiter: boolean) => string[]): string {
    const [header, ...body] = model.rows;
    return [header!, model.delimiter, ...body]
        .map((row) => joinRow(row.indent, transform(rawCells(model, row), row === model.delimiter)))
        .join('\n');
}

export function insertRow(model: TableModel, at: number): string {
    const lines = model.source.split('\n');
    lines.splice(Math.max(1, at) + 1, 0, joinRow(model.rows[0]!.indent, Array<string>(model.columns).fill('')));
    return lines.join('\n');
}

export function deleteRow(model: TableModel, row: number): string {
    if (row < 1 || row >= model.rows.length) return model.source;
    const lines = model.source.split('\n');
    lines.splice(row + 1, 1);
    return lines.join('\n');
}

export function insertColumn(model: TableModel, at: number): string {
    return rebuild(model, (cells, delimiter) => [...cells.slice(0, at), delimiter ? '---' : '', ...cells.slice(at)]);
}

export function deleteColumn(model: TableModel, column: number): string {
    if (model.columns < 2) return model.source;
    return rebuild(model, (cells) => cells.filter((_, index) => index !== column));
}
