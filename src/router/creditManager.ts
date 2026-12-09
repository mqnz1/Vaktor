import type {
  CreditStats,
  CreditUsage,
} from '../types/index.js';
import { findModelOwner } from '../providers/registry.js';
import { isFreeModel } from '../providers/catalog.js';

export class CreditManager {
  private stats: CreditStats;

  constructor() {
    this.stats = {
      percentUsed: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      cacheHits: 0,
      savedByCache: 0,
      usageHistory: [],
    };
  }

  record(usage: Omit<CreditUsage, 'timestamp'>): void {
    const entry: CreditUsage = { ...usage, timestamp: Date.now() };
    this.stats.usageHistory.push(entry);

    if (usage.fromCache) {
      this.stats.cacheHits++;
      this.stats.savedByCache += usage.estimatedCostUsd;
      return;
    }

    const owner = usage.model ? findModelOwner(usage.model) : null;
    const freeModel = owner ? (owner.provider === 'echo' || isFreeModel(owner.model)) : false;

    if (!freeModel) {
      this.stats.percentUsed = Math.min(100, this.stats.percentUsed + 1);
    }

    this.stats.totalInputTokens += usage.inputTokens;
    this.stats.totalOutputTokens += usage.outputTokens;
  }

  getStats(): Readonly<CreditStats> {
    return { ...this.stats, usageHistory: [...this.stats.usageHistory] };
  }

  isOverBudget(): boolean {
    return this.stats.percentUsed >= 100;
  }

  getRemainingBudgetPercent(): number {
    return Math.max(0, 100 - this.stats.percentUsed);
  }

  getFormattedStats(): string {
    const s = this.stats;
    return [
      `Créditos: ${s.percentUsed.toFixed(1)}% usado`,
      `Tokens: ${s.totalInputTokens.toLocaleString()} in / ${s.totalOutputTokens.toLocaleString()} out`,
      `Cache: ${s.cacheHits} hits`,
    ].join('\n');
  }

  setEchoResetCountdown(seconds: number): void {
    if (seconds > 0) {
      (this.stats as { echoResetCountdown: number | undefined }).echoResetCountdown = seconds;
    } else {
      (this.stats as { echoResetCountdown: number | undefined }).echoResetCountdown = undefined;
    }
  }

  decrementEchoResetCountdown(): void {
    if (this.stats.echoResetCountdown !== undefined && this.stats.echoResetCountdown > 0) {
      this.stats.echoResetCountdown = this.stats.echoResetCountdown - 1;
      if (this.stats.echoResetCountdown === 0) {
        this.resetCredits();
      }
    }
  }

  resetCredits(): void {
    this.stats.percentUsed = 0;
    (this.stats as { echoResetCountdown: number | undefined }).echoResetCountdown = undefined;
  }
}
