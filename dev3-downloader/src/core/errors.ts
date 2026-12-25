export enum ErrorCode {
  NETWORK_ERROR = 'NETWORK_ERROR',
  CONTENT_PRIVATE = 'CONTENT_PRIVATE',
  CONTENT_DELETED = 'CONTENT_DELETED',
  CONTENT_NOT_FOUND = 'CONTENT_NOT_FOUND',
  INVALID_URL = 'INVALID_URL',
  RATE_LIMITED = 'RATE_LIMITED',
  OVERLOADED = 'OVERLOADED',
  ENGINE_UNAVAILABLE = 'ENGINE_UNAVAILABLE',
  DOWNLOAD_FAILED = 'DOWNLOAD_FAILED',
}

interface ErrorInfo {
  status: number;
  /** Whether the same request may succeed later. */
  retryable: boolean;
  /** The only text clients see: engine output can hold paths, cookies or tracebacks. */
  message: string;
  /** How much the code explains; decides which attempt is reported when all fail. */
  specificity: 0 | 1 | 2;
}

export const ERROR_INFO: Record<ErrorCode, ErrorInfo> = {
  [ErrorCode.CONTENT_PRIVATE]: {
    status: 403,
    retryable: false,
    message: 'The content is private or requires login',
    specificity: 2,
  },
  [ErrorCode.CONTENT_DELETED]: {
    status: 410,
    retryable: false,
    message: 'The content was removed',
    specificity: 2,
  },
  [ErrorCode.CONTENT_NOT_FOUND]: {
    status: 404,
    retryable: false,
    message: 'The content does not exist or has no downloadable media',
    specificity: 2,
  },
  [ErrorCode.INVALID_URL]: {
    status: 400,
    retryable: false,
    message: 'The URL is not supported',
    specificity: 2,
  },
  [ErrorCode.RATE_LIMITED]: {
    status: 429,
    retryable: true,
    message: 'The platform is rate limiting this server',
    specificity: 2,
  },
  [ErrorCode.OVERLOADED]: {
    status: 503,
    retryable: true,
    message: 'The server is busy, try again shortly',
    specificity: 2,
  },
  [ErrorCode.NETWORK_ERROR]: {
    status: 502,
    retryable: true,
    message: 'Could not reach the platform',
    specificity: 1,
  },
  [ErrorCode.DOWNLOAD_FAILED]: {
    status: 500,
    retryable: false,
    message: 'The media could not be extracted',
    specificity: 1,
  },
  [ErrorCode.ENGINE_UNAVAILABLE]: {
    status: 503,
    retryable: true,
    message: 'No download engine is available',
    specificity: 0,
  },
};

export class DownloaderError extends Error {
  /** Seconds to wait before retrying, when the upstream said so. */
  public readonly retryAfter?: number;

  /** `message` is for the logs only; clients get `ERROR_INFO[code].message`. */
  constructor(
    public readonly code: ErrorCode,
    message: string,
    options?: { retryAfter?: number; cause?: unknown }
  ) {
    super(message, { cause: options?.cause });
    this.name = 'DownloaderError';
    this.retryAfter = options?.retryAfter;
  }
}

/** Picks the error that says most about the failure; on a tie, the latest one. */
export function mostSpecificError(errors: DownloaderError[]): DownloaderError {
  return errors.reduce(
    (best, error) =>
      ERROR_INFO[error.code].specificity >= ERROR_INFO[best.code].specificity ? error : best,
    new DownloaderError(ErrorCode.ENGINE_UNAVAILABLE, 'No engine was tried')
  );
}
