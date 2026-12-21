/** API errors, reported as `{ error: code, message? }` (same shape as MatCreator). */
export type ApiErrorCode =
  'bad_request' | 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'internal_error';

export interface ApiErrorBody {
  error: ApiErrorCode;
  message?: string;
}

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  /** Shown to the client; leave unset to send only the code. */
  readonly publicMessage: string | undefined;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    statusCode: number,
    code: ApiErrorCode,
    message?: string,
    headers: Record<string, string> = {},
  ) {
    super(message ?? code);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.publicMessage = message;
    this.headers = headers;
  }
}

export const notFound = () => new HttpError(404, 'not_found');
export const badRequest = (message: string) => new HttpError(400, 'bad_request', message);

interface Schema<T> {
  safeParse(value: unknown):
    | { success: true; data: T }
    | {
        success: false;
        error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
      };
}

/** "field: problem; field: problem" for the first few issues. */
export function describeIssues(
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>,
): string {
  return issues
    .slice(0, 5)
    .map((i) => (i.path.length ? `${i.path.map(String).join('.')}: ${i.message}` : i.message))
    .join('; ');
}

/** Validate input against a schema, or throw 400 `bad_request`. */
export function parse<T>(schema: Schema<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw badRequest(describeIssues(result.error.issues) || 'Invalid request');
}

/** A `:id` route parameter; anything but a positive integer can't name an entry. */
export function parseId(raw: string): number {
  if (!/^[1-9]\d{0,14}$/.test(raw)) throw notFound();
  return Number(raw);
}
