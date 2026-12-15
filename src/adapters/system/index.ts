import { randomBytes } from "node:crypto";
import {
  type ClockPort,
  type EntropyPort,
  type EnvPort,
  type IsoDateTime,
  IsoDateTimeSchema,
  type LoggerPort
} from "../../contracts/index.js";

export class SystemClockAdapter implements ClockPort {
  now(): Date {
    return new Date();
  }

  nowIso(): IsoDateTime {
    return IsoDateTimeSchema.parse(new Date().toISOString());
  }
}

export class CryptoEntropyAdapter implements EntropyPort {
  randomHex(byteLength: number): string {
    return randomBytes(byteLength).toString("hex");
  }
}

export class ProcessEnvAdapter implements EnvPort {
  get(name: string): string | undefined {
    return process.env[name];
  }
}

export class ConsoleLoggerAdapter implements LoggerPort {
  private readonly silent: boolean;

  constructor(options?: { silent?: boolean }) {
    this.silent = options?.silent ?? false;
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    if (this.silent) return;
    if (meta) {
      console.debug(`[debug] ${message}`, meta);
    } else {
      console.debug(`[debug] ${message}`);
    }
  }

  info(message: string, meta?: Record<string, unknown>): void {
    if (this.silent) return;
    if (meta) {
      console.info(`[info] ${message}`, meta);
    } else {
      console.info(`[info] ${message}`);
    }
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    if (this.silent) return;
    if (meta) {
      console.warn(`[warn] ${message}`, meta);
    } else {
      console.warn(`[warn] ${message}`);
    }
  }

  error(message: string, meta?: Record<string, unknown>): void {
    if (this.silent) return;
    if (meta) {
      console.error(`[error] ${message}`, meta);
    } else {
      console.error(`[error] ${message}`);
    }
  }
}
