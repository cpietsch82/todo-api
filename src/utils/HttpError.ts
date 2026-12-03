/**
 * The only text a client gets for a 403 unless EXPOSE_ERROR_DETAILS is enabled, so a response does not reveal which
 * permission or rule denied the request (see respondAuthorizationInsufficient in the ExpressService).
 */
export const INSUFFICIENT_PERMISSIONS_MESSAGE = "Insufficient Permissions!";

/**
 * Error with an http status and a message that is safe to be shown to the client.
 *
 * Only the message of an HttpError is sent back by the global error handler,
 * the messages of all other errors stay in the logs.
 */
export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "HttpError";
    this.status = status;
  }

  static badRequest(message = "Bad request", cause?: unknown) {
    return new HttpError(400, message, cause);
  }

  static unauthorized(message = "Authorization required!", cause?: unknown) {
    return new HttpError(401, message, cause);
  }

  static forbidden(message = INSUFFICIENT_PERMISSIONS_MESSAGE, cause?: unknown) {
    return new HttpError(403, message, cause);
  }

  static notFound(message = "Not found.", cause?: unknown) {
    return new HttpError(404, message, cause);
  }

  static conflict(message = "Conflict", cause?: unknown) {
    return new HttpError(409, message, cause);
  }

  static badGateway(message = "Bad gateway", cause?: unknown) {
    return new HttpError(502, message, cause);
  }

  static serviceUnavailable(message = "Service unavailable", cause?: unknown) {
    return new HttpError(503, message, cause);
  }

  static gatewayTimeout(message = "Gateway timeout", cause?: unknown) {
    return new HttpError(504, message, cause);
  }
}

export default HttpError;
