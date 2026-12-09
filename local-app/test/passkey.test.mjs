import http from 'node:http';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,createHash,sign} from 'node:crypto';
import {convertCOSEtoPKCS,isoCBOR} from '@simplewebauthn/server/helpers';
import {createApp} from './database.mjs';
import {loadLegal} from '../legal.mjs';
import {createPasskeyAccounts,passkeyConfiguration,strictClientData} from '../passkey-accounts.mjs';
import {createPasskeyWallet,createTokenMetadataReader,createTokenBalanceReader,tokenAddress} from '../passkey-wallet.mjs';
import {Interface} from 'quais';
const config={enabled:true,origin:'http://localhost:3000',rpID:'localhost'},legal=loadLegal({published:false,version:'QA'});
const b64=v=>Buffer.from(v).toString('base64url'),sha=v=>createHash('sha256').update(v).digest();
function authenticator(settings=config){
 const config=settings;
 const {publicKey,privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),jwk=publicKey.export({format:'jwk'}),id=randomBytes(32);
 const cose=isoCBOR.encode(new Map([[1,2],[3,-7],[-1,1],[-2,new Uint8Array(Buffer.from(jwk.x,'base64url'))],[-3,new Uint8Array(Buffer.from(jwk.y,'base64url'))]]));
 let handle;
 function client(type,challenge,extra={}){return Buffer.from(JSON.stringify({type,challenge,origin:config.origin,crossOrigin:false,...extra}));}
 function ad(flags,counter){const n=Buffer.alloc(4);n.writeUInt32BE(counter);return Buffer.concat([sha(config.rpID),Buffer.from([flags]),n]);}
 return {
  register(options){handle=options.user.id;const size=Buffer.alloc(2);size.writeUInt16BE(id.length);
   const data=Buffer.concat([ad(0x45,0),Buffer.alloc(16),size,id,Buffer.from(cose)]);
   return {id:b64(id),rawId:b64(id),type:'public-key',clientExtensionResults:{},response:{clientDataJSON:b64(client('webauthn.create',options.challenge)),attestationObject:b64(isoCBOR.encode(new Map([['fmt','none'],['attStmt',new Map()],['authData',new Uint8Array(data)]])))}};
  },
  assertion(options,{extra={},counter=0,flags=5}={}){const data=ad(flags,counter),json=client('webauthn.get',options.challenge,extra);
   return {id:b64(id),rawId:b64(id),type:'public-key',clientExtensionResults:{},response:{authenticatorData:b64(data),clientDataJSON:b64(json),signature:b64(sign('sha256',Buffer.concat([data,sha(json)]),privateKey)),userHandle:handle}};
  }
 };
}
test('Passkey account integration with actual P-256 signatures and PostgreSQL schema',async t=>{
 const app=await createApp({database:':memory:',legal});t.after(()=>app.close());let clock=Date.now();
 const service=createPasskeyAccounts(app.db,{config,legal,now:()=>clock});
 const wallet=createPasskeyWallet(app.db,{readMetadata:async c=>({contract:tokenAddress(c),name:'Example',symbol:'EX',decimals:18})});
 const device=authenticator(),browser='first-browser';let registered;
 await t.test('registration creates one independent identity and one pending wallet record',async()=>{
  const r=await service.options('register',browser);registered=await service.verify('register',browser,{id:r.id,response:device.register(r.options)});
  assert.equal(registered.account.address,null);assert.equal(registered.account.method,'passkey');
  assert.equal((await app.db.prepare('SELECT COUNT(*) AS n FROM accounts').get()).n,0);
  assert.equal((await app.db.prepare('SELECT COUNT(*) AS n FROM passkey_wallets').get()).n,1);
  assert.equal((await service.session(registered.raw)).id,registered.account.id);
 });
 await t.test('returning passkey returns same identity and pending wallet, including counter zero',async()=>{
  const r=await service.options('login',browser);const result=await service.verify('login',browser,{id:r.id,response:device.assertion(r.options,{extra:{newAllowedProperty:'browser-data'}})});
  assert.equal(result.account.id,registered.account.id);assert.equal((await wallet.state(result.account)).accountId,registered.account.id);
  assert.equal((await app.db.prepare('SELECT COUNT(*) AS n FROM passkey_wallets').get()).n,1);
 });
 await t.test('different users cannot share a provisioning record',async()=>{
  const r=await service.options('register','other'),other=await service.verify('register','other',{id:r.id,response:authenticator().register(r.options)});
  assert.notEqual(other.account.id,registered.account.id);assert.equal((await app.db.prepare('SELECT COUNT(*) AS n FROM passkey_wallets').get()).n,2);
 });
 await t.test('challenge is browser-bound and consumed atomically',async()=>{
  const r=await service.options('login',browser),response=device.assertion(r.options);
  await assert.rejects(service.verify('login','wrong-browser',{id:r.id,response}));
  const results=await Promise.allSettled([service.verify('login',browser,{id:r.id,response}),service.verify('login',browser,{id:r.id,response})]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 });
 for(const [name,extra] of Object.entries({origin:{origin:'https://evil.example'},challenge:{challenge:b64(randomBytes(32))},type:{type:'webauthn.create'},crossOrigin:{crossOrigin:true},topOrigin:{topOrigin:config.origin}})){
  await t.test('rejects '+name,async()=>{const r=await service.options('login',browser);await assert.rejects(service.verify('login',browser,{id:r.id,response:device.assertion(r.options,{extra})}));});
 }
 for(const flags of [0,1,4])await t.test('requires UP and UV, flags '+flags,async()=>{const r=await service.options('login',browser);await assert.rejects(service.verify('login',browser,{id:r.id,response:device.assertion(r.options,{flags})}));});
 await t.test('wrong userHandle cannot switch accounts',async()=>{const r=await service.options('login',browser),response=device.assertion(r.options);response.response.userHandle=b64(randomBytes(32));await assert.rejects(service.verify('login',browser,{id:r.id,response}));});
 await t.test('wrong signature rejected; no reusable failed challenge',async()=>{const r=await service.options('login',browser),response=device.assertion(r.options);response.response.signature=b64(randomBytes(72));await assert.rejects(service.verify('login',browser,{id:r.id,response}));await assert.rejects(service.verify('login',browser,{id:r.id,response:device.assertion(r.options)}));});
 await t.test('expiry and logout invalidate access',async()=>{const r=await service.options('login',browser);clock+=120001;await assert.rejects(service.verify('login',browser,{id:r.id,response:device.assertion(r.options)}));await service.logout(registered.raw);assert.equal(await service.session(registered.raw),null);});
 await t.test('shared session survives service restart for 30 days with an absolute expiry',async()=>{
  const original=clock,r=await service.options('login',browser),s=await service.verify('login',browser,{id:r.id,response:device.assertion(r.options)});
  const reopened=createPasskeyAccounts(app.db,{config,legal,now:()=>clock});
  for(const days of [1,7,29]){clock=original+days*86400000;assert.equal((await reopened.session(s.raw)).id,s.account.id);}
  clock=original+30*86400000;assert.equal(await reopened.session(s.raw),null);clock=original;
 });
 await t.test('revoked credential cannot login or retain a session',async()=>{const r=await service.options('login',browser),s=await service.verify('login',browser,{id:r.id,response:device.assertion(r.options)});await app.db.prepare('UPDATE passkey_credentials SET revoked_at=$1 WHERE account_id=$2').run(clock,s.account.id);assert.equal(await service.session(s.raw),null);const n=await service.options('login',browser);await assert.rejects(service.verify('login',browser,{id:n.id,response:device.assertion(n.options)}));});
 await t.test('wallet has no fake address, QR, zero balance or authorized send',async()=>{const s=await wallet.state(registered.account);assert.equal(s.address,null);assert.equal(s.quaiBalance,null);assert.equal(s.receiveAvailable,false);assert.equal(s.sendAvailable,false);assert.throws(()=>wallet.blocked(registered.account),e=>e.status===423);assert.throws(()=>wallet.blocked(null),e=>e.status===401);});
 await t.test('custom token addition disabled while saved tokens remain account-isolated',async()=>{const metadata={contract:'0x0000000000000000000000000000000000000001',name:'Example',symbol:'EX',decimals:18};await assert.rejects(wallet.preview(registered.account,metadata),e=>e.status===403);await assert.rejects(wallet.add(registered.account,metadata),e=>e.status===403);assert.equal((await wallet.tokens(registered.account)).tokens.length,0);await app.db.prepare('INSERT INTO passkey_tokens VALUES($1,$2,$3,$4,$5)').run(registered.account.id,metadata.contract,metadata.name,metadata.symbol,metadata.decimals);assert.equal((await wallet.tokens(registered.account)).tokens.length,1);assert.equal((await wallet.state(registered.account)).tokens.length,1);assert.equal((await wallet.state({id:'unrelated',method:'passkey'})).tokens.length,0);});
 await t.test('database cannot be used to activate an unreviewed wallet',async()=>{await assert.rejects(app.db.prepare("UPDATE passkey_wallets SET status='active' WHERE account_id=$1").run(registered.account.id));});
});
test('strict original client JSON accepts legal variants, rejects duplicate/ambiguous fields',()=>{
 for(const s of ['{"origin":"a","origin":"b"}','{"origin":"a","or\\u0069gin":"b"}','{"extra":{"x":1,"x":2}}','{"crossOrigin":true}','{"crossOrigin":"false"}','{"topOrigin":"x"}','[]','{} garbage'])assert.throws(()=>strictClientData(b64(s)));
 for(const s of ['{ "extra": [1,true,null], "crossOrigin": false, "challenge":"x" }','{"extra":{"x":1},"origin":"a"}'])assert.ok(strictClientData(b64(s)));
});
test('configuration defaults off and rejects unpinned or insecure production RP',()=>{
 assert.equal(passkeyConfiguration(config.origin,{}).enabled,false);
 for(const env of [{NS_PASSKEY_ENABLED:'true'},{NS_PASSKEY_ENABLED:'true',NS_PASSKEY_ORIGIN:config.origin,NS_PASSKEY_RP_ID:'evil.example'}])assert.throws(()=>passkeyConfiguration(config.origin,env));
 assert.equal(passkeyConfiguration(config.origin,{NS_PASSKEY_ENABLED:'true',NS_PASSKEY_ORIGIN:config.origin,NS_PASSKEY_RP_ID:'localhost'}).enabled,true);
});
test('token metadata reader is read-only, chain-bound and rejects unsupported contracts',async()=>{
 const abi=new Interface(['function name() view returns(string)','function symbol() view returns(string)','function decimals() view returns(uint8)']);let invalid=false;const seen=[];
 const read=createTokenMetadataReader(async(url,init)=>{const q=JSON.parse(init.body);seen.push(q.method);let result=q.method==='quai_chainId'?'0x9':q.method==='quai_getCode'?(invalid?'0x':'0x6000'):null;
  if(q.method==='quai_call'){const fn=abi.parseTransaction({data:q.params[0].data}).name;result=abi.encodeFunctionResult(fn,[fn==='decimals'?18:fn==='name'?'Example':'EX']);}
  return {ok:true,text:async()=>JSON.stringify({jsonrpc:'2.0',id:q.id,result})};});
 assert.equal((await read('0x0000000000000000000000000000000000000001')).symbol,'EX');
 assert.ok(seen.every(m=>['quai_chainId','quai_getCode','quai_call'].includes(m)));invalid=true;await assert.rejects(read('0x0000000000000000000000000000000000000001'));
 await assert.rejects(read('https://evil.example'));assert.throws(()=>tokenAddress('0x0000000000000000000000000000000000000000'));
});

// Reopen the actual PostgreSQL-backed app: no in-memory wallet assignment survives.
// This validates a candidate address only; no wallet is activated or funded.
test('Passkey identity and deterministic clone plan survive application restart',async()=>{
 const {planWalletClone}=await import('../wallet-clone-plan.mjs');
 const database='clone-restart-'+randomBytes(8).toString('hex'),device=authenticator();
 let app=await createApp({database,legal});
 try {
  let service=createPasskeyAccounts(app.db,{config,legal});
  const request=await service.options('register','restart');
  const first=await service.verify('register','restart',{id:request.id,response:device.register(request.options)});
  const loadPlan=async()=>{
   const row=await app.db.prepare('SELECT public_key FROM passkey_credentials WHERE account_id=$1').get(first.account.id);
   const key=convertCOSEtoPKCS(Buffer.from(row.public_key,'base64url'));
   return planWalletClone({chainId:9,factory:'0x0011111111111111111111111111111111111111',implementation:'0x0022222222222222222222222222222222222222',x:'0x'+Buffer.from(key.subarray(1,33)).toString('hex'),y:'0x'+Buffer.from(key.subarray(33)).toString('hex')});
  };
  const before=await loadPlan();await app.close();app=await createApp({database,legal});
  service=createPasskeyAccounts(app.db,{config,legal});
  const login=await service.options('login','restart');
  const returning=await service.verify('login','restart',{id:login.id,response:device.assertion(login.options)});
  assert.equal(returning.account.id,first.account.id);
  assert.deepEqual(await loadPlan(),before);
  assert.equal(before.receiveAvailable,false);
  assert.equal((await app.db.prepare('SELECT COUNT(*) AS n FROM passkey_wallets').get()).n,1);
 } finally {await app.close();}
});

test('added token balance uses exact decimals and current owner; RPC errors remain unavailable',async()=>{
 const abi=new Interface(['function balanceOf(address) view returns(uint256)']);let owner,chain='0x9',invalid=false;
 const read=createTokenBalanceReader(async(method,params)=>{if(method==='quai_chainId')return chain;assert.equal(method,'quai_call');owner=abi.decodeFunctionData('balanceOf',params[0].data)[0];return invalid?'0x':abi.encodeFunctionResult('balanceOf',[1234567n]);});
 const token={contract:'0x0000000000000000000000000000000000000001',decimals:6},wallet='0x0000000000000000000000000000000000000002';
 assert.equal(await read(token,wallet),'1.234567');assert.equal(owner,wallet);
 invalid=true;await assert.rejects(read(token,wallet));invalid=false;chain='0x1';await assert.rejects(read(token,wallet));
});

test('built-in NS balance is read without adding tokens and never confused with unavailable',async()=>{
 const address='0x0000000000000000000000000000000000000002';let calls=0,unavailable=false;
 const service=createPasskeyWallet({}, {readBalance:async(token,owner)=>{calls++;assert.equal(token.contract,'0x003bc332Ef45fdd554F9e81786be6312A72540E6');assert.equal(owner,address);if(unavailable)throw Error('RPC');return '0.0';}});
 service.state=async()=>({tokens:[],receiveAvailable:true,address});
 assert.deepEqual(await service.tokenBalances({}),{nsBalance:'0.0',tokens:[]});assert.equal(calls,1);
 unavailable=true;assert.equal((await service.tokenBalances({})).nsBalance,null);
 service.state=async()=>({tokens:[],receiveAvailable:false,address:null});await service.tokenBalances({});assert.equal(calls,2);
});

test('New registration enrolls v3 atomically; old login never enrolls or migrates',async t=>{
 const {readFile}=await import('node:fs/promises');
 const {createFeeAssignments}=await import('../wallet/fee-assignment.mjs');
 const {feeSignupEnrollment}=await import('../wallet/fee-auto-activation.mjs');
 const registry=createFeeAssignments(JSON.parse(await readFile(new URL('../wallet/fee-v3-deployment.json',import.meta.url),'utf8')));
 const cfg={enabled:true,rpID:registry.infrastructure.rpID,origin:registry.infrastructure.origin};
 const app=await createApp({database:':memory:',legal});t.after(()=>app.close());
 let service=createPasskeyAccounts(app.db,{config:cfg,legal});
 const old=authenticator(cfg),oldReq=await service.options('register','old');
 const oldAccount=await service.verify('register','old',{id:oldReq.id,response:old.register(oldReq.options)});
 const before=await app.db.prepare('SELECT * FROM passkey_clone_wallets WHERE account_id=$1').get(oldAccount.account.id);
 service=createPasskeyAccounts(app.db,{config:cfg,legal,onRegistered:feeSignupEnrollment(registry)});
 const login=await service.options('login','old');await service.verify('login','old',{id:login.id,response:old.assertion(login.options)});
 assert.equal(await registry.load(app.db,oldAccount.account.id),null);
 assert.deepEqual(await app.db.prepare('SELECT * FROM passkey_clone_wallets WHERE account_id=$1').get(oldAccount.account.id),before);
 const addresses=[];
 for(const label of ['new-a','new-b']){
  const device=authenticator(cfg),request=await service.options('register',label),response=device.register(request.options);
  const account=await service.verify('register',label,{id:request.id,response});
  const wallet=await registry.load(app.db,account.account.id);addresses.push(wallet.address);
  assert(await app.db.prepare('SELECT * FROM passkey_fee_signup_queue WHERE account_id=$1').get(account.account.id));
  await assert.rejects(service.verify('register',label,{id:request.id,response}));
  const returned=createPasskeyAccounts(app.db,{config:cfg,legal,onRegistered:feeSignupEnrollment(registry)});
  const req=await returned.options('login',label);const again=await returned.verify('login',label,{id:req.id,response:device.assertion(req.options)});
  assert.equal(again.account.id,account.account.id);assert.equal((await registry.load(app.db,again.account.id)).address,wallet.address);
 }
 assert.notEqual(addresses[0],addresses[1]);
 assert.equal((await app.db.prepare('SELECT COUNT(*) AS n FROM passkey_fee_signup_queue').get()).n,2);
 const broken=createPasskeyAccounts(app.db,{config:cfg,legal,onRegistered:async(db,id)=>{await feeSignupEnrollment(registry)(db,id);throw Error('rollback');}});
 const d=authenticator(cfg),r=await broken.options('register','rollback');await assert.rejects(broken.verify('register','rollback',{id:r.id,response:d.register(r.options)}));
 assert.equal((await app.db.prepare('SELECT COUNT(*) AS n FROM passkey_accounts').get()).n,3);
 assert.equal((await app.db.prepare('SELECT COUNT(*) AS n FROM passkey_fee_signup_queue').get()).n,2);
});

test('HTTP login issues persistent shared cookie; Pulse survives server restart and logout revokes it',async t=>{
 const prior={...process.env};Object.assign(process.env,{NS_PASSKEY_ENABLED:'true',NS_PASSKEY_ORIGIN:config.origin,NS_PASSKEY_RP_ID:config.rpID});
 const database='pulse-session-restart-'+randomBytes(8).toString('hex');let clock=Date.now(),app=await createApp({database,legal,now:()=>clock});
 t.after(async()=>{await app.close();for(const k of ['NS_PASSKEY_ENABLED','NS_PASSKEY_ORIGIN','NS_PASSKEY_RP_ID'])if(prior[k]===undefined)delete process.env[k];else process.env[k]=prior[k];});
 const service=createPasskeyAccounts(app.db,{config,legal,now:()=>clock}),device=authenticator(),r=await service.options('register','registration');await service.verify('register','registration',{id:r.id,response:device.register(r.options)});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));let base='http://127.0.0.1:'+app.server.address().port;
 const post=(path,cookie='',body={})=>new Promise((resolve,reject)=>{const req=http.request(base+path,{method:body===null?'GET':'POST',headers:{Host:'localhost:3000',Origin:config.origin,Cookie:cookie,'Content-Type':'application/json'}},res=>{let text='';res.on('data',b=>text+=b);res.on('end',()=>{const headers=new Headers();for(const [k,v] of Object.entries(res.headers))for(const value of Array.isArray(v)?v:[v])if(value)headers.append(k,value);resolve(new Response(text,{status:res.statusCode,headers}));});});req.on('error',reject);req.end(body===null?undefined:JSON.stringify(body));});
 const options=await post('/api/passkey/login/options');assert.equal(options.status,200,await options.clone().text());const challengeCookie=options.headers.getSetCookie()[0].split(';')[0],challenge=await options.json();
 const login=await post('/api/passkey/login/verify',challengeCookie,{id:challenge.id,response:device.assertion(challenge.options)});assert.equal(login.status,200);
 const setCookie=login.headers.getSetCookie().find(x=>x.startsWith('ns_passkey_session='));assert.match(setCookie,/Max-Age=2592000/);assert.match(setCookie,/HttpOnly/);assert.match(setCookie,/SameSite=Strict/);const cookie=setCookie.split(';')[0];
 for(let i=0;i<4;i++)assert.equal((await post('/api/pulse/access',cookie,null)).status,200);
 await app.close();clock+=29*86400000;app=await createApp({database,legal,now:()=>clock});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+app.server.address().port;
 assert.equal((await post('/api/pulse/access',cookie,null)).status,200);assert.equal((await post('/api/logout',cookie)).status,200);assert.equal((await post('/api/pulse/access',cookie,null)).status,401);
});
