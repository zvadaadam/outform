/** Where a download is, as data beside its progress line: item `item` of `items`, and how much of that item is done. */
export interface ProgressPosition {
  item: number;
  items: number;
  /** Whole percent, 1–100; absent on the line that starts the item. */
  percent?: number;
}

export interface ExtractLogger {
  log?(message: string): void;
  /** A step of the work. A download's lines also carry their position. */
  progress?(message: string, position?: ProgressPosition): void;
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

export function logProgress(message: string, logger?: ExtractLogger, position?: ProgressPosition): void {
  if (logger) logger.progress?.(message, position);
  else stderrLogger.progress?.(message);
}

export function logError(message: string, logger?: ExtractLogger): void {
  emit(logger, "error", (value) => stderrLogger.error?.(value), message);
}

export function logSuccess(message: string, logger?: ExtractLogger): void {
  emit(logger, "success", (value) => stderrLogger.success?.(value), message);
}

/**
 * Report an item's download as "<step> 37%" progress lines, like `outform install`, each with its position.
 * Lines come at most once a second and the percent never decreases.
 */
export function progressReporter(
  step: string,
  position: { item: number; items: number },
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
    logProgress(`${step} ${percent}%`, logger, { ...position, percent });
  };
}
