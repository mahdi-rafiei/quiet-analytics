import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from 'jose';
import type { AppCheckVerifier } from './types.js';

const FIREBASE_APP_CHECK_JWKS_URL = 'https://firebaseappcheck.googleapis.com/v1/jwks';

/** A failure to fetch or use the key set: our problem, not the client's. */
class KeySetFailure extends Error {}

export interface FirebaseAppCheckOptions {
  /** Firebase project number (not the project ID). */
  projectNumber: string;
  /** Firebase app IDs allowed to send, e.g. `1:123:android:abc`. */
  appIds: readonly string[];
  /** Key set override, mainly for tests. Defaults to Firebase's JWKS. */
  keySet?: JWTVerifyGetKey;
  /** Allowed clock skew in seconds. Default 30. */
  clockToleranceSeconds?: number;
}

/**
 * Verifies Firebase App Check tokens locally: RS256 signature against
 * Firebase's published keys (fetched once, then cached by `jose`), issuer,
 * audience, expiry and app ID. The token is never stored.
 *
 * Resolves `false` for anything wrong with the token, and rejects only when
 * the key set can't be fetched or used (or on an error jose doesn't raise).
 */
export function firebaseAppCheckVerifier(options: FirebaseAppCheckOptions): AppCheckVerifier {
  const projectNumber = String(options.projectNumber ?? '').trim();
  if (!/^\d+$/.test(projectNumber)) {
    throw new TypeError(
      'firebaseAppCheckVerifier: projectNumber must be the numeric project number',
    );
  }
  const appIds = new Set(options.appIds ?? []);
  if (appIds.size === 0) {
    throw new TypeError('firebaseAppCheckVerifier: list at least one app ID');
  }
  const keySet = options.keySet ?? createRemoteJWKSet(new URL(FIREBASE_APP_CHECK_JWKS_URL));
  // Errors are told apart by where they happen, not by their class: jose
  // raises some classes (e.g. JOSENotSupported) both for a token's header
  // and for a key it can't use. A token whose key isn't in the set is bad.
  const getKey: JWTVerifyGetKey = async (header, token) => {
    try {
      return await keySet(header, token);
    } catch (error) {
      if (error instanceof errors.JWKSNoMatchingKey) throw error;
      if (error instanceof errors.JWKSMultipleMatchingKeys) throw error;
      throw new KeySetFailure('key set failure', { cause: error });
    }
  };
  const issuer = `https://firebaseappcheck.googleapis.com/${projectNumber}`;
  const audience = `projects/${projectNumber}`;
  const clockTolerance = options.clockToleranceSeconds ?? 30;

  return async (token) => {
    if (!token) return false;
    try {
      const { payload, protectedHeader } = await jwtVerify(token, getKey, {
        issuer,
        audience,
        algorithms: ['RS256'],
        clockTolerance,
      });
      if (protectedHeader.typ !== undefined && protectedHeader.typ !== 'JWT') {
        return false;
      }
      return typeof payload.sub === 'string' && appIds.has(payload.sub);
    } catch (error) {
      // A bad token is a 401. A key set failure throws, and the handler
      // answers 503, which the client retries.
      if (error instanceof KeySetFailure) throw error.cause;
      if (error instanceof errors.JOSEError) return false;
      throw error;
    }
  };
}
