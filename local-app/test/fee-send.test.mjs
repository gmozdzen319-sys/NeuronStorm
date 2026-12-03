import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,createHash,sign} from 'node:crypto';
import {isoCBOR} from '@simplewebauthn/server/helpers';
import {createApp} from './database.mjs';
import {loadLegal} from '../legal.mjs';
import {loadCloneWallet,WALLET_INFRASTRUCTURE as infra} from '../wallet-infrastructure.mjs';
import {createPasskeyAccounts} from '../passkey-accounts.mjs';
import {createFeeSend} from '../wallet/fee-send.mjs';
import {feeDigest,ZERO_TOKEN} from '../wallet/fee-operation.mjs';
import {createFeeAssignments} from '../wallet/fee-assignment.mjs';
import {verifyQuotedAssertion} from '../wallet/operation.mjs';
import {expireFeeSends} from '../wallet/send-expiry.mjs';
import {assertCanonicalBlock} from '../wallet/head-guard.mjs';
import {sendStatusText} from '../public/passkey-ui.js';
const b64=x=>Buffer.from(x).toString('base64url'),sha=x=>createHash('sha256').update(x).digest();
const recipient='0x0000000000000000000000000000000000000001';
function device(){
 const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),jwk=publicKey.export({format:'jwk'}),id=b64(randomBytes(32));let handle;
 const cose=Buffer.from(isoCBOR.encode(new Map([[1,2],[3,-7],[-1,1],[-2,new Uint8Array(Buffer.from(jwk.x,'base64url'))],[-3,new Uint8Array(Buffer.from(jwk.y,'base64url'))]])));
 const ad=flags=>Buffer.concat([sha(infra.rpID),Buffer.from([flags]),Buffer.alloc(4)]);
 const client=(type,challenge,extra)=>Buffer.from(JSON.stringify({type,challenge,origin:infra.origin,crossOrigin:false,...extra}));
 return {id,register(options){handle=options.user.id;const size=Buffer.alloc(2);size.writeUInt16BE(Buffer.from(id,'base64url').length);const data=Buffer.concat([ad(0x45),Buffer.alloc(16),size,Buffer.from(id,'base64url'),cose]);return {id,rawId:id,type:'public-key',clientExtensionResults:{},response:{clientDataJSON:b64(client('webauthn.create',options.challenge)),attestationObject:b64(isoCBOR.encode(new Map([['fmt','none'],['attStmt',new Map()],['authData',new Uint8Array(data)]])))}};},
 assertion(challenge,{flags=5,extra={}}={}){const auth=ad(flags),json=client('webauthn.get',challenge,extra);return {id,rawId:id,type:'public-key',clientExtensionResults:{},response:{userHandle:handle,authenticatorData:b64(auth),clientDataJSON:b64(json),signature:b64(sign('sha256',Buffer.concat([auth,sha(json)]),privateKey))}};}};
}

test('Quoted Send: genuine WebAuthn, PostgreSQL consumption, token amounts and ambiguity',async t=>{
 const legal=loadLegal({published:false,version:'test'}),app=await createApp({database:':memory:',legal});t.after(()=>app.close());
 let time=Date.now(),executions=0,generation=3;
 const accounts=createPasskeyAccounts(app.db,{config:{enabled:true,...infra},legal}),d=device(),o=await accounts.options('register','a');
 const {account}=await accounts.verify('register','a',{id:o.id,response:d.register(o.options)});
 // Synthetic deployment manifest used only by the isolated database test.
 const registry=createFeeAssignments({...infra,generation:3,confirmed:true,factory:'0x0000000000000000000000000000000000000005',implementation:'0x0000000000000000000000000000000000000006',implementationTransaction:'0x'+'a'.repeat(64)});
 const legacy=await loadCloneWallet(app.db,account.id);
 const assigned=await registry.assign(app.db,account.id);
 await app.db.prepare("INSERT INTO passkey_fee_approvals(account_id,quote,commitment,approved,expires_at,phase,receipt) VALUES($1,'{}','test',true,$2,'confirmed',$3)").run(account.id,Date.now()+60000,JSON.stringify({status:'0x1'}));
 const loadWallet=async(db,id)=>({...await registry.load(db,id),generation});
 const row=await loadWallet(app.db,account.id);
 await t.test('fee wallet persists independently without changing v2 or passkey',async()=>{
  const again=await registry.assign(app.db,account.id);assert.equal(again.address,assigned.address);
  assert.notEqual(assigned.address,legacy.address);assert.equal(assigned.credential_id,legacy.credential_id);
  assert.equal((await loadCloneWallet(app.db,account.id)).address,legacy.address);
  await assert.rejects(app.db.prepare('DELETE FROM passkey_fee_wallets WHERE account_id=$1').run(account.id));
  await assert.rejects(app.db.prepare('UPDATE passkey_fee_wallets SET address=$1 WHERE account_id=$2').run(recipient,account.id));
 });
 const view={deployed:true,epoch:'0',nonce:'0',balanceWei:'100000000000000000000',block:{}};
 const chain={snapshot:async()=>view,token:async()=>({decimals:6,symbol:'TEST',balanceWei:'7000000'})};
 const executor={available:async()=>true,quote:async()=>({relayer:'0x0000000000000000000000000000000000000003',networkFee:'1000000000000000000',gasPrice:'100'}),prepare:async(row,operation)=>({operation}),execute:async({id})=>{executions++;await app.db.prepare("UPDATE passkey_native_operations SET phase='confirmed' WHERE id=$1").run(id);}};
 const service=createFeeSend(app.db,{loadWallet,chain,executor,now:()=>time});
 const prepare=(extra={})=>service.prepare(account,{recipient,amount:'0.007',token:ZERO_TOKEN,...extra});
 const stop=id=>app.db.prepare("UPDATE passkey_native_operations SET phase='stopped' WHERE id=$1").run(id);
 await t.test('default disabled and v2 cannot use fee path',async()=>{await assert.rejects(createFeeSend(app.db,{loadWallet,chain}).prepare(account,{}));generation=2;await assert.rejects(prepare());generation=3;});
 await t.test('Unsigned review restarts on a changed block, never on other failures',async()=>{
  const previousQuote=executor.quote,previousSnapshot=chain.snapshot,before=executions;
  const block={hash:'0x'+'a'.repeat(64),woHeader:{hash:'0x'+'a'.repeat(64),parentHash:'0x'+'9'.repeat(64),location:'0x0000',number:'0x10',timestamp:'0x1'},header:{quaiStateSize:'0x1',gasLimit:'0x989680'}};
  const hash='0x'+'b'.repeat(64);
  const conflict=()=>assertCanonicalBlock(async()=>({...block,hash,woHeader:{...block.woHeader,hash}}),block);
  const rows=async()=>Number((await app.db.prepare('SELECT count(*) AS count FROM passkey_native_operations').get()).count);
  for(const token of [ZERO_TOKEN,'0x0000000000000000000000000000000000000004']){
   let snapshots=0,quotes=0;const count=await rows();
   chain.snapshot=async(...args)=>{snapshots++;return previousSnapshot(...args);};
   executor.quote=async(...args)=>{if(++quotes===1)await conflict();return previousQuote(...args);};
   try{
    const p=await prepare({token});assert.equal(snapshots,2);assert.equal(quotes,2);
    assert.equal(await rows(),count+1);assert.equal(executions,before);assert(p.options.challenge);
    await stop(p.id);
   }finally{chain.snapshot=previousSnapshot;executor.quote=previousQuote;}
  }
  let quotes=0;const count=await rows();
  try{
   executor.quote=async()=>{quotes++;await conflict();};
   await assert.rejects(prepare(),{status:503,message:/No transaction was sent/});
   assert.equal(quotes,2);assert.equal(await rows(),count);
   quotes=0;executor.quote=async()=>{quotes++;throw Error('Unrelated quote failure');};
   await assert.rejects(prepare(),/Unrelated quote failure/);
   assert.equal(quotes,1);assert.equal(await rows(),count);assert.equal(executions,before);
  }finally{executor.quote=previousQuote;}
 });
 await t.test('one fresh assertion sends once, fee review is exact',async()=>{const p=await prepare();assert.equal(p.review.networkFee,'1.0');assert.equal(p.review.serviceFee,'0.05');assert.equal(p.review.totalFee,'1.05');assert.equal(p.review.amount,'0.007');assert.equal(executions,0);const response=d.assertion(p.options.challenge);assert.equal((await service.confirm(account,{id:p.id,response})).status,'confirmed');await assert.rejects(service.confirm(account,{id:p.id,response}));assert.equal(executions,1);});
 await t.test('token precision comes from server; no fee deduction from token amount',async()=>{const p=await prepare({token:'0x0000000000000000000000000000000000000004',amount:'7',decimals:18});const job=await app.db.prepare('SELECT plan FROM passkey_native_operations WHERE id=$1').get(p.id);assert.equal(JSON.parse(job.plan).operation.quote.amount,'7000000');assert.equal(p.review.totalFee,'1.05');assert.equal((await service.confirm(account,{id:p.id,response:d.assertion(p.options.challenge)})).status,'confirmed');await assert.rejects(prepare({token:'0x0000000000000000000000000000000000000004',amount:'7.1'}));});
 await t.test('confirmation windows stay unchanged and signed deadlines allow block inclusion',async()=>{
  for(const token of [ZERO_TOKEN,'0x0000000000000000000000000000000000000004','0x0000000000000000000000000000000000000005']){
   const p=await prepare({token,amount:'1'}),job=await app.db.prepare('SELECT plan,expires_at FROM passkey_native_operations WHERE id=$1').get(p.id),op=JSON.parse(job.plan).operation;
   assert.equal(job.expires_at-time,token===ZERO_TOKEN?120000:300000);
   assert.equal(op.deadline,String(Math.floor(job.expires_at/1000)+240));assert.equal(p.options.timeout,120000);
   const response=d.assertion(p.options.challenge),changed={...op,deadline:String(BigInt(op.deadline)+1n)};changed.digest=feeDigest(changed);
   await assert.rejects(verifyQuotedAssertion(changed,response,row));await stop(p.id);
  }
 });
 await t.test('A late but valid passkey approval gets execution time without extending unsigned reviews',async()=>{
  const normalExecute=executor.execute,p=await prepare(),before=executions;
  executor.execute=async input=>{
   const job=await app.db.prepare('SELECT phase,expires_at FROM passkey_native_operations WHERE id=$1').get(input.id);
   assert.equal(job.phase,'authorized');assert.equal(job.expires_at,Number(input.prepared.operation.deadline)*1000);
   time+=75000;
   assert(job.expires_at>time);
   await normalExecute(input);
  };
  try{time+=100000;assert.equal((await service.confirm(account,{id:p.id,response:d.assertion(p.options.challenge)})).status,'confirmed');assert.equal(executions,before+1);}
  finally{executor.execute=normalExecute;}
 });
 await t.test('every quote parameter is authenticated',async()=>{const p=await prepare(),job=await app.db.prepare('SELECT plan FROM passkey_native_operations WHERE id=$1').get(p.id),op=JSON.parse(job.plan).operation,response=d.assertion(p.options.challenge);for(const [key,value] of [['amount','8'],['recipient','0x0000000000000000000000000000000000000004'],['token','0x0000000000000000000000000000000000000004'],['networkFee','2'],['gasPrice','101'],['relayer','0x0000000000000000000000000000000000000004'],['requestId','0x'+'b'.repeat(64)]]){const changed={...op,quote:{...op.quote,[key]:value}};changed.digest=feeDigest(changed);await assert.rejects(verifyQuotedAssertion(changed,response,row),key);}await stop(p.id);});
 await t.test('same operation never reuses challenge, even at same timestamp',async()=>{const p=await prepare(),response=d.assertion(p.options.challenge);await stop(p.id);const q=await prepare();assert.notEqual(q.options.challenge,p.options.challenge);await assert.rejects(service.confirm(account,{id:q.id,response}));});
 await t.test('invalid origin, RP and user presence stop without execution',async()=>{for(const opts of [{extra:{origin:'https://evil.example'}},{extra:{crossOrigin:true}},{flags:1}]){const before=executions,p=await prepare();await assert.rejects(service.confirm(account,{id:p.id,response:d.assertion(p.options.challenge,opts)}));assert.equal(executions,before);assert.equal((await service.status(account,p.id)).status,'stopped');}});
 await t.test('over-fee preflight stops and requires a new quote and fresh passkey',async()=>{
  const normalExecute=executor.execute,normalQuote=executor.quote;
  t.after(()=>{executor.execute=normalExecute;executor.quote=normalQuote;});
  for(const token of [ZERO_TOKEN,'0x0000000000000000000000000000000000000004']){
   const before=executions,p=await prepare({token}),oldResponse=d.assertion(p.options.challenge);
   executor.execute=async()=>{throw Object.assign(Error('above accepted fee'),{code:'FEE_REQUOTE_REQUIRED',observedGas:'11000000000000000'});};
   await assert.rejects(service.confirm(account,{id:p.id,response:oldResponse}),/Review a new quote and approve it again with your passkey/);
   assert.equal(executions,before);
   const stopped=await service.status(account,p.id);assert.equal(stopped.status,'stopped');assert.equal(stopped.transactionHash,null);
   assert.deepEqual(stopped.receipt,{broadcast:false,code:'FEE_REQUOTE_REQUIRED',observedGas:'11000000000000000'});
   await assert.rejects(service.confirm(account,{id:p.id,response:oldResponse}));
   await assert.rejects(prepare({token,amount:'1',requoteFrom:p.id}),/previous quote is unavailable/);
   await assert.rejects(prepare({token,requoteFrom:crypto.randomUUID()}),/previous quote is unavailable/);
   executor.execute=normalExecute;
   executor.quote=async(row,op,view,{observedGasFloor})=>({...await normalQuote(),networkFee:String(observedGasFloor*100n)});
   const next=await prepare({token,requoteFrom:p.id});assert.notEqual(next.options.challenge,p.options.challenge);assert.equal(next.review.networkFee,'1.1');
   assert.equal(executions,before);
   const saved=await app.db.prepare('SELECT plan FROM passkey_native_operations WHERE id=$1').get(next.id);
   await assert.rejects(verifyQuotedAssertion(JSON.parse(saved.plan).operation,oldResponse,row));
   assert.equal((await service.confirm(account,{id:next.id,response:d.assertion(next.options.challenge)})).status,'confirmed');assert.equal(executions,before+1);
   executor.quote=normalQuote;
  }
 });
 await t.test('insufficient QUAI for fee, cross-account access, expiry and parallel prepare',async()=>{view.balanceWei='1';await assert.rejects(prepare());view.balanceWei='100000000000000000000';const p=await prepare();await assert.rejects(prepare());await assert.rejects(service.status({...account,id:'other'},p.id));time+=120001;await assert.rejects(service.confirm(account,{id:p.id,response:d.assertion(p.options.challenge)}));});
 await t.test('expired confirmation closes on status read after restart without signing or another prepare',async()=>{
  const p=await prepare(),before=executions;time+=120001;
  const restarted=createFeeSend(app.db,{loadWallet,chain,executor,now:()=>time});
  const result=await restarted.status(account,p.id);assert.equal(result.status,'stopped');assert.equal(result.receipt.broadcast,false);assert.equal(result.receipt.code,'CONFIRMATION_EXPIRED');
  assert.equal(executions,before);assert.equal((await restarted.status(account,p.id)).status,'stopped');
  await assert.rejects(restarted.confirm(account,{id:p.id,response:d.assertion(p.options.challenge)}));
 });
 await t.test('expired verifying and authorized without an intent stop; unexpired operations stay untouched',async()=>{
  for(const phase of ['verifying','authorized']){
   const p=await prepare();await app.db.prepare('UPDATE passkey_native_operations SET phase=$1 WHERE id=$2').run(phase,p.id);
   await expireFeeSends(app.db,{now:time});assert.equal((await service.status(account,p.id)).status,phase);
   time+=120001;await Promise.all([expireFeeSends(app.db,{now:time}),expireFeeSends(app.db,{now:time})]);
   assert.equal((await service.status(account,p.id)).status,'stopped');
  }
 });
 await t.test('old uncertain state is explicitly recoverable, not an indefinite spinner or a claim of no broadcast',()=>{
  assert.match(sendStatusText('submitting',0,300001),/Background checks continue; do not send again/);
  assert.doesNotMatch(sendStatusText('submitting',0,300001),/No transaction sent/);
  assert.match(sendStatusText('stopped'),/No transaction sent/);
 });
 await t.test('ambiguous send stays durable and cannot resubmit',async()=>{executor.execute=async({id})=>{executions++;await app.db.prepare("UPDATE passkey_native_operations SET phase='submitting' WHERE id=$1").run(id);throw Error('ambiguous');};const p=await prepare(),before=executions,response=d.assertion(p.options.challenge);assert.equal((await service.confirm(account,{id:p.id,response})).status,'submitting');time+=300001;await expireFeeSends(app.db,{now:time});assert.equal((await service.status(account,p.id)).status,'submitting');await assert.rejects(service.confirm(account,{id:p.id,response}));await assert.rejects(prepare());assert.equal(executions,before+1);});
});
