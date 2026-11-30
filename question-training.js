'use strict';

const crypto=require('node:crypto');

const clean=(value,max=600)=>String(value||'')
  .replace(/[\u0000-\u001f\u007f]/g,' ')
  .replace(/\s{2,}/g,' ')
  .trim()
  .slice(0,max);

function buildQuestionBank(){
  const out=[];
  const seen=new Set();
  const add=(category,question,{context='',tags=[]}={})=>{
    const q=clean(question,300),ctx=clean(context,500);
    if(!q)return;
    const key=category+'|'+ctx+'|'+q;
    if(seen.has(key))return;
    seen.add(key);
    out.push({
      id:'q'+String(out.length+1).padStart(4,'0'),
      category,
      question:q,
      context:ctx,
      tags:[...new Set(tags.map(String))]
    });
  };

  const direct={
    daily:[
      '今日どんな一日だった？','今なにしてた？','今日は忙しかった？','最近ちょっと嬉しかったことある？',
      '最近いちばん笑ったのは何？','最近よく考えてることある？','今いちばん楽しみにしてることは？',
      '今日の中で一番印象に残ったことは？','最近時間が足りないと感じる？','休みの日は何してることが多い？',
      '朝はすぐ起きられる？','夜は何時ごろ眠くなる？','今日はもうやり残したことある？','最近何か新しく始めた？',
      '今週で一番大変だったことは？','最近「まあいいか」と思ったことある？','今ちょっと暇？','今日は外に出た？'
    ],
    preference:[
      '甘いものと辛いものならどっちが好き？','静かな場所とにぎやかな場所ならどっちが落ち着く？',
      '一人で過ごすのと誰かと過ごすのはどっちが好き？','朝と夜ならどっちが好き？','夏と冬ならどっちが好き？',
      '予定を立てるのとその場で決めるのはどっちが好き？','映画とゲームならどっちを選ぶ？','犬と猫ならどっちが好き？',
      '長く話すのと短く話すのはどっちが楽？','電話と文字のやり取りならどっちが好き？',
      '知らないことを調べるのは好き？','難しい問題を考えるのは好き？','人に説明するのは好き？',
      '同じものを何度も楽しめるタイプ？','新しいものはすぐ試したい？','勝負ごとは勝ちたい方？'
    ],
    experience:[
      '最近失敗したことある？','最近うまくいったことは？','今までで一番緊張したのはどんな時？',
      '最近誰かに助けてもらった？','自分で成長したと思った瞬間ある？','最近初めて知って驚いたことは？',
      '昔は苦手だったけど今は平気なものある？','一度やめたけどまた始めたことある？',
      '思っていたより簡単だったことってある？','逆に思っていたより難しかったことは？',
      '最近予定通りにいかなかったことある？','忘れられない褒め言葉ってある？'
    ],
    emotion:[
      '疲れた時はどうする？','イライラした時は黙る方？話す方？','嬉しいことがあると誰かに話したくなる？',
      '緊張してる時って自分で分かる？','落ち込んだ時に言われると嬉しい言葉は？',
      '逆に落ち込んでる時に言われたくない言葉は？','不安な時は先のことを考える？',
      '恥ずかしい時ってどうごまかす？','驚いた時、最初になんて言うことが多い？',
      '納得できない時はその場で言う？','謝られるとすぐ許せる方？','褒められたらどう返す？'
    ],
    future:[
      '明日が丸一日休みなら何する？','一週間自由な時間があったら何したい？',
      '今できないことで、いつかできるようになりたいことは？','一年後に変わっていたいことある？',
      'もし新しい趣味を始めるなら何がいい？','将来住んでみたい場所ってある？',
      '今後もっと知りたいことは？','いつか挑戦してみたいことある？','次の休みにやりたいことは？'
    ],
    opinion:[
      '「失敗した方が覚える」って本当だと思う？','才能と努力ならどっちが大事だと思う？',
      'ルールは細かい方がいいと思う？','友達とは意見が違っても仲良くできると思う？',
      '知らないことを「知らない」と言えるのは大事だと思う？','一人で考える時間って必要だと思う？',
      '勝つことと楽しむこと、どっちを優先する？','正しいことでも言い方は大事だと思う？',
      '人の第一印象って当たると思う？','予定は変わってもいいと思う？',
      '何でも理由を説明できた方がいいと思う？','多数派が正しいとは限らないと思う？'
    ],
    self:[
      '自分を三単語で表すなら？','自分の好きなところを一つ挙げるなら？','自分の苦手なところは？',
      '自分は話す方だと思う？聞く方だと思う？','自分は慎重な方？勢いで動く方？',
      '何かを決める時、直感と理由のどっちを重視する？','人に覚えてもらいたい自分の特徴ってある？',
      '自分の機嫌がいい時ってどんな感じ？','自分が集中しやすいのはどんな時？'
    ],
    language:[
      '「まあいいか」ってどんな時に言う？','「別に」ってどんな気持ちで使うことが多い？',
      '「やばい」って良い意味でも使う？','「なるほど」だけ返されたらどう感じる？',
      '「大丈夫」って何通りくらい意味があると思う？','「知らんけど」ってどういう時に付ける？',
      '「え？」と「なに？」って同じ感じ？','「うん」と「そうだね」って使い分ける？',
      '「なんで？」だけ言われた時、きつく感じることある？','「まあね」って肯定？否定？'
    ],
    meta:[
      '質問の意味が分からなかったらどう返す？','答えたくない質問をされたらどうする？',
      '相手の話が長すぎたらどうする？','相手の言ってることを勘違いしたと気づいたら何て言う？',
      '話題を変えたい時ってどう切り替える？','相手が急に黙ったらどうする？',
      '同じ質問を二回されたらどう返す？','相手の名前を知らなかったらどう聞く？',
      '相手の返答が曖昧だったらどう聞き返す？','長文で返してほしいと言われたらどうする？',
      '一言だけで返してほしいと言われたらどうする？','知らない単語が出てきたらどうする？'
    ]
  };
  for(const [category,questions] of Object.entries(direct))for(const q of questions)add(category,q);

  const topics=[
    '学校','勉強','ゲーム','音楽','映画','本','漫画','アニメ','スポーツ','料理','旅行','写真','絵','数学','科学',
    '歴史','パソコン','スマホ','SNS','睡眠','食べ物','天気','動物','友達','休日','将来','趣味','買い物','電車','散歩',
    '部活','文化祭','テスト','宿題','動画','ニュース','流行','言葉','AI','宇宙'
  ];
  const topicFrames=[
    t=>`${t}って好き？`,
    t=>`${t}のどんなところが面白いと思う？`,
    t=>`${t}で苦手なところってある？`,
    t=>`${t}について最近何か気になった？`,
    t=>`${t}を誰かに勧めるなら何て言う？`,
    t=>`${t}について詳しい人と話せるなら何を聞きたい？`,
    t=>`${t}で一番大事だと思うことは？`
  ];
  for(const t of topics)for(const frame of topicFrames)add('topic',frame(t),{tags:[t]});

  const choices=[
    ['海','山'],['都会','田舎'],['晴れ','雨'],['紙の本','電子書籍'],['イヤホン','スピーカー'],
    ['一発勝負','何度でも挑戦'],['速さ','正確さ'],['自由','安定'],['一人旅','誰かとの旅行'],['短編','長編'],
    ['見る側','作る側'],['教える','教わる'],['話す','書く'],['計画','即興'],['直感','分析'],
    ['少人数','大人数'],['競争','協力'],['新作','昔からあるもの'],['現実的な話','空想の話'],['難問','簡単な問題を大量に解く']
  ];
  for(const [a,b] of choices){
    add('choice',`${a}と${b}ならどっちを選ぶ？`,{tags:[a,b]});
    add('choice_reason',`${a}と${b}ならどっちが自分に合ってると思う？理由も聞きたい。`,{tags:[a,b]});
  }

  const hypotheticals=[
    '一日だけ空を飛べたら','一週間ネットが使えなくなったら','時間を一時間だけ止められたら',
    '一つだけ新しい能力を身につけられたら','知らない街に一人で着いたら','急に予定が全部なくなったら',
    '明日から好きな科目を一つだけ学べるなら','一日だけ別の仕事を体験できるなら',
    '一年前の自分に一言送れるなら','未来の自分から一つだけ答えを聞けるなら',
    '友達と意見が真逆になったら','大事な予定の直前に雨が降ったら','欲しかった物が売り切れていたら',
    '突然三連休になったら','知らない人に道を聞かれたら','ゲームでずっと勝てなくなったら',
    '自分だけ答えを知っている問題が出たら','みんなと違う意見になったら','一日だけ何でも勉強できる環境があったら',
    '新しい言語を一瞬で一つ覚えられるなら'
  ];
  for(const h of hypotheticals){
    add('hypothetical',`もし${h}、どうする？`);
    add('hypothetical_reason',`もし${h}、最初に何をすると思う？その理由は？`);
  }

  const scenarios=[
    ['友達','ごめん、昨日の約束すっかり忘れてた','どう返す？','apology'],
    ['友達','さっき言ったこと、やっぱ間違ってた','どう返す？','correction'],
    ['友達','それは違うと思う','どう返す？','disagreement'],
    ['友達','今日ちょっとしんどいわ','どう返す？','emotion'],
    ['友達','めっちゃ嬉しいことあった','どう返す？','emotion'],
    ['友達','もう無理かも','重すぎない感じで返すなら何て言う？','support'],
    ['友達','明日の予定どうする？','まだ何も決めてない時、どう返す？','planning'],
    ['友達','さっきの話なんだけど','どう返す？','context'],
    ['友達','なんで？','直前に自分が理由を言っていなかったとして、どう返す？','why'],
    ['友達','なに？','自分がその直前に曖昧なことを言っていたとして、どう返す？','clarify'],
    ['友達','それどういう意味？','どう返す？','clarify'],
    ['友達','ほんとに？','どう返す？','doubt'],
    ['友達','まあいいか','どう返す？','ack'],
    ['友達','知らん','どう返す？','short'],
    ['友達','それな','どう返す？','agreement'],
    ['友達','草','どう返す？','reaction'],
    ['友達','眠い','どう返す？','daily'],
    ['友達','暇','どう返す？','daily'],
    ['友達','名前なんていうの？','どう返す？','self_intro'],
    ['友達','何か自分のこと教えて','どう返す？','self_info'],
    ['友達','短く答えて','その次に「今日どうだった？」と聞かれた。どう答える？','instruction'],
    ['友達','詳しく答えて','その次に「最近何してた？」と聞かれた。どう答える？','instruction'],
    ['友達','さっきのなし','どう返す？','correction'],
    ['友達','ごめん間違えた','どう返す？','correction'],
    ['友達','別に怒ってないよ','どう返す？','emotion'],
    ['友達','怒ってる？','怒っていない時ならどう返す？','emotion'],
    ['友達','どっちでもいい','決める必要がある場面ならどう返す？','decision'],
    ['友達','任せる','どう返す？','decision'],
    ['友達','あとで話す','どう返す？','timing'],
    ['友達','それ前にも聞いた','どう返す？','meta']
  ];
  for(const [speaker,line,question,tag] of scenarios){
    add('response',question,{context:`${speaker}「${line}」`,tags:[tag]});
  }

  const contextChains=[
    ['A「最近ゲームしてる？」\nB「してるよ」','何やってるの？','Bとして答えるなら？'],
    ['A「猫好き？」\nB「好き」','なんで？','Bとして答えるなら？'],
    ['A「今日テストだった」\nB「どうだった？」\nA「終わった」','え、そんなに？','Aとしてどう返す？'],
    ['A「明日早いんだ」\nB「何時？」\nA「6時」','それは早いな','Aとしてどう返す？'],
    ['A「新しいゲーム買った」\nB「面白い？」\nA「まだ分からん」','まだやってない？','Aとしてどう返す？'],
    ['A「昨日寝てない」','なんで？','Aとしてどう返す？'],
    ['A「数学むずい」\nB「どこが？」','全部','Bなら次に何て返す？'],
    ['A「今日暇？」\nB「夕方なら」','じゃあその時でいい？','Bとしてどう返す？'],
    ['A「その映画見た」\nB「どうだった？」\nA「まあまあ」','どこが微妙だった？','Aとしてどう返す？'],
    ['A「犬飼ってる」\nB「何歳？」\nA「5歳」','名前は？','Aとしてどう返す？'],
    ['A「明日休み」\nB「いいな」','そっちは？','Bとしてどう返す？'],
    ['A「これ難しくない？」\nB「そう？」','簡単だった？','Bとしてどう返す？'],
    ['A「昨日の話覚えてる？」\nB「どれ？」','ゲームのやつ','Bとしてどう返す？'],
    ['A「ちょっと聞いて」\nB「なに？」','やっぱいい','Bとしてどう返す？'],
    ['A「これ好き？」\nB「普通かな」','嫌いではない？','Bとしてどう返す？']
  ];
  for(const [ctx,q,ask] of contextChains){
    add('context',q+' '+ask,{context:ctx,tags:['context-dependent']});
  }

  // 同じ意味を少しずつ違う言い方で聞く。言い回しではなく意味を学ぶための固定ペア群。
  const paraphraseGroups=[
    ['今日どうだった？','今日はどんな日だった？','今日なんかあった？','今日一日どんな感じだった？'],
    ['今暇？','今時間ある？','今ちょっと話せる？','今手空いてる？'],
    ['それ好き？','それって好き？','それ好み？','それ結構好きな方？'],
    ['どうしてそう思う？','なんでそう思った？','そう考えた理由は？','何がそう思わせた？'],
    ['分かった？','意味伝わった？','理解できた？','今の話分かる？'],
    ['もう一回言って','もう一度お願い','さっきのもう一回言える？','もう一回説明してくれる？'],
    ['何て呼べばいい？','名前は？','なんて名前？','呼び方どうしたらいい？'],
    ['詳しく教えて','もう少し詳しく聞きたい','具体的には？','そこもうちょい聞かせて'],
    ['大丈夫？','平気？','問題ない？','いけそう？'],
    ['本当？','マジで？','ほんとにそうなの？','それ本当なの？']
  ];
  for(let g=0;g<paraphraseGroups.length;g++){
    for(const q of paraphraseGroups[g])add('paraphrase',q,{tags:['group-'+(g+1)]});
  }

  return Object.freeze(out.map(q=>Object.freeze(q)));
}

const QUESTION_BANK=buildQuestionBank();

function stableShuffle(items,seed){
  const copy=items.slice();
  let x=2166136261;
  for(const c of String(seed)){x^=c.charCodeAt(0);x=Math.imul(x,16777619);}
  const rnd=()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)/4294967296;};
  for(let i=copy.length-1;i>0;i--){const j=Math.floor(rnd()*(i+1));[copy[i],copy[j]]=[copy[j],copy[i]];}
  return copy;
}

function createQuestionTraining({
  url=process.env.TURSO_DATABASE_URL||'',
  authToken=process.env.TURSO_AUTH_TOKEN||'',
  client=null,
  clientFactory=null,
  logger=console
}={}){
  const enabled=Boolean(client||(String(url).trim()&&String(authToken).trim()));
  let db=client,readyPromise=null,lastError=null;
  const sessions=new Map();

  async function init(){
    if(readyPromise)return readyPromise;
    readyPromise=(async()=>{
      if(!enabled)return false;
      try{
        if(!db){
          const factory=clientFactory||(async config=>{
            const mod=await import('@libsql/client');
            return mod.createClient(config);
          });
          db=await factory({url:String(url),authToken:String(authToken)});
        }
        await db.executeMultiple(`
          CREATE TABLE IF NOT EXISTS question_training_sessions (
            session_id TEXT PRIMARY KEY,
            created_at INTEGER NOT NULL,
            display_name TEXT NOT NULL,
            consent INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS question_training_answers (
            answer_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            question_id TEXT NOT NULL,
            category TEXT NOT NULL,
            context_text TEXT,
            question_text TEXT NOT NULL,
            answer_text TEXT NOT NULL,
            shown_at INTEGER NOT NULL,
            answered_at INTEGER NOT NULL,
            response_ms INTEGER NOT NULL,
            order_no INTEGER NOT NULL,
            skipped INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX IF NOT EXISTS idx_question_answers_question ON question_training_answers(question_id);
          CREATE INDEX IF NOT EXISTS idx_question_answers_session ON question_training_answers(session_id,order_no);
          CREATE INDEX IF NOT EXISTS idx_question_answers_category ON question_training_answers(category);
        `);
        await db.execute('SELECT 1 AS ok');
        lastError=null;
        return true;
      }catch(error){
        lastError=String(error?.message||error);
        logger.error?.('Question training store init failed',lastError);
        try{db?.close?.();}catch{}
        db=null;readyPromise=null;
        return false;
      }
    })();
    return readyPromise;
  }

  async function start({name='',consent=false}={}){
    if(consent!==true)throw Error('学習用データとして保存することへの同意が必要です。');
    const displayName=clean(name,20)||'匿名';
    const sessionId=crypto.randomUUID();
    const order=stableShuffle(QUESTION_BANK.map(q=>q.id),sessionId);
    const now=Date.now();
    sessions.set(sessionId,{id:sessionId,name:displayName,order,index:0,shownAt:now,answered:0,skipped:0,createdAt:now});
    let stored=false;
    if(await init()){
      try{
        await db.execute({
          sql:'INSERT INTO question_training_sessions (session_id,created_at,display_name,consent) VALUES (?,?,?,1)',
          args:[sessionId,now,displayName]
        });
        stored=true;
      }catch(error){lastError=String(error?.message||error);}
    }
    return {sessionId,stored,bankSize:QUESTION_BANK.length,...current(sessionId)};
  }

  function current(sessionId){
    const s=sessions.get(String(sessionId||''));
    if(!s)throw Error('質問セッションが見つかりません。最初から入り直してください。');
    if(s.index>=s.order.length)return {done:true,answered:s.answered,skipped:s.skipped,total:s.order.length};
    const q=QUESTION_BANK.find(x=>x.id===s.order[s.index]);
    return {
      done:false,
      question:q,
      position:s.index+1,
      total:s.order.length,
      answered:s.answered,
      skipped:s.skipped
    };
  }

  async function answer({sessionId,questionId,answer='',skip=false}={}){
    const s=sessions.get(String(sessionId||''));
    if(!s)throw Error('質問セッションが見つかりません。');
    const state=current(sessionId);
    if(state.done)return state;
    const q=state.question;
    if(String(questionId||'')!==q.id)throw Error('表示中の質問と一致しません。');
    const text=clean(answer,600);
    if(!skip&&!text)throw Error('回答を入力するか、スキップしてください。');
    const now=Date.now(),responseMs=Math.max(0,Math.min(30*60*1000,now-s.shownAt));
    let stored=false;
    if(await init()){
      try{
        await db.execute({
          sql:`INSERT INTO question_training_answers
               (answer_id,session_id,question_id,category,context_text,question_text,answer_text,shown_at,answered_at,response_ms,order_no,skipped)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          args:[crypto.randomUUID(),s.id,q.id,q.category,q.context||null,q.question,text,s.shownAt,now,responseMs,s.index+1,skip?1:0]
        });
        stored=true;
      }catch(error){lastError=String(error?.message||error);}
    }
    if(skip)s.skipped++;else s.answered++;
    s.index++;s.shownAt=Date.now();
    return {stored,...current(sessionId)};
  }

  async function stats(){
    let answers=0,sessionsCount=0;
    if(await init()){
      try{
        const [a,s]=await Promise.all([
          db.execute('SELECT COUNT(*) AS count FROM question_training_answers WHERE skipped=0'),
          db.execute('SELECT COUNT(*) AS count FROM question_training_sessions')
        ]);
        answers=Number(a.rows?.[0]?.count||0);sessionsCount=Number(s.rows?.[0]?.count||0);
      }catch(error){lastError=String(error?.message||error);}
    }
    return {enabled,bankSize:QUESTION_BANK.length,liveSessions:sessions.size,answers,sessions:sessionsCount,lastError};
  }

  async function close(){try{db?.close?.();}catch{}}
  return {init,start,current,answer,stats,close};
}

module.exports={createQuestionTraining,QUESTION_BANK,buildQuestionBank,stableShuffle};
