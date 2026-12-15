import type { IsoDateTime } from "../primitives.js";

export interface ClockPort {
  now(): Date;
  nowIso(): IsoDateTime;
}

export interface EntropyPort {
  randomHex(byteLength: number): string;
}

export interface EnvPort {
  get(name: string): string | undefined;
}

export interface LoggerPort {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface GitIdentityPort {
  getOriginRemoteUrl(): Promise<string | null>;
  getCurrentBranch(): Promise<string | null>;
}

export interface PromptChoice<T = string> {
  name: string;
  value: T;
  description?: string;
  checked?: boolean;
}

export interface InteractivePromptPort {
  isInteractive(): boolean;
  confirm(options: { message: string; default?: boolean }): Promise<boolean>;
  select<T = string>(options: { message: string; choices: PromptChoice<T>[] }): Promise<T>;
  checkbox<T = string>(options: { message: string; choices: PromptChoice<T>[] }): Promise<T[]>;
  input(options: { message: string; default?: string }): Promise<string>;
}
