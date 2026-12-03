import test from 'node:test';
import assert from 'node:assert/strict';
import {FEE_SEND_INCLUSION_BUFFER_MS,assertFeeSendInclusionTime} from '../wallet/fee-send-timing.mjs';
test('Signed inclusion buffer is finite and tolerates the observed 61-second overshoot',()=>{
 assert.equal(FEE_SEND_INCLUSION_BUFFER_MS,240000);
 const previousDeadline=1000,newDeadline=previousDeadline+FEE_SEND_INCLUSION_BUFFER_MS/1000;
 assert.doesNotThrow(()=>assertFeeSendInclusionTime(newDeadline,900000,1061n));
 assert.throws(()=>assertFeeSendInclusionTime(previousDeadline,900000,1061n),/Not enough time/);
});
test('Minimum block inclusion margin uses the later of local time and block time',()=>{
 assert.doesNotThrow(()=>assertFeeSendInclusionTime('1121',1000000,'0x3e8'));
 assert.throws(()=>assertFeeSendInclusionTime('1120',1000000,'0x3e7'),/Not enough time/);
 assert.throws(()=>assertFeeSendInclusionTime('1120',999000,'0x3e8'),/Not enough time/);
});