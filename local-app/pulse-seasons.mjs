// UTC seasonal windows; no location or religion inference.
export function easter(year,orthodox=false){
 if(orthodox){const a=year%4,b=year%7,c=year%19,d=(19*c+15)%30,e=(2*a+4*b-d+34)%7;return Date.UTC(year,Math.floor((d+e+114)/31)-1,(d+e+114)%31+1+Math.floor(year/100)-Math.floor(year/400)-2);}
 const a=year%19,b=Math.floor(year/100),c=year%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),n=h+l-7*m+114;
 return Date.UTC(year,Math.floor(n/31)-1,n%31+1);
}
export const SEASONS={christmas:{name:'Christmas warmth',icon:'✧',color:'#ffc76a',accent:'#ff526d',message:'Someone sent you a little Christmas warmth.'},new_year:{name:'New Year wishes',icon:'✺',color:'#ffe7a3',accent:'#9f85ff',message:'Someone sent you a bright beginning.'},easter:{name:'Easter joy',icon:'❀',color:'#b9ffd4',accent:'#ffb8e8',message:'Someone sent you a little Easter joy.'},valentine:{name:'A little love',icon:'♡',color:'#ff739b',accent:'#ffccde',message:'Someone sent a little love your way.'},halloween:{name:'Halloween magic',icon:'☾',color:'#ffad50',accent:'#b58aff',message:'A little Halloween magic found you.'},peace:{name:'A wish for peace',icon:'✦',color:'#b8f9ff',accent:'#ffffff',message:'Someone sent you a wish for peace.'}};
export function activeSeasons(now=Date.now(),tradition='western'){
 const d=new Date(now),y=d.getUTCFullYear(),day=Date.UTC(y,d.getUTCMonth(),d.getUTCDate()),md=(d.getUTCMonth()+1)*100+d.getUTCDate(),ids=[];
 if(md>=1201&&md<=1226)ids.push('christmas');
 if(md>=1227||md<=105)ids.push('new_year');
 if(md>=207&&md<=215)ids.push('valentine');
 if(md>=1024&&md<=1101)ids.push('halloween');
 if(md>=918&&md<=924)ids.push('peace');
 const dates=tradition==='both'?[easter(y),easter(y,true)]:[easter(y,tradition==='orthodox')];
 if(dates.some(t=>day>=t-7*86400000&&day<=t+86400000))ids.push('easter');
 return ids;
}
export const seasonalMood=m=>Object.hasOwn(SEASONS,m);
