import {createHash,randomBytes,randomInt} from 'node:crypto';
import {activeSeasons,seasonalMood} from './pulse-seasons.mjs';
import {createCommunity} from './pulse-community.mjs';
// Ephemeral HTTPS relay. No IP storage, free text or offline queue. Country-only lookup is provided by the server.
export function createPulseLive({clock=()=>Date.now(),random=randomInt,resolveCountry=()=>null}={}) {
 const members=new Map(),deliveries=new Map(),community=createCommunity(clock());
 const subject=id=>createHash('sha256').update('ns-pulse-v1:'+id).digest('hex');
 const push=(m,event)=>{if(m&&m.events.length<64)m.events.push(event);};
 const fail=message=>{throw Object.assign(new Error(message),{status:400});};
 function prune(now){
  for(const [id,m] of members)if(now-m.seen>45000)members.delete(id);
  for(const [id,d] of deliveries)if(now-d.at>120000){if(!d.acked)push(members.get(d.from),{type:'error',code:'DELIVERY_UNCONFIRMED_NO_REROUTE'});deliveries.delete(id);}
 }
 function act(account,b){
  const now=clock();prune(now);const key=subject(account);
  if(!b||!['poll','send','react','block','leave'].includes(b.action)||!/^[a-f0-9]{32}$/.test(b.node||''))fail('Invalid request');
  let m=members.get(key);
  if(b.action==='leave'){if(m?.node===b.node)members.delete(key);return {events:[]};}
  if(b.action==='poll'){
   const p=b.preferences;
   const awaitingMood=p?.mood==null&&p?.mood_until===0;
   if(!p||p.enabled!==true||typeof p.receive!=='boolean'||(!awaitingMood&&(!(['great','good','normal','bad','sad'].includes(p.mood)||(b.seasonal===true&&activeSeasons(now,'both').includes(p.mood)))||!Number.isFinite(p.mood_until)||p.mood_until<=now/1000||p.mood_until>now/1000+86402))||p.country!=null&&!/^[A-Z]{2}$/.test(p.country))fail('Choose a current mood');
   if(!Array.isArray(b.blocked)||b.blocked.length>1000||b.blocked.some(x=>!/^[a-f0-9]{64}$/.test(x)))fail('Invalid block list');
   if(!m){if(members.size>=10000)fail('Pulse is busy');m={node:b.node,events:[],sent:0,blocked:new Set()};members.set(key,m);}
   if(m.node!==b.node)fail('Pulse is already enabled on another device');
   m.p={enabled:true,receive:p.receive,mood:p.mood,mood_until:p.mood_until,country:p.country||null,share_presence:p.share_presence===true,share_mood:p.share_mood===true,participate_event:p.participate_event===true};m.communityVersion=b.communityVersion===1;m.seasonal=b.seasonal===true;m.seen=now;m.blocked=new Set(b.blocked);
   for(const id of Array.isArray(b.acks)?b.acks.slice(0,64):[]){const d=deliveries.get(id);if(d?.to===key&&!d.acked&&!m.blocked.has(d.from)){d.acked=true;community.acknowledge(members.get(d.from),m,now);push(members.get(d.from),{type:'delivered',id,country:d.country,mood:d.mood});}}
  }else{
   if(!m||m.node!==b.node)fail('Enable Pulse again');
   m.seen=now;
   if(b.action==='send'){
    if(m.p.mood_until<=now/1000)fail('Choose your mood again');
    if(seasonalMood(m.p.mood)&&!activeSeasons(now,'both').includes(m.p.mood))fail('This seasonal Pulse has ended. Choose another mood.');
    if(now-m.sent<15000)fail('Wait a few seconds before sending another Pulse');
    if(deliveries.size>=10000)fail('Pulse is busy; try again shortly');
    m.sent=now;push(m,{type:'searching'});
    const available=[...members].filter(([id,r])=>id!==key&&r.p.receive&&(['good','great'].includes(r.p.mood)||activeSeasons(now,'both').includes(r.p.mood))&&(!seasonalMood(m.p.mood)||r.seasonal)&&r.p.mood_until>now/1000&&!r.blocked.has(key)&&!m.blocked.has(id)&&r.events.length<60);
    if(!available.length)push(m,{type:'error',code:'NO_ELIGIBLE_PEER_FOUND'});
    else{const [to,r]=available[random(available.length)],id=randomBytes(16).toString('hex');deliveries.set(id,{from:key,to,at:now,mood:m.p.mood,country:r.p.country||null,acked:false});push(m,{type:'selected',origin:m.p.country||null,country:r.p.country||null});push(r,{type:'received',id,subject:key,mood:m.p.mood,country:m.p.country||null});}
   }else if(b.action==='react'){
    const d=deliveries.get(b.pulse);
    if(!d||d.to!==key||!d.acked||d.reacted||!['heart','hug','smile','thank_you','not_alone','beautiful_day'].includes(b.reaction)||m.blocked.has(d.from)||members.get(d.from)?.blocked.has(key))fail('Reaction unavailable');
    d.reacted=true;push(members.get(d.from),{type:'reaction',id:b.pulse,reaction:members.get(d.from)?.communityVersion?b.reaction:({thank_you:'heart',not_alone:'hug',beautiful_day:'smile'}[b.reaction]||b.reaction)});
   }else if(b.action==='block'){
    if(!/^[a-f0-9]{64}$/.test(b.subject||'')||m.blocked.size>=1000)fail('Invalid member');m.blocked.add(b.subject);
    m.events=m.events.filter(e=>e.subject!==b.subject);
   }
  }
  return {subject:key,events:m.events.splice(0,64),status:'Online · HTTPS relay',country:m.p.country,availableRecipients:[...members].filter(([id,r])=>id!==key&&r.p.receive&&(['good','great'].includes(r.p.mood)||activeSeasons(now,'both').includes(r.p.mood))&&(!seasonalMood(m.p.mood)||r.seasonal)&&r.p.mood_until>now/1000&&!r.blocked.has(key)&&!m.blocked.has(id)&&r.events.length<60).length,...(m.communityVersion?{community:community.snapshot(members,now)}:{})};
 }
 async function handle(req,res,account,reauth){
  const send=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
  if(req.method!=='POST'){send(405,{error:'POST required'});return;}
  if(req.headers['x-ns-desktop']!=='1'||req.headers.origin&&req.headers.origin!=='https://neuronstorm.onrender.com'){send(403,{error:'Origin rejected'});return;}
  let size=0,chunks=[];
  try{for await(const chunk of req){size+=chunk.length;if(size>70000){send(413,{error:'Request too large'});return;}chunks.push(chunk);}
   if(await reauth()!==account){send(401,{error:'Session changed'});return;}
   const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
   if(body?.action==='poll'&&body.countryMode==='ip'&&body.preferences){
    let country=null;if(body.preferences.auto_country===true){try{country=resolveCountry(req);}catch{}}
    body.preferences.country=/^[A-Z]{2}$/.test(country||'')?country:null;
    body.preferences.share_presence=body.preferences.auto_country===true;
   }
   send(200,act(account,body));
  }catch(e){send(e.status||400,{error:e.status?e.message:'Invalid Pulse request'});}
 }
 return {act,handle};
}
