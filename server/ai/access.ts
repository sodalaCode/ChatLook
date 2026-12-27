import type { Address } from '../../shared/types.ts';
import type { Row } from '../db.ts';

/** Entries are addresses or domains; "firma.de" and "@firma.de" also cover subdomains. */
export function isExcluded(address: string, list: string[]): boolean {
  const addr = address.toLowerCase();
  return list.map((e) => e.trim().toLowerCase()).filter(Boolean)
    .some((e) => (e.includes('@') && !e.startsWith('@') ? addr === e : addr.endsWith(`@${e.replace(/^@/, '')}`) || addr.endsWith(`.${e.replace(/^@/, '')}`)));
}

/** Mail the AI must not see as background either: it involves someone excluded (own answers quote them), or a rule keeps it private. */
export function isHidden(m: Row, list: string[]): boolean {
  if (m.no_ai) return true;
  if (!list.length) return false;
  const people = [m.from_addr as string, ...[...JSON.parse(m.to_json), ...JSON.parse(m.cc_json), ...JSON.parse(m.bcc_json)].map((a: Address) => a.address)];
  return people.some((p) => isExcluded(p, list));
}
