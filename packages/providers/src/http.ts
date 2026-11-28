export function joinEndpointUrl(baseUrl: string, suffixPath: string): string {
  const rawBase = baseUrl.trim();
  const trimmedSuffix = suffixPath.trim().replace(/^\/+/, '');
  if (!rawBase) {
    throw new Error('Base URL is required.');
  }

  // Preserve custom path prefixes AND query parameters (e.g. Azure ?api-version=...)
  const parsed = new URL(rawBase);
  const cleanPathname = parsed.pathname.replace(/\/+$/, '');
  const suffixWithSlash = `/${trimmedSuffix}`;

  // Avoid doubling suffix if user pasted the full endpoint URL (e.g. .../chat/completions)
  if (cleanPathname.toLowerCase().endsWith(suffixWithSlash.toLowerCase())) {
    parsed.pathname = cleanPathname;
    return parsed.toString();
  }

  // If user pasted .../chat/completions and we are requesting models, swap cleanly
  if (trimmedSuffix === 'models' && cleanPathname.toLowerCase().endsWith('/chat/completions')) {
    parsed.pathname = `${cleanPathname.slice(0, -'/chat/completions'.length)}/models`;
    return parsed.toString();
  }

  parsed.pathname = `${cleanPathname}${suffixWithSlash}`;
  return parsed.toString();
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export async function withPreResponseRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    maxRetries?: number;
    baseDelayMs?: number;
    signal?: AbortSignal;
    isRetryable: (err: unknown) => boolean;
  }
): Promise<T> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 300;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries || !options.isRetryable(error) || options.signal?.aborted) {
        throw error;
      }
      const delay = baseDelayMs * Math.pow(2, attempt);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, delay);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
  throw lastError;
}

export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

        if (line === '') {
          if (dataLines.length > 0) {
            yield { event: currentEvent, data: dataLines.join('\n') };
            dataLines = [];
            currentEvent = undefined;
          }
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }

    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const line = buffer.trim();
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      yield { event: currentEvent, data: dataLines.join('\n') };
    }
  } finally {
    reader.releaseLock();
  }
}
