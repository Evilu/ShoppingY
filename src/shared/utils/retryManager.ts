export interface RetryOptions {
  maxRetries?: number;
  initialDelay?: number;
  backoffMultiplier?: number;
  shouldRetry?: (error: Error, attempt: number) => boolean;
}

export class RetryManager {
  constructor(private maxRetries = 3, private initialDelay = 1000) {}

  async executeWithRetry<T>(
    operation: () => Promise<T>,
    options: RetryOptions = {}
  ): Promise<T> {
    const maxAttempts = options.maxRetries ?? this.maxRetries;
    const backoffMultiplier = options.backoffMultiplier ?? 2;
    const shouldRetry = options.shouldRetry ?? this.defaultShouldRetry;
    let currentDelay = options.initialDelay ?? this.initialDelay;
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await operation();
      } catch (e) {
        lastError = e as Error;
        if (attempt === maxAttempts || !shouldRetry(lastError, attempt)) {
          throw lastError;
        }
        const jitter = Math.random() * 1000;
        await this.sleep(currentDelay + jitter);
        currentDelay *= backoffMultiplier;
      }
    }
    throw lastError!;
  }

  private defaultShouldRetry(error: Error & { code?: string; statusCode?: number }): boolean {
    if (error.code === 'ECONNREFUSED' || error.code === 'ETIMEDOUT') return true;
    if (error.statusCode && error.statusCode >= 500) return true;
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) return false;
    return true;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

