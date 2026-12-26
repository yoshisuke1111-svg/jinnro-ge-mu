const test=require('node:test');
const assert=require('node:assert/strict');
const {createApp}=require('../server');
const {preset}=require('../shared/rules');

async function api(base,event,data={},code='',token=''){
  const res=await fetch(base+'/api',{
    method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify({event,code,token,data})
  });
  return {res,json:await res.json()};
}

test('disconnected human can securely reclaim the same seat with the recovery key',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'復帰テスト',roomCode:'REJOIN1'});
    assert.equal(made.res.status,200,JSON.stringify(made.json));
    const {code,playerId,recoveryKey}=made.json;
    assert.ok(recoveryKey);

    const entry=app.rooms.get(code),g=entry.game;
    g.setBots(3,true);
    g.applyConfig({...g.config,roles:preset(4)});
    g.start();

    const p=g.byId(playerId);
    const originalRole=p.role;
    p.privateResults.push({id:'keep-me',kind:'notice',day:g.day,text:'復帰後も残る'});
    g.disconnect(playerId);

    const rejoined=await api(base,'join',{name:'復帰テスト',code,recoveryKey},code,'');
    assert.equal(rejoined.res.status,200,JSON.stringify(rejoined.json));
    assert.equal(rejoined.json.rejoined,true);
    assert.equal(rejoined.json.playerId,playerId);
    assert.equal(rejoined.json.recoveryKey,recoveryKey);
    assert.equal(p.connected,true);
    assert.equal(p.auto,false);
    assert.equal(p.role,originalRole);
    assert.ok(p.privateResults.some(x=>x.id==='keep-me'));
  }finally{await app.close();}
});

test('unknown name cannot enter a game already in progress',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'ホスト',roomCode:'REJOIN2'});
    const entry=app.rooms.get(made.json.code),g=entry.game;
    g.setBots(3,true);
    g.applyConfig({...g.config,roles:preset(4)});
    g.start();

    const denied=await api(base,'join',{name:'知らない人',code:made.json.code},made.json.code,'');
    assert.equal(denied.res.status,400);
    assert.match(denied.json.error,/対戦中/);
  }finally{await app.close();}
});

test('exact matching name can reclaim the same seat like the classic join flow',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'ウラン',roomCode:'REJOIN3'});
    assert.equal(made.res.status,200,JSON.stringify(made.json));

    const rejoined=await api(base,'join',{
      name:'ウラン',
      code:made.json.code,
      recoveryKey:'stale-or-missing-key'
    },made.json.code,'');

    assert.equal(rejoined.res.status,200,JSON.stringify(rejoined.json));
    assert.equal(rejoined.json.rejoined,true);
    assert.equal(rejoined.json.playerId,made.json.playerId);
    assert.ok(rejoined.json.token);
  }finally{await app.close();}
});

test('a stale session token can still recover when the stable recovery key is valid',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'復帰キー',roomCode:'REJOIN4'});
    const rejoined=await api(base,'join',{
      name:'復帰キー',
      code:made.json.code,
      recoveryKey:made.json.recoveryKey
    },made.json.code,'stale-session-token');

    assert.equal(rejoined.res.status,200,JSON.stringify(rejoined.json));
    assert.equal(rejoined.json.rejoined,true);
    assert.equal(rejoined.json.playerId,made.json.playerId);
    assert.notEqual(rejoined.json.token,'stale-session-token');
  }finally{await app.close();}
});

test('online room host cannot add CPU participants',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'ホスト',roomCode:'CPURESTORE'});
    assert.equal(made.res.status,200,JSON.stringify(made.json));

    const changed=await api(base,'bots',{count:3},made.json.code,made.json.token);
    assert.equal(changed.res.status,400,JSON.stringify(changed.json));
    const g=app.rooms.get(made.json.code).game;
    assert.equal(g.players.filter(p=>p.bot).length,0);
    const solo=await api(base,'solo',{role:'seer',count:4},made.json.code,made.json.token);
    assert.equal(solo.res.status,400,JSON.stringify(solo.json));
    assert.equal(g.players.length,1);
  }finally{await app.close();}
});

test('solo practice uses silent seats',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'ソロ',solo:true,role:'seer'});
    assert.equal(made.res.status,200,JSON.stringify(made.json));
    const cpus=app.rooms.get(made.json.code).game.players.filter(p=>p.bot);
    assert.equal(cpus.length,7);
    assert.ok(cpus.every(p=>p.silent===true));
  }finally{await app.close();}
});

test('disconnected human does not become CPU-proxied and exact-name rejoin keeps the seat',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'ウラン',roomCode:'PROXYBACK'});
    const entry=app.rooms.get(made.json.code),g=entry.game;
    for(let i=0;i<3;i++){
      const joined=await api(base,'join',{name:'参加者'+i,code:made.json.code},made.json.code,'');
      assert.equal(joined.res.status,200,JSON.stringify(joined.json));
    }
    g.applyConfig({...g.config,roles:preset(4)});
    g.start();

    const p=g.byId(made.json.playerId);
    g.disconnect(p.id);
    p.disconnectedAt=g.now()-16000;
    g.tick(require('../shared/bots'));
    assert.equal(p.auto,false);

    const rejoined=await api(base,'join',{name:'ウラン',code:made.json.code},made.json.code,'');
    assert.equal(rejoined.res.status,200,JSON.stringify(rejoined.json));
    assert.equal(rejoined.json.playerId,p.id);
    assert.equal(p.connected,true);
    assert.equal(p.auto,false);
  }finally{await app.close();}
});

test('lobby inactivity no longer removes a human seat',async()=>{
  const app=createApp({tickMs:1000000,adminPassword:'x'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const made=await api(base,'create',{name:'放置テスト',roomCode:'IDLEKEEP'});
    assert.equal(made.res.status,200,JSON.stringify(made.json));
    const entry=app.rooms.get(made.json.code),g=entry.game,p=g.byId(made.json.playerId);

    p.lastActive=g.now()-10*60*1000;
    g.tick(require('../shared/bots'));

    assert.ok(g.byId(made.json.playerId));
    assert.equal(g.players.filter(x=>!x.bot).length,1);
  }finally{await app.close();}
});
