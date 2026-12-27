/** Small words that give a language away. Only what ChatLook can be shown in needs to be told apart. */
const WORDS: Record<string, string> = {
  de: 'der die das und ist nicht sie wir mit für auf ein eine ihre bitte haben werden auch von zu', en: 'the and is you we with for that this are have your please will not of to be our can',
  fr: 'le la les et est vous nous avec pour que des une dans pas votre sont merci sur du au', es: 'el los las y es usted nosotros con para que una por no su son gracias del como más está',
  it: 'il gli e è noi con per che una non sono della di grazie questo anche alla nel vostra ci', nl: 'de het een en is niet wij met voor dat van zijn uw ook op te kunnen graag naar deze',
  pt: 'o os as e é não com para que uma por são você obrigado do da em mais seu está', pl: 'i w nie na jest się z do że to dla oraz są przez dziękuję proszę od po jak czy',
  sv: 'och att det är som en på för med inte vi har av till den om ni kan hej tack', da: 'og at det er som en på for med ikke vi har af til den om kan hej tak jeres',
  cs: 'a se na je že v s z do to pro jsou jako nebo jsme by prosím děkuji od po', tr: 've bir bu için ile da de çok olarak daha değil var teşekkür lütfen siz biz ama gibi kadar ne',
};
const SCRIPTS: [RegExp, string][] = [[/[\u3040-\u30ff]/g, 'ja'], [/[\uac00-\ud7af]/g, 'ko'], [/[\u4e00-\u9fff]/g, 'zh'], [/[\u0600-\u06ff]/g, 'ar'], [/[\u0590-\u05ff]/g, 'he'], [/[\u0370-\u03ff]/g, 'el'], [/[\u0e00-\u0e7f]/g, 'th'], [/[\u0900-\u097f]/g, 'hi'], [/[\u0400-\u04ff]/g, 'ru']];

/** Best guess at the language of a text, or null when it cannot be told. */
export function languageOf(input: string): string | null {
  const text = input.slice(0, 3_000), letters = text.match(/\p{L}/gu)?.length ?? 0;
  if (letters < 30) return null;
  for (const [script, lang] of SCRIPTS) if ((text.match(script)?.length ?? 0) > letters * 0.25) return lang;
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [], score = Object.entries(WORDS).map(([lang, list]) => { const set = new Set(list.split(' ')); return [lang, words.filter((w) => set.has(w)).length] as const; }).sort((a, b) => b[1] - a[1]);
  const [best, second] = score;
  return best![1] >= 3 && best![1] > words.length * 0.08 && best![1] > second![1] * 1.3 ? best![0] : null;
}
/** Whether a text is surely in another language than the one ChatLook is shown in. Languages that are easily mixed up count as the same. */
export function isForeign(text: string, language: string): boolean {
  const found = languageOf(text), own = language.split('-')[0]!;
  return !!found && found !== own && !(found === 'ru' && ['uk', 'bg', 'sr'].includes(own)) && !(found === 'ar' && ['fa', 'ur'].includes(own)) && !(found === 'da' && ['nb', 'no', 'nn'].includes(own)) && !(found === 'cs' && own === 'sk');
}
