import { ConsoleLogger, type LoggerService, type LogLevel } from '@nestjs/common';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';

// Immich's shared level threshold; ConsoleLogger supplies Nest's level ordering.
const levels: LogLevel[] = ['verbose', 'debug', 'log', 'warn', 'error', 'fatal'];
const levelGate = new ConsoleLogger({ logLevels: ['warn', 'error', 'fatal'] });

/**
 * Immich LoggingRepository context; Nest LoggerService forwards to the existing state Owner.
 * Renderer compatibility: use explicit worker/context labels instead of Node CLS.
 */
export class LoggingRepository implements LoggerService {
  private context = '';
  private appName = '';
  constructor(worker = '') {
    this.setAppName(worker);
  }

  setContext(context: string): void {
    this.context = context;
  }

  setAppName(name: string): void {
    this.appName = name.charAt(0).toUpperCase() + name.slice(1);
  }
  setLogLevel(level: LogLevel | false): void {
    levelGate.setLogLevels(level ? levels.slice(levels.indexOf(level)) : []);
  }
  isLevelEnabled(level: LogLevel): boolean {
    return levelGate.isLevelEnabled(level);
  }
  debugFn(message: () => string, ...details: unknown[]): void {
    if (this.isLevelEnabled('debug')) this.debug(message(), ...details);
  }
  verboseFn(message: () => string, ...details: unknown[]): void {
    if (this.isLevelEnabled('verbose')) this.verbose(message(), ...details);
  }

  private prefix(): string {
    const context = [this.appName, this.context].filter(Boolean).join(':');
    return context ? `[${context}]` : '';
  }

  log(message: unknown, ...details: unknown[]): void {
    if (!this.isLevelEnabled('log')) return;
    diagnostics.info(this.prefix(), message, ...details);
  }
  error(message: unknown, ...details: unknown[]): void {
    if (!this.isLevelEnabled('error')) return;
    diagnostics.error(this.prefix(), message, ...details);
  }
  warn(message: unknown, ...details: unknown[]): void {
    if (!this.isLevelEnabled('warn')) return;
    diagnostics.warn(this.prefix(), message, ...details);
  }
  debug(message: unknown, ...details: unknown[]): void {
    if (!this.isLevelEnabled('debug')) return;
    diagnostics.debug(this.prefix(), message, ...details);
  }
  verbose(message: unknown, ...details: unknown[]): void {
    if (!this.isLevelEnabled('verbose')) return;
    diagnostics.log([this.prefix(), message, ...details], 5);
  }
  fatal(message: unknown, ...details: unknown[]): void {
    if (this.isLevelEnabled('fatal')) diagnostics.error(this.prefix(), message, ...details);
  }
}
