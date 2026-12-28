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
async function sieveStorage(req,res,json,readBody){
  const a=Buffer.from(String(req.headers['x-sieve-storage-token']||'')),b=Buffer.from(process.env.SIEVE_STORAGE_TOKEN||'');
  if(!b.length||a.length!==b.length||!crypto.timingSafeEqual(a,b))return json(res,401,{error:'unauthorized'});
  if(!['GET','POST'].includes(req.method))return json(res,405,{error:'method not allowed'});
  const mode=req.headers['x-sieve-storage-mode']||'legacy';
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

