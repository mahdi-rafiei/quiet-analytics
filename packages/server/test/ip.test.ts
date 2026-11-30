import { describe, expect, it } from 'vitest';
import { addressPrefix, headerAddress } from '../src/ip.js';

describe('addressPrefix', () => {
  it.each([
    ['203.0.113.7', 64, '203.0.113.7'],
    ['::ffff:203.0.113.7', 64, '203.0.113.7'],
    ['::FFFF:cb00:7107', 64, '203.0.113.7'],
    ['2001:db8:1:2::1', 64, '2001:db8:1:2:0:0:0:0/64'],
    ['2001:DB8:1:2:3:4:5:6', 64, '2001:db8:1:2:0:0:0:0/64'],
    ['2001:db8:1:2ff::1', 56, '2001:db8:1:200:0:0:0:0/56'],
    ['fe80::1%eth0', 64, 'fe80:0:0:0:0:0:0:0/64'],
    ['::1', 128, '0:0:0:0:0:0:0:1/128'],
    ['64:ff9b::203.0.113.7', 128, '64:ff9b:0:0:0:0:cb00:7107/128'],
    ['not-an-ip', 64, 'not-an-ip'],
    ['1:2:3:4:5:6:7:8:9', 64, '1:2:3:4:5:6:7:8:9'],
    ['1::2::3', 64, '1::2::3'],
  ])('%s /%d → %s', (ip, prefix, expected) => {
    expect(addressPrefix(ip, prefix)).toBe(expected);
  });
});

describe('headerAddress', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['203.0.113.7:40001', '203.0.113.7'],
    ['2001:db8::1', '2001:db8::1'],
    ['[2001:db8::1]', '2001:db8::1'],
    ['[2001:db8::1]:443', '2001:db8::1'],
    ['::ffff:203.0.113.7', '::ffff:203.0.113.7'],
    ['fe80::1%eth0', 'fe80::1%eth0'],
  ])('%s → %s', (entry, expected) => {
    expect(headerAddress(entry)).toBe(expected);
  });

  it.each([
    'unknown',
    'spoofed',
    '256.0.0.1',
    '203.0.113.7:',
    '203.0.113.7:123456',
    '[203.0.113.7]:443',
    '[2001:db8::1',
    '1::2::3',
    'example.com:443',
  ])('rejects %s', (entry) => {
    expect(headerAddress(entry)).toBeUndefined();
  });
});
