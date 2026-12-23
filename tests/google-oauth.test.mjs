import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {Miniflare,convertV4MiniflareOptions,Response as MFResponse} from 'miniflare';
import {readFileSync} from 'node:fs';

const CLIENT_ID='sat-test-client.apps.googleusercontent.com';
const REDIRECT_URI='https://sat.test/api/auth/google/callback';
const hash=value=>createHash('sha256').update(value).digest('hex');
const b64=value=>Buffer.from(JSON.stringify(value)).toString('base64url');

function signedIdToken(privateKey,kid,claims){
 const header=b64({alg:'RS256',kid,typ:'JWT'}),payload=b64(claims),input=header+'.'+payload;
 return input+'.'+sign('RSA-SHA256',Buffer.from(input),privateKey).toString('base64url');
}

async function setup(){
 const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 const jwk={...publicKey.export({format:'jwk'}),kid:'sat-test-key',use:'sig',alg:'RS256'};
 let claims={};
 let tokenRequests=0;
 const outboundService=async request=>{
  const url=new URL(request.url);
  if(url.hostname==='www.googleapis.com'&&url.pathname==='/oauth2/v3/certs'){
   return new MFResponse(JSON.stringify({keys:[jwk]}),{headers:{'Content-Type':'application/json'}});
  }
  if(url.hostname==='oauth2.googleapis.com'&&url.pathname==='/token'){
   tokenRequests++;
   const body=new URLSearchParams(await request.text());
   assert.equal(body.get('client_id'),CLIENT_ID);
   assert.equal(body.get('redirect_uri'),REDIRECT_URI);
   assert.equal(body.get('grant_type'),'authorization_code');
   return new MFResponse(JSON.stringify({access_token:'test-access-token',token_type:'Bearer',expires_in:3600,id_token:signedIdToken(privateKey,jwk.kid,claims)}),{headers:{'Content-Type':'application/json'}});
  }
  return new MFResponse('Unexpected outbound request: '+url.href,{status:500});
 };
 const mf=new Miniflare(convertV4MiniflareOptions({
  modules:true,
  script:readFileSync(new URL('../dist/worker/index.js',import.meta.url),'utf8'),
  compatibilityDate:'2026-10-30',
  compatibilityFlags:['nodejs_compat'],
  d1Databases:['DB'],
  bindings:{PAYMENT_MODE:'manual',NODE_ENV:'test',GOOGLE_CLIENT_ID:CLIENT_ID,GOOGLE_CLIENT_SECRET:'test-secret-only',GOOGLE_REDIRECT_URI:REDIRECT_URI},
  outboundService
 }));
 const request=async(path,method='GET',data,cookie='')=>{
  const response=await mf.dispatchFetch('https://sat.test/api'+path,{
   method,redirect:'manual',
   headers:{'Content-Type':'application/json','CF-Connecting-IP':'127.0.0.1',...(cookie?{Cookie:cookie}:{}),...(method==='POST'?{Origin:'https://sat.test'}:{})},
   body:data===undefined?undefined:JSON.stringify(data)
  });
  const text=await response.text();
  let json=null;try{json=text?JSON.parse(text):null;}catch{}
  return {status:response.status,headers:response.headers,body:json,text};
 };
 const db=(await mf.getBindings()).DB;
 const start=async()=>{
  const response=await request('/auth/google');
  assert.equal(response.status,302);
  const location=new URL(response.headers.get('Location'));
  const state=location.searchParams.get('state');
  const cookie=response.headers.get('Set-Cookie')||'';
  const match=cookie.match(/__Host-sat_google_state=([^;]+)/);
  assert.ok(match,'state cookie must be set');
  assert.match(cookie,/HttpOnly/);
  assert.match(cookie,/Secure/);
  assert.match(cookie,/SameSite=Lax/);
  return {state,cookie:'__Host-sat_google_state='+match[1],stateId:hash(state)};
 };
 const callback=async(flow,email='new-user@gmail.com',sub='google-sub-1')=>{
  const saved=await db.prepare("SELECT body FROM documents WHERE collection='oauth_states' AND id=?").bind(flow.stateId).first();
  if(saved){const row=JSON.parse(saved.body);claims={iss:'https://accounts.google.com',aud:CLIENT_ID,azp:CLIENT_ID,sub,email,email_verified:true,nonce:row.nonce,iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600,name:'Test User'};}
  return request('/auth/google/callback?code=mock-google-code&state='+encodeURIComponent(flow.state), 'GET',undefined,flow.cookie);
 };
 return {mf,db,request,start,callback,get tokenRequests(){return tokenRequests;}};
}

test('Google OAuth: browser-bound state, signed ID token, one-time exchange cookie',async()=>{
 const app=await setup();
 try{
  const flow=await app.start();
  const stateRow=await app.db.prepare("SELECT body FROM documents WHERE collection='oauth_states' AND id=?").bind(flow.stateId).first();
  assert.ok(stateRow,'state must be stored server-side');

  const callback=await app.callback(flow);
  assert.equal(callback.status,302);
  assert.match(callback.headers.get('Location'),/google_success=1/);
  assert.equal(app.tokenRequests,1);

  const cookies=callback.headers.get('Set-Cookie')||'';
  const codeMatch=cookies.match(/__Host-sat_google_code=([a-f0-9]{64})/);
  assert.ok(codeMatch,'exchange code must be stored in an HttpOnly cookie');
  assert.match(cookies,/HttpOnly/);
  assert.match(cookies,/Secure/);
  assert.match(cookies,/SameSite=Strict/);

  const missing=await app.request('/auth/google/exchange','POST',{});
  assert.equal(missing.status,400);

  const exchange=await app.request('/auth/google/exchange','POST',{},'__Host-sat_google_code='+codeMatch[1]);
  assert.equal(exchange.status,200,JSON.stringify(exchange.body));
  assert.ok(exchange.body.token);
  assert.equal(exchange.body.user.email,'new-user@gmail.com');

  const replay=await app.request('/auth/google/exchange','POST',{},'__Host-sat_google_code='+codeMatch[1]);
  assert.equal(replay.status,400);

  const me=await app.request('/auth/me','GET',undefined,'');
  assert.equal(me.status,401);
  const authMe=await app.mf.dispatchFetch('https://sat.test/api/auth/me',{headers:{Authorization:'Bearer '+exchange.body.token}});
  assert.equal(authMe.status,200);
  const user=await authMe.json();
  assert.equal(user.email,'new-user@gmail.com');

  const stateReplay=await app.callback(flow);
  assert.equal(stateReplay.status,302);
  assert.match(stateReplay.headers.get('Location'),/GOOGLE_STATE_INVALID/);
  assert.equal(app.tokenRequests,1);
 }finally{await app.mf.dispose();}
});

test('Google OAuth rejects a callback without the matching browser cookie',async()=>{
 const app=await setup();
 try{
  const flow=await app.start();
  const response=await app.request('/auth/google/callback?code=mock-google-code&state='+encodeURIComponent(flow.state));
  assert.equal(response.status,302);
  assert.match(response.headers.get('Location'),/GOOGLE_STATE_INVALID/);
  assert.equal(app.tokenRequests,0);
 }finally{await app.mf.dispose();}
});

test('Google OAuth cancellation returns a safe redirect and clears state cookie',async()=>{
 const app=await setup();
 try{
  const flow=await app.start();
  const response=await app.request('/auth/google/callback?error=access_denied&state='+encodeURIComponent(flow.state),'GET',undefined,flow.cookie);
  assert.equal(response.status,302);
  assert.match(response.headers.get('Location'),/GOOGLE_AUTH_CANCELLED/);
  assert.ok((response.headers.get('Set-Cookie')||'').includes('__Host-sat_google_state=;'),'state cookie must be cleared on cancellation');
  assert.equal(app.tokenRequests,0);
 }finally{await app.mf.dispose();}
});

test('Google OAuth never auto-links an existing password account by matching email',async()=>{
 const app=await setup();
 try{
  const email='already-registered@example.test';
  const registration=await app.request('/auth/register','POST',{email,name:'Existing Learner',password:'correct-password-123'});
  assert.equal(registration.status,201);
  const flow=await app.start();
  const response=await app.callback(flow,email,'attacker-controlled-google-sub');
  assert.equal(response.status,302);
  assert.match(response.headers.get('Location'),/GOOGLE_LINK_REQUIRES_PASSWORD/);
  const user=await app.db.prepare("SELECT body FROM documents WHERE collection='users' AND id=?").bind(registration.body.user.id).first();
  const saved=JSON.parse(user.body);
  assert.equal(saved.googleSub,undefined);
  const login=await app.request('/auth/login','POST',{email,password:'correct-password-123'});
  assert.equal(login.status,200);
 }finally{await app.mf.dispose();}
});
