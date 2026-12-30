'use strict';
const crypto=require('node:crypto');
let clientPromise;
async function client(){
  if(!clientPromise)clientPromise=(async()=>{
    const {createClient}=await import('@libsql/client');
    const db=createClient({url:process.env.TURSO_DATABASE_URL,authToken:process.env.TURSO_AUTH_TOKEN});
    await db.execute('CREATE TABLE IF NOT EXISTS sieve_progress_v1 (slot INTEGER PRIMARY KEY CHECK(slot=1), revision INTEGER NOT NULL, checkpoint TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    await db.execute('CREATE TABLE IF NOT EXISTS sieve_progress_v2 (slot INTEGER PRIMARY KEY CHECK(slot IN (1,2)), revision INTEGER NOT NULL, checkpoint TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    return db;
  })().catch(error=>{clientPromise=null;throw error;});
  return clientPromise;
}
function validate(d){
  const rev=d.revision,p=d.checkpoint;
  if(!Number.isSafeInteger(rev)||rev<0||rev>=Number.MAX_SAFE_INTEGER||!p||typeof p!=='object')throw Error('invalid checkpoint');
  const {steps,start,selected,speed}=p;
  if(!Number.isInteger(steps)||steps<0||steps>78498||!Number.isSafeInteger(start)||start<1||start>999999999901||(start-1)%100!==0||!(selected===null||Number.isSafeInteger(selected)&&selected>=start&&selected<=start+99)||![1,5,20,100,1000,10000].includes(speed))throw Error('invalid checkpoint');
  return {rev,checkpoint:{steps,start,selected,speed}};
}
const BIG_LIMIT=10n**40n;
function validBig(v){return typeof v==='string'&&/^[1-9][0-9]{0,40}$/.test(v)&&BigInt(v)<=BIG_LIMIT;}
function validateWide(d){
  const rev=d.revision,p=d.checkpoint;
  if(!Number.isSafeInteger(rev)||rev<0||rev>=Number.MAX_SAFE_INTEGER||!p||typeof p!=='object')throw Error('invalid checkpoint');
  const {steps,center,span,speed,tests}=p;
  const validCount=Number.isSafeInteger(steps)&&steps>=0 ||
    typeof steps==='string' && /^(0|[1-9][0-9]{0,20})$/.test(steps) && BigInt(steps)<=10n**20n;
  if(!validCount||!validBig(center)||!validBig(span)||BigInt(span)<100n||![1,5,20,100,1000,10000].includes(speed)||!Array.isArray(tests)||tests.length>100||tests.some(t=>!Array.isArray(t)||t.length!==2||!validBig(t[0])||!['prime','crossed','probable'].includes(t[1])))throw Error('invalid checkpoint');
  if(new Set(tests.map(t=>t[0])).size!==tests.length)throw Error('duplicate result');
  return {rev,checkpoint:{steps,center,span,speed,tests}};
}
const decode=row=>row?{revision:Number(row.revision),checkpoint:JSON.parse(row.checkpoint),updatedAt:Number(row.updated_at)}:{revision:0,checkpoint:null,updatedAt:null};
async function read(db,table,slot){return decode((await db.execute({sql:'SELECT revision,checkpoint,updated_at FROM '+table+' WHERE slot=?',args:[slot]})).rows[0]);}
// Dedicated append-only attempts. Only one active or accepted attempt per interval.
// Full runs are long-lived, independent assignments. A report is not a verified proof.
async function fullQueue(sql,d,now,bot){
 const ttl=7*86400000;
 const summary=async()=>{
  const counts=(await sql("SELECT count(*) AS reports,coalesce(sum(outcome='pass'),0) AS flagged FROM sieve_ll_v1 WHERE outcome IS NOT NULL"))[0];
  const active=await sql("SELECT p,until_ms,work,ticket FROM sieve_ll_v1 WHERE bot=? AND until_ms>? AND outcome IS NULL",bot,now);
  const running=(await sql("SELECT count(*) AS n FROM sieve_ll_v1 WHERE until_ms>? AND outcome IS NULL",now))[0].n;
  const recent=await sql("SELECT p,outcome,residue,method FROM sieve_ll_v1 WHERE outcome IS NOT NULL ORDER BY (outcome='pass') DESC,until_ms DESC LIMIT 8");
  return {counts,running,recent,job:active[0]||null};
 };
 if(d.action==='llclaim'){
  await sql("UPDATE sieve_ll_v1 SET bot=NULL,ticket=NULL,work=0 WHERE outcome IS NULL AND bot IS NOT NULL AND until_ms<=?",now);
  const take=()=>sql(`UPDATE OR IGNORE sieve_ll_v1 SET bot=?,ticket=?,until_ms=?,work=0
    WHERE p=(SELECT min(p) FROM sieve_ll_v1 WHERE bot IS NULL AND outcome IS NULL)
    AND bot IS NULL AND outcome IS NULL RETURNING p`,bot,crypto.randomUUID(),now+ttl);
  if(!(await sql("SELECT p FROM sieve_ll_v1 WHERE bot=? AND outcome IS NULL",bot)).length && !(await take()).length){
   // Existing verified blocks can be used without migrating or rewriting them.
   const rows=await sql("SELECT block,result FROM sieve_team_v1 t WHERE state='ok' AND t.block<16555 AND NOT EXISTS(SELECT 1 FROM sieve_ll_v1 q WHERE q.block=t.block) ORDER BY block LIMIT 1");
   if(rows.length){
    const {block,result}=rows[0],low=332192807+4096*block,high=Math.min(400000000,low+4095);
    const excluded=new Set(unpackHits(block,result).map(x=>x[0])),mark=new Uint8Array(high-low+1);
    for(let f=2;f*f<=high;f++)for(let i=(f-low%f)%f;i<mark.length;i+=f)mark[i]=1;
    const values=[];
    for(let i=0;i<mark.length;i++)if(!mark[i]&&!excluded.has(low+i))values.push(low+i);
    if(values.length)await sql('INSERT OR IGNORE INTO sieve_ll_v1(p,block) VALUES '+values.map(()=>'(?,?)').join(','),...values.flatMap(p=>[p,block]));
    await take();
   }
  }
 }else if(d.action!=='llstats'){
  const where=' WHERE p=? AND ticket=? AND bot=? AND outcome IS NULL AND until_ms>? RETURNING p';
  const args=[d.p,d.ticket,bot,now];
  let rows;
  if(d.action==='llrelease')rows=await sql('UPDATE sieve_ll_v1 SET bot=NULL,ticket=NULL,until_ms=0,work=0'+where,...args);
  else if(d.action==='llbeat')rows=await sql('UPDATE sieve_ll_v1 SET until_ms=?,work=max(work,?)'+where,now+ttl,d.work,...args);
  else if(d.action==='llreport')rows=await sql('UPDATE sieve_ll_v1 SET outcome=?,method=?,residue=?,until_ms=?,ticket=NULL'+where,d.outcome,d.method,d.residue,now,...args);
  if(!rows?.length)return {stale:true};
 }
 return summary();
}

// Map data contains only aggregate counts and short device labels. No tickets.
const pageSize=16640,wideLast=16555+Math.floor((60000000000-400000001)/4096);
const lowN=b=>b<16555?332192807+4096*b:400000001+4096*(b-16555);
const highN=b=>Math.min(b<16555?400000000:60000000000,lowN(b)+4095);
const blockN=p=>p<=400000000?Math.floor((p-332192807)/4096):16555+Math.floor((p-400000001)/4096);
// A proper divisor is q=2*k*p+1. Store only the index in the block
// (12 bits) and k-1 (8 bits); both p and q are recovered exactly.
function packHits(b,hits){
 const wide=hits.some(([p,q])=>(q-1)/(2*p)>256),stride=wide?4:3,scale=wide?65536:256;
 const a=Buffer.alloc(hits.length*stride),lo=lowN(b);
 for(let i=0;i<hits.length;i++){
  const [p,q]=hits[i],offset=p-lo,k=(q-1)/(2*p);
  if(!Number.isInteger(offset)||offset<0||p>highN(b)||!Number.isInteger(k)||k<1||k>scale)throw Error('invalid proof');
  a.writeUIntLE(offset*scale+k-1,stride*i,stride);
 }
 return (wide?'b2:':'b1:')+a.toString('base64');
}
function unpackHits(b,value){
 if(!/^b[12]:/.test(value))return JSON.parse(value);
 const stride=value.startsWith('b2:')?4:3,scale=stride===4?65536:256;
 const a=Buffer.from(value.slice(3),'base64'),lo=lowN(b),out=[];
 if(a.length%stride)throw Error('invalid packed proof');
 for(let i=0;i<a.length;i+=stride){
  const n=a.readUIntLE(i,stride),p=lo+Math.floor(n/scale),k=n%scale+1;
  if(p>highN(b))throw Error('invalid packed index');
  out.push([p,2*k*p+1]);
 }
 return out;
}
let snapshot;
async function atlas(sql,now,last,offset=0){
 if(snapshot?.offset===offset && snapshot.last===last && now-snapshot.time<5000)return snapshot.data;
 const data=(async()=>{
  const cells=Buffer.alloc((last-offset+1)*2);
  const blocks=await sql("SELECT block,units,removed FROM sieve_team_v1 WHERE state='ok' AND block BETWEEN ? AND ?",offset,last);
  let units=0,removed=0;
  for(const row of blocks){
   cells.writeUInt16LE(1+Number(row.units)-Number(row.removed),(row.block-offset)*2);
   units+=Number(row.units);removed+=Number(row.removed);
  }
  const recent=await sql(`SELECT substr(bot,1,8) AS label,
    sum(CASE WHEN state='ok' THEN units ELSE 0 END) AS count,
    sum(state='ok') AS finished, sum(state='busy') AS leases,
    min(CASE WHEN state='busy' THEN block END) AS block
    FROM sieve_team_v1 WHERE (state='busy' AND until_ms>?) OR
    (state='ok' AND started+elapsed>?) GROUP BY bot ORDER BY leases DESC,count DESC LIMIT 64`,now,now-60000);
  const refined=await sql("SELECT substr(bot,1,8) AS label,sum(checked) AS count,sum(removed) AS removed,count(*) AS finished FROM (SELECT bot,checked,removed FROM sieve_refine_v1 WHERE state='ok' AND until_ms-300000+elapsed>? UNION ALL SELECT bot,checked,removed FROM sieve_deep_v1 WHERE state='ok' AND until_ms-300000+elapsed>?) GROUP BY bot LIMIT 64",now-60000,now-60000);
  const busy=await sql("SELECT block FROM sieve_team_v1 WHERE state='busy' AND until_ms>? LIMIT 256",now);
  const long=await sql("SELECT substr(bot,1,8) AS label,p,work FROM sieve_ll_v1 WHERE outcome IS NULL AND work>0 AND until_ms>? LIMIT 32",now+7*86400000-90000);
  return {offset,last,cells:cells.toString('base64'),units,removed,blocks:blocks.length,recent,refined,busy:busy.map(x=>x.block),long};
 })();
 snapshot={offset,last,time:now,data};
 try{return await data;}catch(e){if(snapshot?.data===data)snapshot=null;throw e;}
}

// Room calculations are isolated from the legacy block and LL queues.
const ROOM_LIMIT=16384, ROOM_RANGE=4096, ROOM_BLOCKS=262144, ROOM_PARTS=8;
function primeExponent(p){if(p<2)return false;for(let d=2;d*d<=p;d++)if(p%d===0)return false;return true;}
function roomProduct(p,r,slot){
 const bits=BigInt(p),m=(1n<<bits)-1n,w=BigInt(Math.ceil(p/ROOM_PARTS)),shift=w*BigInt(slot);
 const limb=(r>>shift)&((1n<<w)-1n);
 return ((r*limb)<<shift)%m;
}
async function room(db,sql,d,now){
 const {p,bot,kind='factor'}=d;
 if(d.action==='roommarks'){
  return {marks:(await sql("SELECT p,kind,verdict,factor FROM sieve_room_v1 WHERE p BETWEEN ? AND ? AND verdict IN ('prime','composite')",p,p+4095)).map(r=>({p:r.p,verdict:r.verdict,factor:r.factor}))};
 }
 if(!primeExponent(p))return {verdict:'composite',reason:'指数が合成数'};
 if(kind==='square'&&p>ROOM_LIMIT)return {unsupported:true};
 const definitive=(await sql("SELECT verdict,factor FROM sieve_room_v1 WHERE p=? AND kind<>? AND verdict<>'pending' LIMIT 1",p,kind))[0];
 if(definitive&&d.action!=='roomleave')return {...definitive,p,kind,devices:0,checked:0,step:0,total:kind==='square'?p-2:ROOM_BLOCKS,jobs:[]};
 const key=[p,kind],query=(q,...args)=>({sql:q,args});
 const state=async()=>(await sql('SELECT * FROM sieve_room_v1 WHERE p=? AND kind=?',...key))[0];
 if(d.action==='roomleave'){
  await db.batch([query('DELETE FROM sieve_room_member_v1 WHERE p=? AND kind=? AND bot=?',...key,bot),query("UPDATE sieve_room_task_v1 SET bot=NULL,ticket=NULL,until_ms=0 WHERE p=? AND kind=? AND bot=? AND value IS NULL",...key,bot)],'write');
  return {left:true};
 }
 await sql('INSERT OR IGNORE INTO sieve_room_v1(p,kind,step,r,verdict) VALUES(?,?,0,?,?)',...key,'4',p===2?'prime':'pending');
 if(d.action!=='roomstat')await sql('INSERT INTO sieve_room_member_v1(p,kind,bot,seen) VALUES(?,?,?,?) ON CONFLICT(p,kind,bot) DO UPDATE SET seen=excluded.seen',...key,bot,now);
 if(d.action==='roomdone'||d.action==='roomnext'){
  const s=await state();
  if(s.verdict==='pending'&&s.step===d.step){
   const tasks=await sql('SELECT slot,ticket FROM sieve_room_task_v1 WHERE p=? AND kind=? AND step=? AND bot=? AND until_ms>? AND value IS NULL',...key,s.step,bot,now);
   const accepted=d.items.filter(i=>tasks.some(t=>t.slot===i.slot&&t.ticket===i.ticket));
   const updates=[];
   for(const i of accepted){
    let value;
    if(kind==='factor'){
     if(!i.good){updates.push(query('UPDATE sieve_room_task_v1 SET until_ms=0 WHERE p=? AND kind=? AND step=? AND slot=? AND ticket=? AND value IS NULL',...key,s.step,i.slot,i.ticket));continue;}
     value=i.factor||'0';
    }else{
     const expected=roomProduct(p,BigInt('0x'+s.r),i.slot).toString(16);
     if(expected!==i.value){updates.push(query('UPDATE sieve_room_task_v1 SET until_ms=0 WHERE p=? AND kind=? AND step=? AND slot=? AND ticket=? AND value IS NULL',...key,s.step,i.slot,i.ticket));continue;}
     value=expected;
    }
    updates.push(query('UPDATE sieve_room_task_v1 SET value=? WHERE p=? AND kind=? AND step=? AND slot=? AND ticket=? AND value IS NULL',value,...key,s.step,i.slot,i.ticket));
    if(kind==='factor'&&value!=='0')updates.push(query("UPDATE sieve_room_v1 SET verdict='composite',factor=? WHERE p=? AND kind=? AND verdict='pending'",value,...key));
   }
   if(updates.length)await db.batch(updates,'write');
   if(kind==='square'){
    const rows=await sql('SELECT value FROM sieve_room_task_v1 WHERE p=? AND kind=? AND step=? AND value IS NOT NULL',...key,s.step);
    if(rows.length===ROOM_PARTS){
     const m=(1n<<BigInt(p))-1n;
     const r=(rows.reduce((a,x)=>a+BigInt('0x'+x.value),0n)-2n+m)%m,step=s.step+1;
     await sql("UPDATE sieve_room_v1 SET step=?,r=?,verdict=? WHERE p=? AND kind=? AND step=? AND verdict='pending'",step,r.toString(16),step===p-2?(r===0n?'prime':'composite'):'pending',...key,s.step);
     // Completed rounds are represented by the persisted residue and step.
     await sql('DELETE FROM sieve_room_task_v1 WHERE p=? AND kind=? AND step<?',...key,step);
    }
   }
  }
 }
 let s=await state(),jobs=[];
 if((d.action==='roomclaim'||d.action==='roomnext')&&s.verdict==='pending'){
  const max=kind==='square'?ROOM_PARTS:ROOM_BLOCKS;
  const count=Math.max(1,Math.min(kind==='square'?ROOM_PARTS:16,d.size||1));
  // Reuse expired slots first, and reserve new disjoint slots atomically.
  const old=await sql('SELECT slot,ticket FROM sieve_room_task_v1 WHERE p=? AND kind=? AND step=? AND bot=? AND until_ms>? AND value IS NULL ORDER BY slot',...key,s.step,bot,now);
  const rows=old.length?old:await sql(`WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<15),
  next(n) AS (SELECT COALESCE(MAX(slot)+1,0) FROM sieve_room_task_v1 WHERE p=? AND kind=? AND step=?),
  candidates(slot) AS (SELECT slot FROM sieve_room_task_v1 WHERE p=? AND kind=? AND step=? AND value IS NULL AND until_ms<=?
    UNION SELECT n+i FROM next,seq)
  INSERT INTO sieve_room_task_v1(p,kind,step,slot,bot,ticket,until_ms)
  SELECT ?,?,?,slot,?,lower(hex(randomblob(18))),? FROM candidates WHERE slot<? ORDER BY slot LIMIT ?
  ON CONFLICT(p,kind,step,slot) DO UPDATE SET bot=excluded.bot,ticket=excluded.ticket,until_ms=excluded.until_ms
  WHERE sieve_room_task_v1.value IS NULL AND sieve_room_task_v1.until_ms<=?
  RETURNING slot,ticket`,...key,s.step,...key,s.step,now,...key,s.step,bot,now+120000,max,count,now);
  jobs=rows.map(r=>({slot:Number(r.slot),ticket:r.ticket}));
 }
 const counts=(await sql('SELECT count(*) AS checked FROM sieve_room_task_v1 WHERE p=? AND kind=? AND step=? AND value IS NOT NULL'+(kind==='factor'?" AND value='0'":""),...key,s.step))[0];
 const peers=await sql(`SELECT substr(m.bot,1,8) AS label,m.bot=? AS mine,
 (SELECT count(*) FROM sieve_room_task_v1 t WHERE t.p=m.p AND t.kind=m.kind AND t.step=? AND t.bot=m.bot AND t.value IS NULL AND t.until_ms>?) AS active,
 (SELECT count(*) FROM sieve_room_task_v1 t WHERE t.p=m.p AND t.kind=m.kind AND t.step=? AND t.bot=m.bot AND t.value IS NOT NULL) AS done
 FROM sieve_room_member_v1 m WHERE m.p=? AND m.kind=? AND m.seen>? ORDER BY mine DESC,m.seen DESC LIMIT 16`,bot,s.step,now,s.step,...key,now-120000);
 const devices=(await sql('SELECT count(*) AS n FROM sieve_room_member_v1 WHERE p=? AND kind=? AND seen>?',...key,now-120000))[0].n;
 return {p,kind,step:s.step,verdict:s.verdict,factor:s.factor,checked:counts.checked,devices,peers,jobs,r:kind==='square'&&jobs.length?s.r:undefined,total:kind==='square'?p-2:ROOM_BLOCKS};
}

// Aggregate only verified blocks. Individual room proofs may overlap prior exclusions.
async function candidates(sql,d,now,last){
 const offset=d.wide?Math.floor(d.block/pageSize)*pageSize:0;
 const start=lowN(offset),end=highN(last);
 const base=await atlas(sql,now,last,offset),cells=Buffer.from(base.cells,'base64');
 const marks=await sql("SELECT p,verdict FROM sieve_room_v1 WHERE p BETWEEN ? AND ? AND verdict IN ('prime','composite')",start,end);
 const byBlock=new Map(),gold=new Set();
 for(const {p,verdict} of marks){
  const b=blockN(p);
  if(!byBlock.has(b))byBlock.set(b,new Set());
  byBlock.get(b).add(p);
  if(verdict==='prime')gold.add(p);
 }
 const count=b=>cells.readUInt16LE(2*(b-offset));
 const exclusions=new Map(),primes=[];
 const keys=[...byBlock.keys()];
 for(let i=0;i<keys.length;i+=64){
  const ids=keys.slice(i,i+64);
  const rows=await sql("SELECT block,result FROM sieve_team_v1 WHERE state='ok' AND block IN ("+ids.map(()=>'?').join(',')+")",...ids);
  for(const row of rows){
   const b=row.block,removed=new Set(unpackHits(b,row.result).map(x=>x[0]));
   exclusions.set(b,removed);
   if(!count(b))continue;
   let remaining=count(b)-1;
   for(const p of byBlock.get(b))if(!removed.has(p)){
    remaining--;removed.add(p);
    if(gold.has(p))primes.push(p);
   }
   if(remaining<0)throw Error('invalid remaining count');
   cells.writeUInt16LE(1+remaining,2*(b-offset));
  }
 }
 let b=d.block;
 while(b>=offset&&b<=last&&count(b)===1)b+=d.direction;
 if(b<offset||b>last)return {end:true,next:b};
 if(!count(b))return {missing:true};
 if(!exclusions.has(b)){
  const row=(await sql("SELECT result FROM sieve_team_v1 WHERE block=? AND state='ok'",b))[0];
  if(!row)return {missing:true};
  exclusions.set(b,new Set(unpackHits(b,row.result).map(x=>x[0])));
 }
 const lo=lowN(b),hi=highN(b),flags=new Uint8Array(hi-lo+1),blue=[];
 for(let f=2;f*f<=hi;f++)for(let i=(f-lo%f)%f;i<flags.length;i+=f)flags[i]=1;
 for(let i=0;i<flags.length;i++)if(!flags[i]&&!exclusions.get(b).has(lo+i))blue.push(lo+i);
 if(blue.length!==count(b)-1)throw Error('candidate count mismatch');
 return {offset,last,block:b,blue,primes:primes.sort((a,b)=>a-b),cells:cells.toString('base64'),verified:base.blocks};
}

// A page contains 32×32 blocks. Bit i stores the result for prime exponent i
// within the block, in ascending order, just like the table.
let overviewCache;
const dotCache=new Map();
async function dotOverview(sql,now){
 if(overviewCache&&now-overviewCache.time<15000)return overviewCache.data;
 const data=(async()=>{
  const rows=await sql("SELECT page,n,reds>0 AS red,blues>0 AS blue,units,removed FROM sieve_page_counter_v1 WHERE n>0");
  const top=(await sql("SELECT max(block) AS top FROM sieve_team_v1 WHERE state='ok'"))[0].top??-1;
  const a=Buffer.alloc((1+(wideLast>>10))*2);
  for(const r of rows)a.writeUInt16LE(r.n+2048*r.red+4096*r.blue,2*r.page);
  return {pages:a.toString('base64'),blocks:rows.reduce((n,r)=>n+r.n,0),units:rows.reduce((n,r)=>n+r.units,0),removed:rows.reduce((n,r)=>n+r.removed,0),top};
 })();
 overviewCache={time:now,data};
 try{return await data;}catch(e){overviewCache=null;throw e;}
}
async function dotPage(sql,now,page){
 if(!Number.isInteger(page)||page<0||page>(wideLast>>10))throw Error('invalid dot page');
 const cached=dotCache.get(page);
 if(cached&&now-cached.time<30000)return cached.data;
 const data=(async()=>{
  const first=page*1024,last=Math.min(first+1023,wideLast);
  const rows=await sql("SELECT block,units,result FROM sieve_team_v1 WHERE state='ok' AND block BETWEEN ? AND ? ORDER BY block",first,last);
  const marks=await sql("SELECT p,verdict FROM sieve_room_v1 WHERE verdict IN ('composite','prime') AND p BETWEEN ? AND ?",lowN(first),highN(last));
  const other=new Map(marks.map(m=>[m.p,m.verdict]));
  const bits=Buffer.alloc(34*1024),gold=[],overflow={};
  if(rows.length){
   const lo=lowN(first),hi=highN(last),flags=new Uint8Array(hi-lo+1),small=new Uint8Array(Math.floor(Math.sqrt(hi))+1);
   for(let f=2;f<small.length;f++)if(!small[f]){
    for(let j=f*f;j<small.length;j+=f)small[j]=1;
    for(let j=(f-lo%f)%f;j<flags.length;j+=f)flags[j]=1;
   }
   for(const row of rows){
    const base=(row.block-first)*34,removed=new Set(unpackHits(row.block,row.result).map(v=>v[0]));
    let i=0;
    for(let p=lowN(row.block),end=highN(row.block);p<=end;p++)if(!flags[p-lo]){
     if(i<256){
      if(removed.has(p)||other.get(p)==='composite')bits[base+2+(i>>3)]|=1<<(i%8);
      if(other.get(p)==='prime')gold.push((row.block-first)*256+i);
     }else{
      const extra=overflow[row.block-first]??=[];
      extra.push(other.get(p)==='prime'?1:removed.has(p)||other.get(p)==='composite'?2:0);
     }
     i++;
    }
    if(i!==row.units)throw Error('invalid exponent count');
    bits.writeUInt16LE(Math.min(256,i),base);
   }
  }
  return {pixels:bits.toString('base64'),gold,overflow,count:rows.length};
 })();
 dotCache.delete(page);dotCache.set(page,{time:now,data});
 if(dotCache.size>32)dotCache.delete(dotCache.keys().next().value);
 try{return await data;}catch(e){dotCache.delete(page);throw e;}
}

// Materialized counters: initialize once from exact saved rows, then update
// in the same transaction as each source row. Never replace proof records.
async function ensureCounters(db){
 const page='sieve_page_counter_v1',bots='sieve_bot_counter_v1',meta='sieve_counter_meta_v1';
 await db.execute(`CREATE TABLE IF NOT EXISTS ${meta}(version INTEGER PRIMARY KEY)`);
 if((await db.execute(`SELECT version FROM ${meta} WHERE version=1`)).rows.length)return;
 const query=[];
 const add=sql=>query.push({sql,args:[]});
 add(`CREATE TABLE IF NOT EXISTS ${page}(page INTEGER PRIMARY KEY,n INTEGER NOT NULL,units INTEGER NOT NULL,removed INTEGER NOT NULL,reds INTEGER NOT NULL,blues INTEGER NOT NULL)`);
 add(`CREATE TABLE IF NOT EXISTS ${bots}(bot TEXT PRIMARY KEY,units INTEGER NOT NULL,removed INTEGER NOT NULL,good INTEGER NOT NULL,bad INTEGER NOT NULL,ms INTEGER NOT NULL,timedUnits INTEGER NOT NULL)`);
 add(`INSERT INTO ${page} SELECT block>>10,count(*),sum(units),sum(removed),sum(removed>0),sum(units>removed) FROM sieve_team_v1 WHERE state='ok' AND NOT EXISTS(SELECT 1 FROM ${meta} WHERE version=1) GROUP BY block>>10`);
 add(`INSERT INTO ${bots} SELECT bot,sum(units),sum(removed),sum(state='ok'),sum(state='bad'),sum(CASE WHEN state='ok' AND started>0 THEN elapsed ELSE 0 END),sum(CASE WHEN state='ok' AND started>0 THEN units ELSE 0 END) FROM sieve_team_v1 WHERE state IN ('ok','bad') AND NOT EXISTS(SELECT 1 FROM ${meta} WHERE version=1) GROUP BY bot`);
 const delta=(r,sign)=>`
 INSERT INTO ${page}(page,n,units,removed,reds,blues)
 SELECT ${r}.block>>10,${sign},${sign}*${r}.units,${sign}*${r}.removed,${sign}*(${r}.removed>0),${sign}*(${r}.units>${r}.removed) WHERE ${r}.state='ok'
 ON CONFLICT(page) DO UPDATE SET n=n+excluded.n,units=units+excluded.units,removed=removed+excluded.removed,reds=reds+excluded.reds,blues=blues+excluded.blues;
 INSERT INTO ${bots}(bot,units,removed,good,bad,ms,timedUnits)
 SELECT ${r}.bot,${sign}*${r}.units,${sign}*${r}.removed,${sign}*(${r}.state='ok'),${sign}*(${r}.state='bad'),
 ${sign}*(CASE WHEN ${r}.state='ok' AND ${r}.started>0 THEN ${r}.elapsed ELSE 0 END),${sign}*(CASE WHEN ${r}.state='ok' AND ${r}.started>0 THEN ${r}.units ELSE 0 END) WHERE ${r}.state IN ('ok','bad')
 ON CONFLICT(bot) DO UPDATE SET units=units+excluded.units,removed=removed+excluded.removed,good=good+excluded.good,bad=bad+excluded.bad,ms=ms+excluded.ms,timedUnits=timedUnits+excluded.timedUnits;`;
 add(`CREATE TRIGGER IF NOT EXISTS sieve_counter_insert_v1 AFTER INSERT ON sieve_team_v1 WHEN NEW.state IN ('ok','bad') BEGIN ${delta('NEW',1)} END`);
 add(`CREATE TRIGGER IF NOT EXISTS sieve_counter_update_v1 AFTER UPDATE OF state,units,removed,bot,block,started,elapsed ON sieve_team_v1 WHEN OLD.state IN ('ok','bad') OR NEW.state IN ('ok','bad') BEGIN ${delta('OLD',-1)} ${delta('NEW',1)} END`);
 add(`CREATE TRIGGER IF NOT EXISTS sieve_counter_delete_v1 AFTER DELETE ON sieve_team_v1 WHEN OLD.state IN ('ok','bad') BEGIN ${delta('OLD',-1)} END`);
 add("CREATE TABLE IF NOT EXISTS sieve_refine_counter_v1(stage INTEGER PRIMARY KEY,blocks INTEGER NOT NULL,checked INTEGER NOT NULL,removed INTEGER NOT NULL)");
 for(const [stage,table] of [[1,'sieve_refine_v1'],[2,'sieve_deep_v1']]){
  add(`INSERT INTO sieve_refine_counter_v1 SELECT ${stage},count(*),coalesce(sum(checked),0),coalesce(sum(removed),0) FROM ${table} WHERE state='ok' HAVING NOT EXISTS(SELECT 1 FROM ${meta} WHERE version=1)`);
  const change=(r,sign)=>`UPDATE sieve_refine_counter_v1 SET blocks=blocks+${sign},checked=checked+${sign}*${r}.checked,removed=removed+${sign}*${r}.removed WHERE stage=${stage} AND ${r}.state='ok';`;
  add(`CREATE TRIGGER IF NOT EXISTS sieve_refine_counter_ins_${stage} AFTER INSERT ON ${table} WHEN NEW.state='ok' BEGIN ${change('NEW',1)} END`);
  add(`CREATE TRIGGER IF NOT EXISTS sieve_refine_counter_upd_${stage} AFTER UPDATE OF state,checked,removed ON ${table} WHEN OLD.state='ok' OR NEW.state='ok' BEGIN ${change('OLD',-1)} ${change('NEW',1)} END`);
  add(`CREATE TRIGGER IF NOT EXISTS sieve_refine_counter_del_${stage} AFTER DELETE ON ${table} WHEN OLD.state='ok' BEGIN ${change('OLD',-1)} END`);
 }
 add(`INSERT OR IGNORE INTO ${meta}(version) VALUES(1)`);
 await db.batch(query,'write');
}

let teamReady,blockedUntil=0,readable=false;
const timedStats=new Map();
async function cachedStat(key,now,ttl,load){
 const old=timedStats.get(key);
 if(old&&now-old.time<ttl)return old.data;
 const data=Promise.resolve().then(load);
 timedStats.set(key,{time:now,data});
 try{return await data;}catch(e){if(timedStats.get(key)?.data===data)timedStats.delete(key);throw e;}
}
// Search a bounded window for holes, progressing round-robin. New blocks
// come from the indexed high-water mark. The unique active-block index
// still prevents overlapping leases, including across concurrent requests.
const leaseCursor=new Map();
async function reserveBlocks(sql,now,bot,maxBlock,size,cap){
 await sql("UPDATE sieve_team_v1 SET state='expired' WHERE state='busy' AND until_ms<=?",now);
 const top=Number((await sql("SELECT COALESCE(MAX(block),-1) AS top FROM sieve_team_v1 WHERE block<=?",maxBlock))[0].top);
 const start=Math.min(leaseCursor.get(maxBlock)||0,Math.max(0,top));
 const end=Math.min(top,start+511);
 leaseCursor.set(maxBlock,end>=top?0:end+1);
 const jobs=await sql(`WITH RECURSIVE scan(n) AS (SELECT ? WHERE ?<=? UNION ALL SELECT n+1 FROM scan WHERE n<?),
 fresh(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM fresh WHERE i<11),
 candidates(n) AS (
 SELECT n FROM scan WHERE NOT EXISTS(SELECT 1 FROM sieve_team_v1 b WHERE b.block=n AND b.state IN ('busy','ok'))
 UNION ALL SELECT (SELECT COALESCE(MAX(block),-1) FROM sieve_team_v1 WHERE block<=?)+1+i FROM fresh)
 INSERT OR IGNORE INTO sieve_team_v1(block,bot,ticket,started,until_ms,state)
 SELECT n,?,lower(hex(randomblob(18))),?,?,'busy' FROM candidates
 WHERE n<=? ORDER BY n LIMIT (SELECT max(0,min(?,?-count(*))) FROM sieve_team_v1 WHERE state='busy' AND bot=?)
 RETURNING block,ticket`,start,start,end,end,maxBlock,bot,now,now+180000,maxBlock,size,cap,bot);
 return jobs.sort((a,b)=>a.block-b.block);
}
const refineCursor=new Map();
async function team(db,d){
 if(!d||!/^[a-f0-9]{32}$/.test(d.bot))throw Error('bot');
 if(Date.now()>=blockedUntil&&!teamReady)teamReady=(async()=>{
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_room_v1(p INTEGER NOT NULL,kind TEXT NOT NULL,step INTEGER NOT NULL,r TEXT NOT NULL,verdict TEXT NOT NULL,factor TEXT,PRIMARY KEY(p,kind))");
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_room_task_v1(p INTEGER NOT NULL,kind TEXT NOT NULL,step INTEGER NOT NULL,slot INTEGER NOT NULL,bot TEXT,ticket TEXT,until_ms INTEGER NOT NULL DEFAULT 0,value TEXT,PRIMARY KEY(p,kind,step,slot))");
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_room_member_v1(p INTEGER NOT NULL,kind TEXT NOT NULL,bot TEXT NOT NULL,seen INTEGER NOT NULL,PRIMARY KEY(p,kind,bot))");
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_number_v1(num INTEGER PRIMARY KEY,bot TEXT UNIQUE NOT NULL)");
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_resume_v1(stage INTEGER,block INTEGER,partial TEXT NOT NULL,PRIMARY KEY(stage,block))");
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_fleet_v1(bot TEXT PRIMARY KEY, score INTEGER NOT NULL, lanes INTEGER NOT NULL, willing INTEGER NOT NULL, seen INTEGER NOT NULL)");
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_ll_v1(p INTEGER PRIMARY KEY, block INTEGER NOT NULL, bot TEXT, ticket TEXT, until_ms INTEGER DEFAULT 0,work INTEGER DEFAULT 0, outcome TEXT, method TEXT, residue TEXT)");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_ll_block ON sieve_ll_v1(block)");
  await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS sieve_ll_bot ON sieve_ll_v1(bot) WHERE outcome IS NULL AND bot IS NOT NULL");
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_team_v1(id INTEGER PRIMARY KEY, block INTEGER NOT NULL, bot TEXT NOT NULL, ticket TEXT NOT NULL UNIQUE, started INTEGER NOT NULL, until_ms INTEGER NOT NULL, state TEXT NOT NULL, units INTEGER DEFAULT 0, removed INTEGER DEFAULT 0, elapsed INTEGER DEFAULT 0, result TEXT)");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_team_block ON sieve_team_v1(block)");
  await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS sieve_team_claim ON sieve_team_v1(block) WHERE state IN ('busy','ok')");
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_refine_v1(block INTEGER PRIMARY KEY, bot TEXT NOT NULL,ticket TEXT NOT NULL,until_ms INTEGER NOT NULL,state TEXT NOT NULL,checked INTEGER DEFAULT 0,removed INTEGER DEFAULT 0,elapsed INTEGER DEFAULT 0)");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_refine_state ON sieve_refine_v1(state,until_ms)");
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_deep_v1(block INTEGER PRIMARY KEY, bot TEXT NOT NULL,ticket TEXT NOT NULL,until_ms INTEGER NOT NULL,state TEXT NOT NULL,checked INTEGER DEFAULT 0,removed INTEGER DEFAULT 0,elapsed INTEGER DEFAULT 0)");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_deep_state ON sieve_deep_v1(state,until_ms)");

  await db.execute("CREATE INDEX IF NOT EXISTS sieve_team_expiry ON sieve_team_v1(state,until_ms)");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_team_state_block ON sieve_team_v1(state,block)");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_team_bot_state ON sieve_team_v1(bot,state)");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_team_recent_ok ON sieve_team_v1(started+elapsed) WHERE state='ok'");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_refine_bot_state ON sieve_refine_v1(bot,state)");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_deep_bot_state ON sieve_deep_v1(bot,state)");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_refine_recent_ok ON sieve_refine_v1(until_ms-300000+elapsed) WHERE state='ok'");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_deep_recent_ok ON sieve_deep_v1(until_ms-300000+elapsed) WHERE state='ok'");
  await ensureCounters(db);
 })().catch(e=>{teamReady=null;throw e});
 try{await teamReady;}catch(e){
  if(e.code!=='BLOCKED')throw e;
  if(Date.now()>=blockedUntil){
   blockedUntil=Date.now()+60000;
   readable=false;
   try{await db.execute('SELECT block FROM sieve_team_v1 LIMIT 1');readable=true;}
   catch(err){console.warn('sieve read probe',String(err.code).replace(/[^A-Z_]/g,''));}
   console.warn('sieve existing tables readable',readable);
  }
 }
 const limited=Date.now()<blockedUntil;
 if(limited&&(!readable||!['candidates','read','reds','redlist','pixels','tiles','roommarks','atlas'].includes(d.action)||d.owner)){
  throw Object.assign(Error('blocked'),{code:'BLOCKED'});
 }
 const sql=async(sql,...args)=>(await db.execute({sql,args})).rows;
 const now=Date.now(),bot=d.bot,maxBlock=d.wide?wideLast:16554;
 const offset=d.wide?Math.floor((d.block||0)/pageSize)*pageSize:0;
 const pageLast=Math.min(maxBlock,offset+pageSize-1);
 const stage=d.stage===2?2:1,rt=stage===2?'sieve_deep_v1':'sieve_refine_v1';
 // Public numbers are stable. Never return device keys or reservation tokens here.
 if(limited&&d.action==='redlist'){
  const top=(await sql("SELECT coalesce(max(block),-1) AS top FROM sieve_team_v1 WHERE state='ok'"))[0].top;
  return {owners:[],top,limited:true};
 }
 if(d.action==='crew'||d.action==='redlist'){
  if(d.action==='redlist'){
   await sql(`INSERT OR IGNORE INTO sieve_number_v1(bot)
    SELECT bot FROM sieve_team_v1 WHERE state='ok'
    UNION SELECT bot FROM sieve_refine_v1 WHERE state='ok'
    UNION SELECT bot FROM sieve_deep_v1 WHERE state='ok'`);
  }
  const me=(await sql('SELECT num FROM sieve_number_v1 WHERE bot=?',bot))[0]?.num;
  if(d.action==='redlist'){
   const owners=await sql(`SELECT num FROM sieve_number_v1 ORDER BY num`);
   const top=(await sql("SELECT coalesce(max(block),-1) AS top FROM sieve_team_v1 WHERE state='ok'"))[0].top;
   return {me,owners,top};
  }
  const active=await sql(`SELECT n.num,r.block FROM ${rt} r JOIN sieve_number_v1 n ON n.bot=r.bot WHERE r.state='busy' AND r.until_ms>? ORDER BY n.num LIMIT 500`,now);
  return {me,active};
 }
 if(d.action==='reds'){
  if(d.rooms){
   const rows=await sql("SELECT p,kind,factor FROM sieve_room_v1 WHERE verdict='composite' AND p>? ORDER BY p LIMIT 128",d.after);
   return {rows,next:rows.length===128?rows.at(-1).p:null};
  }
  const rows=await sql(limited?`SELECT block,result,removed FROM sieve_team_v1 WHERE state='ok' AND block>? AND block<=? AND removed>0 ORDER BY block LIMIT 96`:`SELECT t.block,t.result,t.removed,n.num AS a,n1.num AS b,n2.num AS c
    FROM sieve_team_v1 t LEFT JOIN sieve_refine_v1 r ON r.block=t.block AND r.state='ok'
    LEFT JOIN sieve_deep_v1 s ON s.block=t.block AND s.state='ok'
    LEFT JOIN sieve_number_v1 n ON n.bot=t.bot LEFT JOIN sieve_number_v1 n1 ON n1.bot=r.bot LEFT JOIN sieve_number_v1 n2 ON n2.bot=s.bot
    WHERE t.state='ok' AND t.block>? AND t.block<=? AND t.removed>0 ORDER BY t.block LIMIT 96`,d.after,d.top);
  const records=[];
  for(const row of rows){
   const hits=unpackHits(row.block,row.result);
   if(hits.length!==row.removed)throw Error('count mismatch');
   const groups=new Map();
   for(const hit of hits){
    const k=(hit[1]-1)/(2*hit[0]),num=(k<=256?row.a:k<=1024?row.b:row.c)||0;
    if(d.owner&&d.owner!==num)continue;
    if(!groups.has(num))groups.set(num,[]);
    groups.get(num).push(hit);
   }
   for(const [num,a] of groups)records.push([row.block,num,packHits(row.block,a),a.length]);
  }
  return {records,next:rows.length===96?rows.at(-1).block:null};
 }
 if(d.action==='refinepulse'){
  if(d.tickets.length)await sql(`UPDATE ${rt} SET until_ms=? WHERE bot=? AND state='busy' AND ticket IN (${d.tickets.map(()=>'?').join(',')})`,now+90000,bot,...d.tickets);
  return {ok:true};
 }
 if(d.action==='refinepause'){
  // Only gateway-verified chunks may be carried over. A stale owner cannot release a new lease.
  if(!d.good)return {mismatch:true};
  const saved=await db.batch([
   {sql:`INSERT INTO sieve_resume_v1(stage,block,partial) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM ${rt} WHERE block=? AND bot=? AND ticket=? AND state='busy') ON CONFLICT(stage,block) DO UPDATE SET partial=excluded.partial`,args:[stage,d.block,JSON.stringify(d.partial),d.block,bot,d.ticket]},
   {sql:`DELETE FROM ${rt} WHERE block=? AND bot=? AND ticket=? AND state='busy'`,args:[d.block,bot,d.ticket]}
  ],'write');
  return {saved:!!saved[1].rowsAffected};
 }
 if(d.action==='refinestats'){
  const r=(await sql('SELECT blocks,checked,removed FROM sieve_refine_counter_v1 WHERE stage=?',stage))[0];
  return r;
 }
 if(d.action==='refineclaim'){
  await sql('INSERT OR IGNORE INTO sieve_number_v1(bot) VALUES(?)',bot);
  const me=(await sql('SELECT num FROM sieve_number_v1 WHERE bot=?',bot))[0].num;
  await sql(`DELETE FROM ${rt} WHERE state='busy' AND until_ms<=?`,now);
  const top=Number((await sql("SELECT COALESCE(MAX(block),-1) AS top FROM sieve_team_v1 WHERE state='ok' AND block<=?",maxBlock))[0].top);
  const key=stage+':'+maxBlock,start=Math.min(refineCursor.get(key)||0,Math.max(0,top)),end=Math.min(top,start+2047);
  const jobs=await sql(`INSERT OR IGNORE INTO ${rt}(block,bot,ticket,until_ms,state)
   SELECT block,?,lower(hex(randomblob(18))),?,'busy' FROM sieve_team_v1 t
   WHERE t.block BETWEEN ? AND ? AND state='ok' AND units>removed AND ${stage===2?"EXISTS(SELECT 1 FROM sieve_refine_v1 p WHERE p.block=t.block AND p.state='ok') AND":''} NOT EXISTS(SELECT 1 FROM ${rt} r WHERE r.block=t.block)
   ORDER BY block LIMIT (SELECT max(0,min(?,24-count(*))) FROM ${rt} WHERE bot=? AND state='busy')
   RETURNING block,ticket`,bot,now+(d.dynamic?90000:300000),start,end,d.size,bot);
  if(!jobs.length)refineCursor.set(key,end>=top?0:end+1);
  if(jobs.length){
   const rows=await sql("SELECT block,result,units FROM sieve_team_v1 WHERE state='ok' AND block IN ("+jobs.map(()=>'?').join(',')+")",...jobs.map(j=>j.block));
   const byBlock=new Map(rows.map(r=>[r.block,r]));
   const parts=await sql('SELECT block,partial FROM sieve_resume_v1 WHERE stage=? AND block IN ('+jobs.map(()=>'?').join(',')+')',stage,...jobs.map(j=>j.block));
   const marks=await sql("SELECT p FROM sieve_room_v1 WHERE verdict IN ('prime','composite') AND p BETWEEN ? AND ?",lowN(Math.min(...jobs.map(j=>j.block))),highN(Math.max(...jobs.map(j=>j.block))));
   for(const j of jobs){const r=byBlock.get(j.block);j.hits=unpackHits(j.block,r.result);j.units=r.units;
    if(d.dynamic){j.skip=marks.map(m=>m.p).filter(p=>blockN(p)===j.block);j.partial=JSON.parse(parts.find(a=>a.block===j.block)?.partial||'[]');}
   }
  }
  return {jobs,me};
 }
 if(d.action==='refineread'){
  if(stage===2&&!(await sql("SELECT block FROM sieve_refine_v1 WHERE block=? AND state='ok'",d.block)).length)return {state:'prerequisite'};
  const r=(await sql(`SELECT coalesce(r.state,'missing') AS state,t.result,t.units FROM sieve_team_v1 t LEFT JOIN ${rt} r ON r.block=t.block WHERE t.block=? AND t.state='ok'`,d.block))[0];
  if(!r)return {missing:true};
  const skip=(await sql("SELECT p FROM sieve_room_v1 WHERE verdict IN ('prime','composite') AND p BETWEEN ? AND ?",lowN(d.block),highN(d.block))).map(x=>x.p);
  return {state:r.state,hits:unpackHits(d.block,r.result),units:r.units,skip};
 }
 if(d.action==='refinefree'){
  await sql(`DELETE FROM ${rt} WHERE block=? AND ticket=? AND bot=? AND state='busy'`,d.block,d.ticket,bot);
  return {released:true};
 }
 if(d.action==='refinecommit'){
  if(stage===2&&!(await sql("SELECT block FROM sieve_refine_v1 WHERE block=? AND state='ok'",d.block)).length)return {stale:true};
  const r=(await sql(`SELECT coalesce(r.state,'missing') AS state,t.result,t.units,t.removed FROM sieve_team_v1 t LEFT JOIN ${rt} r ON r.block=t.block WHERE t.block=? AND t.state='ok'`,d.block))[0];
  if(!r)return {stale:true};
  if(r.state==='ok')return {saved:true,duplicate:true,hits:unpackHits(d.block,r.result),units:r.units};
  if(!d.good)return {mismatch:true};
  const before=unpackHits(d.block,r.result);
  if(JSON.stringify(before)!==JSON.stringify(d.base))return {stale:true};
  const merged=[...before,...d.hits].sort((a,b)=>a[0]-b[0]);
  if(new Set(merged.map(x=>x[0])).size!==merged.length||merged.length>r.units||d.checked+(d.skipped||0)!==r.units-before.length)throw Error('refine coverage mismatch');
  const packed=packHits(d.block,merged);
  const res=await db.batch([
   {sql:`UPDATE sieve_team_v1 SET result=?,removed=? WHERE block=? AND state='ok' AND result=? AND NOT EXISTS(SELECT 1 FROM ${rt} WHERE block=? AND state='ok')`,args:[packed,merged.length,d.block,r.result,d.block]},
   {sql:`INSERT INTO ${rt}(block,bot,ticket,until_ms,state,checked,removed,elapsed) SELECT ?,?,?,?,'ok',?,?,0 WHERE EXISTS(SELECT 1 FROM sieve_team_v1 WHERE block=? AND state='ok' AND result=?) ON CONFLICT(block) DO UPDATE SET bot=excluded.bot,ticket=excluded.ticket,until_ms=excluded.until_ms,state='ok',checked=excluded.checked,removed=excluded.removed,elapsed=0 WHERE ${rt}.state<>'ok' RETURNING block`,args:[d.block,bot,d.ticket,now+300000,d.checked,d.hits.length,d.block,packed]}
  ],'write');
  if(!res[1].rows.length){
   const latest=(await sql(`SELECT t.result,t.units FROM sieve_team_v1 t JOIN ${rt} r ON r.block=t.block WHERE t.block=? AND t.state='ok' AND r.state='ok'`,d.block))[0];
   return latest?{saved:true,duplicate:true,hits:unpackHits(d.block,latest.result),units:latest.units}:{stale:true};
  }
  await sql('DELETE FROM sieve_resume_v1 WHERE stage=? AND block=?',stage,d.block);
  snapshot=null;dotCache.delete(d.block>>10);
  return {saved:true,hits:merged,units:r.units};
 }
 if(d.action==='storageaudit'){
  const r=(await sql("SELECT count(*) AS blocks,sum(units) AS units,sum(removed) AS removed,sum(length(result)) AS bytes,sum(CASE WHEN substr(result,1,3) IN ('b1:','b2:') THEN 1 ELSE 0 END) AS compact,sum(CASE WHEN substr(result,1,3) IN ('b1:','b2:') THEN length(result) ELSE 0 END) AS packedBytes FROM sieve_team_v1 WHERE state='ok'"))[0];
  return {storage:r};
 }
 if(d.action==='compact'){
  // Small, restartable batches. Compare-and-swap preserves concurrent writes.
  const rows=await sql("SELECT id,block,result,removed FROM sieve_team_v1 WHERE state='ok' AND id>? AND substr(result,1,1)='[' ORDER BY id LIMIT 256",d.after||0);
  const updates=[];let before=0,after=0;
  for(const r of rows){
   const hits=unpackHits(r.block,r.result),packed=packHits(r.block,hits);
   if(hits.length!==r.removed||JSON.stringify(unpackHits(r.block,packed))!==JSON.stringify(hits))throw Error('proof roundtrip');
   if(packed.length>=r.result.length)continue;
   before+=r.result.length;after+=packed.length;
   updates.push({sql:"UPDATE sieve_team_v1 SET result=? WHERE id=? AND result=? AND state='ok'",args:[packed,r.id,r.result]});
  }
  if(updates.length)await db.batch(updates,'write');
  return {scanned:rows.length,converted:updates.length,before,bytes:after,next:rows.at(-1)?.id||0};
 }
 if(d.action==='dotmap')return dotOverview(sql,now);
 if(d.action==='pixels')return dotPage(sql,now,d.page);
 if(d.action==='tiles'){
  const ids=d.blocks;
  if(!Array.isArray(ids)||!ids.length||ids.length>16||ids.some(b=>!Number.isInteger(b)||b<0||b>wideLast))throw Error('tiles');
  const rows=await sql("SELECT block,result FROM sieve_team_v1 WHERE state='ok' AND block IN ("+ids.map(()=>'?').join(',')+")",...ids);
  const range=ids.map(()=>'(p BETWEEN ? AND ?)').join(' OR ');
  const marks=await sql("SELECT p,verdict,factor FROM sieve_room_v1 WHERE verdict IN ('prime','composite') AND ("+range+")",...ids.flatMap(b=>[lowN(b),highN(b)]));
  return {tiles:rows.map(r=>[r.block,unpackHits(r.block,r.result)]),marks};
 }
 if(d.action==="candidates")return candidates(sql,d,now,pageLast);
 if(d.action.startsWith("room")){
  const result=await room(db,sql,d,now);
  if(result.verdict==='composite'||result.verdict==='prime'){
   const b=blockN(d.p);
   if(b>=0){dotCache.delete(b>>10);snapshot=null;}
  }
  return result;
 }
 if(d.action==='fleet'){
  // A short presence lease is separate from the seven-day candidate reservation.
  const batch=await db.batch([
   {sql:'DELETE FROM sieve_fleet_v1 WHERE seen<?',args:[now-65000]},
   {sql:'INSERT INTO sieve_fleet_v1(bot,score,lanes,willing,seen) VALUES(?,?,?,?,?) ON CONFLICT(bot) DO UPDATE SET score=excluded.score,lanes=excluded.lanes,willing=excluded.willing,seen=excluded.seen',args:[bot,d.score,d.lanes,d.willing,now]},
   {sql:'SELECT f.bot,f.score,f.lanes,f.willing,q.p FROM sieve_fleet_v1 f LEFT JOIN sieve_ll_v1 q ON q.bot=f.bot AND q.outcome IS NULL AND q.until_ms>? ORDER BY q.p IS NOT NULL DESC,f.score DESC,f.bot',args:[now]}
  ],'write');
  const fleet=batch[2].rows,eligible=fleet.filter(r=>r.willing);
  const share=d.score*d.lanes/Math.max(1,fleet.reduce((n,r)=>n+r.score*r.lanes,0));
  return {devices:fleet.length,screenBatch:Math.max(2,Math.min(12,Math.ceil(12*share*fleet.length))),
   long:eligible.slice(0,Math.ceil(fleet.length/2)).some(r=>r.bot===bot)||eligible.some(r=>r.bot===bot&&r.p!=null)};
 }
 if(d.action==="atlas")return atlas(sql,now,pageLast,offset);
 if(d.action.startsWith("ll"))return fullQueue(sql,d,now,bot);
 if(d.action==='reserve'){
  return {jobs:await reserveBlocks(sql,now,bot,maxBlock,d.size||12,24)};
 }
 if(d.action==='free'||d.action==='done'){
  const items=d.items,free=d.action==='free';
  if(!Array.isArray(items)||!items.length||items.length>(free?24:8))throw Error('batch');
  const keys=items.map(()=>'?').join(','),args=[bot,...items.map(j=>j.ticket)];
  if(free){
   await sql(`UPDATE sieve_team_v1 SET state='released' WHERE bot=? AND ticket IN (${keys}) AND state='busy'`,...args);
   return {released:true};
  }
  // The Python gateway independently verifies every block, even a delayed
  // report. A work lease controls scheduling only, not mathematical validity.
  // Adopt valid late reports atomically and never replace a committed result.
  const queries=[];
  for(const j of items){
   if(j.good&&j.offline){
    // Accept independently verified offline work; never replace an existing proof.
    queries.push({sql:"INSERT OR IGNORE INTO sieve_team_v1(block,bot,ticket,started,until_ms,state) SELECT ?,?,?,?,?,'expired' WHERE ?<=(SELECT coalesce(max(block),-1)+512 FROM sieve_team_v1)",args:[j.block,bot,j.ticket,0,now,j.block]});
   }
   if(j.good){
    queries.push({sql:"UPDATE sieve_team_v1 SET state='superseded' WHERE block=? AND state='busy' AND ticket<>? AND EXISTS(SELECT 1 FROM sieve_team_v1 a WHERE a.bot=? AND a.ticket=? AND a.block=? AND a.state IN ('busy','expired','released','superseded')) AND NOT EXISTS(SELECT 1 FROM sieve_team_v1 a WHERE a.block=? AND a.state='ok')",
     args:[j.block,j.ticket,bot,j.ticket,j.block,j.block]});
    queries.push({sql:"UPDATE sieve_team_v1 SET state='ok',units=?,removed=?,elapsed=max(1,?-started),result=? WHERE bot=? AND ticket=? AND block=? AND state IN ('busy','expired','released','superseded') AND NOT EXISTS(SELECT 1 FROM sieve_team_v1 a WHERE a.block=? AND a.state='ok')",
     args:[j.units,j.hits.length,now,packHits(j.block,j.hits),bot,j.ticket,j.block,j.block]});
   }else queries.push({sql:"UPDATE sieve_team_v1 SET state='bad',elapsed=max(1,?-started) WHERE bot=? AND ticket=? AND block=? AND state='busy'",args:[now,bot,j.ticket,j.block]});
  }
  queries.push({sql:`SELECT a.ticket,a.block,a.state,EXISTS(SELECT 1 FROM sieve_team_v1 b WHERE b.block=a.block AND b.state='ok') AS covered FROM sieve_team_v1 a WHERE a.bot=? AND a.ticket IN (${keys})`,args});
  const rows=(await db.batch(queries,'write')).at(-1).rows;
  snapshot=null;
  for(const j of items)dotCache.delete(j.block>>10);
  const states=[],covered=[];
  for(const j of items){
   const r=rows.find(r=>r.ticket===j.ticket&&Number(r.block)===j.block);
   const already=!!(j.good&&r?.covered&&r.state!=='ok');
   states.push(!j.good?'bad':r?.state==='ok'||already?'ok':r?.state==='bad'?'bad':'stale');
   covered.push(already);
  }
  return {states,covered};
 }
 if(d.action==='claim'){
  const jobs=await reserveBlocks(sql,now,bot,maxBlock,1,2);
  return jobs.length?jobs[0]:{idle:true};
 }
 if(d.action==='finish'||d.action==='release'){
  const state=d.action==='release'?'released':d.good?'ok':'bad';
  const rows=await sql("UPDATE sieve_team_v1 SET state=?,units=?,removed=?,elapsed=max(1,?-started),result=? WHERE bot=? AND ticket=? AND block=? AND state='busy' AND until_ms>? RETURNING block",
    state,state==='ok'?d.units:0,state==='ok'?d.hits.length:0,now,state==='ok'?packHits(d.block,d.hits):null,bot,d.ticket,d.block,now);
  if(!rows.length)return {stale:true};
  if(state==='released')return {released:true};
  if(state==='bad')return {mismatch:true};
  snapshot=null;dotCache.delete(d.block>>10);
 }
 if(d.action==='read'){
  const rows=await sql("SELECT result FROM sieve_team_v1 WHERE block=? AND state='ok'",d.block);
  return rows.length?{hits:unpackHits(d.block,rows[0].result)}:{missing:true};
 }
 const overview=await dotOverview(sql,now);
 const all={blocks:overview.blocks,units:overview.units,removed:overview.removed,top:overview.top};
 const rows=await cachedStat('bots',now,15000,()=>sql('SELECT * FROM sieve_bot_counter_v1 WHERE good+bad>0 ORDER BY units DESC'));
 const bots=[...rows.filter(r=>r.bot===bot),...rows.filter(r=>r.bot!==bot)].slice(0,12).map(({bot:b,...r})=>({...r,label:b.slice(0,8),mine:b===bot?1:0}));
 const live=await sql("SELECT count(distinct bot) AS n FROM sieve_team_v1 WHERE state='busy' AND until_ms>?",now);
 return {all,bots,live:live[0].n,asOf:overviewCache?.time||now};

}

async function sieveStorage(req,res,json,readBody){
  const a=Buffer.from(String(req.headers['x-sieve-storage-token']||'')),b=Buffer.from(process.env.SIEVE_STORAGE_TOKEN||'');
  if(!b.length||a.length!==b.length||!crypto.timingSafeEqual(a,b))return json(res,401,{error:'unauthorized'});
  if(!['GET','POST'].includes(req.method))return json(res,405,{error:'method not allowed'});
  const mode=req.headers['x-sieve-storage-mode']||'legacy';
  if(mode==='team'&&req.method==='POST'){
    try{return json(res,200,await team(await client(),await readBody(req)));}
    catch(e){
      const reason=String(e.message||'').match(/(?:blocked|quota|exceeded|limit|unauthorized|expired|forbidden|too many|database is locked|no such (?:column|table)|syntax error|too large|timeout|fetch failed|read.only|monthly|suspended|not found|too big|not authorized|not supported|SQLITE_[A-Z_]+|HTTP [0-9]+|[45][0-9][0-9])/ig);
      console.warn('sieve team error',String(e.code||e.name).replace(/[^A-Za-z0-9_]/g,'').slice(0,45),reason?.slice(0,8).join(' '),e.stack?.split('\n').find(l=>l.includes('sieve-storage.js:'))?.match(/sieve-storage.js:\d+/)?.[0]);
      return json(res,503,{error:e.code==='BLOCKED'?'storage_blocked':'team storage unavailable'});
    }
  }
  const privateSave=/^device-[a-f0-9]{64}$/.test(mode);
  if(!privateSave&&!['legacy','normal','mersenne'].includes(mode))return json(res,400,{error:'invalid mode'});
  const table=privateSave?'sieve_private_v1':mode==='legacy'?'sieve_progress_v1':'sieve_progress_v2',slot=privateSave?mode:mode==='mersenne'?2:1;
  let input;
  if(req.method==='POST'){try{input=(mode==='legacy'?validate:validateWide)(await readBody(req));}catch{return json(res,400,{error:'invalid checkpoint'});}}
  try{
    const db=await client();
    if(privateSave)await db.execute('CREATE TABLE IF NOT EXISTS sieve_private_v1(slot TEXT PRIMARY KEY,revision INTEGER NOT NULL,checkpoint TEXT NOT NULL,updated_at INTEGER NOT NULL)');
    if(req.method==='GET')return json(res,200,await read(db,table,slot));
    const {rev,checkpoint}=input,now=Date.now(),value=JSON.stringify(checkpoint);
    const sql=rev===0?'INSERT INTO '+table+'(slot,revision,checkpoint,updated_at) VALUES(?,1,?,?) ON CONFLICT(slot) DO NOTHING RETURNING revision,checkpoint,updated_at':'UPDATE '+table+' SET revision=revision+1,checkpoint=?,updated_at=? WHERE slot=? AND revision=? RETURNING revision,checkpoint,updated_at';
    const rows=(await db.execute({sql,args:rev===0?[slot,value,now]:[value,now,slot,rev]})).rows;
    if(!rows.length)return json(res,409,{conflict:true,...await read(db,table,slot)});
    return json(res,200,decode(rows[0]));
  }catch{console.warn('Sieve storage unavailable');return json(res,503,{error:'storage unavailable'});}
}
module.exports={sieveStorage,validate,validateWide};

