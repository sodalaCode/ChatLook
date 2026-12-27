import { Menu as MenuIcon } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { isRtl, t } from '../../shared/i18n.ts';
import type { Desktop } from '../../shared/types.ts';
import { IconButton } from './ui.tsx';

declare global { interface Window { desktop?: Desktop } }

/** The title bar of the window. In the desktop program it also moves the window and leaves room for the system's buttons. */
export function TitleBar({ children }: { children?: ReactNode }) {
  return <header className="bar"><img src="/icon.svg" alt="" className="logo" />{window.desktop?.menu ? <ProgramMenu open={window.desktop.menu} /> : <span />}{children}</header>;
}

function ProgramMenu({ open }: { open: NonNullable<Desktop['menu']> }) {
  const ref = useRef<HTMLSpanElement>(null);
  const show = () => { const box = ref.current!.getBoundingClientRect(); open(isRtl() ? box.right : box.left, box.bottom + 4); };
  useEffect(() => {
    // Alt alone opens the menu, as everywhere in Windows; Alt+Tab, Alt+click and AltGr do not.
    let alone = false;
    const down = (e: KeyboardEvent) => { alone = e.key === 'Alt' && !e.ctrlKey && !e.shiftKey && !e.metaKey; };
    const up = (e: KeyboardEvent) => { if (e.key === 'Alt' && alone) { e.preventDefault(); show(); } alone = false; };
    const no = () => { alone = false; };
    addEventListener('keydown', down, true); addEventListener('keyup', up, true); addEventListener('pointerdown', no, true); addEventListener('blur', no);
    return () => { removeEventListener('keydown', down, true); removeEventListener('keyup', up, true); removeEventListener('pointerdown', no, true); removeEventListener('blur', no); };
  });
  return <span ref={ref}><IconButton label={t('Menu')} aria-haspopup="menu" onClick={show}><MenuIcon size={18} /></IconButton></span>;
}
