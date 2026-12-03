import fs from 'fs';
import path from 'path';
import winston, { format, transports } from 'winston';
import { isProductionLike, shouldUseFileLogging } from './logger-env';

const logDir = path.join(process.cwd(), 'logs');

const useFileLogging = shouldUseFileLogging();
const productionLike = isProductionLike();

/**
 * Never throws: winston formats synchronously, so an error here would surface
 * in whatever request was logging. Mongoose documents loaded in a transaction
 * do this, because they hold the session and through it the whole MongoClient.
 */
function stringifyMetadata(metadata: object): string {
  try {
    return JSON.stringify(metadata, (key, value) => {
      if (key === 'socket' || key === 'parser') {
        return '[Circular]';
      }
      return value;
    });
  } catch (err) {
    return `[metadata not loggable: ${(err as Error)?.name}]`;
  }
}

const basePrintf = format.printf(({ level, message, timestamp, ...metadata }) => {
  let msg = `${timestamp} [${level}] : ${message}`;
  if (Object.keys(metadata).length > 0) {
    msg += ` ${stringifyMetadata(metadata)}`;
  }
  return msg;
});

const consoleFormat = format.combine(format.colorize(), basePrintf);

const loggerTransports: winston.transport[] = [
  new transports.Console({ format: consoleFormat }),
];

if (useFileLogging) {
  fs.mkdirSync(logDir, { recursive: true });
  loggerTransports.push(
    new transports.File({
      filename: path.join(logDir, 'error.log'),
      level: 'error',
      maxsize: 5242880, // 5MB
      maxFiles: 5,
    }),
    new transports.File({
      filename: path.join(logDir, 'combined.log'),
      maxsize: 5242880, // 5MB
      maxFiles: 5,
    })
  );
}

const exceptionHandlers: winston.transport[] = useFileLogging
  ? [
      new transports.File({
        filename: path.join(logDir, 'exceptions.log'),
      }),
      new transports.Console({ format: consoleFormat }),
    ]
  : [new transports.Console({ format: consoleFormat })];

const rejectionHandlers: winston.transport[] = useFileLogging
  ? [
      new transports.File({
        filename: path.join(logDir, 'rejections.log'),
      }),
      new transports.Console({ format: consoleFormat }),
    ]
  : [new transports.Console({ format: consoleFormat })];

const logger = winston.createLogger({
  level: productionLike ? 'info' : 'debug',
  format: format.combine(
    format.timestamp({
      format: 'YYYY-MM-DD HH:mm:ss',
    }),
    format.errors({ stack: true }),
    basePrintf
  ),
  transports: loggerTransports,
  exceptionHandlers,
  rejectionHandlers,
  // Prevent winston from exiting on transport errors
  exitOnError: false,
});

export { shouldUseFileLogging } from './logger-env';
export default logger;
