// Run with node tests/vertical.cjs
const fs=require('node:fs');
const vm=require('node:vm');
const assert=require('node:assert/strict');
const handlerSource=fs.readFileSync(__dirname+'/../netlify/functions/scan-vertical.js','utf8');
const env={SUPABASE_URL:'https://mock.invalid',SUPABASE_SERVICE_ROLE_KEY:'mock'};
const sandbox={process:{env},exports:{},assert};
vm.runInNewContext(handlerSource+'\n('+verify.toString()+')(exports.handler,assert)',sandbox)
.then(()=>console.log('Vertical pricing checks passed')).catch(e=>{console.error(e);process.exitCode=1;});
async function verify(handler,assert){
 const put={short_bid:1.45,short_ask:1.5,long_bid:.4,long_ask:.45};
 const call={short_bid:1.10,short_ask:1.15,long_bid:.30,long_ask:.35};
 const r={symbol:'TEST',expiry:'2027-01-15',dte:26,short_put:'95',long_put:90,short_call:'105',long_call:115,credit:1.75,max_risk:8.25,width:10,put_prob_otm:.91,call_prob_otm:.85,iv:35,score:8,source_payload:{option_put_short:"PS",option_put_long:"PL",option_call_short:"CS",option_call_long:"CL"}};
 const scan=async(body={})=>JSON.parse((await handler({httpMethod:'POST',body:JSON.stringify(body)})).body).results;
 let pQuote=put, putRun=1;
 const leg=(option_type,strike,occ_symbol,bid,ask,delta,scan_run_id=1)=>({symbol:r.symbol,expiry:r.expiry,option_type,strike,occ_symbol,bid,ask,delta,scan_run_id,iv:35});
 globalThis.fetch=async url=>({ok:true,json:async()=>url.includes('scan_runs?')?[{id:1}]:url.includes('scan_option_chain?')?[
 leg('P',95,'PS',pQuote.short_bid,pQuote.short_ask,-.09,putRun),
 leg('P',90,'PL',pQuote.long_bid,pQuote.long_ask,-.04),
 leg('C',105,'CS',call.short_bid,call.short_ask,.15),
 leg('C',115,'CL',call.long_bid,call.long_ask,.04)
 ]:[r,r]});
 const [p,c,...rest]=await scan();
 assert(!rest.length);
 assert(p.credit===100&&p.max_profit===100&&p.max_risk===400&&p.return_on_risk===.25&&p.breakeven===94);
 assert(c.credit===75&&c.max_risk===925&&c.return_on_risk===75/925&&c.breakeven===105.75);
 assert(p.probability_estimate===.91&&c.probability_estimate===.85&&p.score===.8&&p.implied_volatility===.35);
 assert((await scan({strategy:'bull_put'})).length===1);
 assert((await scan({dte_min:27})).length===0);
 r.earnings=true;
 assert((await scan({avoid_earnings:true})).length===0);
 for(const change of [{short_bid:null},{short_bid:0.4},{short_bid:2},{short_bid:6,short_ask:6},{long_ask:null},{long_ask:0.01}]){
   pQuote={...put,...change};
   const results=await scan();
   assert(results.length===1&&results[0].credit===75);
 }
 pQuote=put;putRun=2;
 assert((await scan()).length===1);
 putRun=1;r.source_payload.option_call_short='WRONG';
 assert((await scan()).length===1);
 r.source_payload={};
 assert(!(await scan()).length);
}