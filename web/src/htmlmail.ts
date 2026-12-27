/* Mails written in HTML on the dark sheet. Paper stays white: everything applies to the screen only. */
const DARK = '@media screen { html { background: transparent !important; color: #ece7f0; } [data-plain] { color: inherit !important; } [data-clear] { background-color: transparent !important; } [data-tone] { color: color-mix(in oklab, var(--tone) 50%, #fff) !important; } [data-pen] { color: #1d1a20; } :where(a) { color: #dc9fd0; } }';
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
    // Words marked with a light pen stay as they are.
    if (e.parentElement?.closest('[data-pen]')) continue;
    if (back[3] > 0 && !gray(back) && s.display === 'inline' && Math.min(back[0], back[1]) > 190) { e.dataset.pen = ''; continue; }
    if (back[3] > 0) { if (!gray(back) || back[0] < 240) return false; marks.push([e, 'clear', '']); }
    marks.push(gray(text) ? [e, 'plain', ''] : [e, 'tone', s.color]);
  }
  for (const [e, kind, tone] of marks) { e.dataset[kind] = ''; if (tone) e.style.setProperty('--tone', tone); }
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(DARK);
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
  return true;
}

/** A blocked image leaves its description in a quiet box instead of the browser's sign for a broken one. */
export function replaceBlocked(doc: Document) {
  for (const img of doc.querySelectorAll('img')) {
    if (!/^https?:/i.test(img.getAttribute('src') ?? '')) continue;
    const width = Number(img.getAttribute('width')) || parseFloat(img.style.width) || 0, height = Number(img.getAttribute('height')) || parseFloat(img.style.height) || 0;
    // Tiny ones are spacers or count who opens the message.
    if ((width && width < 24) || (height && height < 24)) { img.style.visibility = 'hidden'; continue; }
    const box = doc.createElement('span');
    box.textContent = img.alt;
    box.style.cssText = `display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;padding:6px 14px;border-radius:10px;background-color:#8883;font:13px/1.4 "Segoe UI",system-ui,sans-serif;text-align:center;${width ? `width:100%;max-width:${width}px;` : 'max-width:100%;'}${height ? `min-height:${Math.min(height, 240)}px;` : ''}`;
    if (!img.alt && !width) box.style.display = 'none';
    img.replaceWith(box);
  }
}
