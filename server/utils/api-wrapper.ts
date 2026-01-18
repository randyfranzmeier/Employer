/**
 * API wrapper utilities for external service calls
 * Provides timeout, retry logic, and consistent error handling
 */

export interface ApiWrapperOptions {
  timeout?: number; // Timeout in milliseconds
  maxRetries?: number; // Maximum retry attempts
  retryDelay?: number; // Delay between retries in milliseconds
  retryOn?: (error: unknown) => boolean; // Function to determine if error should retry
}

const DEFAULT_OPTIONS: Required<ApiWrapperOptions> = {
  timeout: 30000, // 30 seconds default
  maxRetries: 3,
  retryDelay: 1000, // 1 second
  retryOn: (error) => {
    // Retry on network errors or 5xx status codes
    if (error instanceof Error) {
      return error.message.includes('fetch') || error.message.includes('network');
    }
    return false;
  },
};

/**
 * Sleep utility for retry delays
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wraps a fetch call with timeout
 */
async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`Request timeout after ${timeoutMs}ms`);
    }
    throw error;
  }
}

/**
 * Wraps an async function with retry logic and timeout
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: ApiWrapperOptions = {}
): Promise<T> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  let lastError: unknown;

  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      // Don't retry if it's the last attempt or error shouldn't be retried
      if (attempt === opts.maxRetries || !opts.retryOn(error)) {
        throw error;
      }

      // Wait before retrying (exponential backoff)
      const delay = opts.retryDelay * Math.pow(2, attempt);
      await sleep(delay);
    }
  }

  throw lastError;
}

/**
 * Wraps a fetch call with timeout and retry logic
 */
export async function fetchWithRetry(
  url: string,
  options: RequestInit = {},
  apiOptions: ApiWrapperOptions = {}
): Promise<Response> {
  const opts = { ...DEFAULT_OPTIONS, ...apiOptions };
  const timeout = apiOptions.timeout ?? opts.timeout;

  return withRetry(
    async () => {
      const response = await fetchWithTimeout(url, options, timeout);

      // Retry on 5xx errors
      if (response.status >= 500 && response.status < 600) {
        throw new Error(`Server error: ${response.status}`);
      }

      return response;
    },
    opts
  );
}

/**
 * Type-safe API call wrapper that handles JSON parsing and errors
 */
export async function apiCall<T>(
  url: string,
  options: RequestInit = {},
  apiOptions: ApiWrapperOptions = {}
): Promise<T> {
  const response = await fetchWithRetry(url, options, apiOptions);

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`API call failed: ${response.status} ${response.statusText} - ${errorText}`);
  }

  // Handle empty responses
  const contentType = response.headers.get('content-type');
  if (!contentType || !contentType.includes('application/json')) {
    return undefined as T;
  }

  try {
    return await response.json();
  } catch (error) {
    throw new Error(`Failed to parse JSON response: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}
