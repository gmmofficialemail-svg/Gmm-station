import test from 'node:test';
import assert from 'node:assert/strict';
import { createSuperwomanOwnerAuthenticator, createScryptPasswordHash } from '../src/superwoman-auth.js';

function repo() {
  const sessions = new Map();
  const attempts = new Map();
  return {
    sessions, attempts,
    async recordOwnerLoginAttempt(key, now, windowMs) { const prior=attempts.get(key); const expired=!prior || now.getTime()-prior.started>=windowMs; const next={count:expired?1:prior.count+1,started:expired?now.getTime():prior.started}; attempts.set(key,next); return next.count; },
    async resetOwnerLoginAttempts(key) { attempts.delete(key); },
    async createOwnerSession(value) { const row={sessionId:`s-${sessions.size+1}`,ownerId:value.ownerId,expiresAt:value.expiresAt,revokedAt:null}; sessions.set(value.tokenHash,row); return row; },
    async findOwnerSession(hash) { return sessions.get(hash) ?? null; },
    async revokeOwnerSession(hash,at) { const row=sessions.get(hash); if (!row || row.revokedAt) return false; row.revokedAt=at; return true; }
  };
}

test('Superwoman API authenticates the configured owner and persists only an opaque session digest', async () => {
  const repository=repo();
  const passwordHash=await createScryptPasswordHash('correct horse battery staple');
  const auth=createSuperwomanOwnerAuthenticator({repository,ownerId:'owner-1',passwordHash});
  const login=await auth.login({body:{owner_id:'owner-1',password:'correct horse battery staple'},ip:'127.0.0.1'});
  assert.equal(login.ok,true);
  assert.equal(login.token.length,43);
  assert.equal([...repository.sessions.keys()][0].length,64);
  assert.equal([...repository.sessions.values()][0].ownerId,'owner-1');
  assert.equal((await auth({headers:{authorization:`Bearer ${login.token}`}})).authenticated,true);
  assert.equal((await auth({headers:{authorization:`Bearer ${login.token}`}})).ownerId,'owner-1');
});

test('Superwoman API rejects bad owner credentials and rate limits repeated attempts', async () => {
  const auth=createSuperwomanOwnerAuthenticator({repository:repo(),ownerId:'owner-1',passwordHash:await createScryptPasswordHash('correct horse battery staple')});
  for (let i=0;i<5;i++) assert.equal((await auth.login({body:{owner_id:'owner-1',password:'wrong'},ip:'198.51.100.2'})).ok,false);
  assert.equal((await auth.login({body:{owner_id:'owner-1',password:'wrong'},ip:'198.51.100.2'})).rateLimited,true);
  assert.equal((await auth.login({body:{owner_id:'other',password:'correct horse battery staple'},ip:'198.51.100.3'})).ok,false);
});

test('Superwoman API revokes sessions and rejects them on the next protected request', async () => {
  const auth=createSuperwomanOwnerAuthenticator({repository:repo(),ownerId:'owner-1',passwordHash:await createScryptPasswordHash('correct horse battery staple')});
  const login=await auth.login({body:{owner_id:'owner-1',password:'correct horse battery staple'}});
  const headers={authorization:`Bearer ${login.token}`};
  assert.equal(await auth.revoke({headers}),true);
  assert.equal((await auth({headers})).authenticated,false);
});

test('Superwoman API rejects malformed or weak owner password hash configuration', () => {
  assert.throws(() => createSuperwomanOwnerAuthenticator({repository:repo(),ownerId:'owner-1',passwordHash:'plain-text'}),/PASSWORD_HASH_INVALID/);
  assert.rejects(() => createScryptPasswordHash('short'),/12_TO_1024/);
});
