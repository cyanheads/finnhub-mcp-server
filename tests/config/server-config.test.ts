/**
 * @fileoverview Tests for lazy domain server configuration parsing, including
 * `FINNHUB_CLAMP_LIMITS` boolean coercion and loud rejection of invalid values.
 * @module tests/config/server-config.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ENV_KEYS = ['FINNHUB_API_KEY', 'FINNHUB_BASE_URL', 'FINNHUB_CLAMP_LIMITS'] as const;

describe('getServerConfig', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.resetModules();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.FINNHUB_API_KEY = 'test-key';
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('defaults clampLimits to true when unset or empty', async () => {
    const mod1 = await import('@/config/server-config.js');
    expect(mod1.getServerConfig().clampLimits).toBe(true);

    vi.resetModules();
    process.env.FINNHUB_CLAMP_LIMITS = '';
    const mod2 = await import('@/config/server-config.js');
    expect(mod2.getServerConfig().clampLimits).toBe(true);
  });

  it.each([
    ['true', true],
    ['1', true],
    ['false', false],
    ['0', false],
  ])('parses FINNHUB_CLAMP_LIMITS=%s as %s', async (raw, expected) => {
    process.env.FINNHUB_CLAMP_LIMITS = raw;
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().clampLimits).toBe(expected);
  });

  it('rejects invalid boolean strings naming FINNHUB_CLAMP_LIMITS', async () => {
    process.env.FINNHUB_CLAMP_LIMITS = 'maybe';
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(() => getServerConfig()).toThrow(/FINNHUB_CLAMP_LIMITS/);
  });
});
