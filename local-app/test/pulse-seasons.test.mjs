import test from 'node:test';import assert from 'node:assert/strict';
import {activeSeasons,easter,SEASONS} from '../pulse-seasons.mjs';
import {createPulseLive} from '../pulse-live.mjs';
test('Season boundaries, year rollover and both Easter calendars',()=>{
 const active=(d,c)=>activeSeasons(Date.parse(d+'T12:00:00Z'),c);
 assert.deepEqual(active('2026-12-07'),['christmas']);assert.deepEqual(active('2026-12-26'),['christmas']);assert.deepEqual(active('2026-12-27'),['new_year']);assert.deepEqual(active('2027-01-05'),['new_year']);assert.deepEqual(active('2027-01-06'),[]);
 assert.equal(new Date(easter(2027)).toISOString().slice(0,10),'2027-03-28');assert.equal(new Date(easter(2027,true)).toISOString().slice(0,10),'2027-05-02');
 assert(active('2027-03-28','western').includes('easter'));assert(!active('2027-03-28','orthodox').includes('easter'));assert(active('2027-05-02','both').includes('easter'));
 for(const [date,id]of [['2027-02-14','valentine'],['2027-10-31','halloween'],['2027-09-21','peace']])assert(active(date).includes(id));
 assert.equal(Object.keys(SEASONS).length,6);
});
test('Seasonal delivery is acknowledged, keeps sender theme and excludes older clients',()=>{
 let now=Date.parse('2026-12-07T12:00:00Z');const relay=createPulseLive({clock:()=>now,random:()=>0}),node='a'.repeat(32);
 const poll=(account,mood,seasonal,acks=[])=>relay.act(account,{action:'poll',node,seasonal,preferences:{enabled:true,receive:true,mood,mood_until:now/1000+3600,country:null},blocked:[],acks});
 poll('sender','christmas',true);poll('old','great',false);
 assert.equal(relay.act('sender',{action:'send',node}).events.at(-1).code,'NO_ELIGIBLE_PEER_FOUND');
 now+=16000;poll('recipient','good',true);const sent=relay.act('sender',{action:'send',node});assert(!sent.events.some(e=>e.type==='delivered'));
 const received=poll('recipient','good',true).events[0];assert.equal(received.mood,'christmas');poll('recipient','good',true,[received.id]);
 const delivered=poll('sender','christmas',true).events[0];assert.equal(delivered.type,'delivered');assert.equal(delivered.mood,'christmas');
 relay.act('recipient',{action:'react',node,pulse:received.id,reaction:'heart'});assert.equal(poll('sender','christmas',true).events[0].type,'reaction');
 assert.throws(()=>poll('invalid','halloween',true));assert.throws(()=>poll('legacy','christmas',false));
});
