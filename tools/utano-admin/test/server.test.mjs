import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, readConfig, validAction } from '../server.mjs';
const secret='test-only-key-00000000000000000000000';
const config=readConfig({
  PORT:'8080',ADMIN_ORIGIN:'https://admin.example.test',UTANO_API_ORIGIN:'https://api.example.test',
  CF_ACCESS_TEAM_ORIGIN:'https://team.cloudflareaccess.com',CF_ACCESS_AUD:'fake-aud',
  ADMIN_ALLOWED_EMAILS:'operator@example.test',PLATFORM_API_KEY:secret
});
const id='01234567-89ab-cdef-0123-456789abcdef';
const good={action:'extend-trial',days:30,reason:'Pilot extension',expectedUpdatedAt:'2026-12-01T12:00:00Z'};
async function harness(t, fetcher) {
  const calls=[];
  const app=createApp(config,{
    verifier:async token=>token==='valid'?{email:'operator@example.test'}:null,
    fetcher:async (url,options)=>{calls.push({url,options});return fetcher?fetcher(url,options):Response.json({items:[]});}
  });
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>app.close(resolve)));
  const base='http://127.0.0.1:'+app.address().port;
  return {calls,request:(path,options={})=>fetch(base+path,{...options,headers:{'cf-access-jwt-assertion':'valid',...options.headers}})};
}
test('configuration fails closed with missing credentials or unsafe origin',()=>{
  assert.throws(()=>readConfig({}));
  assert.throws(()=>readConfig({PORT:'8080',ADMIN_ORIGIN:'http://admin.example.test',UTANO_API_ORIGIN:'https://api.example.test',CF_ACCESS_TEAM_ORIGIN:'https://team.cloudflareaccess.com',CF_ACCESS_AUD:'a',ADMIN_ALLOWED_EMAILS:'operator@example.test',PLATFORM_API_KEY:secret}));
});
test('health exposes no data; all other routes reject unauthenticated requests',async t=>{
  const {request,calls}=await harness(t);
  for (const path of ['/','/app.js','/style.css','/api/me','/api/practices','/api/practices/'+id+'/audit'])
    assert.equal((await request(path,{headers:{'cf-access-jwt-assertion':'invalid','X-Platform-Api-Key':secret}})).status,403);
  const health=await request('/healthz',{headers:{'cf-access-jwt-assertion':'invalid'}});
  assert.equal(health.status,200);assert.equal(await health.text(),'ok');assert.equal(calls.length,0);
});
test('UI is authenticated, not cached, and never serves the platform key',async t=>{
  const {request,calls}=await harness(t);
  for(const path of ['/','/app.js','/style.css']) {
    const response=await request(path);
    assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    assert.match(response.headers.get('content-security-policy'),/frame-ancestors 'none'/);
    assert.doesNotMatch(await response.text(),new RegExp(secret));
  }
  assert.deepEqual(await (await request('/api/me')).json(),{email:'operator@example.test'});assert.equal(calls.length,0);
});
test('API proxy is an allowlist and injects trusted server-side credentials',async t=>{
  const {request,calls}=await harness(t);
  const response=await request('/api/practices?search=Clinic&page=1&unused=patient-records',{headers:{'X-Platform-Actor':'forged@example.test','X-Platform-Api-Key':'forged'}});
  assert.equal(response.status,200);
  assert.equal(calls[0].url,'https://api.example.test/api/admin/platform/practices?page=1&search=Clinic');
  assert.equal(calls[0].options.headers['X-Platform-Api-Key'],secret);
  assert.equal(calls[0].options.headers['X-Platform-Actor'],'operator@example.test');
  assert.equal(calls[0].options.redirect,'error');
  assert.equal((await request('/api/patients')).status,404);
  assert.equal((await request('/api/practices/invalid/audit')).status,404);
  assert.equal(calls.length,1);
});
test('mutations reject CSRF, wrong content type, invalid days and missing reason',async t=>{
  const {request,calls}=await harness(t);
  const path='/api/practices/'+id+'/subscription';
  for(const headers of [
    {'Content-Type':'application/json'}, {'Content-Type':'application/json',Origin:'https://wrong.example.test'}, {'Content-Type':'text/plain',Origin:config.adminOrigin}
  ]) assert.equal((await request(path,{method:'POST',headers,body:JSON.stringify(good)})).status,403);
  const headers={'Content-Type':'application/json',Origin:config.adminOrigin};
  for(const body of [{...good,days:0},{...good,days:366},{...good,reason:''},{...good,expectedUpdatedAt:null},{...good,action:'suspend'}])
    assert.equal((await request(path,{method:'POST',headers,body:JSON.stringify(body)})).status,400);
  assert.equal(calls.length,0);
});
test('valid trial mutation forwards a narrow payload; conflicts and auth failures do not leak upstream content',async t=>{
  let wanted=204;
  const {request,calls}=await harness(t,()=>wanted===204?new Response(null,{status:204}):new Response(secret,{status:wanted}));
  const path='/api/practices/'+id+'/subscription';
  const options={method:'POST',headers:{'Content-Type':'application/json',Origin:config.adminOrigin,'X-Platform-Actor':'forged'},body:JSON.stringify({...good,patientId:'ignored'})};
  assert.equal((await request(path,options)).status,204);
  assert.deepEqual(JSON.parse(calls[0].options.body),{action:good.action,reason:good.reason,expectedUpdatedAt:good.expectedUpdatedAt,days:30,tier:null,expiresAt:null});
  wanted=409;let response=await request(path,options);assert.equal(response.status,409);assert.doesNotMatch(await response.text(),new RegExp(secret));
  wanted=401;response=await request(path,options);assert.equal(response.status,502);assert.doesNotMatch(await response.text(),new RegExp(secret));
});
test('professional requires future expiry and starter requires no expiry',()=>{
  assert.ok(validAction({...good,action:'set-plan',tier:'Professional',expiresAt:'2099-01-01T00:00:00Z'}));
  assert.equal(validAction({...good,action:'set-plan',tier:'Professional',expiresAt:null}),false);
  assert.ok(validAction({...good,action:'set-plan',tier:'Starter',expiresAt:null}));
  assert.equal(validAction({...good,action:'set-plan',tier:'Starter',expiresAt:'2099-01-01T00:00:00Z'}),false);
});
