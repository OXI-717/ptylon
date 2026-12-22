import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { signToken, verifyToken } from './auth';

const SECRET = 'test-only-value';
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => vi.stubEnv('JWT_SECRET', SECRET));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it('issues a token that really expires after seven days', () => {
  vi.useFakeTimers();
  const token = signToken();
  vi.setSystemTime(Date.now() + 6 * DAY_MS);
  expect(verifyToken(token)).toBe(true);
  vi.setSystemTime(Date.now() + 2 * DAY_MS);
  expect(verifyToken(token)).toBe(false);
});

it('rejects older tokens issued with a millisecond iat, which never expire', () => {
  const legacy = jwt.sign({ user: 'admin', iat: Date.now() }, SECRET, { expiresIn: '7d' });
  expect(verifyToken(legacy)).toBe(false);
});
