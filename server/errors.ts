export class MetaError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'MetaError';
    this.status = status;
    this.code = code;
  }
}

export function isMetaError(err: unknown): err is MetaError {
  return err instanceof MetaError;
}
