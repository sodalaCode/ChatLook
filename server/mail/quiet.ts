/** Whether it is quiet time now. The span may go past midnight; two equal or missing times mean never. */
export function isQuiet(from: string, until: string, now = new Date()): boolean {
  if (!from || !until || from === until) return false;
  const at = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  return from < until ? at >= from && at < until : at >= from || at < until;
}
