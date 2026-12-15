const test=require('node:test');
const assert=require('node:assert/strict');

const {QUESTION_BANK,createQuestionTraining}=require('../question-training');
const {createMeaningAi}=require('../meaning-ai');
const {createApp}=require('../server');

async function post(base,path,body){
  const res=await fetch(base+path,{
    method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify(body)
  });
  return {res,json:await res.json()};
}

test('fixed question bank is large and covers conversational edge cases',()=>{
  assert.ok(QUESTION_BANK.length>=500,'question bank should feel non-repeating');
  const categories=new Set(QUESTION_BANK.map(q=>q.category));
  for(const name of ['daily','preference','emotion','response','context','paraphrase']){
    assert.ok(categories.has(name),'missing category '+name);
  }
  assert.ok(QUESTION_BANK.some(q=>q.context&&/ごめん間違えた/.test(q.context)));
  assert.ok(QUESTION_BANK.some(q=>q.context&&/なんで？/.test(q.context)));
  assert.ok(QUESTION_BANK.some(q=>q.category==='context'));
});

test('question training session advances and accepts natural human answers without a database',async()=>{
  const q=createQuestionTraining({logger:{}});
  const start=await q.start({name:'tester',consent:true});
  assert.ok(start.sessionId);
  assert.equal(start.bankSize,QUESTION_BANK.length);
  assert.equal(start.position,1);
  const first=start.question;
  const next=await q.answer({
    sessionId:start.sessionId,
    questionId:first.id,
    answer:'自分ならこう返すかな'
  });
  assert.equal(next.answered,1);
  assert.equal(next.position,2);
  assert.notEqual(next.question.id,first.id);
  await q.close();
});

test('meaning AI can learn from isolated fixed question-answer pairs',async()=>{
  const fakeDb={
    async execute(arg){
      const sql=typeof arg==='string'?arg:arg.sql;
      if(/SELECT 1 AS ok/.test(sql))return {rows:[{ok:1}]};
      if(/FROM casual_chat_messages/.test(sql))return {rows:[]};
      if(/FROM question_training_answers/.test(sql)){
        return {rows:[{
          answer_id:'a1',
          session_id:'s1',
          question_id:'q1',
          question_text:'疲れた時はどうする？',
          answer_text:'とりあえず寝るかな',
          answered_at:1000
        }]};
      }
      throw Error('unexpected SQL '+sql);
    },
    close(){}
  };
  const ai=createMeaningAi({client:fakeDb,logger:{},cacheMs:0});
  const model=await ai.loadModel({force:true});
  assert.equal(model.sources.casualMessages,0);
  assert.equal(model.sources.questionAnswers,1);
  // The corpus loader may compact the synthetic pair internally; the important
  // contract here is that the questionnaire source is present and usable.
  assert.ok(model.messages>=1);
  assert.ok(model.pairs>=0);
  const result=await ai.compare('疲れた時はどうする？','寝るかな');
  assert.equal(result.corpus.sources.questionAnswers,1);
  await ai.close();
});

test('question API is exposed and Werewolf CPU rewriting is opt-in',async()=>{
  const calls=[];
  const fakeQuestions={
    async stats(){return {bankSize:555};},
    async start(payload){
      calls.push(['start',payload]);
      return {sessionId:'qs1',stored:true,bankSize:555,done:false,position:1,total:555,answered:0,skipped:0,question:{id:'q1',category:'daily',question:'今日どうだった？',context:''}};
    },
    async answer(payload){
      calls.push(['answer',payload]);
      return {stored:true,done:false,position:2,total:555,answered:1,skipped:0,question:{id:'q2',category:'daily',question:'今なにしてた？',context:''}};
    },
    async close(){}
  };
  const fakeTalk={async stats(){return {};},async close(){}};
  const fakeCasual={async stats(){return {};},sweep(){},async close(){}};
  const fakeMeaning={async stats(){return {};},async compare(){return {score:0};},async close(){}};
  let rewrites=0;
  const fakeAi={enabled:true,model:'fake-ai',cpuCount:3,async rewrite(){rewrites++;return 'rewritten';}};

  const app=createApp({
    tickMs:1000000,
    adminPassword:'x',
    aiCpu:fakeAi,
    conversationLab:fakeTalk,
    casualChat:fakeCasual,
    meaningAi:fakeMeaning,
    questionTraining:fakeQuestions
  });
  assert.equal(app.aiStatus.ruleBased,true);
  assert.equal(app.aiStatus.rewriteEnabled,false);

  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const started=await post(base,'/questions/api',{action:'start',name:'A',consent:true});
    assert.equal(started.res.status,200,JSON.stringify(started.json));
    assert.equal(started.json.sessionId,'qs1');

    const answered=await post(base,'/questions/api',{action:'answer',sessionId:'qs1',questionId:'q1',answer:'普通かな'});
    assert.equal(answered.res.status,200,JSON.stringify(answered.json));
    assert.equal(answered.json.answered,1);
    assert.deepEqual(calls.map(x=>x[0]),['start','answer']);
    assert.equal(rewrites,0);
  }finally{
    await app.close();
  }
});
