export const dayMS=86400000;
export const iso=d=>d.slice(0,4)+'-'+d.slice(4,6)+'-'+d.slice(6);
export const beijing=(ms=Date.now())=>new Date(ms+8*3600000).toISOString();
export const today=()=>beijing().slice(0,10).replaceAll('-','');
export const shift=(d,n)=>new Date(Date.parse(iso(d)+'T12:00:00Z')+n*dayMS).toISOString().slice(0,10).replaceAll('-','');
export const hm=(i)=>{if(i===241)return '15:30';const n=i+(i<=120?570:660);return String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0')};
export const stamp=(d,h)=>Date.parse(iso(d)+'T'+h+':00+08:00');
export function indexAt(ms,d){
 if(!ms)return null;
 const local=beijing(Number(ms));if(local.slice(0,10).replaceAll('-','')!==d)return null;
 const n=+local.slice(11,13)*60 + +local.slice(14,16);
 if(n>=570&&n<=690)return n-570;
 if(n>780&&n<=900)return n-660;
 return n===930?241:null;
}
export const getMeta=(trading,d=today())=>({today:d,start:shift(d,-6),dates:trading.filter(t=>t>=shift(d,-6)&&t<=d)});
export function choose(pool,values,bags){
 const picked=[],sets=new Set();
 for(const [sign,limit] of [[1,26],[-1,6]]){
  const ordered=pool.filter(b=>sign*values[b[0]]>0).sort((a,b)=>sign*(values[b[0]]-values[a[0]])||a[3]-b[3]||a[0].localeCompare(b[0]));
  let count=0;
  for(const b of ordered){
   const bag=bags[b[0]];if(!bag?.length)continue;const signature=bag.join(',');
   if(sets.has(signature))continue;sets.add(signature);picked.push(b);
   if(++count===limit)break;
  }
 }
 return picked;
}
export function matchedTotals(pool,bags,values){
 const result={};
 for(const [code] of pool){let sum=0;for(const stock of bags[code]||[])sum+=values[stock]??0;result[code]=sum}
 return result;
}
export function leaders(bag,prices){
 const sorted=bag.filter(s=>prices[s]).map(s=>[s,prices[s][0],prices[s][1]]).sort((a,b)=>b[2]-a[2]||a[0].localeCompare(b[0]));
 return {n:sorted.length,up:sorted.slice(0,3),down:sorted.slice(-3).reverse()};
}
export function align(raw,sums,boards,d,duplicate=false){
 const base=raw==='13:00'?120:indexAt(stamp(d,raw),d);
 const hits=t=>boards.reduce((n,b,j)=>n+(b.v[t]===sums[j]||(t===241&&b.settled===sums[j])?1:0),0);
 if(raw==='09:30'||raw==='15:30')return [base,hits(base)];
 const needed=Math.max(2,Math.ceil(boards.length/2));
 if(raw==='14:45'&&duplicate&&hits(240)>=needed)return [240,hits(240)];
 let best=null,max=0;
 for(let t=Math.max(0,base-1);t<=Math.min(240,base+16);t++){
  if(raw<'13:00'&&t>120||raw>='13:00'&&t<=120)continue;
  const n=hits(t);
  if(n>max||n===max&&Math.abs(t-base)<Math.abs((best??999)-base)){best=t;max=n}
 }
 return [max>=needed?best:null,max];
}
export const rawTimes=[...new Set([...Array.from({length:17},(_,i)=>hm(i*15)),'13:00','15:30'])].sort();
export const V1='/api/v1/market/data/',V2='/api/v2/market/data/',V4='/api/v4/market/data/';
export const sector=V1+'eastmoney-sector-flow',member=V1+'eastmoney-board-constituents',funds=V1+'stock-capital-flows';
export const minuteLive=V4+'board-realtime-minute-capital-flow',minuteHistory=V2+'board-capital-flow-minute';
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export async function mapLimit(items,fn,limit=3){
 const values=new Array(items.length);let next=0;
 async function run(){for(;;){const n=next++;if(n>=items.length)return;values[n]=await fn(items[n],n)}}
 await Promise.all(Array.from({length:Math.min(limit,items.length)},run));return values;
}

const nonTheme = new RegExp("股通|融资融券|MSCI|富时|基金|重仓|新进|证金|HS300|创业板综|创业成份|深成\\d|深证\\d|中证\\d|上证\\d|央视\\d|标准普尔|指数|风格|[大中小微]盘[股成长价值精选]|权重股|百元股|低价股|破净|红利|趋势股|行业龙头|热股|周期股|价值股|题材股|反转股|微利股|高成长股|市净率|市盈率|预增|预减|首亏|扭亏|亏损|昨日|近期新高|历史新高|百日新高|最近多板|破增发价|破发股|超跌股|^ST股$|^A[HB]股$|^B股$|次新股|中字头|GDR|转债标的|科创板做市|举牌|摘帽|专精特新|回购计划|[增减]持计划|定增|增发预案|风险提示|海外业务|独角兽|央国企改革|沪企改革|外资背景|增持计划|密集调研|券商金股|股权[激励转让集中分散]|参股|养老金$|超级品牌|贬值受益|IPO受益|宁组合|中特估|长江三角|自贸|特区|京津冀|滨海新区|雄安新区|东北振兴|西部大开发|北交所概念|^REITs概念$");
export const eligible=b=>b[2]==='行业'||!nonTheme.test(b[1]);
