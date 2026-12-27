import { UserPlus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { Address } from '../../shared/types.ts';
import { api, nameOf } from './api.ts';
import { Button } from './ui.tsx';

/** Reminds of people who were nearly always written to together with the ones chosen. Only from the own sent mail, without the AI. */
export function Together({ accountId, chosen, onAdd }: { accountId: number; chosen: Address[]; onAdd: (a: Address) => void }) {
  const [found, setFound] = useState<Address[]>([]), names = chosen.map((a) => a.address).join('\n');
  useEffect(() => {
    let current = true;
    setFound([]);
    if (names) void api<Address[]>('POST', '/together', { accountId, to: names.split('\n').slice(0, 20) }).then((r) => { if (current) setFound(r); }, () => {});
    return () => { current = false; };
  }, [accountId, names]);
  return found.length > 0 && <div className="line together"><span>{t('Often included')}</span><div className="buttons">{found.map((a) => <Button key={a.address} icon={<UserPlus size={14} />} title={a.address} onClick={() => onAdd(a)}><bdi>{nameOf(a)}</bdi></Button>)}</div></div>;
}
