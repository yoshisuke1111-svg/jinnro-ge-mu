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
let teamReady;
async function team(db,d){
 if(!d||!/^[a-f0-9]{32}$/.test(d.bot))throw Error('bot');
 if(!teamReady)teamReady=(async()=>{
  await db.execute("CREATE TABLE IF NOT EXISTS sieve_team_v1(id INTEGER PRIMARY KEY, block INTEGER NOT NULL, bot TEXT NOT NULL, ticket TEXT NOT NULL UNIQUE, started INTEGER NOT NULL, until_ms INTEGER NOT NULL, state TEXT NOT NULL, units INTEGER DEFAULT 0, removed INTEGER DEFAULT 0, elapsed INTEGER DEFAULT 0, result TEXT)");
  await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS sieve_team_claim ON sieve_team_v1(block) WHERE state IN ('busy','ok')");
  await db.execute("CREATE INDEX IF NOT EXISTS sieve_team_expiry ON sieve_team_v1(state,until_ms)");
 })().catch(e=>{teamReady=null;throw e});
 await teamReady;
 const sql=async(sql,...args)=>(await db.execute({sql,args})).rows;
 const now=Date.now(),bot=d.bot,maxBlock=Math.floor((400000000-332192807)/4096);
 const active="state IN ('busy','ok')";
 if(d.action==='claim'){
  await sql("UPDATE sieve_team_v1 SET state='expired' WHERE state='busy' AND until_ms<=?",now);
  const ticket=crypto.randomUUID();
  // An unsuccessful attempt leaves a hole. Prefer it over the next fresh block.
  const r=await sql(`WITH candidate AS (SELECT COALESCE(
   (SELECT MIN(a.block) FROM sieve_team_v1 a WHERE a.state IN ('expired','bad','released')
    AND NOT EXISTS(SELECT 1 FROM sieve_team_v1 b WHERE b.block=a.block AND b.${active})),
   (SELECT COALESCE(MAX(block)+1,0) FROM sieve_team_v1)) AS n)
   INSERT INTO sieve_team_v1(block,bot,ticket,started,until_ms,state)
   SELECT n,?,?,?,?,'busy' FROM candidate WHERE n<=? AND (SELECT count(*) FROM sieve_team_v1 WHERE state='busy' AND bot=?)<2
   RETURNING block,ticket`,bot,ticket,now,now+180000,maxBlock,bot);
  return r.length?{block:Number(r[0].block),ticket}:{idle:true};
 }
 if(d.action==='finish'||d.action==='release'){
  const state=d.action==='release'?'released':d.good?'ok':'bad';
  const rows=await sql("UPDATE sieve_team_v1 SET state=?,units=?,removed=?,elapsed=max(1,?-started),result=? WHERE bot=? AND ticket=? AND block=? AND state='busy' AND until_ms>? RETURNING block",
    state,state==='ok'?d.units:0,state==='ok'?d.hits.length:0,now,state==='ok'?JSON.stringify(d.hits):null,bot,d.ticket,d.block,now);
  if(!rows.length)return {stale:true};
  if(state==='released')return {released:true};
  if(state==='bad')return {mismatch:true};
 }
 if(d.action==='read'){
  const rows=await sql("SELECT result FROM sieve_team_v1 WHERE block=? AND state='ok'",d.block);
  return rows.length?{hits:JSON.parse(rows[0].result)}:{missing:true};
 }
 const all=(await sql("SELECT count(*) AS blocks,coalesce(sum(units),0) AS units,coalesce(sum(removed),0) AS removed,max(block) AS top FROM sieve_team_v1 WHERE state='ok'"))[0];
 const bots=await sql(`SELECT substr(bot,1,8) AS label, bot=? AS mine,sum(units) AS units,sum(removed) AS removed,sum(state='ok') AS good,sum(state='bad') AS bad,sum(CASE WHEN state='ok' THEN elapsed ELSE 0 END) AS ms FROM sieve_team_v1 WHERE state IN ('ok','bad') GROUP BY bot ORDER BY mine DESC,units DESC LIMIT 12`,bot);
 const live=await sql("SELECT count(distinct bot) AS n FROM sieve_team_v1 WHERE state='busy' AND until_ms>?",now);
 return {all,bots,live:live[0].n};
}

async function sieveStorage(req,res,json,readBody){
  const a=Buffer.from(String(req.headers['x-sieve-storage-token']||'')),b=Buffer.from(process.env.SIEVE_STORAGE_TOKEN||'');
  if(!b.length||a.length!==b.length||!crypto.timingSafeEqual(a,b))return json(res,401,{error:'unauthorized'});
  if(!['GET','POST'].includes(req.method))return json(res,405,{error:'method not allowed'});
  const mode=req.headers['x-sieve-storage-mode']||'legacy';
  if(mode==='team'&&req.method==='POST'){
    try{return json(res,200,await team(await client(),await readBody(req)));}
    catch{return json(res,503,{error:'team storage unavailable'});}
  }
  if(!['legacy','normal','mersenne'].includes(mode))return json(res,400,{error:'invalid mode'});
  const table=mode==='legacy'?'sieve_progress_v1':'sieve_progress_v2',slot=mode==='mersenne'?2:1;
  let input;
  if(req.method==='POST'){try{input=(mode==='legacy'?validate:validateWide)(await readBody(req));}catch{return json(res,400,{error:'invalid checkpoint'});}}
  try{
    const db=await client();
    if(req.method==='GET')return json(res,200,await read(db,table,slot));
    const {rev,checkpoint}=input,now=Date.now(),value=JSON.stringify(checkpoint);
    const sql=rev===0?'INSERT INTO '+table+'(slot,revision,checkpoint,updated_at) VALUES(?,1,?,?) ON CONFLICT(slot) DO NOTHING RETURNING revision,checkpoint,updated_at':'UPDATE '+table+' SET revision=revision+1,checkpoint=?,updated_at=? WHERE slot=? AND revision=? RETURNING revision,checkpoint,updated_at';
    const rows=(await db.execute({sql,args:rev===0?[slot,value,now]:[value,now,slot,rev]})).rows;
    if(!rows.length)return json(res,409,{conflict:true,...await read(db,table,slot)});
    return json(res,200,decode(rows[0]));
  }catch{console.warn('Sieve storage unavailable');return json(res,503,{error:'storage unavailable'});}
}
module.exports={sieveStorage,validate,validateWide};

