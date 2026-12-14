import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

/**
 * GMM-native Superwoman API owner authentication.
 * Password verification uses a deployment-provisioned scrypt hash; raw
 * passwords are never persisted. Opaque bearer tokens are stored only as
 * SHA-256 digests in the durable GMM PostgreSQL control plane.
 */
export function createSuperwomanOwnerAuthenticator({ repository, ownerId, passwordHash, clock = () => new Date(), random = randomBytes }) {
  if (!repository || typeof repository.createOwnerSession !== 'function' || typeof repository.findOwnerSession !== 'function' || typeof repository.revokeOwnerSession !== 'function' || typeof repository.recordOwnerLoginAttempt !== 'function' || typeof repository.resetOwnerLoginAttempts !== 'function') throw new Error('OWNER_SESSION_REPOSITORY_REQUIRED');
  if (typeof ownerId !== 'string' || !ownerId.trim()) throw new Error('GMM_OWNER_ID_REQUIRED');
  const credential = parsePasswordHash(passwordHash);

  async function authenticateOwner({ headers = {} } = {}) {
    const token = bearer(headers);
    if (!token || token.length > 256) return { authenticated:false };
    const session = await repository.findOwnerSession(hashToken(token));
    if (!session || session.ownerId !== ownerId || session.revokedAt || new Date(session.expiresAt) <= clock()) return { authenticated:false };
    return { authenticated:true, ownerId:session.ownerId, sessionId:session.sessionId };
  }

  authenticateOwner.login = async ({ body = {}, ip = 'unknown' } = {}) => {
    const now = clock();
    const keyHash = hashToken(`login:${String(ip).slice(0,128)}`);
    const attemptCount = await repository.recordOwnerLoginAttempt(keyHash, now, LOGIN_WINDOW_MS);
    if (attemptCount > LOGIN_MAX_ATTEMPTS) return { ok:false, rateLimited:true };

    const suppliedOwner = typeof body.owner_id === 'string' ? body.owner_id : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (suppliedOwner !== ownerId || password.length < 1 || password.length > 1024) return { ok:false };
    const candidate = await scrypt(password, credential.salt, credential.key.length, { N:credential.N, r:credential.r, p:credential.p, maxmem:64*1024*1024 });
    if (candidate.length !== credential.key.length || !timingSafeEqual(candidate,credential.key)) return { ok:false };

    await repository.resetOwnerLoginAttempts(keyHash);
    const token = random(32).toString('base64url');
    const expiresAt = new Date(now.getTime()+SESSION_TTL_MS);
    const session = await repository.createOwnerSession({ ownerId, tokenHash:hashToken(token), expiresAt });
    return { ok:true, token, expiresAt:expiresAt.toISOString(), sessionId:session.sessionId };
  };

  authenticateOwner.revoke = async ({ headers = {} } = {}) => {
    const token = bearer(headers);
    if (!token) return false;
    return repository.revokeOwnerSession(hashToken(token), clock());
  };

  return authenticateOwner;
}

export async function createScryptPasswordHash(password, { salt = randomBytes(16), N = 16384, r = 8, p = 1 } = {}) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 1024) throw new Error('OWNER_PASSWORD_MUST_BE_12_TO_1024_CHARACTERS');
  const key = await scrypt(password, salt, 64, { N, r, p, maxmem:64*1024*1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${Buffer.from(key).toString('base64url')}`;
}

function parsePasswordHash(value) {
  if (typeof value !== 'string') throw new Error('GMM_OWNER_PASSWORD_HASH_REQUIRED');
  const [scheme,n,r,p,salt,key,...extra] = value.split('$');
  const N=Number(n), block=Number(r), parallel=Number(p);
  if (scheme !== 'scrypt' || extra.length || !Number.isInteger(N) || N < 16384 || N > 262144 || !Number.isInteger(block) || block < 1 || block > 16 || !Number.isInteger(parallel) || parallel < 1 || parallel > 4) throw new Error('GMM_OWNER_PASSWORD_HASH_INVALID');
  let saltBytes, keyBytes;
  try { saltBytes=Buffer.from(salt,'base64url'); keyBytes=Buffer.from(key,'base64url'); } catch { throw new Error('GMM_OWNER_PASSWORD_HASH_INVALID'); }
  if (saltBytes.length < 16 || saltBytes.length > 64 || keyBytes.length !== 64) throw new Error('GMM_OWNER_PASSWORD_HASH_INVALID');
  return { N, r:block, p:parallel, salt:saltBytes, key:keyBytes };
}
function hashToken(token) { return createHash('sha256').update(token,'utf8').digest('hex'); }
function bearer(headers) {
  const value=headers.authorization ?? headers.Authorization ?? '';
  const match=/^Bearer ([A-Za-z0-9_-]{40,128})$/.exec(String(value));
  return match?.[1] ?? null;
}
