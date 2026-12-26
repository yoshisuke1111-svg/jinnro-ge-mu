const test=require('node:test');
const assert=require('node:assert/strict');
const {createApp}=require('../server');
const Bots=require('../shared/bots');

async function api(base,event,data={},code='',token=''){
  const res=await fetch(base+'/api',{
    method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify({event,code,token,data})
  });
  return {res,json:await res.json()};
}
async function rooms(base){
  const res=await fetch(base+'/rooms',{cache:'no-store'});
  return {res,json:await res.json()};
}

test('online rooms can still be discovered while solo practice rooms stay hidden',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const online=await api(base,'create',{name:'公開ホスト',roomCode:'PUBLIC1'});
    const solo=await api(base,'create',{name:'練習者',roomCode:'SOLOHIDE',solo:true,role:'seer'});
    assert.equal(online.res.status,200,JSON.stringify(online.json));
    assert.equal(solo.res.status,200,JSON.stringify(solo.json));

    const listed=await rooms(base);
    assert.equal(listed.res.status,200);
    const codes=listed.json.rooms.map(r=>r.code);
    assert.ok(codes.includes('PUBLIC1'));
    assert.ok(!codes.includes('SOLOHIDE'));
  }finally{await app.close();}
});

test('classic room-code joining creates a seat immediately without host approval',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'HOST',roomCode:'DIRECT1'});
    assert.equal(made.res.status,200,JSON.stringify(made.json));

    const joined=await api(base,'join',{name:'GUEST',code:'DIRECT1'},'DIRECT1','');
    assert.equal(joined.res.status,200,JSON.stringify(joined.json));
    assert.equal(joined.json.state.me.name,'GUEST');
    assert.ok(joined.json.token);
    assert.equal(app.rooms.get('DIRECT1').game.players.filter(p=>!p.bot).length,2);
  }finally{await app.close();}
});

test('same name reclaims its classic seat even without the recovery key',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'ウラン',roomCode:'URANBACK'});
    assert.equal(made.res.status,200,JSON.stringify(made.json));

    const rejoined=await api(base,'join',{name:'ウラン',code:'URANBACK'},'URANBACK','');
    assert.equal(rejoined.res.status,200,JSON.stringify(rejoined.json));
    assert.equal(rejoined.json.rejoined,true);
    assert.equal(rejoined.json.playerId,made.json.playerId);
  }finally{await app.close();}
});

test('solo practice uses silent participants who act but never speak',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'練習者',roomCode:'SPEAK1',solo:true,role:'seer'});
    assert.equal(made.res.status,200,JSON.stringify(made.json));
    const g=app.rooms.get('SPEAK1').game;
    const cpus=g.players.filter(p=>p.bot);
    assert.equal(cpus.length,7);
    assert.ok(cpus.every(p=>p.silent));

    g.start();
    g.startDiscussion();
    for(const p of cpus){p.brain.nextTalk=0;p.brain.actionAt=0;}
    g.botTalkAt=0;
    g.tick(Bots);
    assert.ok(!g.messages.some(m=>m.playerId&&g.byId(m.playerId)?.silent));
    g.startVote();
    for(const participant of cpus)participant.brain.actionAt=0;
    g.tick(Bots);
    assert.ok(Object.keys(g.votes).some(id=>g.byId(id)?.silent));
    const change=await api(base,'bots',{count:7},made.json.code,made.json.token);
    assert.equal(change.res.status,400,JSON.stringify(change.json));
    assert.ok(g.players.filter(p=>p.bot).every(p=>p.silent));
  }finally{await app.close();}
});

test('online room host cannot add CPUs through the API',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'HOST',roomCode:'ONLINECPU'});
    const added=await api(base,'bots',{count:4},'ONLINECPU',made.json.token);
    assert.equal(added.res.status,400,JSON.stringify(added.json));
    assert.equal(app.rooms.get('ONLINECPU').game.players.filter(p=>p.bot).length,0);
  }finally{await app.close();}
});
