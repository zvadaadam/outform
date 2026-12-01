export interface ExtractLogger {
  log?(message: string): void;
  progress?(message: string): void;
  error?(message: string): void;
  success?(message: string): void;
  raw?(chunk: string): void;
  isTTY?: boolean;
}

export function createStderrLogger(
  stream: Pick<NodeJS.WriteStream, "write" | "isTTY"> = process.stderr,
): ExtractLogger {
  return {
    isTTY: stream.isTTY,
    raw(chunk: string) {
      stream.write(chunk);
    },
    log(message: string) {
      stream.write(`${message}\n`);
    },
    progress(message: string) {
      stream.write(`  → ${message}\n`);
    },
    error(message: string) {
      stream.write(`✗ ${message}\n`);
    },
    success(message: string) {
      stream.write(`✓ ${message}\n`);
    },
  };
}

export const stderrLogger = createStderrLogger();
export const silentLogger: ExtractLogger = { isTTY: false };

function emit(
  logger: ExtractLogger | undefined,
  method: keyof ExtractLogger,
  fallback: (message: string) => void,
  message: string,
): void {
  if (logger) {
    const handler = logger[method];
    if (typeof handler === "function") {
      handler(message);
    }
    return;
  }

  fallback(message);
}

export function log(message: string, logger?: ExtractLogger): void {
  emit(logger, "log", (value) => stderrLogger.log?.(value), message);
}

export function logProgress(message: string, logger?: ExtractLogger): void {
  emit(logger, "progress", (value) => stderrLogger.progress?.(value), message);
}

export function logError(message: string, logger?: ExtractLogger): void {
  emit(logger, "error", (value) => stderrLogger.error?.(value), message);
}

export function logSuccess(message: string, logger?: ExtractLogger): void {
  emit(logger, "success", (value) => stderrLogger.success?.(value), message);
}

/**
 * Report a step's completion as "<step> 37%" progress lines, like `outform install`.
 * Lines come at most once a second and the percent never decreases.
 */
export function progressReporter(
  step: string,
  logger?: ExtractLogger,
  now: () => number = Date.now,
): (fraction: number) => void {
  let last = now();
  let shown = 0;
  return (fraction) => {
    const percent = Math.floor(Math.min(1, Math.max(0, fraction)) * 100);
    const time = now();
    if (percent <= shown || time - last < 1000) return;
    shown = percent;
    last = time;
    logProgress(`${step} ${percent}%`, logger);
  };
}
