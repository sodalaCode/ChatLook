// The mbox format (mboxrd): messages one after another, each behind a line that starts with "From ".
// Mail is bytes, not text, so every byte is kept as one character.
const chars = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };
const bytes = (s: string) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };

/** Takes a file apart while it is being read, so that its size does not matter. A message over the limit comes as null. */
export async function* splitMbox(chunks: AsyncIterable<Uint8Array>, limit: number): AsyncGenerator<Uint8Array<ArrayBuffer> | null> {
  let rest = '', lines: string[] = [], size = 0, started = false, blank = true;
  const done = () => {
    const out = !started ? undefined : size > limit ? null : bytes(lines.join('').replace(/\r?\n$/, ''));
    lines = []; size = 0;
    return out;
  };
  const line = (l: string) => {
    // Only behind an empty line; elsewhere it is a sentence that begins with "From".
    if (blank && /^From [^\r\n]/.test(l)) { const before = done(); started = true; blank = false; return before; }
    blank = l === '\n' || l === '\r\n';
    if (started) { size += l.length; if (size <= limit) lines.push(/^>+From /.test(l) ? l.slice(1) : l); else lines = []; }
    return undefined;
  };
  for await (const c of chunks) {
    const next = chars(c);
    // Parts of a long line are only put together, not searched again each time.
    if (!next.includes('\n') && rest.length + next.length <= limit) { rest += next; continue; }
    const before = rest.length;
    rest += next;
    let from = 0;
    for (let at = rest.indexOf('\n', before); at >= 0; at = rest.indexOf('\n', from)) { const m = line(rest.slice(from, at + 1)); from = at + 1; if (m !== undefined) yield m; }
    rest = rest.slice(from);
    // A line without an end would otherwise collect the whole file.
    if (rest.length > limit) { if (started) { size += rest.length; lines = []; } rest = ''; blank = false; }
  }
  if (rest) { const m = line(rest); if (m !== undefined) yield m; }
  const last = done();
  if (last !== undefined) yield last;
}

/** One message as part of an mbox file. */
export function toMbox(source: Uint8Array, from: string, date: number): Uint8Array<ArrayBuffer> {
  const d = new Date(date).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) ([\d:]+) GMT$/, (_, day: string, n: string, month: string, year: string, time: string) => `${day} ${month} ${String(Number(n)).padStart(2)} ${time} ${year}`);
  const body = chars(source).replace(/\r\n/g, '\n').replace(/^(>*From )/gm, '>$1');
  return bytes(`From ${from.replace(/[^\x21-\x7e]/g, '') || 'MAILER-DAEMON'} ${d}\n${body}${body.endsWith('\n') ? '' : '\n'}\n`);
}
