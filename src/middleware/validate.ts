import type { Request, Response, NextFunction } from "express";
import { ZodObject, ZodError } from "zod";
import { errorResponseBody, validationIssuesOf } from "@/utils/errorResponse";

/** answers a failed validation with 400 and the invalid fields, every other error goes on to the error handler */
function handleValidationError(error: unknown, res: Response, next: NextFunction, message: string) {
  if (error instanceof ZodError) return res.status(400).json(errorResponseBody(message, validationIssuesOf(error)));
  next(error);
}

export const validateBody = (schema: ZodObject) => {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      req.body = schema.parse(req.body);
      next();
    } catch (error) {
      return handleValidationError(error, res, next, "Body validation error");
    }
  };
};

export const validateParams = (schema: ZodObject) => {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      schema.parse(req.params);
      next();
    } catch (error) {
      return handleValidationError(error, res, next, "Params validation error");
    }
  };
};

/**
 * Validates the query string. Express 5 has a read-only req.query, so the parsed result
 * (with defaults and transforms) is available as res.locals.query.
 */
export const validateQuery = (schema: ZodObject) => {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      res.locals.query = schema.parse(req.query);
      next();
    } catch (error) {
      return handleValidationError(error, res, next, "Query validation error");
    }
  };
};
