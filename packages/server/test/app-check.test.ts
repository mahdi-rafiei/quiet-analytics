import { createLocalJWKSet, errors, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { firebaseAppCheckVerifier } from '../src/index.js';

const PROJECT = '123456789';
const APP = '1:123456789:android:abc';
let privateKey: CryptoKey;
let otherKey: CryptoKey;
let verify: (token: string) => Promise<boolean>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
  verify = firebaseAppCheckVerifier({
    projectNumber: PROJECT,
    appIds: [APP],
    keySet: createLocalJWKSet({ keys: [jwk] }),
  });
});

function token(
  overrides: { iss?: string; aud?: string; sub?: string; exp?: string; key?: CryptoKey } = {},
) {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'JWT' })
    .setIssuer(overrides.iss ?? `https://firebaseappcheck.googleapis.com/${PROJECT}`)
    .setAudience(overrides.aud ?? `projects/${PROJECT}`)
    .setSubject(overrides.sub ?? APP)
    .setIssuedAt()
    .setExpirationTime(overrides.exp ?? '1h')
    .sign(overrides.key ?? privateKey);
}

describe('firebaseAppCheckVerifier', () => {
  it('accepts a valid token', async () => {
    expect(await verify(await token())).toBe(true);
  });

  it.each([
    ['wrong issuer', { iss: 'https://firebaseappcheck.googleapis.com/999' }],
    ['wrong audience', { aud: 'projects/999' }],
    ['unknown app', { sub: '1:123456789:ios:zzz' }],
    ['expired', { exp: '-5m' }],
  ])('rejects a token with %s', async (_, overrides) => {
    expect(await verify(await token(overrides))).toBe(false);
  });

  it('rejects a token signed by another key, and garbage', async () => {
    expect(await verify(await token({ key: otherKey }))).toBe(false);
    expect(await verify('not.a.jwt')).toBe(false);
    expect(await verify('')).toBe(false);
  });

  it('rejects a token with an unknown key ID or another algorithm', async () => {
    const unknownKid = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'other' })
      .setIssuer(`https://firebaseappcheck.googleapis.com/${PROJECT}`)
      .setAudience(`projects/${PROJECT}`)
      .setSubject(APP)
      .setExpirationTime('1h')
      .sign(privateKey);
    expect(await verify(unknownKid)).toBe(false);
    const hs256 = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', kid: 'k1' })
      .sign(new Uint8Array(32));
    expect(await verify(hs256)).toBe(false);
  });

  it('rejects a token with an unrecognized critical header, without throwing', async () => {
    // jose raises JOSENotSupported here, a class it also uses for unusable keys.
    const crit = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'k1', crit: ['zz'], zz: 1 })
      .setIssuer(`https://firebaseappcheck.googleapis.com/${PROJECT}`)
      .setAudience(`projects/${PROJECT}`)
      .setSubject(APP)
      .setExpirationTime('1h')
      .sign(privateKey, { crit: { zz: true } });
    expect(await verify(crit)).toBe(false);
  });

  it.each([
    ['the fetch fails', new TypeError('fetch failed')],
    ['Firebase answers 503', new errors.JOSEError('Expected 200 OK from the JSON Web Key Set')],
    ['the key set is invalid', new errors.JWKSInvalid('JSON Web Key Set malformed')],
    ['the fetch times out', new errors.JWKSTimeout()],
    [
      'a key is unusable',
      new errors.JOSENotSupported('Unsupported "kty" (Key Type) Parameter value'),
    ],
  ])('throws when %s, so the handler answers 503', async (_, error) => {
    const broken = firebaseAppCheckVerifier({
      projectNumber: PROJECT,
      appIds: [APP],
      keySet: () => Promise.reject(error),
    });
    await expect(broken(await token())).rejects.toBe(error);
  });

  it('checks its options at startup', () => {
    expect(() => firebaseAppCheckVerifier({ projectNumber: 'my-project', appIds: [APP] })).toThrow(
      /numeric/,
    );
    expect(() => firebaseAppCheckVerifier({ projectNumber: PROJECT, appIds: [] })).toThrow(
      /app ID/,
    );
  });
});
