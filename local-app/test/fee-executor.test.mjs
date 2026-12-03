import {releaseReviewedSend} from '../wallet/release-reviewed-send.mjs';
import {releaseUnbroadcastSend} from '../wallet/send-reservation.mjs';
import {expireFeeSends} from '../wallet/send-expiry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {Wallet,QuaiTransaction,Interface,keccak256,getAddress} from 'quais';
import {createFeeReconciler} from '../wallet/fee-settlement.mjs';
import {feeWalletABI} from '../wallet/fee-plan.mjs';
import {factoryABI} from '../wallet/chain.mjs';
import {createAutoActivation} from '../wallet/auto-activation.mjs';
import {isoCBOR} from '@simplewebauthn/server/helpers';
import {createApp} from './database.mjs';
import {assignCloneWallet,loadCloneWallet,WALLET_INFRASTRUCTURE as infra} from '../wallet-infrastructure.mjs';
import {createFeeExecutor} from '../wallet/fee-executor.mjs';
import {walletABI} from '../wallet/chain.mjs';
import {feeDigest,ZERO_TOKEN,quotedFee} from '../wallet/fee-operation.mjs';
import {captureAccounts} from '../wallet/head-guard.mjs';
const hash=n=>'0x'+BigInt(n).toString(16).padStart(64,'0'),q=n=>'0x'+BigInt(n).toString(16),recipient='0x0000000000000000000000000000000000000001';
// Public synthetic test key, generated in the correct Quai ledger/shard.
let signer;for(let i=1;i<10000;i++){const candidate=new Wallet('0x'+i.toString(16).padStart(64,'0'));if(/^0x00[0-7]/i.test(candidate.address)){signer=candidate;break;}}assert(signer);
async function fixture(t,{token=false}={}){
 const tokenAddress='0x0000000000000000000000000000000000000004',tokenABI=new Interface(['function balanceOf(address) view returns(uint256)']);
 const app=await createApp({database:':memory:'});t.after(()=>app.close());const db=app.db,accountId=randomUUID(),credentialId=randomUUID(),id=randomUUID(),grantId=randomUUID(),now=Date.now();
 const {publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),jwk=publicKey.export({format:'jwk'}),cose=Buffer.from(isoCBOR.encode(new Map([[1,2],[3,-7],[-1,1],[-2,new Uint8Array(Buffer.from(jwk.x,'base64url'))],[-3,new Uint8Array(Buffer.from(jwk.y,'base64url'))]]))).toString('base64url');
 await db.prepare('INSERT INTO passkey_accounts VALUES($1,$2,$3,NULL,$4,$5)').run(accountId,randomUUID(),now,infra.rpID,infra.origin);
 await db.prepare("INSERT INTO passkey_credentials VALUES($1,$2,$3,0,'Test',FALSE,$4,$4,NULL)").run(credentialId,accountId,cose,now);await assignCloneWallet(db,accountId);const row={...await loadCloneWallet(db,accountId),generation:3},relayer=await signer.getAddress();
 await db.prepare('INSERT INTO passkey_relayer_grants(id,relayer,budget_wei,expires_at,enabled) VALUES($1,$2,$3,$4,TRUE)').run(grantId,relayer,'300000000000000000000',now+600000);
 row.plan.runtimeHash=keccak256('0x6000');
 const infrastructure={factory:infra.factory,implementation:infra.implementation,factoryHash:keccak256('0x6000'),implementationHash:keccak256('0x6000')};
 const operation={chainId:9,wallet:row.plan.address,action:6,epoch:'0',walletNonce:'0',deadline:String(Math.floor(now/1000)+120),quote:{token:token?tokenAddress:ZERO_TOKEN,recipient,amount:token?'7000000':'7000000000000000',requestId:hash(123)}};
 let proofFault=null,recipientConcurrent=false,missingReceipt=false,settlementUnavailable=false;
 const auth=[hash(1),hash(1),0,0,'0x'+'00'.repeat(37),'{}'];let signCalls=0,gas=400000n,sent=0,signed,gasPrice=30000000000000n,nonce=0n,alterACL=false,aclDrift=false,preflightFail=false,ambiguous=false,failedReceipt=false,changedData=false,reorg=false;
 const block=n=>({hash:hash(n),woHeader:{hash:hash(n),parentHash:hash(n-1),location:'0x0000',number:q(n),timestamp:q(Math.floor(now/1000))},header:{quaiStateSize:'0x1',gasLimit:'0x989680'}});
 const balance=10n**21n,walletBalance=100n*10n**18n;
 const rpc=async(method,args=[])=>{
  if(method==='quai_chainId')return '0x9';if(method==='quai_getBlockByNumber'){const b=block(args[0]==='latest'?(sent?18:16):Number(BigInt(args[0])));if(reorg&&args[0]!=='latest'){b.hash=hash(999);b.woHeader.hash=b.hash;}return b;}
  if(method==='quai_gasPrice')return q(gasPrice);
  if(method==='quai_getTransactionCount'){assert.equal(args[0],getAddress(args[0]),'Official RPC requires checksum address');return q(sent?1:nonce);}
  if(method==='quai_getCode')return '0x6000';if(method==='quai_getStorageAt')return hash(0);
  if(method==='quai_getBalance'){const address=args[0].toLowerCase(),amount=sent&&!failedReceipt&&!token?BigInt(operation.quote.amount):0n,refund=sent&&!failedReceipt?BigInt(quotedFee(1,operation.quote.networkFee).totalFee):0n;return q(address===relayer.toLowerCase()?balance-(sent?gas*BigInt(signed.gasPrice):0n)+refund:address===row.address?walletBalance-amount-refund:amount+(sent&&recipientConcurrent?900000n:0n));}
  if(method==='quai_call'&&args[0].to.toLowerCase()===infra.factory.toLowerCase()){const p=factoryABI.parseTransaction({data:args[0].data});return factoryABI.encodeFunctionResult(p.name,[p.name==='implementation'?infra.implementation:p.name==='implementationCodeHash'?infrastructure.implementationHash:row.plan.address]);}
  if(method==='quai_call'&&token&&args[0].to.toLowerCase()===tokenAddress){const [owner]=tokenABI.decodeFunctionData('balanceOf',args[0].data),amount=sent&&!failedReceipt?BigInt(operation.quote.amount):0n;return tokenABI.encodeFunctionResult('balanceOf',[owner.toLowerCase()===row.address?1000000000n-amount:amount]);}
  if(method==='quai_call'){const p=walletABI.parseTransaction({data:args[0].data});let out;switch(p.name){case 'nonce':out=[sent&&proofFault==='walletNonce'?2:sent&&!failedReceipt?1:0];break;case 'epoch':out=[0];break;case 'keys':out=[row.plan.x,row.plan.y,true];break;case 'keyCount':case 'keySlotCount':out=[1];break;case 'verifyProbe':out=[true];break;default:throw Error(p.name);}return walletABI.encodeFunctionResult(p.name,out);}
  if(method==='quai_createAccessList')throw Error('Zero-price RPC simulation must not authorize fee Send');
  if(method==='quai_getTransactionReceipt'){
   if(missingReceipt)return null;
   const oq=operation.quote,fields=[oq.requestId,oq.token,oq.recipient,oq.amount,relayer,oq.networkFee,quotedFee(1,oq.networkFee).serviceFee];
   if(proofFault==='recipient')fields[2]=tokenAddress;if(proofFault==='amount')fields[3]='1';if(proofFault==='token')fields[1]=recipient;if(proofFault==='replay')fields[0]=hash(999);
   const log={...feeWalletABI.encodeEventLog(feeWalletABI.getEvent('QuotedSend'),fields),address:proofFault==='emitter'?recipient:row.plan.address,transactionHash:signed.hash,blockHash:hash(16),blockNumber:'0x10',transactionIndex:'0x0',removed:false};
   return {transactionHash:signed.hash,blockHash:hash(16),blockNumber:'0x10',transactionIndex:'0x0',from:relayer,to:row.plan.address,status:failedReceipt?'0x0':'0x1',gasUsed:q(gas),effectiveGasPrice:q(signed.gasPrice),logs:failedReceipt?[]:[log]};
  }
  if(method==='quai_getTransactionByHash')return {hash:signed.hash,blockHash:hash(16),blockNumber:'0x10',transactionIndex:'0x0',type:'0x0',chainId:'0x9',from:relayer,to:row.plan.address,nonce:proofFault==='nonce'?'0x1':'0x0',value:'0x0',gasPrice:q(signed.gasPrice),gas:q(signed.gasLimit),input:signed.data,accessList:signed.accessList};
  throw Error(method);
 };
 const chain={rpc,snapshot:async()=>({deployed:true,nonce:'0',epoch:'0',balanceWei:String(walletBalance),block:block(16)})};
 const reconciler=createFeeReconciler(db,{rpc,relayer,infrastructure,loadWallet:async()=>row,verifyNetwork:async()=>true});
 const executor=createFeeExecutor(db,{chain,relayer,grantId,settle:async id=>{if(settlementUnavailable)throw Error('temporary post-receipt failure');return reconciler.reconcile(id);},estimateQuote:async()=>({gasLimit:'600000',estimatedGas:'450000'}),stabilize:async()=>({stable:true}),signer:{getAddress:()=>signer.getAddress(),signTransaction:async tx=>{signCalls++;if(changedData)tx.data+='00';return signer.signTransaction(tx);}},sendRaw:async raw=>{sent++;signed=QuaiTransaction.from(raw);if(ambiguous)throw Error('uncertain network');return signed.hash;},verifyNetwork:async()=>true,preflight:async(rpc,tx,row,block)=>{if(preflightFail)throw Error('native mismatch');const accessList=[{address:row.address,storageKeys:alterACL?[hash(9)]:[]}];if(aclDrift)alterACL=true;return {accessList,gasUsed:String(gas),accounts:await captureAccounts(rpc,[{address:row.address,storageKeys:[]}],block),block};}});
 const prepare=async()=>{const pricing=await executor.quote(row,operation);operation.quote={...operation.quote,relayer,networkFee:pricing.networkFee,gasPrice:pricing.gasPrice};operation.digest=feeDigest(operation);return executor.prepare(row,operation,null,pricing);};
 async function execute(prepared){await db.prepare("INSERT INTO passkey_native_operations(id,account_id,credential_id,phase,plan,assertion,created_at,expires_at) VALUES($1,$2,$3,'authorized',$4,$5,$6,$7)").run(id,accountId,credentialId,JSON.stringify(prepared),JSON.stringify(auth),now,now+120000);return executor.execute({id,accountId,row,prepared,auth});}
 return {db,row,executor,reconciler,prepare,execute,id,grantId,get sent(){return sent;},get signCalls(){return signCalls;},set:(key,value)=>{if(key==='fault')proofFault=value;if(key==='concurrent')recipientConcurrent=value;if(key==='missing')missingReceipt=value;if(key==='settlement')settlementUnavailable=value;if(key==='gas')gas=value;if(key==='price')gasPrice=value;if(key==='nonce')nonce=value;if(key==='acl')aclDrift=value;if(key==='preflight')preflightFail=value;if(key==='ambiguous')ambiguous=value;if(key==='failed')failedReceipt=value;if(key==='data')changedData=value;if(key==='reorg')reorg=value;},get signed(){return signed;}};
}
test('Executor freezes fee, checks signed bytes and commits one confirmed transfer',async t=>{const f=await fixture(t),p=await f.prepare();f.set('price',999999999999999n);await f.execute(p);assert.equal(f.sent,1);assert.equal(String(f.signed.gasPrice),p.gasPrice);assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'confirmed');await assert.rejects(f.executor.execute({}));assert.equal(f.sent,1);});
test('Fee executor rejects insufficient approved budget before signing',async t=>{const f=await fixture(t);await f.db.prepare('UPDATE passkey_relayer_grants SET budget_wei=1 WHERE id=$1').run(f.grantId);await assert.rejects(f.prepare());assert.equal(f.sent,0);});
for(const kind of ['nonce','preflight','data','acl'])test('Executor stops '+kind+' mismatch without broadcast',async t=>{const f=await fixture(t),p=await f.prepare();f.set(kind,kind==='nonce'?1n:true);await assert.rejects(f.execute(p));assert.equal(f.sent,0);});
test('Ambiguous submission leaves durable intent and never broadcasts a second time',async t=>{const f=await fixture(t),p=await f.prepare();f.set('ambiguous',true);await assert.rejects(f.execute(p));assert.equal(f.sent,1);assert.equal((await f.db.prepare('SELECT phase FROM passkey_relayer_intents WHERE operation_id=$1').get(f.id)).phase,'submitting');assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'submitting');});
test('Failed canonical receipt stays failed, charged once and not retried',async t=>{const f=await fixture(t),p=await f.prepare();f.set('failed',true);await f.execute(p);assert.equal(f.sent,1);assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'failed');});

test('Nonce consumed before broadcast releases reservation once and permits a fresh operation',async t=>{
 const f=await fixture(t),p=await f.prepare(),original=f.db.prepare;
 f.db.prepare=sql=>{const statement=original(sql);if(sql.startsWith('INSERT INTO passkey_relayer_intents')){const run=statement.run;statement.run=async(...args)=>{const result=await run(...args);f.set('nonce',1n);return result;};}return statement;};
 await assert.rejects(f.execute(p));assert.equal(f.sent,0);
 const intent=await f.db.prepare('SELECT * FROM passkey_relayer_intents WHERE operation_id=$1').get(f.id);
 assert.equal(intent.phase,'failed');assert.equal(intent.broadcast_started,false);
 const op=await f.db.prepare('SELECT * FROM passkey_native_operations WHERE id=$1').get(f.id);
 assert.equal(op.phase,'stopped');assert.equal(op.tx_hash,null);assert.equal(JSON.parse(op.receipt).broadcast,false);
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,'0');
 assert.equal((await f.db.prepare('SELECT * FROM passkey_relayer_lanes').all()).length,0);
 assert.equal(await releaseUnbroadcastSend(f.db,{id:f.id,grantId:f.grantId,relayer:intent.relayer,hash:intent.tx_hash}),false);
 assert(await f.executor.available());
 // The consumed nonce was NOT broadcast by this operation; the journal stays,
 // but must not prevent a new independently approved plan using that nonce.
 const nextId=randomUUID(),nextPlan=JSON.parse(op.plan);nextPlan.operation.digest=hash(777);
 await f.db.prepare("INSERT INTO passkey_native_operations(id,account_id,credential_id,phase,plan,created_at,expires_at) VALUES($1,$2,$3,'authorized',$4,$5,$6)").run(nextId,op.account_id,op.credential_id,JSON.stringify(nextPlan),op.created_at,op.expires_at);
 await f.db.prepare("INSERT INTO passkey_relayer_intents(operation_id,relayer,nonce,tx_hash,transaction_plan,grant_id,maximum_fee_wei,phase,broadcast_started) VALUES($1,$2,$3,$4,$5,$6,$7,'submitting',FALSE)").run(nextId,intent.relayer,intent.nonce,hash(778),intent.transaction_plan,intent.grant_id,intent.maximum_fee_wei);
});

test('Token Send verifies exact 7 tokens and charges quoted fee only in QUAI',async t=>{const f=await fixture(t,{token:true}),p=await f.prepare();assert.equal(p.operation.quote.amount,'7000000');await f.execute(p);assert.equal(f.sent,1);assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'confirmed');});

for(const token of [false,true])test('Measured fee is separate from full reserve; over-quote '+(token?'token':'QUAI')+' stops before signing',async t=>{
 const f=await fixture(t,{token}),p=await f.prepare();
 assert.equal(p.gasLimit,'600000');assert.equal(p.operation.quote.networkFee,String(450000n*BigInt(p.gasPrice)));assert.equal(p.maximumFeeWei,String(600000n*BigInt(p.gasPrice)));
 const frozen=JSON.stringify(p);f.set('gas',450001n);
 await assert.rejects(f.execute(p),{code:'FEE_REQUOTE_REQUIRED'});
 assert.equal(f.sent,0);assert.equal(f.signCalls,0);assert.equal(JSON.stringify(p),frozen);
 assert.equal(BigInt((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei),0n);
});
test('Failed token Send verifies rollback and accounts actual network loss once',async t=>{const f=await fixture(t,{token:true}),p=await f.prepare();f.set('failed',true);await f.execute(p);assert.equal(f.sent,1);assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'failed');});

test('Pinned block mismatch after reservation stops without broadcast and releases full reserve',async t=>{
 const f=await fixture(t),p=await f.prepare(),original=f.db.prepare;
 f.db.prepare=sql=>{const st=original(sql);if(sql.startsWith('INSERT INTO passkey_relayer_intents')){const run=st.run;st.run=async(...args)=>{const r=await run(...args);f.set('reorg',true);return r;};}return st;};
 await assert.rejects(f.execute(p),/noncanonical snapshot/);assert.equal(f.sent,0);
 assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'stopped');
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,'0');
});
test('Ambiguous broadcast cannot release reserve even when no receipt is available',async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('ambiguous',true);await assert.rejects(f.execute(p));
 const intent=await f.db.prepare('SELECT * FROM passkey_relayer_intents WHERE operation_id=$1').get(f.id);assert.equal(intent.broadcast_started,true);
 await assert.rejects(releaseUnbroadcastSend(f.db,{id:f.id,grantId:f.grantId,relayer:intent.relayer,hash:intent.tx_hash}),/Broadcast may have started/);
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,p.maximumFeeWei);assert.equal(f.sent,1);
});

test('Reviewed historical pre-broadcast incident releases once; unknown broadcasts stay protected',async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('ambiguous',true);await assert.rejects(f.execute(p));
 const h='0x00330077752e324f5b14f17f197d6b20915c59c099b04819c4c8a4592994b32f';
 await f.db.prepare('UPDATE passkey_relayer_intents SET tx_hash=$1 WHERE operation_id=$2').run(h,f.id);
 await f.db.prepare('UPDATE passkey_native_operations SET tx_hash=$1,created_at=$2,expires_at=$3 WHERE id=$4').run(h,Date.parse('2026-10-17T15:53:00Z'),Date.parse('2026-10-17T15:55:00Z'),f.id);
 const block={hash:hash(16),woHeader:{hash:hash(16),parentHash:hash(15),location:'0x0000',number:'0x10',timestamp:'0x1'},header:{quaiStateSize:'0x1',gasLimit:'0x989680'}};
 const rpc=async m=>{if(m==='quai_chainId')return '0x9';if(m==='quai_getBlockByNumber')return block;if(m==='quai_getTransactionCount')return '0x0';if(m==='quai_call')return walletABI.encodeFunctionResult('nonce',[0]);if(m==='quai_getTransactionReceipt'||m==='quai_getTransactionByHash')return null;throw Error('Unexpected RPC');};
 await assert.rejects(releaseReviewedSend(f.db,rpc),/Not the historical incident/);
 await f.db.prepare('UPDATE passkey_relayer_intents SET broadcast_started=NULL WHERE operation_id=$1').run(f.id);
 await assert.rejects(releaseReviewedSend(f.db,async m=>m==='quai_getTransactionReceipt'?{status:'0x1'}:rpc(m)));
 assert.deepEqual(await releaseReviewedSend(f.db,rpc),{released:true,broadcasts:0});
 assert.deepEqual(await releaseReviewedSend(f.db,rpc),{alreadyReleased:true});
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,'0');
});

for(const token of [false,true])test('Inclusion headroom policy preserves native QUAI and stops short-lived token approvals: '+token,async t=>{
 const f=await fixture(t,{token}),p=await f.prepare();p.operation.deadline=String(Math.floor(Date.now()/1000)+70);p.operation.digest=feeDigest(p.operation);
 if(token){await assert.rejects(f.execute(p),/Token approval too close/);assert.equal(f.sent,0);assert.equal(f.signCalls,0);}
 else{await f.execute(p);assert.equal(f.sent,1);}
});

for(const token of [false,true])test('Transaction-scoped settlement tolerates unrelated recipient activity: '+token,async t=>{
 const f=await fixture(t,{token}),p=await f.prepare();f.set('concurrent',true);await f.execute(p);
 assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'confirmed');
 assert.equal((await f.db.prepare('SELECT * FROM passkey_relayer_lanes').all()).length,0);
});
for(const fault of ['recipient','amount','token','replay','emitter','nonce','walletNonce'])test('Settlement rejects transaction evidence mismatch: '+fault,async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('fault',fault);await assert.rejects(f.execute(p));
 assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'submitting');
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,p.maximumFeeWei);
 assert.equal((await f.db.prepare('SELECT * FROM passkey_relayer_lanes').all()).length,1);
});
test('Post-receipt outage recovers once, including concurrent settlement and release',async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('settlement',true);await assert.rejects(f.execute(p));
 const results=await Promise.all([f.reconciler.reconcile(f.id),f.reconciler.reconcile(f.id)]);
 assert(results.every(r=>r.status==='confirmed'));assert(results.some(r=>r.alreadySettled));
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,String(400000n*BigInt(p.gasPrice)));
 assert.equal((await f.db.prepare('SELECT * FROM passkey_relayer_lanes').all()).length,0);
 assert(await f.executor.available());assert.equal(f.sent,1);assert.equal(f.signCalls,1);
 assert.equal((await f.reconciler.reconcile(f.id)).alreadySettled,true);
});
test('Ambiguous network response later reconciles without another signature or broadcast',async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('ambiguous',true);await assert.rejects(f.execute(p));
 f.set('missing',true);assert.equal((await f.reconciler.reconcile(f.id)).status,'submitting');
 f.set('missing',false);assert.equal((await f.reconciler.reconcile(f.id)).status,'confirmed');assert.equal(f.sent,1);assert.equal(f.signCalls,1);
});

test('Expired broadcast-uncertain operation retains its lane and reserve',async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('ambiguous',true);await assert.rejects(f.execute(p));
 await expireFeeSends(f.db,{now:Date.now()+600000});
 assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'submitting');
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,p.maximumFeeWei);
 assert.equal((await f.db.prepare('SELECT * FROM passkey_relayer_lanes').all()).length,1);assert.equal(f.sent,1);
});

test('Restart after durable journal but before broadcast expires and releases once',async t=>{
 const f=await fixture(t),p=await f.prepare(),original=f.db.prepare;
 // Simulate process death after intent creation: prevent the broadcast boundary.
 f.db.prepare=sql=>{if(sql.startsWith('UPDATE passkey_relayer_intents SET broadcast_started=TRUE'))throw Error('simulated process death');return original(sql);};
 await assert.rejects(f.execute(p),/simulated process death/);f.db.prepare=original;
 assert.equal(f.sent,0);assert.equal(f.signCalls,1);
 await expireFeeSends(f.db,{now:Date.now()+600000});await expireFeeSends(f.db,{now:Date.now()+600000});
 assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'stopped');
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,'0');
 assert.equal((await f.db.prepare('SELECT * FROM passkey_relayer_lanes').all()).length,0);
 assert.equal((await f.db.prepare('SELECT broadcast_started FROM passkey_relayer_intents WHERE operation_id=$1').get(f.id)).broadcast_started,false);
 assert.equal(f.sent,0);
});
test('Reorg during reconciliation retains all resources',async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('settlement',true);await assert.rejects(f.execute(p));f.set('reorg',true);
 assert.equal((await f.reconciler.reconcile(f.id)).status,'submitting');
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,p.maximumFeeWei);
});
test('Settlement cannot release a different operation lane',async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('settlement',true);await assert.rejects(f.execute(p));
 await f.db.prepare('UPDATE passkey_relayer_lanes SET reference=$1').run(randomUUID());
 await assert.rejects(f.reconciler.reconcile(f.id),/Lane ownership changed/);
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,p.maximumFeeWei);
});
test('Normal activation worker can select a queued account only after verified Send settlement',async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('settlement',true);await assert.rejects(f.execute(p));let selected=0;
 const worker=createAutoActivation(f.db,{relayer:p.relayer,makeProvisioner:async()=>{selected++;throw Error('Test ends before any provisioning');}});
 assert.equal(await worker.runNext(),null);assert.equal(selected,0);
 await f.reconciler.reconcile(f.id);await worker.runNext();assert.equal(selected,1);assert.equal(f.sent,1);
});
test('Receipt reorg at final atomic gate cannot commit a settlement',async t=>{
 const f=await fixture(t),p=await f.prepare();f.set('settlement',true);await assert.rejects(f.execute(p));
 const transaction=f.db.transaction;f.db.transaction=async fn=>{f.set('reorg',true);return transaction(fn);};
 await assert.rejects(f.reconciler.reconcile(f.id),/noncanonical snapshot/);
 assert.equal((await f.db.prepare('SELECT phase FROM passkey_native_operations WHERE id=$1').get(f.id)).phase,'submitting');
 assert.equal((await f.db.prepare('SELECT reserved_wei FROM passkey_relayer_grants WHERE id=$1').get(f.grantId)).reserved_wei,p.maximumFeeWei);
 assert.equal((await f.db.prepare('SELECT * FROM passkey_relayer_lanes').all()).length,1);
});

// All quote/exact measurements in this fixture are pinned to the same block.
// Run both asset paths, and keep the previously reserved execution cap strict.
for(const token of [false,true])test('A fresh '+(token?'token':'QUAI')+' quote is calibrated by the exact gas observed at the same block',async t=>{
 const f=await fixture(t,{token}),first=await f.prepare();f.set('gas',475000n);
 let observed;
 await assert.rejects(f.execute(first),error=>{
  assert.equal(error.code,'FEE_REQUOTE_REQUIRED');observed=BigInt(error.observedGas);return true;
 });
 assert.equal(observed,475000n);assert.equal(f.sent,0);assert.equal(f.signCalls,0);
 const revised=await f.executor.quote(f.row,first.operation,{observedGasFloor:observed});
 await assert.rejects(f.executor.quote(f.row,first.operation,{observedGasFloor:600001n}),/current safe limit/);
 assert.equal(revised.state.block.hash,hash(16));
 assert.equal(revised.estimatedGas,'475000');
 assert.equal(revised.gasLimit,first.gasLimit);
 assert.equal(revised.maximumFeeWei,first.maximumFeeWei);
 assert.equal(f.sent,0);assert.equal(f.signCalls,0);
});
