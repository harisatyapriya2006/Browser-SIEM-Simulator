const openLogs = document.getElementById('openLogs');
const fileInput = document.getElementById('fileInput');
const dropzone = document.getElementById('dropzone');

const rulesBox = document.getElementById('rules');
const runRulesBtn = document.getElementById('runRules');
const clearAlertsBtn = document.getElementById('clearAlerts');

const alertsTableBody = document.querySelector('#alertsTable tbody');
const eventsTableBody = document.querySelector('#eventsTable tbody');
let events = [], alerts = [];
let rateChart, topSrcChart;

openLogs.addEventListener('click', ()=>fileInput.click());
fileInput.addEventListener('change', async e => {
  const f = e.target.files?.[0];
  if (f) await loadLogsFile(f);
});

['dragover','dragenter'].forEach(ev=>dropzone.addEventListener(ev,e=>{
  e.preventDefault(); dropzone.classList.add('drag');
}));
['dragleave','drop'].forEach(ev=>dropzone.addEventListener(ev,()=>{
  dropzone.classList.remove('drag');
}));
dropzone.addEventListener('drop', async e=>{
  e.preventDefault();
  const f = e.dataTransfer.files?.[0];
  if (f) await loadLogsFile(f);
});

runRulesBtn.addEventListener('click', correlate);
clearAlertsBtn.addEventListener('click', ()=>{ alerts=[]; renderAlerts(); });

async function loadLogsFile(file){
  const text = await file.text();
  let raw = [];
  const name = file.name.toLowerCase();

  try{
    if (name.endsWith('.csv')) {
      raw = parseCSV(text);
    } else if (name.endsWith('.ndjson') || text.trim().split('\n')[0].trim().startsWith('{')) {
      // NDJSON or JSON lines
      const lines = text.split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
      if (lines.length>1) raw = lines.map(JSON.parse);
      else raw = JSON.parse(text); // single JSON array or obj
      if (!Array.isArray(raw)) raw = [raw];
    } else if (name.endsWith('.json') || name.endsWith('.txt')) {
      const parsed = JSON.parse(text);
      raw = Array.isArray(parsed) ? parsed : [parsed];
    } else {
      // Try JSON as default
      const parsed = JSON.parse(text);
      raw = Array.isArray(parsed) ? parsed : [parsed];
    }
  } catch (err) {
    alert("Could not parse the file. Supported: JSON/NDJSON/CSV.\n\nError: " + err.message);
    return;
  }

  ingest(raw);
}

function parseCSV(text){
  // RFC4180-ish CSV with quotes
  const lines = text.replace(/\r/g,'').split('\n').filter(l=>l.length);
  const headerLine = lines.shift();
  const headers = headerLine.match(/(".*?"|[^",\s]+)(?=\s*,|\s*$)/g).map(s=>s.replace(/^"|"$/g,'').trim());
  return lines.map(line=>{
    const cols = line.match(/(".*?"|[^",\s]+)(?=\s*,|\s*$)/g)?.map(s=>s.replace(/^"|"$/g,''));
    const o={}; headers.forEach((h,i)=>o[h]=cols?.[i] ?? ""); return o;
  });
}

function ingest(raw){
  // Normalize → events: {ts,type,src,dst,action,msg,raw}
  events = raw.map((r)=> normalize(r)).filter(Boolean).sort((a,b)=>a.ts-b.ts);
  renderEvents();
  buildDashboards();
}

function normalize(r){
  // Timestamp
  const tsStr = r.ts || r.time || r["@timestamp"] || r.date || r.timestamp;
  const ts = tsStr ? new Date(tsStr).getTime() : Date.now();

  // Type detection heuristics
  let type = (r.type || r.event_type || r.category || '').toString().toLowerCase();
  if (!type) {
    if (r.request || r.uri || r.path || r.method) type = 'http';
    else if (/fail|success|login|auth/i.test(r.message||r.msg||'')) type = 'auth';
    else type = 'other';
  }

  const src = r.src || r.client_ip || r.ip || r.source || r.sip || r.remote_addr || '';
  const dst = r.dst || r.host || r.destination || r.dip || r.server || '';
  const action = (r.action || r.status || r.result || r.code || r.resp_code || '').toString();
  const msg = r.msg || r.message || r.request || r.uri || r.path || '';

  return { ts, type, src, dst, action, msg, raw: r };
}

function renderEvents(){
  eventsTableBody.innerHTML = events.map((e,i)=>`
    <tr>
      <td>${i+1}</td>
      <td>${new Date(e.ts).toLocaleString()}</td>
      <td>${e.type}</td>
      <td>${e.src||'-'}</td>
      <td>${e.dst||'-'}</td>
      <td>${e.action||'-'}</td>
      <td>${escapeHtml(e.msg||'')}</td>
    </tr>
  `).join('');
}

function buildDashboards(){
  // Event rate per minute
  const buckets = new Map();
  for(const e of events){
    const m = Math.floor(e.ts/60000)*60000;
    buckets.set(m, (buckets.get(m)||0)+1);
  }
  const sortedKeys = [...buckets.keys()].sort((a,b)=>a-b);
  const rateLabels = sortedKeys.map(t=> new Date(t).toLocaleTimeString());
  const rateVals = sortedKeys.map(t=> buckets.get(t));

  // Top source IPs
  const srcCount = {};
  for(const e of events){ if(e.src) srcCount[e.src]=(srcCount[e.src]||0)+1; }
  const topSrc = Object.entries(srcCount).sort((a,b)=>b[1]-a[1]).slice(0,10);
  const topSrcLabels = topSrc.map(x=>x[0]);
  const topSrcVals = topSrc.map(x=>x[1]);

  rateChart?.destroy();
  topSrcChart?.destroy();
  rateChart = new Chart(document.getElementById('rateChart').getContext('2d'),{
    type:'line',
    data:{ labels: rateLabels, datasets:[{ label:'Events/min', data: rateVals, tension:.3, fill:true }] },
    options:{ responsive:true, plugins:{legend:{labels:{color:'#0f172a'}}},
      scales:{ x:{ticks:{color:'#334155'}}, y:{ticks:{color:'#334155'}}}}
  });
  topSrcChart = new Chart(document.getElementById('topSrcChart').getContext('2d'),{
    type:'bar',
    data:{ labels: topSrcLabels, datasets:[{ label:'Events', data: topSrcVals }]},
    options:{ responsive:true, plugins:{legend:{labels:{color:'#0f172a'}}},
      scales:{ x:{ticks:{color:'#334155'}}, y:{ticks:{color:'#334155'}}}}
  });
}

function correlate(){
  alerts = [];
  const lines = rulesBox.value.split('\n').map(l=>l.trim()).filter(l=>l && !l.startsWith('//'));
  const helpers = makeHelpers();

  for(const e of events){
    // Provide helpers & severity setter
    const env = {
      e: augmentEvent(e, helpers),
      sev: (s)=>{ e._sev = (s||'info').toLowerCase(); return true; }
    };
    for(const line of lines){
      try{
        const res = Function('e','sev','"use strict"; return ('+line+');')(env.e, env.sev);
        if(res){
          alerts.push({
            when: e.ts,
            rule: line,
            severity: e._sev || 'info',
            summary: `${e.type} ${e.action||''} from ${e.src||'-'} to ${e.dst||'-'}`
          });
        }
      }catch(err){
        console.warn('Rule error:', err.message);
      }
    }
  }
  renderAlerts();
}

function makeHelpers(){
  // Precompute timestamps per IP for fast sliding-window counts
  const byIP = new Map();
  for(const e of events){
    if(!e.src) continue;
    let arr = byIP.get(e.src); if(!arr){ arr=[]; byIP.set(e.src, arr); }
    arr.push(e.ts);
  }
  for(const [,arr] of byIP) arr.sort((a,b)=>a-b);

  function countFromIP(ip, thresholdMs, ts){
    const arr = byIP.get(ip)||[];
    // count events within [ts - thresholdMs, ts]
    const start = ts - thresholdMs;
    let lo = lowerBound(arr, start);
    let hi = upperBound(arr, ts);
    return hi - lo; // raw count; rule can compare >= n
  }
  return { countFromIP };
}

function augmentEvent(e, helpers){
  return Object.assign({}, e, {
    countFromIP: (n, win)=> helpers.countFromIP(e.src, parseWindowMs(win), e.ts) >= n
  });
}

function parseWindowMs(s){
  const m = /^(\d+)\s*([smhd])$/i.exec(String(s||'').trim());
  if(!m) return 0;
  const n = +m[1];
  const unit = m[2].toLowerCase();
  return n * (unit==='s'?1000: unit==='m'?60000: unit==='h'?3600000: 86400000);
}

function lowerBound(arr, x){ let l=0,r=arr.length; while(l<r){const m=(l+r>>1); if(arr[m]<x) l=m+1; else r=m;} return l; }
function upperBound(arr, x){ let l=0,r=arr.length; while(l<r){const m=(l+r>>1); if(arr[m]<=x) l=m+1; else r=m;} return l; }

function renderAlerts(){
  alertsTableBody.innerHTML = alerts.map((a,i)=>`
    <tr>
      <td>${i+1}</td>
      <td>${new Date(a.when).toLocaleString()}</td>
      <td><code>${escapeHtml(a.rule)}</code></td>
      <td><span class="sev ${a.severity}">${a.severity}</span></td>
      <td>${escapeHtml(a.summary)}</td>
    </tr>
  `).join('');
}

function escapeHtml(s){ return s.replace(/[&<>"']/g, m=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m])); }
