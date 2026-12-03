import test from 'node:test';
import assert from 'node:assert/strict';
import {feeGasEstimate,FEE_BUFFER_BPS,feeQuoteSample} from '../wallet/fee-estimate-policy.mjs';
import {feeDigest,validateFeeExecution,ZERO_TOKEN} from '../wallet/fee-operation.mjs';
test('Fee allowance uses measured gas, rounds upward, and does not bill execution headroom',()=>{
 assert.equal(FEE_BUFFER_BPS,1500n);assert.equal(feeGasEstimate(429892),494376n);
 assert.equal(feeGasEstimate(1),2n);assert.throws(()=>feeGasEstimate(0));assert.throws(()=>feeGasEstimate(-1));
 assert(feeGasEstimate(429892)<587556n);
});
test('First-quote samples distinguish QUAI/NS and same-block variation without identifiers',()=>{
 const params={quoteSample:{block:'quote-block',syntheticGas:'90'},token:ZERO_TOKEN,networkFee:'1000',gasPrice:'10',exactGas:'101',block:'quote-block'};
 assert.deepEqual(feeQuoteSample(params),{asset:'QUAI',sameBlock:true,syntheticGas:'90',quotedGas:'100',exactGas:'101',covered:false});
 assert.deepEqual(feeQuoteSample({...params,block:'later-block',token:'0x003bc332Ef45fdd554F9e81786be6312A72540E6',exactGas:'99'}),{asset:'NS',sameBlock:false,syntheticGas:'90',quotedGas:'100',exactGas:'99',covered:true});
 assert.equal(feeQuoteSample({...params,quoteSample:{...params.quoteSample,isRequote:true}}),null);
 assert.equal(feeQuoteSample({...params,quoteSample:undefined}),null);
});
test('Exact preflight accepts the signed fee boundary and rejects one gas above without mutation',()=>{
 const address=n=>'0x00'+String(n).repeat(38),op={chainId:9,action:6,wallet:address(1),epoch:'0',walletNonce:'0',deadline:'1800000000',quote:{token:ZERO_TOKEN,recipient:address(2),amount:'7',relayer:address(3),networkFee:'1000',gasPrice:'10',requestId:'0x'+'a'.repeat(64)}};op.digest=feeDigest(op);
 const before=JSON.stringify(op),args={estimatedGas:100,gasLimit:134,gasPrice:10,walletQuai:2000};
 assert.equal(validateFeeExecution(op,args).totalFee,'1050');
 assert.throws(()=>validateFeeExecution(op,{...args,estimatedGas:101}),{code:'FEE_REQUOTE_REQUIRED'});
 assert.throws(()=>validateFeeExecution(op,{...args,gasPrice:11}),/Frozen price changed/);
 assert.equal(JSON.stringify(op),before);
});
