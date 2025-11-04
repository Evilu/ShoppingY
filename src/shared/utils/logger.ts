import winston from 'winston';

export interface LogMeta {
  [key: string]: unknown;
  requestId?: string;
  correlationId?: string;
}

export class Logger {
  private logger: winston.Logger;

  constructor(private serviceName: string) {
    this.logger = winston.createLogger({
      level: process.env.LOG_LEVEL || 'info',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.errors({ stack: true }),
        winston.format.json()
      ),
      defaultMeta: {
        service: serviceName,
        environment: process.env.ENVIRONMENT || 'development',
        region: process.env.AWS_REGION || 'us-east-1'
      },
      transports: [
        new winston.transports.Console({
          format: winston.format.combine(winston.format.colorize(), winston.format.simple())
        })
      ]
    });
  }

  info(message: string, meta: LogMeta = {}): void {
    this.logger.info(message, this.enrich(meta));
  }
  warn(message: string, meta: LogMeta = {}): void {
    this.logger.warn(message, this.enrich(meta));
  }
  error(message: string, meta: LogMeta = {}): void {
    this.logger.error(message, this.enrich(meta));
  }
  debug(message: string, meta: LogMeta = {}): void {
    this.logger.debug(message, this.enrich(meta));
  }

  private enrich(meta: LogMeta): LogMeta {
    return {
      ...meta,
      timestamp: new Date().toISOString(),
      requestId: meta.requestId ?? 'unknown',
      correlationId: meta.correlationId ?? 'unknown'
    };
  }
}

