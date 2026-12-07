import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { safeEqual } from '../utils/safeEqual';

test('matches only the identical secret', () => {
  assert.equal(safeEqual('s3cret-value', 's3cret-value'), true);
  assert.equal(safeEqual('s3cret-valuf', 's3cret-value'), false);
});

test('rejects values of a different length without throwing', () => {
  assert.equal(safeEqual('s3cret', 's3cret-value'), false);
  assert.equal(safeEqual('s3cret-value-and-more', 's3cret-value'), false);
  assert.equal(safeEqual('', 's3cret-value'), false);
});

test('rejects non-string input such as a repeated ?adminKey= query array', () => {
  assert.equal(safeEqual(undefined, 's3cret-value'), false);
  assert.equal(safeEqual(['s3cret-value'], 's3cret-value'), false);
});

test('compares with crypto.timingSafeEqual', (t) => {
  const spy = t.mock.method(crypto, 'timingSafeEqual');
  safeEqual('wrong', 's3cret-value');
  assert.equal(spy.mock.callCount(), 1);
});
