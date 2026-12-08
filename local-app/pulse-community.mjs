import {activeSeasons} from './pulse-seasons.mjs';
// Ephemeral aggregate only. No subject IDs or individual moods leave this module.
export function createCommunity(startedAt) {
 let eventKey='', delivered=0, countries=new Map();
 function season(now){return activeSeasons(now,'both')[0]||null;}
 function reset(now){const name=season(now),key=name+':'+new Date(now).getUTCFullYear();if(key!==eventKey){eventKey=key;delivered=0;countries=new Map();}return name;}
 return {
  acknowledge(from,to,now){const name=reset(now);if(!name||!from?.p.participate_event||!to?.p.participate_event)return;
   delivered++;for(const m of [from,to])if(m.p.share_presence&&m.p.country)countries.set(m.p.country,(countries.get(m.p.country)||0)+1);
  },
  snapshot(members,now){const name=reset(now),active=[...members.values()].filter(m=>now-m.seen<=45000&&m.p.mood_until>now/1000),map=new Map(),moods={great:0,good:0,normal:0,bad:0,sad:0};let participants=0;
   for(const m of active){if(m.p.share_presence&&m.p.country)map.set(m.p.country,(map.get(m.p.country)||0)+1);if(m.p.share_mood&&Object.hasOwn(moods,m.p.mood)){moods[m.p.mood]++;participants++;}}
   // Small or identifying cohorts are never exposed, even in an otherwise large group.
   const sufficient=participants>=10&&Object.values(moods).every(n=>n===0||n>=3);
   return {updatedAt:now,expiresAt:now+45000,online:active.length,countries:[...map].map(([country,count])=>({country,count})),moods:sufficient?moods:null,
    event:name?{id:eventKey,name,participants:active.filter(m=>m.p.participate_event).length,delivered,since:startedAt,countries:[...countries].map(([country,count])=>({country,count}))}:null};
  }
 };
}
