// Beijing calendar dates and the observation clock are independent from the viewer's time zone.
const apiRoot='/api/sector-flow';
const served=['https:','http:'].includes(location.protocol);
const wallToday=()=>new Date(Date.now()+8*3600000).toISOString().slice(0,10).replaceAll('-','');
const dayISO=d=>d.slice(0,4)+'-'+d.slice(4,6)+'-'+d.slice(6,8);
const offsetDay=(d,n)=>new Date(Date.parse(dayISO(d)+'T12:00:00Z')+n*86400000).toISOString().slice(0,10).replaceAll('-','');
const weekday=d=>'周'+'日一二三四五六'[new Date(dayISO(d)+'T12:00:00Z').getUTCDay()];
function todayState(){
 if(store[meta.today]||meta.dates.includes(meta.today))return 'open';
 if(meta.todayStatus)return meta.todayStatus;
 return !meta.provisional&&['周六','周日'].includes(weekday(meta.today))?'closed':'pending';
}
const isClosedDay=day=>day===meta.today?todayState()==='closed':!meta.provisional&&!meta.dates.includes(day);
const mmdd=d=>d.slice(4,6)+'.'+d.slice(6,8);
const chinaMinutes=()=>{const dt=new Date(Date.now()+8*3600000);return dt.getUTCHours()*60+dt.getUTCMinutes()};
const store=Object.create(null);
let meta={today:wallToday(),start:offsetDay(wallToday(),-6),dates:[],provisional:true},selectedDate=wallToday(),generation=0,online=false,refreshing=false,warning='',timer=0;
let followLatest=true,activeSyncToken=null,nextSyncAt=0;
let retryDay='',liveMisses=0,liveRetryAt=0,serviceMisses=0,serviceRetryAt=0;
const retryDelay=misses=>[30000,60000,120000][Math.min(2,misses-1)];
const retryClock=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function rollLocalCalendar(){
 const today=wallToday();
 if(meta.today===today)return false;
 meta={today,start:offsetDay(today,-6),dates:meta.dates.filter(d=>d>=offsetDay(today,-6)&&d<=today),provisional:true};
 return true;
}
function heroDate(d){
 const tag=d.last>=240?'收盘':d.date===meta.today?'盘中':'盘中存档';
 return +d.date.slice(4,6)+'月'+(+d.date.slice(6))+'日 '+weekday(d.date)+tag;
}
function sessionLabel(){
 const n=chinaMinutes();
 if(todayState()==='closed')return '今日休市';
 if(todayState()==='pending')return '交易日待确认';
 if(n<570)return '等待开盘';
 if(n>=690&&n<780)return '午间休市';
 if(n>=900)return '已收盘';
 return '今日实时';
}
function showStatus(checkingToday=false){
 const today=selectedDate===meta.today,session=sessionLabel();
 let label,info,light='normal';
 if(followLatest&&!today&&DATA){
  label='最近可用行情';
  const reason=todayState()==='closed'?'今日休市':chinaMinutes()<570?'尚未开盘':
   warning&&!online?'行情更新延迟':checkingToday?'正在查询今日行情':'今日数据暂缺';
  info=reason+' · 显示 '+dayISO(DATA.date)+' '+DATA.asof;
 }else if(!online){
  label=served&&!warning?'正在同步':DATA?'已保留行情':'数据暂缺';
  info=served?(warning||'连接 FtShare 行情服务'):'在线查看 /suf 可跟随实时行情';
  if(DATA)info+=' · 数据截至 '+dayISO(DATA.date)+' '+DATA.asof;
  light=warning||!served?'error':'normal';
 }else if(warning){
  label='更新延迟';info=warning+(DATA?' · 已保留 '+DATA.asof+' 的数据':'');light='error';
 }else if(!today){
  label='历史回看';info=dayISO(selectedDate)+(DATA?' · 数据截至 '+DATA.asof:' · 正在读取');
  if(refreshing)info+=' · 正在补全存档';
 }else if(!DATA){
  label=session;info=isClosedDay(selectedDate)?'可选择上一交易日':'等候当日数据';
 }else if(!state.follow){
  label='盘中回看';info='当前 '+clock(state.time)+' · 最新数据 '+(store[selectedDate]?.asof||DATA.asof);
 }else{
  label=session;light=session==='今日实时'?'live':'normal';
  info='板块更新至 '+DATA.asof+' · 北京时间';
  if(DATA.minuteCoverage!=null&&DATA.minuteCoverage<N)info+=' · 已到 '+DATA.minuteCoverage+' / '+N+' 个板块';
  if(refreshing)info+=' · 同步中';
  const t=Math.min(240,DATA.last),wallMinute=t+(t<=120?570:660);
  if(session==='今日实时'&&chinaMinutes()-wallMinute>3){
   label='等候最新分钟';light='error';
  }
 }
 $('streamMode').textContent=label;$('streamInfo').textContent=info;$('streamLight').dataset.state=light;
 if(DATA&&scene){
  const badge=$('chartEyebrow');if(badge)badge.textContent=(today&&state.follow&&DATA.live&&online?'A 股实时资金':'A 股分时回放');
  scene.stamp.textContent=dateText(Math.floor(state.time));
 }
 const retryAt=Math.max(serviceRetryAt,followLatest?liveRetryAt:0);
 const cooling=retryAt>Date.now();
 const retry=$('retryButton');
 retry.hidden=!warning&&!cooling;
 retry.disabled=cooling;
 retry.textContent=cooling?retryClock.format(retryAt)+' 自动重试':'重新连接';
 $('followButton').hidden=followLatest&&(!today||state.follow||!DATA);
 $('dayLabel').textContent=today?(online?(state.follow?session:'今日回看'):'今天')+' · '+mmdd(selectedDate):mmdd(selectedDate)+' '+weekday(selectedDate);
}
function dateCard(){
 const box=$('dateOptions');box.replaceChildren();$('weekRange').textContent=mmdd(meta.start)+' – '+mmdd(meta.today);
 for(let n=0;n<7;n++){
  const day=offsetDay(meta.today,-n),today=n===0,traded=meta.dates.includes(day)||!!store[day],active=day===selectedDate;
  const btn=document.createElement('button');btn.className='date-option';btn.dataset.date=day;btn.disabled=!traded&&!today;
  btn.setAttribute('aria-pressed',active);
  const dayName=document.createElement('span');dayName.textContent=(today?'今天':weekday(day))+'　'+dayISO(day);
  const status=document.createElement('small');status.textContent=traded?(today?'当天行情':'历史回放'):isClosedDay(day)?'休市':'暂无存档';
  btn.append(dayName,status);btn.onclick=()=>{closeDates();selectDate(day)};box.append(btn);
 }
}
function closeDates(){ $('dayCard').hidden=true;$('dayButton').setAttribute('aria-expanded','false') }
function toggleDates(){const open=$('dayCard').hidden;dateCard();$('dayCard').hidden=!open;$('dayButton').setAttribute('aria-expanded',open)}
$('dayButton').onclick=toggleDates;
document.addEventListener('pointerdown',e=>{if(!e.target.closest('.day-control'))closeDates()});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!$('dayCard').hidden){closeDates();$('dayButton').focus()}});
function setDashboardPhase(phase){
 const ready=phase==='ready',workspace=$('workspace');
 workspace.dataset.phase=phase;
 workspace.setAttribute('aria-busy',phase==='loading');
 workspace.querySelector('.player').inert=!ready;
 for(const id of ['audit','export','rankIn','rankOut','leaders','laggards'])$(id).disabled=!ready;
}
function showChartShell(message,phase='empty'){
 if(DATA){
  for(const id of ['poster','indices','rankList','stockRows','spark','marketStamp','marketCount','marketRef',
    'rankStamp','rankCount','stockStamp','pickName','pickCode','stockCount','flowCount'])$(id).replaceChildren();
  $('marketAmount').className='market-num';$('marketAmount').textContent='—';
  $('playerTime').textContent='—';$('scrub').value=0;
  playState(false);state.clean=false;document.body.classList.remove('clean');
 }
 DATA=null;scene=null;geom=null;sideMinute=-1;state.hover=null;
 $('tooltip').hidden=true;$('chartMessage').textContent=message;
 document.title='板块资金动向';setDashboardPhase(phase);
}
function installDay(d,keepTime=false){
 const previousCode=DATA?.date===d.date?BOARDS[state.selected]?.code:null;
 const oldTime=state.time,oldScroll=rankList.scrollTop;
 const wasPlaying=keepTime&&state.playing;
 state.hover=null;$('tooltip').hidden=true;prepareDay(d);tipKey='';sideMinute=-1;
 state.time=keepTime?Math.min(oldTime,endMinute):endMinute;
 state.selected=Math.max(0,BOARDS.findIndex(b=>b.code===previousCode));
 setDashboardPhase('ready');
 document.title='板块资金动向 · '+dayISO(d.date);svg.setAttribute('aria-label',dayISO(d.date)+' 板块资金动向');
 $('scrub').max=endMinute;
 for(const opt of $('jump').options){if(opt.value!=='')opt.disabled=+opt.value>endMinute}
 rebuildSide();buildScene();playState(wasPlaying);paint();rankList.scrollTop=previousCode?oldScroll:0;
}
function localDay(d){
 if(d&&d.boards?.length){installDay(d);return}
 showChartShell('','loading');
}
async function getJson(url,timeout=8500){
 const ac=new AbortController();const deadline=setTimeout(()=>ac.abort(),timeout);
 try{
  const res=await fetch(url,{cache:'no-store',signal:ac.signal});
  if(!res.ok){
   const after=res.headers.get('Retry-After');
   const retryAt=after?(Number.isFinite(+after)?Date.now()+Number(after)*1000:Date.parse(after)):0;
   throw Object.assign(Error('HTTP '+res.status),{status:res.status,retryAt:retryAt||0});
  }
  return await res.json();
 }finally{clearTimeout(deadline)}
}
function schedule(token,delay){
 if(token!==generation)return;
 clearTimeout(timer);nextSyncAt=Date.now()+delay;timer=setTimeout(()=>sync(token),delay);
}
async function readSnapshot(day){
 let result;
 try{result=await getJson(apiRoot+'/day/'+day)}
 catch(err){
  if(err.status===429||err.retryAt>Date.now())throw err;
  if([404,500,502,503,504].includes(err.status)||err.name==='AbortError')return null;
  throw err;
 }
 const data=result?.data;
 if(data?.date!==day||!Array.isArray(data.boards)||!data.boards.length||
    !data.boards.some(board=>Array.isArray(board.v)&&board.v.some(Number.isFinite)))return null;
 return result;
}
function archiveDates(){
 const days=[...new Set([...meta.dates,...Object.keys(store)])]
  .filter(day=>day>=meta.start&&day<meta.today).sort().reverse();
 if(days.length||!meta.provisional)return days;
 // While the calendar is pending, only try the preceding weekday's dated snapshot.
 let day=offsetDay(meta.today,-1);
 while(['周六','周日'].includes(weekday(day)))day=offsetDay(day,-1);
 return [day];
}
function displaySnapshot(env){
 const data=env.data;
 const shown=store[data.date];
 if(shown&&(data.last<shown.last||(!shown.live&&shown.last>=240&&data.live)))return;
 store[data.date]=data;
 warning=env.error||data.warnings?.join('，')||'';
 const changedDay=DATA?.date!==data.date;
 if(data.date!==meta.today)state.follow=false;
 if(!$('modal').open&&(changedDay||DATA.fetched!==data.fetched)&&
    (changedDay||state.follow||data.date!==meta.today)){
  selectedDate=data.date;
  if(changedDay)state.follow=data.date===meta.today;
  installDay(data,!changedDay&&state.playing&&!state.follow);
 }
}
async function sync(token){
 if(token!==generation||activeSyncToken===token)return;
 if(document.hidden){schedule(token,10000);return}
 if(!served){rollLocalCalendar();online=false;showStatus();dateCard();return}
 if(serviceRetryAt>Date.now()){
  showStatus();schedule(token,serviceRetryAt-Date.now());return;
 }
 activeSyncToken=token;
 let checking=true;
 const archiveReads=new Map();
 async function latestArchive(){
  for(const day of archiveDates()){
   if(token!==generation)return null;
   if(store[day])return {data:store[day]};
   if(!archiveReads.has(day))archiveReads.set(day,readSnapshot(day));
   const env=await archiveReads.get(day);
   if(env)return env;
  }
  return null;
 }
 // Fast live responses draw directly. A slow live request must not block a usable archive.
 const previewArchive=async()=>{
  if(token!==generation||!followLatest||DATA||!checking)return;
  const env=await latestArchive();
  if(env&&token===generation&&checking&&!DATA){
   displaySnapshot(env);showStatus(true);
  }
 };
 const previewTimer=followLatest&&!DATA?setTimeout(()=>{
  // An optional archive failure must not discard the independent live request.
  previewArchive().catch(()=>{});
 },400):0;
 try{
  const week=await getJson(apiRoot+'/week');
  if(token!==generation)return;
  meta=week;rollLocalCalendar();online=true;warning='';
  if(!followLatest&&selectedDate<meta.start){selectDate(meta.today);return}
  const target=followLatest?meta.today:selectedDate;
  if(retryDay!==meta.today){retryDay=meta.today;liveMisses=0;liveRetryAt=0}
  const openToday=target===meta.today&&!isClosedDay(target);
  let env=null;
  if(!isClosedDay(target)&&(!openToday||Date.now()>=liveRetryAt)){
   env=await readSnapshot(target);
   if(token!==generation)return;
   if(openToday){
    if(env){liveMisses=0;liveRetryAt=0}
    else liveRetryAt=Date.now()+retryDelay(++liveMisses);
   }
  }
  if(!env&&store[target])env={data:store[target],error:'暂未取得更新'};
  if(!env&&followLatest)env=await latestArchive();
  if(token!==generation)return;
  refreshing=!!env?.refreshing;
  if(env){
   displaySnapshot(env);
  }else if(!DATA||DATA.date<meta.start){
   selectedDate=target;
   showChartShell(followLatest?'近一周暂无可用的板块分钟数据。':'该日暂无可用的板块分钟数据。');
  }
  serviceMisses=0;serviceRetryAt=0;
  showStatus();if(!$('dayCard').hidden)dateCard();
  const interval=refreshing?3500:followLatest&&todayState()!=='closed'?15000:60000;
  schedule(token,followLatest&&liveRetryAt>Date.now()?liveRetryAt-Date.now():interval);
 }catch(err){
  if(token!==generation)return;online=false;refreshing=false;warning='行情服务暂未连接，稍后自动重试';
  serviceRetryAt=Math.max(err.retryAt||0,Date.now()+retryDelay(++serviceMisses));
  if(followLatest&&!DATA&&err.status!==429&&!(err.retryAt>Date.now())){
   try{await previewArchive()}catch{/* Both sources may be unavailable. */}
   if(token!==generation)return;
   warning='行情服务暂未连接，稍后自动重试';
  }
  if(!DATA)showChartShell('行情服务暂未连接');showStatus();schedule(token,serviceRetryAt-Date.now());
 }finally{checking=false;clearTimeout(previewTimer);if(activeSyncToken===token)activeSyncToken=null}
}
function selectDate(day){
 clearTimeout(timer);const token=++generation;
 selectedDate=day;followLatest=day===meta.today;state.follow=followLatest;state.playing=false;refreshing=false;warning='';
 if($('modal').open){resumeDialog=false;$('modal').close()}
 if(followLatest&&DATA&&!store[day])selectedDate=DATA.date;
 else localDay(store[day]);
 dateCard();showStatus(followLatest);sync(token);
}
$('followButton').onclick=()=>selectDate(meta.today);$('retryButton').onclick=()=>{if(!$('retryButton').disabled)sync(generation)};
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&Date.now()>=nextSyncAt)sync(generation)});
rollLocalCalendar();
const requested=new URLSearchParams(location.search).get('date');
selectDate(/^\d{8}$/.test(requested)&&requested>=meta.start&&requested<=meta.today?requested:meta.today);
