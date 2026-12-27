// Failures of the EWS transport and protocol, with the texts shown to the user.
// Server supplied texts are never passed on: they can quote addresses and subjects.

import { msg, t } from '../../../shared/i18n.ts';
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
    super(MESSAGES[code] ? t(MESSAGES[code]) : (code.startsWith('HTTP_')
      ? t('The Exchange server answered with an error (HTTP {status}).', { status: code.slice(5) })
      : t('Exchange reports an error ({code}).', { code: code || '?' })));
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
  ErrorAccessDenied: msg('Access denied: you lack the permissions for this mailbox or item.'),
  ErrorAccountDisabled: msg('The account is disabled on the Exchange server.'),
  ErrorCalendarIsCancelledForAccept: msg('The event has already been cancelled.'),
  ErrorCalendarIsOrganizerForAccept: msg('You are the organizer of this event yourself.'),
  ErrorCalendarIsOrganizerForDecline: msg('You are the organizer of this event yourself.'),
  ErrorCalendarIsOrganizerForTentative: msg('You are the organizer of this event yourself.'),
  ErrorCalendarOccurrenceIsDeletedFromRecurrence: msg('This event of the series has already been deleted.'),
  ErrorCalendarViewRangeTooBig: msg('The requested calendar period is too long.'),
  ErrorContentConversionFailed: msg('Exchange could not process the message.'),
  ErrorCorruptData: msg('The item is damaged on the server.'),
  ErrorFolderExists: msg('A folder with this name already exists.'),
  ErrorFolderNotFound: msg('The folder no longer exists on the server.'),
  ErrorInternalServerError: msg('Internal error on the Exchange server.'),
  ErrorInternalServerTransientError: msg('Temporary error on the Exchange server. Please try again later.'),
  ErrorInvalidIdMalformed: msg('The Exchange server does not know this item.'),
  ErrorInvalidRecipients: msg('At least one recipient address is invalid.'),
  ErrorItemNotFound: msg('The item no longer exists on the server.'),
  ErrorMailboxMoveInProgress: msg('The mailbox is being moved right now. Please try again later.'),
  ErrorMailboxStoreUnavailable: msg('The mailbox database cannot be reached right now.'),
  ErrorMessageSizeExceeded: msg('The message is larger than the Exchange server allows.'),
  ErrorMissingRecipients: msg('The message has no recipient.'),
  ErrorNonExistentMailbox: msg('There is no mailbox with this address on the Exchange server.'),
  ErrorPasswordExpired: msg('The password has expired.'),
  ErrorQuotaExceeded: msg('The mailbox is full.'),
  ErrorSchemaValidation: msg('Exchange rejected the request as invalid.'),
  ErrorSendAsDenied: msg('You are not allowed to send from this address.'),
  ErrorServerBusy: msg('The Exchange server is busy. Please try again later.'),
  ErrorSubmissionQuotaExceeded: msg('The sending limit of the mailbox has been reached.'),
  ErrorTimeoutExpired: msg('The Exchange server timed out.'),
  ErrorTimeZone: msg('The Exchange server does not support the time zone.'),
  ErrorInvalidServerVersion: msg('This Exchange server is too old. Exchange 2013 SP1 or newer is supported.'),
  HTTP_403: msg('Access through Exchange Web Services (EWS) is blocked for this account.'),
  HTTP_404: msg('There are no Exchange Web Services at this address. Please check the EWS address.'),
  HTTP_413: msg('The message is larger than the Exchange server allows.'),
  HTTP_503: msg('The Exchange server is not available right now.'),
  NTLM_UNSTABLE: msg('NTLM sign-in fails because the connection is cut in between (proxy?).'),
  REDIRECT: msg('The server redirects to another address. Please check the EWS address.'),
  INVALID_RESPONSE: msg('The server did not return a valid Exchange answer. Please check the EWS address.'),
};

function transportMessage(code: string): string {
  if (/CERT|SELF_SIGNED|UNABLE_TO|ALTNAME/.test(code)) {
    return t('The certificate of the Exchange server is not trusted ({code}).', { code });
  }
  switch (code) {
    case 'ENOTFOUND': case 'EAI_AGAIN': return t('The Exchange server was not found. Please check the address and the internet connection.');
    case 'ECONNREFUSED': return t('The Exchange server refuses the connection.');
    case 'TIMEOUT': case 'ETIMEDOUT': return t('The Exchange server does not respond (timeout).');
    case 'TOO_LARGE': return t('The answer of the Exchange server is too large.');
    case 'CLOSED': return t('The connection to the Exchange account was closed.');
    default: return t('The connection to the Exchange server failed ({code}).', { code });
  }
}
