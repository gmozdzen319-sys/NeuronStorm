import assert from 'node:assert/strict';
import {NS_TOKEN} from '../neuron-token.mjs';
import {ZERO_TOKEN} from './fee-operation.mjs';

// Measured fee allowance, NOT execution gas or a guarantee for every authenticator.
// Offline native tests: legal extra clientDataJSON fields reached +11.90%;
// explicitly approved 15% covers the tested variability. Oversized exact
// assertions still STOP. Do not silently increase a signed quote.
export const FEE_BUFFER_BPS=1500n;
export function feeGasEstimate(measuredGas){
 const gas=BigInt(measuredGas);assert(gas>0n);
 return gas+(gas*FEE_BUFFER_BPS+9999n)/10000n;
}

// Log only gas units and two classifications; never identifiers, amount, or signature.
export function feeQuoteSample({quoteSample,token,networkFee,gasPrice,exactGas,block}){
 if(!quoteSample||quoteSample.isRequote)return null;
 const synthetic=BigInt(quoteSample.syntheticGas),exact=BigInt(exactGas),price=BigInt(gasPrice),fee=BigInt(networkFee);
 if(synthetic<=0n||exact<=0n||price<=0n||fee<=0n||fee%price!==0n)return null;
 const quoted=fee/price;
 return {asset:token===ZERO_TOKEN?'QUAI':token.toLowerCase()===NS_TOKEN.address.toLowerCase()?'NS':'OTHER',sameBlock:quoteSample.block===block,syntheticGas:String(synthetic),quotedGas:String(quoted),exactGas:String(exact),covered:exact<=quoted};
}
