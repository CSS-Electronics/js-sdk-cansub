/** Why a CANsub operation failed. */
export type CansubErrorCode =
  /** The device could not be reached (name lookup, refused connection, timeout). */
  | 'CONNECTION'
  /** The device certificate is not trusted, or does not match the host name. */
  | 'TLS'
  /** The device runs an API version this client does not support. */
  | 'API_VERSION'
  /** The channel is not stopped: another client (webCAN, python-can, ...) has it open. */
  | 'CHANNEL_BUSY'
  /** The device rejected a request, e.g. an unsupported bit-timing or filter. */
  | 'CONFIG'
  /** The WebSocket failed or closed unexpectedly. */
  | 'SOCKET';

/** Error thrown or emitted by the CANsub Node client. */
export class CansubError extends Error {
  override name = 'CansubError';

  constructor(readonly code: CansubErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

const TLS_CODE = /CERT|SIGNATURE|^ERR_TLS|^ERR_SSL/;

/** The first `code` property along an error's `cause` chain. */
function errorCode(error: unknown): string | undefined {
  for (let e: any = error, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (typeof e.code === 'string') return e.code;
  }
  return undefined;
}

/** Wrap any failure from a REST call or socket in a {@link CansubError}. */
export function toCansubError(error: unknown, context: string): CansubError {
  if (error instanceof CansubError) return error;
  const e = error as any;
  if (e?.name === 'ResponseError' && e.response) {
    return new CansubError('CONFIG', `${context}: device answered HTTP ${e.response.status}`, { cause: error });
  }
  const code = errorCode(error);
  const detail = code ?? (e?.message || String(error));
  if (code && TLS_CODE.test(code)) {
    return new CansubError('TLS', `${context}: certificate not accepted (${detail})`, { cause: error });
  }
  return new CansubError('CONNECTION', `${context}: ${detail}`, { cause: error });
}
