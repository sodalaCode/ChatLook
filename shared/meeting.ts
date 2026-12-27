/** Online meetings of the common services; the address is in the text of the invitation. */
const HOSTS = /^(teams\.(microsoft|live)\.com|(.+\.)?zoom\.us|meet\.google\.com|(.+\.)?webex\.com|(.+\.)?gotomeeting\.com|meet\.goto\.com|whereby\.com|(.+\.)?jit\.si|meet\.element\.io|app\.slack\.com)$/i;
export function meetingLink(...texts: (string | null | undefined)[]): string | null {
  for (const text of texts) for (const [found] of (text ?? '').slice(0, 50_000).matchAll(/https:\/\/[^\s<>"'\\]{4,1000}/gi)) {
    const link = found.replace(/[).,;\]]+$/, '');
    if (URL.canParse(link) && HOSTS.test(new URL(link).hostname) && new URL(link).pathname.length > 1) return link;
  }
  return null;
}
