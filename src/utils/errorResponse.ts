import type { ZodError } from "zod";

/** one problem found by a validation, the path in dot notation (e.g. "commentRecord.todoId") */
export interface ValidationIssue {
  path: string;
  message: string;
}

/**
 * The body of every error response of the api. `errors` only comes with a failed validation and names the fields.
 */
export interface ErrorResponseBody {
  status: "error";
  message: string;
  errors?: ValidationIssue[];
}

export function errorResponseBody(message: string, errors?: ValidationIssue[]): ErrorResponseBody {
  return errors === undefined ? { status: "error", message } : { status: "error", message, errors };
}

export function validationIssuesOf(error: ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
}
