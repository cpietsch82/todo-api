import pinoHttp from "pino-http";
import type { Request } from "express";
import { logger } from "@/utils/logger";
import { IncomingMessage } from "http";
import { ServerResponse } from "http";

/**
 * The request fields of every log line written while a request is handled. reqId is the id of the X-Request-ID
 * header and of the request line below, so all lines of one request can be found together. The path is the full one
 * (with /api, also inside a router) and without the query.
 */
export function requestLogContext(req: Request) {
  return { reqId: req.id, method: req.method, path: req.originalUrl.split("?")[0] };
}

export const httpLogger = pinoHttp({
  logger,
  // req.id is set by the ExpressService before this middleware runs, pino-http takes it over
  customProps: (req) => ({ reqId: req.id }),
  serializers: {
    // overrides the standard serializer for 'req'
    req: (req: IncomingMessage) => ({
      method: req.method,
      url: req.url,
      // add only what you really need
    }),
    // overrides the standard serializer for 'res'
    res: (res: ServerResponse<IncomingMessage>) => ({
      statusCode: res.statusCode,
      statusMessage: res.statusMessage,
    }),
  },
  customLogLevel: (_req, res, err) => {
    if (res.statusCode >= 400 && res.statusCode < 500) {
      return "warn";
    } else if (res.statusCode >= 500 || err) {
      return "error";
    }
    return "info";
  },
  // originalUrl: inside a router express shortens req.url (without /api) and the message is built at the end
  customSuccessMessage: (req, res) => {
    return `${req.method} ${(req as Request).originalUrl} ${res.statusCode}`;
  },
  customErrorMessage: (req, res, err) => {
    return `${req.method} ${(req as Request).originalUrl} ${res.statusCode} - ${err.message}`;
  },
});
