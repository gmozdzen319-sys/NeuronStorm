import {currentAccountWallet} from '../current-wallet.mjs';
import {expireFeeSends} from './send-expiry.mjs';
import {diagnoseSend,sendStage,sendStopped,sendExpired} from './send-diagnostics.mjs';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {formatUnits} from 'quais';
import {feeAddress,feeDigest,quotedFee,tokenAmount,ZERO_TOKEN} from './fee-operation.mjs';
import {verifyQuotedAssertion} from './operation.mjs';
import {FEE_SEND_INCLUSION_BUFFER_MS,assertFeeSendInclusionTime} from './fee-send-timing.mjs';

const fail=(status,message)=>Object.assign(new Error(message),{status});
const quoteHeadChanged=error=>{
 const evidence=error?.canonicalityEvidence;
 return error?.code==='ERR_ASSERTION'&&error.operator==='strictEqual'&&Boolean(evidence)&&
  typeof evidence.expected?.hash==='string'&&typeof evidence.observed?.hash==='string'&&
  evidence.expected.hash!==evidence.observed.hash&&error.expected===evidence.expected.hash&&error.actual===evidence.observed.hash;
};
const unavailable=()=>fail(423,'Sending is temporarily unavailable. Your funds remain in your wallet.');
// Deliberately not enabled by environment or HTTP parameters. A pinned v3
// assignment loader and a reviewed fee executor must be wired server-side.
// Shares the durable operation table/lane with native Send, preventing the two
// send paths from independently accepting concurrent operations for one user.
export function createFeeSend(db,{loadWallet,chain,executor=null,now=Date.now}){
 const accountRequired=a=>{if(a?.method!=='passkey')throw fail(401,'Sign in with your passkey.');};
 async function available(){return Boolean(executor&&await executor.available());}
 async function wallet(account){
  const row=await loadWallet(db,account.id);
  if(!row||row.generation!==3||row.revoked_at!==null)throw unavailable();
  assert.equal(row.account_id,account.id);
  return row;
 }
 async function prepareReview(account,input){
  accountRequired(account);if(!await available())throw unavailable();
  sendStage('prepare.wallet');
  const row=await wallet(account);let recipient,token;
  try{recipient=feeAddress(input.recipient);token=input.token===ZERO_TOKEN?ZERO_TOKEN:feeAddress(input.token);}
  catch{throw fail(400,'Enter a valid Cyprus-1 recipient and token address.');}
  if([row.plan.address,row.plan.implementation,row.plan.factory,token].some(a=>a?.toLowerCase()===recipient.toLowerCase()))throw fail(400,'This recipient is not supported.');
  // Metadata and balances are read by the server, never accepted from the UI.
  const view=await chain.snapshot(row.plan);if(!view.deployed)throw unavailable();
  await currentAccountWallet(db,account.id,{row,view});
  const asset=token===ZERO_TOKEN?{decimals:18,symbol:'QUAI',balanceWei:view.balanceWei}:await chain.token(row.plan,token,view.block);
  let amount;try{amount=tokenAmount(input.amount,asset.decimals);}catch{throw fail(400,'Enter a positive amount within the token’s decimal precision.');}
  if(BigInt(asset.balanceWei)<BigInt(amount))throw fail(409,'Insufficient token balance.');
  // Preserve the existing UI confirmation windows. Give the independently
  // signed on-chain deadline additional time for simulation and block inclusion.
  const validityMs=token===ZERO_TOKEN?120000:300000;
  const id=randomUUID();let expires=now()+validityMs;
  const op={chainId:9,action:6,wallet:row.plan.address,epoch:view.epoch,walletNonce:view.nonce,deadline:String(Math.floor((expires+FEE_SEND_INCLUSION_BUFFER_MS)/1000)),quote:{token,recipient,amount,requestId:'0x'+randomBytes(32).toString('hex')}};
  // Executor quotes without a signature. Final exact-assertion preflight is
  // mandatory after user presence; it must stop if this quote is insufficient.
  sendStage('prepare.quote');
  let observedGasFloor=0n;
  if(input.requoteFrom!==undefined){
   if(typeof input.requoteFrom!=='string'||!/^[-a-f0-9]{36}$/i.test(input.requoteFrom))throw fail(409,'The previous quote is unavailable.');
   const prior=await db.prepare("SELECT plan,receipt FROM passkey_native_operations WHERE id=$1 AND account_id=$2 AND credential_id=$3 AND phase='stopped' AND expires_at>$4").get(input.requoteFrom,account.id,row.credential_id,now()-300000);
   const receipt=prior?.receipt?JSON.parse(prior.receipt):null,old=prior?JSON.parse(prior.plan).operation:null;
   if(receipt?.broadcast!==false||receipt.code!=='FEE_REQUOTE_REQUIRED'||!/^\d{1,20}$/.test(receipt.observedGas)||old?.wallet!==op.wallet||old.epoch!==op.epoch||old.walletNonce!==op.walletNonce||old.quote.token!==token||old.quote.recipient!==recipient||old.quote.amount!==amount)throw fail(409,'The previous quote is unavailable for this transfer. Review a new quote.');
   observedGasFloor=BigInt(receipt.observedGas);
  }
  const pricing=await executor.quote(row,structuredClone(op),view,{observedGasFloor});
  // User-presence time starts after the read-only estimate, not while RPC and
  // native simulation are running. Nothing has been signed at this point.
  expires=now()+validityMs;op.deadline=String(Math.floor((expires+FEE_SEND_INCLUSION_BUFFER_MS)/1000));
  op.quote={...op.quote,relayer:feeAddress(pricing.relayer),networkFee:String(pricing.networkFee),gasPrice:String(pricing.gasPrice)};
  op.digest=feeDigest(op);
  const fee=quotedFee(1,op.quote.networkFee);
  if(BigInt(view.balanceWei)<BigInt(fee.totalFee)+(token===ZERO_TOKEN?BigInt(amount):0n))throw fail(409,'Insufficient QUAI for the amount and quoted fee.');
  sendStage('prepare.validate');
  const prepared=await executor.prepare(row,structuredClone(op),view,pricing);
  assert.deepEqual(prepared.operation,op,'Executor changed the requested operation');
  return {row,id,expires,op,fee,asset,token,recipient,amount,prepared};
 }
 async function prepare(account,input){
  let review;
  for(let attempt=0;attempt<2;attempt++){
   try{review=await prepareReview(account,input);break;}
   catch(error){
    if(!quoteHeadChanged(error))throw error;
    if(attempt===1)throw fail(503,'Quai returned inconsistent block data. No transaction was sent. Try Review transfer again in a moment.');
    // Restart the unsigned review from freshly pinned state. Never retry the
    // database write, a passkey confirmation, signing or broadcast.
    sendStage('quote.stabilization');
    await delay(350);
   }
  }
  const {row,id,expires,op,fee,asset,token,recipient,amount,prepared}=review;
  let expiredCount=0;
  await db.transaction(async()=>{
   await db.prepare('SELECT id FROM passkey_accounts WHERE id=$1 FOR UPDATE').get(account.id);
   const expired=await db.prepare("UPDATE passkey_native_operations SET phase='stopped' WHERE account_id=$1 AND phase='awaiting_confirmation' AND expires_at<=$2").run(account.id,now());
   expiredCount=expired?.changes;
   const pending=await db.prepare("SELECT id FROM passkey_native_operations WHERE account_id=$1 AND phase IN ('awaiting_confirmation','verifying','authorized','submitting')").get(account.id);
   if(pending)throw fail(409,'An earlier transfer is still being checked. Do not send it again.');
   await db.prepare('INSERT INTO passkey_native_operations(id,account_id,credential_id,phase,plan,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)').run(id,account.id,row.credential_id,'awaiting_confirmation',JSON.stringify(prepared),now(),expires);
  });
  sendExpired(expiredCount);
  return {id,review:{wallet:op.wallet,token,recipient,amount:formatUnits(amount,asset.decimals),symbol:asset.symbol,network:'Quai Mainnet · Cyprus-1',networkFee:formatUnits(fee.networkFee,18),serviceFee:formatUnits(fee.serviceFee,18),totalFee:formatUnits(fee.totalFee,18),feeCurrency:'QUAI',feePaidBy:'Your wallet',feeDescription:'Quoted network fee plus 5% service fee. The recipient receives the full amount.'},options:{challenge:Buffer.from(op.digest.slice(2),'hex').toString('base64url'),rpId:row.rp_id,userVerification:'required',timeout:120000,allowCredentials:[{type:'public-key',id:row.credential_id}]}};
 }
 async function confirm(account,input){
  accountRequired(account);if(!await available())throw unavailable();
  sendStage('confirm.consume');
  const job=await db.prepare("UPDATE passkey_native_operations SET phase='verifying' WHERE id=$1 AND account_id=$2 AND phase='awaiting_confirmation' AND expires_at>$3 RETURNING *").get(input.id,account.id,now());
  if(!job)throw fail(409,'This confirmation expired or was already used. No retry was sent.');
  try{
   sendStage('confirm.wallet_and_deadline');
   const row=await wallet(account),prepared=JSON.parse(job.plan),op=prepared.operation;
   assert.equal(row.credential_id,job.credential_id);assert.equal(op.wallet,row.plan.address);assertFeeSendInclusionTime(op.deadline,now());
   sendStage('confirm.passkey');
   const verified=await verifyQuotedAssertion(op,input.response,row);
   sendStage('confirm.credential_and_authorization');
   await db.transaction(async()=>{
    const c=await db.prepare('SELECT counter,revoked_at FROM passkey_credentials WHERE id=$1 AND account_id=$2 FOR UPDATE').get(row.credential_id,account.id);
    assert(c&&c.revoked_at===null);assert.equal(c.counter,row.counter);
    await db.prepare('UPDATE passkey_credentials SET counter=$1,last_used=$2 WHERE id=$3').run(verified.counter,now(),row.credential_id);
    const at=now();assertFeeSendInclusionTime(op.deadline,at);
    const authorized=await db.prepare("UPDATE passkey_native_operations SET phase='authorized',assertion=$1,expires_at=$3 WHERE id=$2 AND phase='verifying' AND expires_at>$4").run(JSON.stringify(verified.auth),job.id,Number(op.deadline)*1000,at);
    if(authorized.changes!==1)throw fail(409,'This confirmation expired or was already used. No retry was sent.');
   });
   // Executor retains submitting on an ambiguous result. Neither status reads,
   // login nor a second confirmation can send the same operation again.
   sendStage('confirm.execute');
   await executor.execute({id:job.id,accountId:account.id,row,prepared,auth:verified.auth});
   return status(account,job.id);
  }catch(error){
   sendStopped(error);
   if(error.code==='FEE_REQUOTE_REQUIRED'&&typeof error.observedGas==='string'&&/^\d{1,20}$/.test(error.observedGas)){
    const result=await db.prepare("UPDATE passkey_native_operations SET phase='stopped',receipt=$2 WHERE id=$1 AND phase='authorized' AND tx_hash IS NULL AND receipt IS NULL AND NOT EXISTS (SELECT 1 FROM passkey_relayer_intents WHERE operation_id=$1)").run(job.id,JSON.stringify({broadcast:false,code:'FEE_REQUOTE_REQUIRED',observedGas:error.observedGas}));
    if(result.changes)throw fail(409,'The required network fee exceeds your approved quote. No transaction was sent. Review a new quote and approve it again with your passkey.');
   }
   await db.prepare("UPDATE passkey_native_operations SET phase='stopped' WHERE id=$1 AND phase IN ('verifying','authorized')").run(job.id);
   const current=await status(account,job.id);
   if(current.status==='submitting')return current;
   if(current.status==='stopped'&&current.receipt?.broadcast===false)throw fail(409,'Transfer stopped before submission. No transaction was sent. Prepare a new transfer and confirm it with your passkey.');
   if(error.code==='FEE_REQUOTE_REQUIRED'&&(await status(account,job.id)).status==='stopped')throw fail(409,'The required network fee exceeds your approved quote. No transaction was sent. Review a new quote and approve it again with your passkey.');
   throw fail(409,'Transfer stopped. Check its status before creating another transfer. Nothing will be retried automatically.');
  }
 }
 async function status(account,id){
  accountRequired(account);await expireFeeSends(db,{now:now(),accountId:account.id});const row=await db.prepare('SELECT id,phase,tx_hash,receipt FROM passkey_native_operations WHERE id=$1 AND account_id=$2').get(id,account.id);
  if(!row)throw fail(404,'Transfer not found.');
  return {id:row.id,status:row.phase,transactionHash:row.tx_hash,receipt:row.receipt?JSON.parse(row.receipt):null};
 }
 return {available,prepare:diagnoseSend('prepare.availability',prepare),confirm:diagnoseSend('confirm.availability',confirm),status,unavailableReason:async()=>executor?.unavailableReason?executor.unavailableReason():'Sending is temporarily unavailable. Your funds remain in your wallet.'};
}
