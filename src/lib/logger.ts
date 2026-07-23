type LogMeta = Record<string, unknown>;

function format(level: string, message: string, meta?: LogMeta): string {
  const base = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}`;
  if (meta && Object.keys(meta).length > 0) {
    return `${base} ${JSON.stringify(meta)}`;
  }
  return base;
}

export const logger = {
  info(message: string, meta?: LogMeta): void {
    console.log(format('info', message, meta));
  },
  warn(message: string, meta?: LogMeta): void {
    console.warn(format('warn', message, meta));
  },
  error(message: string, meta?: LogMeta): void {
    console.error(format('error', message, meta));
  },
  debug(message: string, meta?: LogMeta): void {
    if (process.env.NODE_ENV === 'development') {
      console.debug(format('debug', message, meta));
    }
  },
};
