'use strict';
// POPPA'S PRO — Vertical Credit Spread Scanner
// Data source: Supabase scan_candidates table
// Populated by poppasv2.ai4academy.net via Schwab live options chain
// Real Prob OTM · real OI · real bid/ask · real credit from Schwab

const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const j = (body, status = 200) => ({ statusCode: status, headers: CORS, body: JSON.stringify(body) });

function sbHeaders() {
  return {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
  };
}

function parseTickers(input) {
  if (!input) return [];
  const arr = Array.isArray(input) ? input : String(input).split(/[\s,;]+/);
  return [...new Set(arr.map(v => String(v || '').toUpperCase().trim()).filter(Boolean))].slice(0, 100);
}

// ── Supabase helpers ──────────────────────────────────────────────────────────

async function sbGet(path) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!res.ok) throw new Error(`Supabase ${path} → ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// Get latest completed scan run. No fallback to incomplete/failed runs —
// an empty result set is the intended signal that the shared Schwab scan
// hasn't produced a usable run yet, so it's obvious when to check the
// pipeline instead of silently serving partial data from an unfinished scan.
async function latestRun() {
  const rows = await sbGet('scan_runs?select=id,started_at,completed_at,status,strategy&status=eq.completed&strategy=eq.SP500_Tight_Condor_Scan_v3_SchwabLive&order=completed_at.desc&limit=1');
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

// ── Map Supabase condor row → vertical spread candidate ───────────────────────
// Each iron condor has a put side (Bull Put Credit) and call side (Bear Call Credit).
// We split into two vertical spread candidates so the table shows both opportunities.

// Only use the two same-snapshot quotes for this vertical. Legacy rows
// contain option symbols but no prices, so cannot be priced safely.
async function pages(params) {
  const rows=[];
  for (let offset=0; ;offset+=500) {
    const batch=await sbGet(params+'&limit=500&offset='+offset);
    if (!Array.isArray(batch)) throw new Error('Invalid page');
    rows.push(...batch);
    if (batch.length<500) return rows;
  }
}

function attachLegs(rows,legs,runId) {
  const key=(sym,expiry,type,strike,code)=>JSON.stringify([sym,expiry,type,+strike,code]);
  const index=new Map();
  for (const l of legs) if(l.scan_run_id===runId && l.occ_symbol)
    index.set(key(l.symbol,l.expiry,l.option_type,l.strike,l.occ_symbol),l);
  for(const r of rows){
    r.quotes={};
    for(const side of ['put','call']){
      const find=pos=>index.get(key(r.symbol,r.expiry,side==='put'?'P':'C',
        r[pos+'_'+side],r.source_payload?.['option_'+side+'_'+pos]));
      const short=find('short'),long=find('long');
      if(short && long) r.quotes[side]={short_bid:short.bid,short_ask:short.ask,
        long_bid:long.bid,long_ask:long.ask,iv:short.iv,delta:short.delta,
        short_time:short.quote_time,long_time:long.quote_time};
    }
  }
}
function cents(v) {
  if (!['number','string'].includes(typeof v) || !/^\d+(\.\d+)?$/.test(String(v))) return null;
  const n = Number(v)*100;
  return Number.isSafeInteger(Math.round(n)) && Math.abs(n-Math.round(n)) < 1e-7 ? Math.round(n) : null;
}
function vertical(r,side) {
  const put = side === 'put';
  const q = r.quotes?.[side];
  if (!q || !r.symbol || !r.expiry) return null;
  const short = cents(r['short_'+side]), long = cents(r['long_'+side]);
  if (!short || !long) return null;
  const width = put ? short-long : long-short;
  const [sb,sa,lb,la] = [q.short_bid,q.short_ask,q.long_bid,q.long_ask].map(cents);
  if ([sb,sa,lb,la].includes(null) || sa<sb || la<lb || la===0) return null;
  const credit = sb-la, risk = width-credit;
  if (credit<=0 || risk<=0) return null;
  const prob = q.delta==null ? null : 1-Math.abs(Number(q.delta));
  const spread = Math.max(sa-sb,la-lb)/100;
  return {
    ticker:r.symbol, price:Number(r.spot), bias_label:put?'Bullish':'Bearish',
    bias_score:put?1:-1, spread_type:put?'Bull Put Credit':'Bear Call Credit',
    expiration:r.expiry, dte:Number(r.dte), short_strike:short/100, long_strike:long/100,
    width:width/100, short_bid:sb/100, long_ask:la/100,
    credit, max_profit:credit, max_risk:risk, return_on_risk:credit/risk,
    breakeven:(short+(put?-credit:credit))/100,
    short_quote_time:q.short_time??null, long_quote_time:q.long_time??null,
    implied_volatility:q.iv==null?null:Number(q.iv)/100,
    open_interest:Number(r['short_'+side+'_oi']??0), bid_ask_dollars:spread,
    earnings_days:r.earnings?0:999, earnings_date:r.earnings_date||'—',
    earnings:!!r.earnings, earnings_estimated:!!r.earnings_estimated,
    estimated_next_earnings:r.estimated_next_earnings||null,
    probability_estimate:prob!=null && prob>=0 && prob<=1 ? Number(prob):null,
    score:Math.max(0,Math.min(10,Number(r.score)||0))/10,
    sector:r.sector||'—', liquidity:spread<=0.05?'Excellent':spread<=0.15?'Good':'Fair',
    price_source:'schwab-snapshot'
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod === 'GET')     return j({ status: 'ok', source: 'supabase/schwab', ready: !!(SUPABASE_URL && SUPABASE_KEY) });
  if (event.httpMethod !== 'POST')    return j({ error: 'POST only' }, 405);

  if (!SUPABASE_URL || !SUPABASE_KEY) return j({
    error: 'Supabase not configured',
    hint: 'Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to Netlify environment variables'
  }, 500);

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return j({ error: 'Invalid JSON' }, 400); }

  const tickers = parseTickers(body.tickers);
  const strategy = body.strategy || 'auto';

  // Get latest scan run
  let run;
  try { run = await latestRun(); }
  catch (e) { return j({ error: 'Could not fetch scan run' }, 502); }

  if (!run) return j({ error: 'No scan data available yet. The Schwab scan may still be running.' }, 503);

  // Build query for scan_candidates
  let params = [
    'select=*',
    `scan_run_id=eq.${encodeURIComponent(run.id)}`,
    'order=score.desc,roc.desc,id.asc',
  ];

  // Filter to requested tickers if provided
  if (tickers.length) {
    params.push(`symbol=in.(${tickers.map(t => encodeURIComponent(t)).join(',')})`);
  }

  let rows;
  try {
    rows = await pages('scan_candidates?'+params.join('&'));
    const symbols=[...new Set(rows.map(r=>encodeURIComponent(r.symbol)))];
    const legs=[];
    for(let i=0;i<symbols.length;i+=75){
      const filter='&symbol=in.('+symbols.slice(i,i+75).join(',')+')';
      legs.push(...await pages('scan_option_chain?select=scan_run_id,symbol,expiry,option_type,strike,occ_symbol,bid,ask,iv,delta,quote_time&scan_run_id=eq.'+
        encodeURIComponent(run.id)+filter+'&order=id.asc'));
    }
    attachLegs(rows,legs,run.id);
  } catch (e) {
    return j({ error: 'Could not fetch candidates or leg prices' }, 502);
  }

  if (!Array.isArray(rows)) return j({ error: 'Unexpected response from Supabase' }, 502);

  // Split each condor into put and call vertical spreads
  const candidates = [];
  for (const r of rows) {
    if (r.dte==null || !Number.isFinite(+r.dte) || +r.dte < (body.dte_min??0) || +r.dte > (body.dte_max??Infinity)) continue;
    if (body.avoid_earnings && r.earnings) continue;
    if (strategy === 'auto' || strategy === 'bull_put') {
      const put = vertical(r, 'put');
      if (put) candidates.push(put);
    }
    if (strategy === 'auto' || strategy === 'bear_call') {
      const call = vertical(r, 'call');
      if (call) candidates.push(call);
    }
  }

  // The same two legs can occur in more than one parent condor.
  const seen = new Set();
  for (let i=0; i<candidates.length; i++) {
    const c=candidates[i];
    const key=JSON.stringify([c.ticker,c.expiration,c.spread_type,c.short_strike,c.long_strike]);
    if (seen.has(key)) candidates.splice(i--,1);
    else seen.add(key);
  }
  // Re-rank by score
  candidates.sort((a, b) => b.score - a.score);
  candidates.forEach((c, i) => { c.rank = i + 1; });

  return j({
    mode:   'live',
    source: 'supabase/schwab',
    scan_run: {
      id:           run.id,
      completed_at: run.completed_at,
      strategy:     run.strategy,
    },
    results: candidates,
    meta: {
      rows_without_quotes: rows.filter(r=>(strategy!=='bear_call'&&!r.quotes.put)||(strategy!=='bull_put'&&!r.quotes.call)).length,
      condors_in_run:   rows.length,
      spreads_returned: candidates.length,
    }
  });
};
