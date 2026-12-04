// The existing minute timer is the sole writer's clock. HTTP traffic cannot trigger it.
export default {
 fetch(){return new Response(null,{status:404})},
 async scheduled(event,env){
  const utc=new Date(event.scheduledTime);
  const weekday=utc.getUTCDay();
  const active=weekday>=1 && weekday<=5 && utc.getUTCHours()<10;
  const changeOfDate=utc.getUTCHours()===16 && utc.getUTCMinutes()===0;
  if(active||changeOfDate)await env.SECTOR_DIRECT.run(event.scheduledTime);
 }
};
