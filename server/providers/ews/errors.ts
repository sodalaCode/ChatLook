// Failures of the EWS transport and protocol, with the German texts shown to the user.
// Server supplied texts are never passed on: they can quote addresses and subjects.

/** Something went wrong below SOAP. `sent`: the complete request body may have reached the server. */
export class TransportError extends Error {
  override name = 'TransportError';
  code: string;
  sent: boolean;
  constructor(code: string, sent: boolean, message = transportMessage(code)) {
    super(message);
    this.code = code;
    this.sent = sent;
  }
}

/** The server answered with an error: an EWS ResponseCode, or HTTP_<status>. */
export class EwsError extends Error {
  override name = 'EwsError';
  code: string;
  backOffMs: number;
  constructor(code: string, backOffMs = 0) {
    super(MESSAGES[code] ?? (code.startsWith('HTTP_')
      ? `Der Exchange-Server hat mit einem Fehler geantwortet (HTTP ${code.slice(5)}).`
      : `Exchange meldet einen Fehler (${code || 'unbekannt'}).`));
    this.code = code;
    this.backOffMs = backOffMs;
  }
}

const TRANSIENT = new Set([
  'ErrorServerBusy', 'ErrorInternalServerTransientError', 'ErrorMailboxStoreUnavailable', 'ErrorMailboxMoveInProgress',
  'ErrorTimeoutExpired', 'ErrorConnectionFailed', 'ErrorExceededConnectionCount', 'ErrorBatchProcessingStopped',
  'ErrorInsufficientResources', 'ErrorNoRespondingCASInDestinationSite', 'ErrorADUnavailable', 'ErrorTooManyObjectsOpened',
]);
/** The server is in trouble, as opposed to: this item is. */
export const isTransient = (e: unknown): boolean =>
  e instanceof EwsError ? TRANSIENT.has(e.code) || e.code.startsWith('HTTP_') : e instanceof TransportError ? e.code !== 'TOO_LARGE' : true;

const MESSAGES: Record<string, string> = {
  ErrorAccessDenied: 'Zugriff verweigert: Für dieses Postfach oder Element fehlen die Rechte.',
  ErrorAccountDisabled: 'Das Konto ist auf dem Exchange-Server deaktiviert.',
  ErrorCalendarIsCancelledForAccept: 'Der Termin wurde bereits abgesagt.',
  ErrorCalendarIsOrganizerForAccept: 'Du bist selbst Organisator dieses Termins.',
  ErrorCalendarIsOrganizerForDecline: 'Du bist selbst Organisator dieses Termins.',
  ErrorCalendarIsOrganizerForTentative: 'Du bist selbst Organisator dieses Termins.',
  ErrorCalendarOccurrenceIsDeletedFromRecurrence: 'Dieser Termin der Serie wurde bereits gelöscht.',
  ErrorCalendarViewRangeTooBig: 'Der angefragte Kalenderzeitraum ist zu groß.',
  ErrorContentConversionFailed: 'Exchange konnte die Nachricht nicht verarbeiten.',
  ErrorCorruptData: 'Das Element ist auf dem Server beschädigt.',
  ErrorFolderExists: 'Ein Ordner mit diesem Namen existiert bereits.',
  ErrorFolderNotFound: 'Der Ordner existiert auf dem Server nicht mehr.',
  ErrorInternalServerError: 'Interner Fehler auf dem Exchange-Server.',
  ErrorInternalServerTransientError: 'Vorübergehender Fehler auf dem Exchange-Server. Bitte später erneut versuchen.',
  ErrorInvalidIdMalformed: 'Das Element ist dem Exchange-Server nicht bekannt.',
  ErrorInvalidRecipients: 'Mindestens eine Empfängeradresse ist ungültig.',
  ErrorItemNotFound: 'Das Element existiert auf dem Server nicht mehr.',
  ErrorMailboxMoveInProgress: 'Das Postfach wird gerade verschoben. Bitte später erneut versuchen.',
  ErrorMailboxStoreUnavailable: 'Die Postfachdatenbank ist gerade nicht erreichbar.',
  ErrorMessageSizeExceeded: 'Die Nachricht ist größer, als der Exchange-Server erlaubt.',
  ErrorMissingRecipients: 'Die Nachricht hat keinen Empfänger.',
  ErrorNonExistentMailbox: 'Unter dieser Adresse gibt es auf dem Exchange-Server kein Postfach.',
  ErrorPasswordExpired: 'Das Kennwort ist abgelaufen.',
  ErrorQuotaExceeded: 'Das Postfach ist voll.',
  ErrorSchemaValidation: 'Exchange hat die Anfrage als ungültig abgelehnt.',
  ErrorSendAsDenied: 'Du darfst nicht unter dieser Absenderadresse senden.',
  ErrorServerBusy: 'Der Exchange-Server ist ausgelastet. Bitte später erneut versuchen.',
  ErrorSubmissionQuotaExceeded: 'Das Versandlimit des Postfachs ist erreicht.',
  ErrorTimeoutExpired: 'Zeitüberschreitung auf dem Exchange-Server.',
  ErrorTimeZone: 'Die Zeitzone wird vom Exchange-Server nicht unterstützt.',
  ErrorInvalidServerVersion: 'Dieser Exchange-Server ist zu alt. Unterstützt wird Exchange 2013 SP1 oder neuer.',
  HTTP_403: 'Der Zugriff über Exchange-Webdienste (EWS) ist für dieses Konto gesperrt.',
  HTTP_404: 'Unter dieser Adresse gibt es keine Exchange-Webdienste. Bitte die EWS-Adresse prüfen.',
  HTTP_413: 'Die Nachricht ist größer, als der Exchange-Server erlaubt.',
  HTTP_503: 'Der Exchange-Server ist gerade nicht verfügbar.',
  NTLM_UNSTABLE: 'Die NTLM-Anmeldung kommt nicht zustande, weil die Verbindung zwischendurch getrennt wird (Proxy?).',
  REDIRECT: 'Der Server leitet auf eine andere Adresse um. Bitte die EWS-Adresse prüfen.',
  INVALID_RESPONSE: 'Der Server hat keine gültige Exchange-Antwort geliefert. Bitte die EWS-Adresse prüfen.',
};

function transportMessage(code: string): string {
  if (/CERT|SELF_SIGNED|UNABLE_TO|ALTNAME/.test(code)) {
    return `Das Zertifikat des Exchange-Servers ist nicht vertrauenswürdig (${code}).`;
  }
  switch (code) {
    case 'ENOTFOUND': case 'EAI_AGAIN': return 'Der Exchange-Server wurde nicht gefunden. Bitte Adresse und Internetverbindung prüfen.';
    case 'ECONNREFUSED': return 'Der Exchange-Server nimmt keine Verbindung an.';
    case 'TIMEOUT': case 'ETIMEDOUT': return 'Der Exchange-Server antwortet nicht (Zeitüberschreitung).';
    case 'TOO_LARGE': return 'Die Antwort des Exchange-Servers ist zu groß.';
    case 'CLOSED': return 'Die Verbindung zum Exchange-Konto wurde beendet.';
    default: return `Die Verbindung zum Exchange-Server ist fehlgeschlagen (${code}).`;
  }
}
