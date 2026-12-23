import {accountService} from '../server/accounts.mjs';
import {translationService} from '../server/translation.mjs';

import { scrypt as scryptCb, randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';



import { openStore, insertOnce } from './store.mjs';
import { billing } from '../server/billing.mjs';
import { lessons, lessonMap } from '../server/content.mjs';
import { catalog, legacyCatalog, refs, lessonForRef, questionService, correct, fault as fail } from './questions.mjs';
import { examService } from './exams.mjs';
import { catalogView } from '../server/catalog.mjs';

const json=(res,status,data)=>{res.status=status;res.headers['Content-Type']='application/json; charset=utf-8';res.headers['Cache-Control']='no-store';res.data=data;};
function createServices(env){
const store=openStore(env.DB),bill=billing(store,env),questions=questionService(env,store),exams=examService(store,questions,bill);
const day=86400000,scrypt=promisify(scryptCb),hash=x=>createHash('sha256').update(x).digest('hex');
const limits=new Map();
function limit(key,max,ms=600000){const now=Date.now();if(limits.size>5000)for(const[k,v]of limits)if(v.until<now)limits.delete(k);const old=limits.get(key);if(!old||old.until<now){limits.set(key,{until:now+ms,n:1});return;}if(++old.n>max)fail(429,'RATE_LIMIT');}


async function body(req){const declared=Number(req.request.headers.get('Content-Length'));if(declared>262144)fail(413,'BODY_TOO_LARGE');const raw=await req.request.text();if(new TextEncoder().encode(raw).length>262144)fail(413,'BODY_TOO_LARGE');try{const d=raw?JSON.parse(raw):{};if(!d||typeof d!=='object'||Array.isArray(d))fail(400,'INVALID_JSON');return d;}catch{fail(400,'INVALID_JSON');}}
async function userOf(req,optional=false){
  const token=(req.headers.authorization||'').replace(/^Bearer /,'');
  const s=token&&await store.get('sessions',hash(token)),u=s&&s.expires>Date.now()&&await store.get('users',s.userId);
  const valid=u&&(s.authVersion||0)===(u.authVersion||0);if(!valid&&!optional)fail(401,'LOGIN_REQUIRED');return valid?u:null;
}
async function publicUser(u){return{id:u.id,email:u.email||'',name:u.name,guest:!!u.guest,emailVerified:!!u.emailVerified,settings:u.settings||{},subscription:await bill.subscription(u.id)};}
async function session(u){const token=randomBytes(32).toString('hex'),expires=Date.now()+30*day;await store.insert('sessions',{id:hash(token),userId:u.id,authVersion:u.authVersion||0,expires,expiresAt:new Date(expires)});return{token,user:await publicUser(u)};}
const realUser=u=>{if(u.guest)fail(401,'LOGIN_REQUIRED');};
const canLesson=async(u,id)=>{realUser(u);};
const sorted=xs=>xs.sort((a,b)=>(b.updatedAt||b.created||b.startedAt||0)-(a.updatedAt||a.created||a.startedAt||0));
async function stats(uid){
  const ev=sorted(await store.list('events',{userId:uid})),groups=new Map();
  for(const e of ev){const key=e.lesson||e.skill;if(!groups.has(key))groups.set(key,[]);groups.get(key).push(e);}
  return [...groups].map(([skill,items])=>{const distinct=new Set(items.map(e=>e.question)).size,n=items.length,c=items.reduce((s,e)=>s+e.correct,0),bad=items.filter(e=>!e.correct);return{skill,lessonId:items.find(e=>e.lesson)?.lesson||null,solved:n,distinct,correct:c,accuracy:Math.round(c/n*100),status:distinct<3?'insufficient':c/n<.75?'weak':'improving',priority:bad.reduce((s,e)=>s+Math.exp(-(Date.now()-e.created)/(7*day)),0),lastError:bad[0]?.created||null};}).sort((a,b)=>b.priority-a.priority);
}
async function progress(u){
  const attempts=sorted(await store.list('exams',{userId:u.id}));
  // Reconcile deterministic event IDs after a restart halfway through recording.
  for(const a of attempts.filter(a=>a.stage==='done'))await exams.ensureEvents(a);
  const premium=true;
  return{history:attempts.map(exams.summary),learned:await store.list('learned',{userId:u.id}),topics:premium?await stats(u.id):[],reviews:premium?(await store.list('reviews',{userId:u.id})).sort((a,b)=>a.due-b.due):[],premiumLocked:!premium,legacyHistory:[]};
}
async function plan(u){
  realUser(u);
  const p=await progress(u),mins=u.settings?.minutes||20,remaining=u.settings?.examDate?Math.ceil((Date.parse(u.settings.examDate+'T00:00:00+05:00')-Date.now())/day):null;
  const due=p.reviews.filter(r=>r.due<=Date.now()),weak=p.topics.filter(t=>t.lessonId&&t.status==='weak');
  const ids=[...new Set([...due.map(r=>r.skill),...weak.map(t=>t.lessonId),...lessons.filter(l=>!p.learned.some(v=>v.lesson===l.id)).map(l=>l.id)])];
  return{minutes:mins,daysRemaining:remaining,expired:remaining!==null&&remaining<0,tasks:ids.slice(0,Math.max(1,Math.floor(mins/10))).map(id=>({lesson:id,minutes:10,due:due.some(r=>r.skill===id)}))};
}
async function recordDrill(row){
  const id=row.userId+':'+row.skill;
  for(const[qid,result]of Object.entries(row.results)){
    const ref=refs.get(qid);
    await insertOnce(store,'events',{id:row.id+':'+qid,userId:row.userId,question:qid,skill:ref.topic,lesson:row.skill,correct:result.correct?1:0,created:result.created,source:'drill:'+row.id,reason:null});
  }
  let previous=await store.get('reviews',id);
  if(!previous){await insertOnce(store,'reviews',{id,userId:row.userId,skill:row.skill,stage:0,due:Date.now()+day,lastEvent:0});previous=await store.get('reviews',id);}
  const wrong=Object.values(row.results).filter(r=>!r.correct),lastWrong=Math.max(0,...wrong.map(r=>r.created));
  if(lastWrong>(previous.lastEvent||0))await store.change('reviews',id,r=>lastWrong>(r.lastEvent||0)?{...r,stage:0,due:lastWrong+day,lastEvent:lastWrong}:r);
  if(Object.keys(row.results).length===row.questions.length){
    await store.change('reviews',id,r=>{
      if(r.lastSession===row.id||r.lastCompletedAt>=row.completedAt)return r;
      const ok=row.questions.length>=2&&Object.values(row.results).every(v=>v.correct),advance=ok&&r.due<=row.created;
      const stage=ok?(advance?Math.min(4,r.stage+1):r.stage):0;
      return{...r,stage,due:ok&&!advance?r.due:row.completedAt+[1,3,7,14,14][stage]*day,lastSession:row.id,lastCompletedAt:row.completedAt};
    });
  }
}
async function drillView(row){
  const qs=await Promise.all(row.questions.map(id=>questions.load(id)));
  return{id:row.id,skill:row.skill,questions:qs.map(questions.safe),answers:row.answers,results:row.results,reviewed:Object.fromEntries(qs.filter(q=>row.results[q.id]).map(q=>[q.id,{...row.results[q.id],question:questions.review(q),eventId:row.id+':'+q.id}]))};
}


function googleRedirectUri(request,env){return env.GOOGLE_REDIRECT_URI||new URL('/api/auth/google/callback',request.url).toString();}
function cookieValue(request,name){
 const raw=request.headers.get('Cookie')||'';
 for(const part of raw.split(';')){const i=part.indexOf('=');if(i<0)continue;if(part.slice(0,i).trim()===name)return part.slice(i+1).trim();}
 return '';
}
function setCookie(res,value){(res.cookies||= []).push(value);}
function clearCookie(res,name){setCookie(res,name+'=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');}
function googleError(req,res,code){
 const target=new URL('/hub.html',req.request.url);target.searchParams.set('google_error',code);target.hash='login';
 res.status=302;res.headers.Location=target.toString();res.headers['Cache-Control']='no-store';
}
function b64urlBytes(value){
 const normalized=value.replace(/-/g,'+').replace(/_/g,'/'),padded=normalized+'='.repeat((4-normalized.length%4)%4);
 return Uint8Array.from(atob(padded),c=>c.charCodeAt(0));
}
function decodeJwtPart(value){return JSON.parse(new TextDecoder().decode(b64urlBytes(value)));}
async function verifyGoogleToken(token,nonce,clientId){
 const parts=String(token||'').split('.');
 if(parts.length!==3)fail(401,'GOOGLE_TOKEN_INVALID');
 let header,claims;
 try{header=decodeJwtPart(parts[0]);claims=decodeJwtPart(parts[1]);}catch{fail(401,'GOOGLE_TOKEN_INVALID');}
 if(header.alg!=='RS256'||!header.kid)fail(401,'GOOGLE_TOKEN_INVALID');
 const keyResponse=await fetch('https://www.googleapis.com/oauth2/v3/certs',{cf:{cacheTtl:300,cacheEverything:true},signal:AbortSignal.timeout(10000)});
 if(!keyResponse.ok)fail(502,'GOOGLE_KEYS_UNAVAILABLE');
 const keys=(await keyResponse.json()).keys||[],jwk=keys.find(k=>k.kid===header.kid&&k.kty==='RSA');
 if(!jwk)fail(401,'GOOGLE_TOKEN_INVALID');
 const key=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
 const valid=await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,b64urlBytes(parts[2]),new TextEncoder().encode(parts[0]+'.'+parts[1]));
 const audience=Array.isArray(claims.aud)?claims.aud.includes(clientId):claims.aud===clientId;
 const azpOk=!Array.isArray(claims.aud)||claims.aud.length===1||claims.azp===clientId;
 const now=Date.now()/1000;
 if(!valid||!['accounts.google.com','https://accounts.google.com'].includes(claims.iss)||!audience||!azpOk||
    !claims.sub||!claims.email||claims.email_verified!==true||claims.nonce!==nonce||
    !Number.isFinite(claims.exp)||claims.exp<=now||!Number.isFinite(claims.iat)||claims.iat>now+300)fail(401,'GOOGLE_TOKEN_INVALID');
 return claims;
}
async function googleStart(req,res){
 limit('google-start:'+req.ip,10,600000);
 if(!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET)fail(503,'GOOGLE_LOGIN_NOT_CONFIGURED');
 const state=randomBytes(32).toString('hex'),nonce=randomBytes(32).toString('hex'),verifier=randomBytes(32).toString('base64url');
 const challenge=createHash('sha256').update(verifier).digest('base64url');
 await store.pruneOAuth?.(Date.now());
 await store.insert('oauth_states',{id:hash(state),nonce,verifier,expires:Date.now()+600000});
 const target=new URL('https://accounts.google.com/o/oauth2/v2/auth');
 for(const [k,v] of Object.entries({client_id:env.GOOGLE_CLIENT_ID,redirect_uri:googleRedirectUri(req.request,env),response_type:'code',scope:'openid email profile',state,nonce,code_challenge:challenge,code_challenge_method:'S256',prompt:'select_account'}))target.searchParams.set(k,v);
 setCookie(res,'__Host-sat_google_state='+state+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600');
 res.status=302;res.headers.Location=target.toString();res.headers['Cache-Control']='no-store';
}
async function googleCallback(req,res){
 const url=new URL(req.request.url),state=url.searchParams.get('state'),code=url.searchParams.get('code');
 const browserState=cookieValue(req.request,'__Host-sat_google_state');
 clearCookie(res,'__Host-sat_google_state');
 if(url.searchParams.has('error'))return googleError(req,res,'GOOGLE_AUTH_CANCELLED');
 if(!state||!code)return googleError(req,res,'GOOGLE_AUTH_CANCELLED');
 if(!browserState||browserState!==state)return googleError(req,res,'GOOGLE_STATE_INVALID');
 const stateId=hash(state),claimId=randomUUID(),saved=await store.change('oauth_states',stateId,current=>current.claimId?current:{...current,claimId});
 if(!saved||saved.claimId!==claimId||saved.expires<Date.now())fail(400,'GOOGLE_STATE_INVALID');
 await store.remove('oauth_states',stateId);
 const form=new URLSearchParams({code,client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,redirect_uri:googleRedirectUri(req.request,env),grant_type:'authorization_code',code_verifier:saved.verifier});
 let tokenResponse,tokenData,claims;
 try{
  tokenResponse=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:form,signal:AbortSignal.timeout(12000)});
  if(!tokenResponse.ok)return googleError(req,res,'GOOGLE_TOKEN_EXCHANGE_FAILED');
  tokenData=await tokenResponse.json();
  claims=await verifyGoogleToken(tokenData.id_token,saved.nonce,env.GOOGLE_CLIENT_ID);
 }catch(e){if(e.status)throw e;return googleError(req,res,'GOOGLE_TOKEN_EXCHANGE_FAILED');}
 const email=String(claims.email).trim().toLowerCase(),sub=String(claims.sub);
 const authoritative=email.endsWith('@gmail.com')||(typeof claims.hd==='string'&&claims.hd.trim().toLowerCase()===email.split('@')[1]);
 let user=(await store.list('users',{googleSub:sub,guest:false}))[0];
 if(!user){
  const existing=(await store.list('users',{email,guest:false}))[0];
  if(existing)fail(409,existing.googleSub&&existing.googleSub!==sub?'GOOGLE_ACCOUNT_CONFLICT':'GOOGLE_LINK_REQUIRES_PASSWORD');
  user={id:randomUUID(),email,name:String(claims.name||email.split('@')[0]).slice(0,80),googleSub:sub,emailVerified:authoritative,guest:false,settings:{},created:Date.now()};
  try{await store.insert('users',user);}catch(e){
   user=(await store.list('users',{googleSub:sub,guest:false}))[0];
   if(!user){
    const collision=(await store.list('users',{email,guest:false}))[0];
    if(collision)fail(409,'GOOGLE_LINK_REQUIRES_PASSWORD');
    throw e;
   }
  }
 }
 const exchangeCode=randomBytes(32).toString('hex');
 await store.insert('oauth_codes',{id:hash(exchangeCode),userId:user.id,authVersion:user.authVersion||0,expires:Date.now()+120000});
 setCookie(res,'__Host-sat_google_code='+exchangeCode+'; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=120');
 const destination=new URL('/hub.html',req.request.url);destination.searchParams.set('google_success','1');destination.hash='login';
 res.status=302;res.headers.Location=destination.toString();res.headers['Cache-Control']='no-store';
}
async function googleExchange(req,res){
 const code=cookieValue(req.request,'__Host-sat_google_code');
 clearCookie(res,'__Host-sat_google_code');
 if(!code||!/^[a-f0-9]{64}$/.test(code))fail(400,'GOOGLE_CODE_INVALID');
 const origin=req.headers.origin;
 if(origin&&origin!==new URL(req.request.url).origin)fail(403,'GOOGLE_ORIGIN_INVALID');
 const id=hash(code),claimId=randomUUID(),row=await store.change('oauth_codes',id,current=>current.claimId?current:{...current,claimId});
 if(!row||row.claimId!==claimId||row.expires<Date.now())fail(400,'GOOGLE_CODE_EXPIRED');
 await store.remove('oauth_codes',id);
 const user=await store.get('users',row.userId);if(!user||user.guest||((user.authVersion||0)!==(row.authVersion||0)))fail(400,'GOOGLE_CODE_EXPIRED');
 return json(res,200,await session(user));
}

async function api(req,res,path){
  const method=req.method,d=['POST','PUT'].includes(method)?await body(req):{};
  const accounts=accountService(store,env),translator=translationService(store,env);
  if(path==='/features'&&method==='GET')return json(res,200,{lessonCount:lessons.length,email:accounts.mailReady,translation:!!env.AI});
  if(path==='/auth/google'&&method==='GET')return googleStart(req,res);
  if(path==='/auth/google/callback'&&method==='GET'){
    try{return await googleCallback(req,res);}catch(e){
      const safe=['GOOGLE_LINK_REQUIRES_PASSWORD','GOOGLE_ACCOUNT_CONFLICT','GOOGLE_TOKEN_INVALID','GOOGLE_KEYS_UNAVAILABLE','GOOGLE_TOKEN_EXCHANGE_FAILED','GOOGLE_STATE_INVALID','GOOGLE_AUTH_CANCELLED'];
      return googleError(req,res,safe.includes(e.message)?e.message:'GOOGLE_TOKEN_EXCHANGE_FAILED');
    }
  }
  if(path==='/auth/google/exchange'&&method==='POST')return googleExchange(req,res);
  if(['/auth/forgot','/auth/reset','/auth/verify'].includes(path)&&method==='POST'){
    limit('recovery:'+req.ip,10);
    if(path==='/auth/forgot')return json(res,200,await accounts.start(d.email,'reset'));
    if(path==='/auth/verify')return json(res,200,await accounts.verify(d.token));
    return json(res,200,await accounts.reset(d));
  }

  if(path==='/health')return json(res,200,{ok:true,payments:bill.config().mode,database:store.kind});
  if(path==='/billing/config'&&method==='GET')return json(res,200,bill.config());
  if(path==='/payments/payme'&&method==='POST')return json(res,200,await bill.rpc(d,req.headers.authorization));
  const cm=path.match(/^\/catalog(?:\/(summary|\d+))?$/);
  if(cm&&method==='GET'){
    const data=catalogView(catalog,legacyCatalog,cm[1]);
    if(!data)fail(404,'INVALID_VARIANT');
    return json(res,200,data);
  }
  if(path==='/guest'&&method==='POST'){
    limit('guest:'+req.ip,30);
    const current=await userOf(req,true);if(current)return json(res,200,{user:await publicUser(current)});
    const u={id:randomUUID(),name:'Guest',guest:true,settings:{},created:Date.now()};await store.insert('users',u);return json(res,201,await session(u));
  }
  if(path==='/auth/register'&&method==='POST'){
    limit('auth:'+req.ip,30);
    const email=String(d.email||'').trim().toLowerCase(),name=String(d.name||'').trim();
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254||name.length<1||name.length>80||typeof d.password!=='string'||d.password.length<10||d.password.length>128)fail(400,'INVALID_REGISTRATION');
    const salt=randomBytes(16).toString('hex'),key=(await scrypt(d.password,salt,64)).toString('hex');
    const u={id:randomUUID(),email,name,password:salt+':'+key,guest:false,settings:{},created:Date.now()};
    try{await store.insert('users',u);}catch(e){if(e.code===11000||(String(e.code).includes('SQLITE_CONSTRAINT') || [1555,2067].includes(e.errcode)||String(e).includes('UNIQUE constraint failed')))fail(409,'EMAIL_EXISTS');throw e;}
    return json(res,201,await session(u));
  }
  if(path==='/auth/login'&&method==='POST'){
    limit('auth:'+req.ip,30);
    if(typeof d.password!=='string'||d.password.length>128)fail(400,'INVALID_LOGIN');
    const u=(await store.list('users',{email:String(d.email||'').trim().toLowerCase(),guest:false}))[0];
    const[salt,key]=(u?.password||'00000000000000000000000000000000:'+'0'.repeat(128)).split(':');
    const candidate=await scrypt(d.password,salt,64);if(!u||!timingSafeEqual(candidate,Buffer.from(key,'hex')))fail(401,'INVALID_LOGIN');
    return json(res,200,await session(u));
  }
  const u=await userOf(req);limit('api:'+u.id,1500,60000);
  if(path==='/auth/recovery-code'&&method==='POST'){realUser(u);limit('recovery-code:'+u.id,5);return json(res,200,await accounts.recovery(u));}
  if(path==='/auth/send-verification'&&method==='POST'){realUser(u);limit('verification:'+u.id,5);return json(res,200,await accounts.start(u.email,'verify'));}
  const tm=path.match(/^\/translations\/(exams|drills)\/([\w-]+)\/([\w-]+)$/);
  if(tm&&method==='POST'){
    limit('translation:'+u.id,60,3600000);
    let canExplain=false;
    if(tm[1]==='exams'){
      const attempt=await exams.get(u,tm[2]);
      if(attempt.mode!=='training'&&attempt.stage!=='done')fail(403,'TRANSLATION_EXAM_FORBIDDEN');
      await exams.question(u,tm[2],tm[3]);canExplain=attempt.stage==='done';
    }else{
      const drill=await store.get('drills',tm[2]);
      if(!drill||drill.userId!==u.id||!drill.questions.includes(tm[3]))fail(404,'DRILL_NOT_FOUND');
      await canLesson(u,drill.skill);canExplain=!!drill.results[tm[3]];
    }
    if(d.explanation&&!canExplain)fail(403,'ANSWER_NOT_REVIEWABLE');
    return json(res,200,await translator.translate(await questions.load(tm[3]),d.lang,d.explanation===true));
  }

  if(path==='/auth/me'&&method==='GET')return json(res,200,await publicUser(u));
  if(path==='/auth/logout'&&method==='POST'){await store.remove('sessions',hash(req.headers.authorization.replace(/^Bearer /,'')));return json(res,200,{ok:true});}
  if(path==='/billing/subscription'&&method==='GET')return json(res,200,await bill.subscription(u.id));
  if(path==='/billing/orders'&&method==='GET'){realUser(u);return json(res,200,sorted(await store.list('orders',{userId:u.id})).map(bill.view));}
  if(path==='/billing/orders'&&method==='POST')fail(403,'PAYMENTS_DISABLED');
  const om=path.match(/^\/billing\/orders\/([\w-]+)(?:\/(demo))?$/);
  if(om){realUser(u);if(om[2]&&method==='POST')return json(res,200,await bill.demo(om[1],u.id,d.success===true));if(method!=='GET')fail(405,'METHOD_NOT_ALLOWED');const o=await store.get('orders',om[1]);if(!o||o.userId!==u.id)fail(404,'ORDER_NOT_FOUND');return json(res,200,{...bill.view(o),subscription:await bill.subscription(u.id)});}
  if(path==='/exams'&&method==='POST')return json(res,201,await exams.create(u,Number(d.variant),d.mode||'exam'));
  if(path==='/exams'&&method==='GET')return json(res,200,await exams.latest(u));
  const em=path.match(/^\/exams\/([\w-]+)(?:\/(state|finish|continue|question\/([\w-]+)))?$/);
  if(em){
    if(!em[2]&&method==='GET')return json(res,200,await exams.get(u,em[1]));
    if(em[2]==='state'&&method==='PUT')return json(res,200,await exams.update(u,em[1],d));
    if(em[2]==='finish'&&method==='POST')return json(res,200,await exams.finish(u,em[1],d.index));
    if(em[2]==='continue'&&method==='POST')return json(res,200,await exams.resume(u,em[1]));
    if(em[3]&&method==='GET')return json(res,200,await exams.question(u,em[1],em[3]));
    fail(405,'METHOD_NOT_ALLOWED');
  }
  realUser(u);
  if(path==='/progress'&&method==='GET')return json(res,200,await progress(u));
  if(path==='/plan'&&method==='GET')return json(res,200,await plan(u));
  if(path==='/settings'&&method==='PUT'){
    const minutes=Number(d.minutes);
    if(!Number.isInteger(minutes)||minutes<10||minutes>180||d.examDate&&(!/^\d{4}-\d{2}-\d{2}$/.test(d.examDate)||!Number.isFinite(Date.parse(d.examDate))||new Date(d.examDate).toISOString().slice(0,10)!==d.examDate))fail(400,'INVALID_SETTINGS');
    await store.change('users',u.id,v=>({...v,settings:{minutes,examDate:d.examDate||null,lang:['ru','uz','en'].includes(d.lang)?d.lang:'ru'}}));return json(res,200,{ok:true});
  }
  if(path==='/lessons'&&method==='GET'){
    const premium=true;
    return json(res,200,lessons.map(({explain,rules,example,mistakes,practice,...rest})=>({...rest,locked:!premium&&!bill.config().freeLessons.includes(rest.id)})));
  }
  const lm=path.match(/^\/lessons\/([a-z]+)(?:\/(complete))?$/);
  if(lm){
    const l=lessonMap.get(lm[1]);if(!l)fail(404,'LESSON_NOT_FOUND');await canLesson(u,l.id);
    if(lm[2]&&method==='POST'){await insertOnce(store,'learned',{id:u.id+':'+l.id,userId:u.id,lesson:l.id,created:Date.now()});await insertOnce(store,'reviews',{id:u.id+':'+l.id,userId:u.id,skill:l.id,stage:0,due:Date.now()+day});return json(res,200,{ok:true});}
    if(!lm[2]&&method==='GET')return json(res,200,l);fail(405,'METHOD_NOT_ALLOWED');
  }
  if(path==='/drills'&&method==='POST'){
    const skill=String(d.skill||'');if(!lessonMap.has(skill))fail(404,'LESSON_NOT_READY');await canLesson(u,skill);
    const previous=await store.list('drills',{userId:u.id}),used=new Set(previous.flatMap(v=>v.questions));
    const selected=[];
    for(const ref of refs.values()){
      if(lessonForRef(ref)!==skill||used.has(ref.id))continue;
      // The grammar topic is broader than this lesson: choose actual agreement items.
      if(skill==='agreement'){const q=await questions.load(ref.id);if(!/\b(subject|singular|plural|agreement)\b/i.test(q.explanation))continue;}
      selected.push(ref.id);if(selected.length===3)break;
    }
    if(!selected.length)return json(res,200,{skill,questions:[],exhausted:true});
    const loaded=await Promise.all(selected.map(id=>questions.load(id)));
    const row={id:randomUUID(),userId:u.id,skill,questions:selected,answers:{},results:{},created:Date.now()};await store.insert('drills',row);
    return json(res,201,{id:row.id,skill,questions:loaded.map(questions.safe),results:{},answers:{},reviewed:{},exhausted:false});
  }
  const dm=path.match(/^\/drills\/([\w-]+)(?:\/(answer))?$/);
  if(dm){
    let row=await store.get('drills',dm[1]);if(!row||row.userId!==u.id)fail(404,'DRILL_NOT_FOUND');await canLesson(u,row.skill);
    if(dm[2]&&method==='POST'){
      if(!row.questions.includes(d.questionId)||typeof d.value!=='string'||d.value.length>24)fail(400,'INVALID_ANSWER');
      const q=await questions.load(d.questionId);if(q.type==='mcq'&&!['A','B','C','D'].includes(d.value))fail(400,'INVALID_ANSWER');
      row=await store.change('drills',row.id,current=>{if(!current.results[q.id]){current.answers[q.id]=d.value;current.results[q.id]={correct:correct(q,d.value),value:d.value,created:Date.now()};if(Object.keys(current.results).length===current.questions.length)current.completedAt=Date.now();}return current;});
      await recordDrill(row);return json(res,200,{...row.results[q.id],question:questions.review(q),eventId:row.id+':'+q.id,complete:!!row.completedAt});
    }
    if(!dm[2]&&method==='GET'){await recordDrill(row);return json(res,200,await drillView(row));}fail(405,'METHOD_NOT_ALLOWED');
  }
  if(path==='/reasons'&&method==='POST'){
    if(!['topic','careless','time','guessed'].includes(d.reason))fail(400,'INVALID_REASON');const event=await store.get('events',String(d.eventId));if(!event||event.userId!==u.id)fail(404,'EVENT_NOT_FOUND');await store.change('events',event.id,v=>({...v,reason:d.reason}));return json(res,200,{ok:true});
  }
  if(path==='/reports'&&method==='POST'){
    limit('reports:'+u.id,20);const message=String(d.message||'').trim();
    if(message.length<5||message.length>3000||!(d.kind==='lesson'&&lessonMap.has(d.materialId)||d.kind==='question'&&refs.has(d.materialId)))fail(400,'INVALID_REPORT');
    const id=randomUUID();await store.insert('reports',{id,userId:u.id,kind:d.kind,material:d.materialId,message,created:Date.now()});return json(res,201,{ok:true,id});
  }
  if(path.startsWith('/attempts')||path.startsWith('/legacy')||path==='/meta')fail(410,'REMOVED');
  fail(404,'NOT_FOUND');
}
return {api};
}
const services=new WeakMap();
const SCHEMA=[
 "CREATE TABLE IF NOT EXISTS documents (collection TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(collection,id))",
 "CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(collection,json_extract(body,'$.userId'))",
 "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON documents(json_extract(body,'$.email')) WHERE collection='users' AND json_extract(body,'$.guest')=0",
 "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON documents(json_extract(body,'$.googleSub')) WHERE collection='users' AND json_extract(body,'$.googleSub') IS NOT NULL",
 "CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_provider ON documents(json_extract(body,'$.providerId')) WHERE collection='orders' AND json_extract(body,'$.providerId') IS NOT NULL"
];
const schemas=new WeakMap();
function ensureSchema(db){if(!schemas.has(db))schemas.set(db,db.batch(SCHEMA.map(q=>db.prepare(q))).catch(e=>{schemas.delete(db);throw e;}));return schemas.get(db);}
function cors(request,env){
 const origin=request.headers.get('Origin'),allowed=(env.ALLOWED_ORIGINS||'').split(',').map(x=>x.trim()).filter(Boolean);
 return {'Access-Control-Allow-Origin':!allowed.length?'*':allowed.includes(origin)?origin:allowed[0],'Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS','Access-Control-Allow-Headers':'Content-Type,Authorization','Access-Control-Max-Age':'86400','Vary':'Origin'};
}
export async function handle(request,env){
 if(request.method==='OPTIONS')return new Response(null,{status:204,headers:cors(request,env)});
 if(!env.DB)return new Response(JSON.stringify({error:'D1_NOT_BOUND'}),{status:500,headers:{'Content-Type':'application/json',...cors(request,env)}});
 try{await ensureSchema(env.DB);}catch(e){console.error(e);return new Response(JSON.stringify({error:'DB_INIT_FAILED'}),{status:500,headers:{'Content-Type':'application/json',...cors(request,env)}});}
 if(!services.has(env.DB))services.set(env.DB,createServices(env));
 const {api}=services.get(env.DB);
 const url=new URL(request.url),path=url.pathname.slice(4);
 const req={request,method:request.method,headers:{authorization:request.headers.get('Authorization')||'',origin:request.headers.get('Origin')||''},ip:request.headers.get('CF-Connecting-IP')||'unknown'};
 const res={status:200,headers:{'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'},data:null};
 try {await api(req,res,path);}catch(e){if(!e.status)console.error(e);json(res,e.status||500,{error:e.status?e.message:'SERVER_ERROR'});}
 const headers=new Headers({...res.headers,...cors(request,env)});
 for(const value of res.cookies||[])headers.append('Set-Cookie',value);
 if(res.status>=300&&res.status<400&&res.headers.Location)return new Response(null,{status:res.status,headers});
 return new Response(JSON.stringify(res.data),{status:res.status,headers});
}

