import assert from 'node:assert/strict';

// Passkey review TTL remains separate. No signed deadline is ever renewed.
export const FEE_SEND_INCLUSION_BUFFER_MS=240000;
const MIN_INCLUSION_SECONDS=120n;
export function assertFeeSendInclusionTime(deadline,now,blockTime=0n){
 const wall=BigInt(Math.floor(now/1000)),head=BigInt(blockTime);
 assert(BigInt(deadline)>(wall>head?wall:head)+MIN_INCLUSION_SECONDS,'Not enough time for network inclusion; prepare a new quote');
}
