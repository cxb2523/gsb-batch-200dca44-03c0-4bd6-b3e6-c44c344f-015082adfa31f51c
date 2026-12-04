// Cumulative rules from the MIT-licensed FtShare ETF case.
function strictCumulative(values) {
  let sum=0,missing=false;
  return values.map(value=>{
    if(value===null||value===undefined||value===''||!Number.isFinite(Number(value)))missing=true;
    if(missing)return null;
    sum+=Number(value);return sum;
  });
}
export function cumulativeWindow(dates,totals) {
  const valid=v=>v!==null&&v!==undefined&&v!==''&&Number.isFinite(Number(v));
  const missingDates=dates.filter((d,i)=>!valid(totals[i]));
  const firstMissing=totals.findIndex(v=>!valid(v));
  let last=totals.length-1;
  while(last>=0&&!valid(totals[last]))last--;
  let first=last;
  while(first>0&&valid(totals[first-1]))first--;
  return {values:strictCumulative(totals),completeDays:dates.length-missingDates.length,missingDays:missingDates.length,missingDates,firstMissingDate:firstMissing<0?null:dates[firstMissing],cumulativeThrough:firstMissing===0?null:dates[firstMissing<0?dates.length-1:firstMissing-1]??null,lastCompleteRange:last<0?null:{start:dates[first],end:dates[last]}};
}
