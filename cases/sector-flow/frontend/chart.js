'use strict';
let DATA=null, BOARDS=[], N=0, endMinute=0, ranks=[], splines=[], extent=[];
const $ = id => document.getElementById(id);
const RED='#C93B31', BLUE='#2F7BB8', INK='#202323', MUTED='#626967', RULE='#dfe3dc';
const SANS='Inter, -apple-system, BlinkMacSystemFont, PingFang SC, Microsoft YaHei, sans-serif';
const MONO='Menlo, Consolas, Liberation Mono, PingFang SC, Microsoft YaHei, monospace';
const svg=$('poster'), NS='http://www.w3.org/2000/svg', CENTS_PER_100M_YUAN=1e10;

const state={time:0,follow:true,playing:false,speed:1,adaptive:false,portrait:false,clean:false,selected:0,hover:null,ascending:false,lagging:false};
const fmt=(value,digits=2)=>Math.abs(value).toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits});
function signed(value,digits=2){if(!Number.isFinite(value))return '—';const limit=.5/10**digits;return (value>=limit?'+':value<=-limit?'−':'')+fmt(value,digits)}
function clock(minute){
 const i=Math.max(0,Math.min(240,Math.floor(minute)));
 const wall=i+(i<=120?570:660);
 return String(Math.floor(wall/60)).padStart(2,'0')+':'+String(wall%60).padStart(2,'0');
}
const phaseName=i=>i===241?'15:30 核定':clock(i);
const tone=v=>v>0?RED:v<0?BLUE:'#787e78';
const colorClass=v=>v>0?'pos':v<0?'neg':'neutral';
function sample(id,i){const b=BOARDS[id];const v=i===241?b.settled:b.v[i];return v==null?NaN:v/CENTS_PER_100M_YUAN}
function svgEl(parent,name,attrs={},value){
 const node=document.createElementNS(NS,name);
 for(const [key,val] of Object.entries(attrs))node.setAttribute(key,val);
 if(value!==undefined)node.textContent=value;
 if(parent)parent.append(node);
 return node;
}
const txt=(parent,x,y,content,extra={})=>svgEl(parent,'text',{x,y,fill:INK,'font-size':12,...extra},content);
const line=(parent,x1,y1,x2,y2,attrs={})=>svgEl(parent,'line',{x1,y1,x2,y2,stroke:RULE,...attrs});
function attr(el,props){for(const [key,v] of Object.entries(props))el.setAttribute(key,v)}
function icon(name){return '<svg aria-hidden="true" class="icon"><use href="#i-'+name+'"/></svg>'}
function dateText(i){return i===241?'15:30 盘后核定':i===240?'15:00 交易快照':(state.follow&&DATA.live&&online?'实时接口 · 分钟实测':'逐分钟实测')}
function rankAt(i){const score=id=>{const v=sample(id,i);return Number.isFinite(v)?v:-Infinity};return BOARDS.map((_,id)=>id).sort((a,b)=>score(b)-score(a)||BOARDS[a].code.localeCompare(BOARDS[b].code))}


// Fritsch–Carlson tangents on the one-minute grid. A flat interval has zero endpoint slopes.
function monotone(values,origin=0){
 if(values.length===1)return {path:"M"+origin+" "+values[0],at:()=>values[0]};
 const last=values.length-1, slope=values.slice(1).map((v,i)=>v-values[i]), m=Array(values.length);
 m[0]=slope[0];m[last]=slope[last-1];
 for(let i=1;i<last;i++)m[i]=slope[i-1]*slope[i]<=0?0:(slope[i-1]+slope[i])/2;
 for(let i=0;i<last;i++){
  if(slope[i]===0){m[i]=m[i+1]=0;continue}
  const length=Math.hypot(m[i]/slope[i],m[i+1]/slope[i]);
  if(length>3){m[i]*=3/length;m[i+1]*=3/length}
 }
 let path='M'+origin+' '+values[0];
 const rnd=n=>Number(n.toFixed(7));
 for(let i=0;i<last;i++){
  path+=' C'+rnd(origin+i+1/3)+' '+rnd(values[i]+m[i]/3)+' '+rnd(origin+i+2/3)+' '+rnd(values[i+1]-m[i+1]/3)+' '+(origin+i+1)+' '+rnd(values[i+1]);
 }
 function at(t){
  if(t>=last)return values[last];
  const i=Math.max(0,Math.floor(t)),s=t-i,u=1-s;
  return u*u*(1+2*s)*values[i]+s*u*u*m[i]+s*s*(3-2*s)*values[i+1]-s*s*u*m[i+1];
 }
 return {path,at};
}
function supportedSpline(values){
 const segments=[];
 for(let i=0;i<values.length;){
  if(values[i]==null){i++;continue}
  const start=i;while(i<values.length&&values[i]!=null)i++;
  const line=monotone(values.slice(start,i).map(v=>v/CENTS_PER_100M_YUAN),start);
  segments.push({start,end:i-1,line});
 }
 return {path:segments.map(s=>s.line.path).join(' '),at(t){const seg=segments.find(s=>s.start<=t&&t<=s.end);return seg?seg.line.at(t-seg.start):NaN}};
}
function prepareDay(data){
 DATA=data; BOARDS=data.boards; N=BOARDS.length; endMinute=data.last;
 ranks=Array.from({length:endMinute+1},(_,i)=>rankAt(i));
 splines=BOARDS.map(b=>supportedSpline(b.v));extent=[];
 let lo=0,hi=0;
 for(let i=0;i<=endMinute;i++){
  for(let id=0;id<N;id++){const v=sample(id,i);if(Number.isFinite(v)){lo=Math.min(lo,v);hi=Math.max(hi,v)}}
  extent.push([lo,hi]);
 }
}
function domain(i){
 const [lo,hi]=extent[state.adaptive&&state.hover==null?i:endMinute],rough=Math.max(.001,(hi-lo)/6),magnitude=10**Math.floor(Math.log10(rough));
 const step=([1,2,2.5,5,10].find(x=>x*magnitude>=rough)||10)*magnitude;
 return {lo:Math.min(-step,Math.floor(lo/step)*step),hi:Math.max(step,Math.ceil(hi/step)*step),step};
}
// Project desired centres onto ordered positions with a minimum gap (pooled adjacent violators).
function placeRanks(wanted,top,bottom,gap){
 const blocks=[];
 wanted.forEach((y,i)=>{
  blocks.push({begin:i,end:i,sum:y-i*gap,count:1});
  while(blocks.length>1){
   const right=blocks[blocks.length-1],left=blocks[blocks.length-2];
   if(left.sum/left.count<=right.sum/right.count)break;
   left.end=right.end;left.sum+=right.sum;left.count+=right.count;blocks.pop();
  }
 });
 const result=Array(wanted.length),ceiling=bottom-(wanted.length-1)*gap;
 for(const b of blocks){
  const base=Math.max(top,Math.min(ceiling,b.sum/b.count));
  for(let j=b.begin;j<=b.end;j++)result[j]=base+j*gap;
 }
 return result;
}
let geom,scene,scaleKey='',lastMinute=-1,lastHover=undefined,slotPositions=null,slotTargets=null;
let layoutVersion=0,drawnVersion=-1,lastFrame=0;
function dimensions(){
 const physical=svg.parentElement.getBoundingClientRect().width;
 const compact=state.portrait||physical<585;
 const W=state.portrait?450:compact?Math.max(405,Math.round(physical)):Math.round(physical);
 const H=state.portrait?950:compact?806:Math.round(Math.max(736,Math.min(912,innerHeight-168)));
 const margin=compact?16:26,railWidth=compact?151:Math.max(151,Math.min(192,Math.round(W*.195)));
 const left=compact?48:57,rail=W-margin-railWidth,right=rail-(compact?19:Math.max(30,W*.042));
 const top=compact?161:165,bottom=H-(compact?86:76);
 const pillH=state.portrait?18.3:compact?14.7:Math.min(18,(bottom-top)/N-2.5);
 const gap=pillH+(state.portrait?2.7:2);
 return {W,H,compact,margin,left,rail,railWidth,right,top,bottom,pillH,gap,sx:(right-left)/240};
}
function buildScene(){
 geom=dimensions();const g=geom,{W,H,compact,margin,top,bottom,left,right,rail,railWidth,pillH}=g;
 svg.replaceChildren();attr(svg,{viewBox:'0 0 '+W+' '+H,'font-family':SANS,'font-variant-numeric':'tabular-nums'});svg.style.aspectRatio=W+' / '+H;
 const defs=svgEl(svg,'defs');
 const ramp=(id,stops,opts={})=>{
  const d=svgEl(defs,'linearGradient',{id,x1:'0%',x2:'0%',y1:'0%',y2:'100%',...opts});
  stops.forEach(([offset,color,opacity])=>svgEl(d,'stop',{offset,'stop-color':color,'stop-opacity':opacity}));
 };
 ramp('traceSign',[[0,BLUE,1],['49.999%',BLUE,1],['50%',RED,1],[1,RED,1]],{gradientUnits:'userSpaceOnUse',x1:0,x2:0,y1:-1,y2:1});
 ramp('warmField',[[0,RED,.063],[1,RED,.014]]);ramp('coolField',[[0,BLUE,.017],[1,BLUE,.081]]);
 const clip=svgEl(defs,'clipPath',{id:'plotBox'});svgEl(clip,'rect',{x:left-2,y:top-1,width:right-left+4,height:bottom-top+2});
 const reveal=svgEl(defs,'clipPath',{id:'reveal'});const revealRect=svgEl(reveal,'rect',{x:left-2,y:top-2,width:2,height:bottom-top+4});
 svgEl(svg,'rect',{width:W,height:H,fill:'#fff'});
 const center=W/2,tagY=compact?21:23;
 line(svg,center-66,tagY-3,center-46,tagY-3,{stroke:RED,'stroke-width':.8});
 line(svg,center+46,tagY-3,center+66,tagY-3,{stroke:RED,'stroke-width':.8});
 txt(svg,center,tagY,(state.follow&&DATA.live&&online?'A 股实时资金':'A 股分时回放'),{id:'chartEyebrow','text-anchor':'middle','font-size':10.5,fill:RED,'font-weight':650,'letter-spacing':1.6});
 txt(svg,margin,compact?57:59,heroDate(DATA),{'font-size':compact?22:25,'font-weight':800,'letter-spacing':-.8});
 const titleSize=compact?36:Math.min(52,Math.max(40,W*.047)),titleY=compact?101:111;
 txt(svg,margin+1.3,titleY+2.5,'板块资金动向',{'font-size':titleSize,'font-weight':950,'letter-spacing':-.8,fill:'#454638',opacity:.22,stroke:'#454638','stroke-width':2.6,'stroke-linejoin':'round'});
 txt(svg,margin,titleY,'板块资金动向',{'font-size':titleSize,'font-weight':950,'letter-spacing':-.8,fill:'#FFE033',stroke:'#181b18','stroke-width':compact?3.5:4.3,'stroke-linejoin':'round','paint-order':'stroke fill'});
 const cw=compact?104:133,cx=W-margin-cw,cy=compact?37:38,ch=compact?29:32;
 svgEl(svg,'rect',{x:cx,y:cy,width:cw,height:ch,rx:7,fill:'#f0f1ee',stroke:'#d9dcd6'});
 const clockNode=txt(svg,cx+cw/2,cy+ch*.67,'',{'text-anchor':'middle','font-family':MONO,'font-size':compact?13.5:16,'font-weight':650,id:'chartClock'});
 ['主力净流入','主力净流出'].forEach((v,i)=>{
  const y=cy+ch+17+i*16,x=cx+cw-72;
  svgEl(svg,'circle',{cx:x,cy:y-3.6,r:3.7,fill:i?BLUE:RED});txt(svg,x+10,y,v,{'font-size':11.5,fill:'#535b54'});
 });
 const metaY=compact?127:132;
 txt(svg,margin,metaY,'沪深 A 股   /   '+N+' 个板块',{'font-size':compact?10.5:11.5,fill:MUTED});
 const stamp=txt(svg,W-margin,metaY,'',{'font-size':compact?10:11,fill:MUTED,'text-anchor':'end',id:'chartStatus'});
 line(svg,margin,metaY+9,W-margin,metaY+9);
 txt(svg,margin,top-7,'累计主力净流入（亿元）',{'font-size':compact?10:11,fill:MUTED});
 txt(svg,rail+3,top-7,'板块',{'font-size':compact?10:11,fill:MUTED});
 txt(svg,W-margin-3,top-7,'净额 / 亿',{'font-size':compact?10:11,fill:MUTED,'text-anchor':'end'});
 const grid=svgEl(svg,'g',{'aria-hidden':'true'});
 const plot=svgEl(svg,'g',{'clip-path':'url(#plotBox)'});
 const previewGroup=svgEl(plot,'g');const preview=svgEl(previewGroup,'path',{fill:'none',stroke:'url(#traceSign)','stroke-width':1.75,'stroke-dasharray':'4 3',opacity:.7,'vector-effect':'non-scaling-stroke','pointer-events':'none',visibility:'hidden'});
 const actual=svgEl(plot,'g',{'clip-path':'url(#reveal)'}),world=svgEl(actual,'g');
 const paths=splines.map(s=>svgEl(world,'path',{d:s.path,fill:'none',stroke:'url(#traceSign)','stroke-linejoin':'round','stroke-linecap':'round','vector-effect':'non-scaling-stroke','stroke-width':1.45,'pointer-events':'none'}));
 const cursorLine=line(plot,0,top,0,bottom,{stroke:'#434a42','stroke-dasharray':'2 5','stroke-width':.8,opacity:.36,'pointer-events':'none'});
 const settledGroup=svgEl(plot,'g',{visibility:'hidden'});
 const revisions=BOARDS.map(()=>line(settledGroup,right,0,right,0,{'stroke-dasharray':'1.5 2','stroke-width':1.15}));
 const trail=svgEl(svg,'g',{fill:'none'}),dots=svgEl(svg,'g'),railGroup=svgEl(svg,'g',{id:'capsules'});
 const guides=BOARDS.map((_,id)=>svgEl(trail,'path',{'data-guide':id,'stroke-width':.8,fill:'none','pointer-events':'stroke'}));
 const points=BOARDS.map((_,id)=>svgEl(dots,'circle',{'data-dot':id,stroke:'white','stroke-width':1.25,r:3.1}));
 const font=state.portrait?12:compact?10.8:Math.min(12.6,pillH*.79);
 const measure=txt(svg,0,0,'−999.9亿',{'font-family':MONO,'font-size':font,'font-weight':650,visibility:'hidden'});
 const labelBudget=Math.floor(railWidth-9-8-7-measure.getComputedTextLength());
 attr(measure,{'font-family':SANS,'font-weight':600});
 const squeezed=BOARDS.map(b=>{measure.textContent=b.name;return measure.getComputedTextLength()>labelBudget});
 measure.remove();
 const slots=BOARDS.map((_,rank)=>{
  const el=svgEl(railGroup,'g',{class:'hitpill','data-rank':rank+1,role:'button',tabindex:0});
  const rect=svgEl(el,'rect',{x:rail,y:-pillH/2,width:railWidth,height:pillH,rx:pillH*.46,'stroke-width':.78});
  const label=txt(el,rail+9,font*.31,'',{'font-size':font,'font-weight':600});
  const value=txt(el,W-margin-8,font*.31,'',{'font-family':MONO,'font-size':font,'font-weight':650,'text-anchor':'end'});
  return {el,rect,label,value,id:null,change:0};
 });
 const axes=svgEl(svg,'g',{'aria-hidden':'true'});
 for(let m=0;m<=240;m+=15){
  const x=left+m*g.sx;line(axes,x,bottom,x,bottom+(m%60===0?6:3),{stroke:'#9ba59b','stroke-width':.85});
 }
 [0,60,120,180,240].forEach(m=>txt(axes,left+m*g.sx,bottom+20,clock(m),{'font-size':compact?9.2:11,'font-family':MONO,'text-anchor':m===0?'start':m===240?'end':'middle',fill:'#566058'}));
 const seamX=left+120*g.sx;
 const slash=(x)=>line(axes,x-2,bottom+2,x+1,bottom-3,{stroke:'#6e7a6e','stroke-width':.9});slash(seamX-1);slash(seamX+3);
 const footY=H-(compact?51:42);
 line(svg,margin,footY-8,W-margin,footY-8);
 txt(svg,margin,footY+10,'数据源  FtShare SDK',{'font-size':compact?9.5:10.5,fill:MUTED,'data-screen-credit':'',display:state.clean?'none':'inline'});
 const lockup=svgEl(svg,'g',{'data-capture-brand':'',display:state.clean?'inline':'none'});
 const brandHeight=compact?14:16,brandWidth=brandHeight*129.8018/24;
 svgEl(lockup,'image',{x:margin,y:footY+2-brandHeight/2,width:brandWidth,height:brandHeight,href:$('brandLogo').getAttribute('src')});
 txt(lockup,margin+brandWidth+8,footY+5.8,$('brandSlogan').textContent,{'font-size':compact?10:11,fill:'#424b48'});
 const footStamp=txt(svg,W-margin,footY+10,'',{'data-foot-stamp':'','font-size':compact?9.5:10.5,fill:MUTED,'text-anchor':'end'});
 txt(svg,compact?W/2:margin,H-(compact?16:12),'根据实时数据整理，以上内容仅供参考，不构成任何投资建议！',{'font-size':compact?10.4:11,fill:'#606860','text-anchor':compact?'middle':'start'});
 scene={grid,clockNode,stamp,revealRect,world,preview,previewGroup,paths,cursorLine,revisions,settledGroup,points,guides,slots,footStamp,labelBudget,squeezed};
 scaleKey='';lastMinute=-1;lastHover=undefined;slotPositions=null;layoutVersion++;
}
function setScale(i){
 const d=domain(i),key=[d.lo,d.hi,d.step].join(',');
 if(scaleKey===key)return false;
 scaleKey=key;
 const {left,right,top,bottom,sx,compact}=geom;
 const sy=(bottom-top)/(d.hi-d.lo),zero=bottom+d.lo*sy;
 Object.assign(geom,{sy,zero,y:v=>zero-v*sy});
 const grid=scene.grid;grid.replaceChildren();
 svgEl(grid,'rect',{x:left,y:top,width:right-left,height:zero-top,fill:'url(#warmField)'});
 svgEl(grid,'rect',{x:left,y:zero,width:right-left,height:bottom-zero,fill:'url(#coolField)'});
 [0,60,120,180,240].forEach(m=>line(grid,left+m*sx,top,left+m*sx,bottom,{stroke:'#dae0d8','stroke-width':.65,'stroke-dasharray':m===120?'3 4':'2 5'}));
 for(let value=d.lo;value<=d.hi+d.step*.01;value+=d.step){
  const v=Number(value.toFixed(5)),y=geom.y(v),zeroTick=Math.abs(v)<.000001;
  line(grid,left,y,right,y,{stroke:zeroTick?'#788075':'#d7ddd5','stroke-width':zeroTick?1.55:.75,'stroke-dasharray':zeroTick?'none':'3 4'});
  txt(grid,left-5,y+3.2,String(v)+'亿',{'font-size':compact?9:10.3,'font-family':MONO,'text-anchor':'end','font-weight':zeroTick?700:400,fill:zeroTick?INK:'#727b72'});
 }
 const transform='translate('+left+' '+zero+') scale('+sx+' '+(-sy)+')';
 scene.world.setAttribute('transform',transform);scene.previewGroup.setAttribute('transform',transform);
 return true;
}
function captureCredit(settled){return '数据源 FtShare SDK · '+(settled?'15:30 核定':dayISO(DATA.date).replaceAll('-','.'))}
function displayNames(slot,id){
 slot.label.textContent=BOARDS[id].name;
 slot.label.removeAttribute('textLength');slot.label.removeAttribute('lengthAdjust');
 if(scene.squeezed[id])attr(slot.label,{textLength:scene.labelBudget,lengthAdjust:'spacingAndGlyphs'});
}
function drawChart(now=performance.now(),instant=false){
 if(!scene)return;
 const moment=Math.min(240,state.time),i=Math.floor(state.time),settled=i===241,order=ranks[i];
 const redraw=drawnVersion!==layoutVersion,scaleChanged=setScale(i),changed=i!==lastMinute||redraw;
 const {left,right,rail,sx,top,bottom,pillH,gap,y}=geom;
 const pointX=left+sx*moment,focus=state.hover?.id??null,focusChanged=focus!==lastHover;
 if(changed||scaleChanged){
  slotTargets=placeRanks(order.map(id=>Number.isFinite(sample(id,i))?y(sample(id,i)):bottom),top+pillH/2+.7,bottom-pillH/2-.7,gap);
  scene.clockNode.textContent='时间：'+(settled?'15:30':clock(i));
  scene.stamp.textContent=dateText(i);
  scene.footStamp.textContent=state.clean?captureCredit(settled):settled?'交易 15:00  /  盘后核定 15:30':dayISO(DATA.date).replaceAll('-','.')+'  /  北京时间';
  attr(scene.settledGroup,{visibility:settled?'visible':'hidden'});
  order.forEach((id,r)=>{
   const slot=scene.slots[r],v=sample(id,i),color=tone(v);
   if(slot.id!==id){slot.change=now;displayNames(slot,id);slot.id=id;slot.el.setAttribute('data-board',id)}
   slot.value.textContent=Number.isFinite(v)?signed(v,1)+'亿':'待更新';slot.el.setAttribute('aria-label',BOARDS[id].name+' '+signed(v,2)+' 亿元');
   attr(slot.rect,{stroke:color,fill:v>0?'#fff7f5':v<0?'#f4f9fe':'#f5f6f2'});
   attr(slot.label,{fill:color});attr(slot.value,{fill:color});
   if(settled){const real=sample(id,240);attr(scene.revisions[id],{visibility:Number.isFinite(real)&&Number.isFinite(v)?'visible':'hidden',y1:Number.isFinite(real)?y(real):bottom,y2:Number.isFinite(v)?y(v):bottom,stroke:color})}
  });
 }
 if(focusChanged||redraw){
  if(focus==null){attr(scene.preview,{visibility:'hidden'})}
  else{attr(scene.preview,{visibility:'visible',d:splines[focus].path});scene.world.append(scene.paths[focus])}
  BOARDS.forEach((_,id)=>{
   const hot=id===focus;
   attr(scene.paths[id],{opacity:focus==null?.76:hot?1:.115,'stroke-width':hot?2.7:1.45});
   attr(scene.points[id],{opacity:focus==null||hot?1:.19,r:hot?4.3:3.1});
   attr(scene.guides[id],{'stroke-width':hot?1.6:.8,opacity:focus==null?.46:hot?.92:.095});
  });
 }
 scene.revealRect.setAttribute('width',Math.max(2,pointX-left+2.05));
 attr(scene.cursorLine,{x1:pointX,x2:pointX,visibility:moment>0&&moment<240?'visible':'hidden'});
 const dt=lastFrame?Math.max(0,now-lastFrame):16.67,blend=instant||slotPositions==null?1:1-Math.exp(-Math.min(75,dt)/85);
 if(slotPositions==null)slotPositions=slotTargets.slice();
 // A convex blend of feasible rank-slot positions preserves the minimum gap on every frame.
 order.forEach((id,r)=>{
  const sl=scene.slots[r],target=slotTargets[r],v=settled?sample(id,241):splines[id].at(moment),py=Number.isFinite(v)?y(v):bottom;
  const visibility=Number.isFinite(v)?"visible":"hidden";attr(scene.guides[id],{visibility});attr(scene.points[id],{visibility});
  const sy=slotPositions[r]+(target-slotPositions[r])*blend;slotPositions[r]=sy;
  const short=rail-pointX;
  attr(scene.guides[id],{d:'M'+pointX+' '+py+' C'+(pointX+short*.43)+' '+py+' '+(rail-short*.35)+' '+sy+' '+rail+' '+sy,stroke:tone(v),'stroke-dasharray':state.follow&&DATA.live&&moment<210?'2.3 2.5':'none'});
  attr(scene.points[id],{cx:pointX,cy:py,fill:tone(v)});
  const strength=focus==null||focus===id?1:.29;
  const incoming=Math.min(1,.76+Math.max(0,now-sl.change)/320);
  const outgoing=i<Math.min(240,endMinute)&&ranks[i+1][r]!==id?1-.24*Math.max(0,(moment-i-.74)/.26):1;
  const fade=instant?1:Math.min(incoming,outgoing);
  attr(sl.el,{transform:'translate(0 '+sy+')',opacity:strength*fade});
 });
 lastFrame=now;lastHover=focus;lastMinute=i;drawnVersion=layoutVersion;
}
