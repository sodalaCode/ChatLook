/** Fonts that mail programs on Windows and Mac have, each with relatives for the others. '' is how ChatLook writes by itself. */
export const MAIL_FONTS = {
  '': 'Calibri,Segoe UI,Helvetica,Arial,sans-serif',
  Aptos: 'Aptos,Calibri,Segoe UI,Helvetica,sans-serif', Arial: 'Arial,Helvetica,sans-serif', Calibri: 'Calibri,Carlito,sans-serif', 'Segoe UI': 'Segoe UI,Helvetica,sans-serif',
  Tahoma: 'Tahoma,Verdana,sans-serif', Verdana: 'Verdana,Geneva,sans-serif', Cambria: 'Cambria,Georgia,serif', Georgia: 'Georgia,serif', 'Times New Roman': 'Times New Roman,Times,serif', 'Courier New': 'Courier New,Courier,monospace',
} as const;
export type MailFont = keyof typeof MAIL_FONTS;
export const isMailFont = (x: string): x is MailFont => Object.hasOwn(MAIL_FONTS, x);
/** In points, as in other mail programs; 0 is the size ChatLook takes by itself. */
export const MAIL_SIZES = [0, 9, 10, 11, 12, 14] as const;
export const mailStyle = ({ mailFont, mailSize }: { mailFont: MailFont; mailSize: number }): string => `font-family:${MAIL_FONTS[mailFont]};font-size:${mailSize ? `${mailSize}pt` : '15px'}`;
