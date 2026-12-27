/* Mails written in HTML on the dark sheet. Paper stays white: everything applies to the screen only. */
const DARK = '@media screen { html { background: transparent !important; color: #ece7f0; } [data-plain] { color: inherit !important; } [data-clear] { background-color: transparent !important; } [data-tone] { color: color-mix(in oklab, var(--tone) 50%, #fff) !important; } :where(a) { color: #dc9fd0; } }';
const MOST = 4000;

function rgba(color: string): [number, number, number, number] | null {
  const n = /^rgba?\(([^)]+)\)$/.exec(color)?.[1]?.split(/[\s,/]+/).filter(Boolean).map(Number);
  return n && n.length >= 3 && !n.some(Number.isNaN) ? [n[0]!, n[1]!, n[2]!, n[3] ?? 1] : null;
}
const gray = ([r, g, b]: [number, number, number, number]) => Math.max(r, g, b) - Math.min(r, g, b) < 24;

/**
 * Letters turn dark with the program. A mail with a design of its own (colored areas, background pictures) keeps it:
 * turning only half of it would make it unreadable. Returns whether the mail now stands on the dark sheet.
 */
export function darken(doc: Document): boolean {
  const view = doc.defaultView as (Window & typeof globalThis) | null;
  if (!view) return false;
  const all = [doc.body, ...doc.body.querySelectorAll<HTMLElement>('*')];
  if (all.length > MOST) return false;
  const marks: [HTMLElement, 'plain' | 'clear' | 'tone', string][] = [];
  for (const e of all) {
    const s = view.getComputedStyle(e), back = rgba(s.backgroundColor), text = rgba(s.color);
    if (!back || !text || s.backgroundImage !== 'none') return false;
    if (back[3] > 0) { if (!gray(back) || back[0] < 240) return false; marks.push([e, 'clear', '']); }
    marks.push(gray(text) ? [e, 'plain', ''] : [e, 'tone', s.color]);
  }
  for (const [e, kind, tone] of marks) { e.dataset[kind] = ''; if (tone) e.style.setProperty('--tone', tone); }
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(DARK);
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
  return true;
}
