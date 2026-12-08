import test from 'node:test';import assert from 'node:assert/strict';import {createServer} from 'node:http';import {createPulseAccess} from '../pulse-access.mjs';
test('IP country is server resolved, optional, fail-closed and never exposes IP',async()=>{
 let country='GB',lookups=0;const route=createPulseAccess({account:async r=>r.headers.cookie==='signed-in'?{id:'account'}:null,resolveCountry:()=>{lookups++;return country;}});
 const server=createServer((req,res)=>route(req,res,'/api/pulse/live'));await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const body={action:'poll',node:'a'.repeat(32),countryMode:'ip',communityVersion:1,preferences:{enabled:true,receive:true,mood:'good',mood_until:Date.now()/1000+3600,country:'US',auto_country:true},blocked:[],acks:[]};
 const request=async(cookie='signed-in')=>fetch(`http://127.0.0.1:${server.address().port}/api/pulse/live`,{method:'POST',headers:{cookie,'X-NS-Desktop':'1'},body:JSON.stringify(body)});
 try{assert.equal((await request('anonymous')).status,401);assert.equal(lookups,0);
 let data=await(await request()).json();assert.equal(data.country,'GB');assert.deepEqual(data.community.countries,[{country:'GB',count:1}]);assert.doesNotMatch(JSON.stringify(data),/127\.0\.0\.1|signed-in/);
 body.preferences.auto_country=false;data=await(await request()).json();assert.equal(data.country,null);assert.deepEqual(data.community.countries,[]);assert.equal(lookups,1);
 body.preferences.auto_country=true;country=null;data=await(await request()).json();assert.equal(data.country,null);assert.deepEqual(data.community.countries,[]);
 country='PL';data=await(await request()).json();assert.equal(data.country,'PL');assert.deepEqual(data.community.countries,[{country:'PL',count:1}]);
 country='<script>';assert.equal((await(await request()).json()).country,null);
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});
