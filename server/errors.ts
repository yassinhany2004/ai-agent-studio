export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly messageAr?: string;
  readonly detail?: string;

  constructor(status: number, code: string, message: string, messageAr?: string, detail?: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.messageAr = messageAr;
    this.detail = detail;
  }
}

export function badRequest(message: string, code = 'VALIDATION_ERROR', messageAr?: string): HttpError {
  return new HttpError(400, code, message, messageAr);
}

export function notFound(message: string, code = 'NOT_FOUND', messageAr?: string): HttpError {
  return new HttpError(404, code, message, messageAr);
}

export function conflict(message: string, code = 'CONFLICT', messageAr?: string): HttpError {
  return new HttpError(409, code, message, messageAr);
}

export function errorResponseBody(err: unknown): { status: number; body: any } {
  if (err instanceof HttpError) {
    return {
      status: err.status,
      body: { error: { code: err.code, message: err.message, messageAr: err.messageAr, detail: err.detail } },
    };
  }
  const anyErr = err as any;
  if (anyErr?.name === 'ProviderError') {
    return {
      status: 502,
      body: { error: { code: anyErr.code || 'PROVIDER_ERROR', message: anyErr.message, detail: anyErr.detail } },
    };
  }
  return {
    status: 500,
    body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', messageAr: 'خطأ داخلي في الخادم.' } },
  };
}
