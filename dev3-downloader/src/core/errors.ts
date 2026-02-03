export enum ErrorCode {
  NETWORK_ERROR = 'NETWORK_ERROR',
  CONTENT_PRIVATE = 'CONTENT_PRIVATE',
  CONTENT_DELETED = 'CONTENT_DELETED',
  CONTENT_NOT_FOUND = 'CONTENT_NOT_FOUND',
  INVALID_URL = 'INVALID_URL',
  RATE_LIMITED = 'RATE_LIMITED',
  ENGINE_UNAVAILABLE = 'ENGINE_UNAVAILABLE',
  PARSE_ERROR = 'PARSE_ERROR',
  DOWNLOAD_FAILED = 'DOWNLOAD_FAILED',
  UNKNOWN_ERROR = 'UNKNOWN_ERROR',
}

export class DownloaderError extends Error {
  public readonly code: ErrorCode;
  public readonly retryable: boolean;
  public readonly engine?: string;
  public readonly originalError?: Error;

  constructor(
    message: string,
    code: ErrorCode,
    options?: {
      retryable?: boolean;
      engine?: string;
      originalError?: Error;
    }
  ) {
    super(message);
    this.name = 'DownloaderError';
    this.code = code;
    this.retryable = options?.retryable ?? this.isRetryableByDefault(code);
    this.engine = options?.engine;
    this.originalError = options?.originalError;
  }

  private isRetryableByDefault(code: ErrorCode): boolean {
    const retryableCodes: ErrorCode[] = [
      ErrorCode.NETWORK_ERROR,
      ErrorCode.RATE_LIMITED,
      ErrorCode.ENGINE_UNAVAILABLE,
    ];
    return retryableCodes.includes(code);
  }

  toJSON() {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      retryable: this.retryable,
      engine: this.engine,
    };
  }
}

export class NetworkError extends DownloaderError {
  constructor(message: string, engine?: string, originalError?: Error) {
    super(message, ErrorCode.NETWORK_ERROR, {
      retryable: true,
      engine,
      originalError,
    });
    this.name = 'NetworkError';
  }
}

export class ContentPrivateError extends DownloaderError {
  constructor(message: string, engine?: string) {
    super(message, ErrorCode.CONTENT_PRIVATE, {
      retryable: false,
      engine,
    });
    this.name = 'ContentPrivateError';
  }
}

export class ContentDeletedError extends DownloaderError {
  constructor(message: string, engine?: string) {
    super(message, ErrorCode.CONTENT_DELETED, {
      retryable: false,
      engine,
    });
    this.name = 'ContentDeletedError';
  }
}

export class ContentNotFoundError extends DownloaderError {
  constructor(message: string, engine?: string) {
    super(message, ErrorCode.CONTENT_NOT_FOUND, {
      retryable: false,
      engine,
    });
    this.name = 'ContentNotFoundError';
  }
}

export class InvalidUrlError extends DownloaderError {
  constructor(message: string) {
    super(message, ErrorCode.INVALID_URL, { retryable: false });
    this.name = 'InvalidUrlError';
  }
}

export class RateLimitError extends DownloaderError {
  public readonly retryAfter?: number;

  constructor(message: string, engine?: string, retryAfter?: number) {
    super(message, ErrorCode.RATE_LIMITED, {
      retryable: true,
      engine,
    });
    this.name = 'RateLimitError';
    this.retryAfter = retryAfter;
  }
}

export class EngineUnavailableError extends DownloaderError {
  constructor(message: string, engine: string) {
    super(message, ErrorCode.ENGINE_UNAVAILABLE, {
      retryable: true,
      engine,
    });
    this.name = 'EngineUnavailableError';
  }
}

export function parseErrorMessage(message: string): ErrorCode {
  const lowerMessage = message.toLowerCase();

  if (lowerMessage.includes('private') || lowerMessage.includes('login required')) {
    return ErrorCode.CONTENT_PRIVATE;
  }
  if (lowerMessage.includes('deleted') || lowerMessage.includes('removed')) {
    return ErrorCode.CONTENT_DELETED;
  }
  if (lowerMessage.includes('not found') || lowerMessage.includes('404')) {
    return ErrorCode.CONTENT_NOT_FOUND;
  }
  if (lowerMessage.includes('rate limit') || lowerMessage.includes('429')) {
    return ErrorCode.RATE_LIMITED;
  }
  if (lowerMessage.includes('timeout') || lowerMessage.includes('econnrefused')) {
    return ErrorCode.NETWORK_ERROR;
  }

  return ErrorCode.UNKNOWN_ERROR;
}
