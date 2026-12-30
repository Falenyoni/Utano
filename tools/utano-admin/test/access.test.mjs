import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createAccessVerifier, createKeyProvider } from '../access.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const issuer = 'https://test-team.cloudflareaccess.com', audience = 'admin-app', now = 1800000000;
const good = { iss: issuer, aud: [audience], type: 'app', exp: now+600, iat: now-10, nbf: now-10, sub:'test-user', email:'operator@example.test' };
const encode = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(claims = good, header = { alg:'RS256', kid:'key-1' }, key = privateKey) {
  const data = encode(header) + '.' + encode(claims);
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), key).toString('base64url');
}
const check = createAccessVerifier({ issuer, audience, allowedEmails:['operator@example.test'], keyProvider:async kid => kid==='key-1'? publicKey : undefined, clock:()=>now*1000 });

test('only a valid signed identity with the correct issuer, audience and allowlist is admitted', async () => {
  assert.deepEqual(await check(token()), { email: good.email });
  for (const changes of [
    { iss:'https://different.cloudflareaccess.com' },{ aud:['different-app'] },
    { type:'org' },{ exp:now },{ nbf:now+100 },{ iat:now+100 },
    { exp:undefined },{ nbf:undefined },{ sub:undefined },
    { email:'clinic@example.test' },{ email:undefined }
  ]) assert.equal(await check(token({...good,...changes})), null, JSON.stringify(changes));
});
test('reject forged, malformed, wrong key, none algorithm, critical header, and missing tokens', async () => {
  for (const bad of [
    undefined, '', 'abc', 'a.b.c', token(good,{alg:'none',kid:'key-1'}),
    token(good,{alg:'HS256',kid:'key-1'}), token(good,{alg:'RS256',kid:'key-1',crit:['jku']}),
    token(good,{alg:'RS256',kid:'unknown'}), token(good,{alg:'RS256',kid:'key-1'},other),
    token().replace(/\.[^.]+$/,'.AAAA'), 'a'.repeat(12001)
  ]) assert.equal(await check(bad), null);
});
test('fetch only configured issuer keys and cache with bounded refresh', async () => {
  let requests=0, time=now*1000;
  const jwk={...publicKey.export({format:'jwk'}),kid:'key-1',alg:'RS256',use:'sig'};
  const keyProvider=createKeyProvider(issuer,async (url,options)=>{
    assert.equal(url, issuer+'/cdn-cgi/access/certs');assert.equal(options.redirect,'error');
    requests++;return Response.json({keys:[jwk]});
  },()=>time);
  assert.ok(await keyProvider('key-1'));assert.ok(await keyProvider('key-1'));
  assert.equal(await keyProvider('unknown'),undefined);assert.equal(requests,1);
  time+=31_000;assert.equal(await keyProvider('unknown'),undefined);assert.equal(requests,2);
  time+=601_000;assert.ok(await keyProvider('key-1'));assert.equal(requests,3);
});
test('failed key retrieval fails closed', async () => {
  const keyProvider=createKeyProvider(issuer,async()=>new Response('error',{status:503}));
  const validate=createAccessVerifier({issuer,audience,allowedEmails:[good.email],keyProvider,clock:()=>now*1000});
  assert.equal(await validate(token()),null);
});
