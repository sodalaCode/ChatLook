import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitMbox, toMbox } from '../shared/mbox.ts';

const mails = ['Subject: One\r\n\r\nHello\r\nFrom here on it rains.\r\n>From a quote\r\n', 'Subject: Two\n\nGr\xfc\xdfe\n\nFrom the start', 'Subject: Three\n\n\n'].map((s) => Buffer.from(s, 'latin1'));
const read = async (file: Buffer, step: number, limit = 10_000) => {
  const out: (string | null)[] = [];
  async function* parts() { for (let i = 0; i < file.length; i += step) yield file.subarray(i, i + step); }
  for await (const m of splitMbox(parts(), limit)) out.push(m && Buffer.from(m).toString('latin1'));
  return out;
};

test('mbox: what was written is read again, however the file arrives', async () => {
  const file = Buffer.concat(mails.map((m) => toMbox(m, 'a b@c.test\nFrom x', Date.UTC(2026, 11, 7, 8, 9, 10))));
  assert.match(file.toString('latin1'), /^From ab@c\.testFromx Mon Dec {2}7 08:09:10 2026\n/);
  const want = mails.map((m) => m.toString('latin1').replace(/\r\n/g, '\n').replace(/\n$/, ''));
  for (const step of [1, 7, 10_000]) assert.deepEqual((await read(file, step)).map((m) => m!.replace(/\n$/, '')), want);
});

test('mbox: other files give nothing, too large messages are left out', async () => {
  assert.deepEqual(await read(Buffer.from('Just a text\n\nwith lines\n'), 5), []); assert.deepEqual(await read(Buffer.alloc(0), 5), []);
  const big = Buffer.concat([toMbox(Buffer.from('Subject: big\n\n' + 'x'.repeat(5000)), 'a@b', 0), toMbox(Buffer.from('Subject: many\n\n' + 'x\n'.repeat(3000)), 'a@b', 0), toMbox(Buffer.from('Subject: small\n\nok'), 'a@b', 0)]);
  const r = await read(big, 100, 1000);
  assert.deepEqual(r.slice(0, 2), [null, null]); assert.match(r[2]!, /small/);
});

test('A line that comes in many parts stays whole, one without an end is left out', async () => {
  const text = `From a\n\n${'x'.repeat(5_000)}\n\nFrom b\n\nshort\n`;
  async function* parts() { for (let i = 0; i < text.length; i += 100) yield Buffer.from(text.slice(i, i + 100)); }
  const read = async (limit: number) => { const out: (number | null)[] = []; for await (const m of splitMbox(parts(), limit)) out.push(m && m.length); return out; };
  assert.deepEqual(await read(10_000), [5_002, 6]);
  assert.deepEqual(await read(2_000), [null, 6]);
});
