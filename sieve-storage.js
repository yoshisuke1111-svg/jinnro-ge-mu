'use strict';
const crypto=require('node:crypto');
let clientPromise;
async function client(){
  if(!clientPromise)clientPromise=(async()=>{
    const {createClient}=await import('@libsql/client');
    const db=createClient({url:process.env.TURSO_DATABASE_URL,authToken:process.env.TURSO_AUTH_TOKEN});
    await db.execute('CREATE TABLE IF NOT EXISTS sieve_progress_v1 (slot INTEGER PRIMARY KEY CHECK(slot=1), revision INTEGER NOT NULL, checkpoint TEXT NOT NULL, updated_at INTEGER NOT NULL)');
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
const decode=row=>row?{revision:Number(row.revision),checkpoint:JSON.parse(row.checkpoint),updatedAt:Number(row.updated_at)}:{revision:0,checkpoint:null,updatedAt:null};
async function read(db){return decode((await db.execute('SELECT revision,checkpoint,updated_at FROM sieve_progress_v1 WHERE slot=1')).rows[0]);}
async function sieveStorage(req,res,json,readBody){
  const a=Buffer.from(String(req.headers['x-sieve-storage-token']||'')),b=Buffer.from(process.env.SIEVE_STORAGE_TOKEN||'');
  if(!b.length||a.length!==b.length||!crypto.timingSafeEqual(a,b))return json(res,401,{error:'unauthorized'});
  if(!['GET','POST'].includes(req.method))return json(res,405,{error:'method not allowed'});
  let input;
  if(req.method==='POST'){try{input=validate(await readBody(req));}catch{return json(res,400,{error:'invalid checkpoint'});}}
  try{
    const db=await client();
    if(req.method==='GET')return json(res,200,await read(db));
    const {rev,checkpoint}=input,now=Date.now(),value=JSON.stringify(checkpoint);
    const sql=rev===0?'INSERT INTO sieve_progress_v1(slot,revision,checkpoint,updated_at) VALUES(1,1,?,?) ON CONFLICT(slot) DO NOTHING RETURNING revision,checkpoint,updated_at':'UPDATE sieve_progress_v1 SET revision=revision+1,checkpoint=?,updated_at=? WHERE slot=1 AND revision=? RETURNING revision,checkpoint,updated_at';
    const rows=(await db.execute({sql,args:rev===0?[value,now]:[value,now,rev]})).rows;
    if(!rows.length)return json(res,409,{conflict:true,...await read(db)});
    return json(res,200,decode(rows[0]));
  }catch{console.warn('Sieve storage unavailable');return json(res,503,{error:'storage unavailable'});}
}
module.exports={sieveStorage,validate};
