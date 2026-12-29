import { parseWikiTarget } from '../lib/markdown/renderer';
import { decodeDataValue } from '../lib/markdown/data-attr';
import { findNoteByTitle, useNotes } from '../store/notes';

export function openWikiTarget(target: string): void {
    const parsed = parseWikiTarget(target);
    const note = findNoteByTitle(parsed.noteTitle);
    if (note) void useNotes.getState().openNote(note.id);
    else if (parsed.noteTitle) void useNotes.getState().createNote({ title: parsed.noteTitle });
}

export function openHref(href: string): void {
    const target = /^www\./i.test(href) ? `https://${href}` : href;
    if (/^(?:https?:|mailto:|tel:|\/(?!\/))/i.test(target)) window.open(target, '_blank', 'noopener,noreferrer');
}

export function followLink(event: MouseEvent): boolean {
    if (!event.metaKey && !event.ctrlKey) return false;
    const target = event.target as HTMLElement;
    const wiki = target.closest<HTMLElement>('[data-wikilink]')?.dataset.wikilink
        ?? target.closest<HTMLElement>('[data-live-wiki]')?.dataset.liveWiki;
    const href = target.closest<HTMLElement>('[data-live-href]')?.dataset.liveHref
        ?? target.closest('a[href]')?.getAttribute('href');
    if (wiki) openWikiTarget(decodeDataValue(wiki));
    else if (href) openHref(href);
    else return false;
    event.preventDefault();
    return true;
}
