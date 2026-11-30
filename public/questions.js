(()=>{
'use strict';
const $=id=>document.getElementById(id);
let sessionId='',current=null,busy=false;

function toast(text){$('toast').textContent=text;$('toast').hidden=false;clearTimeout(toast.t);toast.t=setTimeout(()=>$('toast').hidden=true,2400);}
async function api(body){
  const res=await fetch('/questions/api',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const data=await res.json().catch(()=>({}));
  if(!res.ok||data.ok===false)throw Error(data.error||'通信に失敗しました。');
  return data;
}
function labelCategory(key){
  return ({
    daily:'日常',preference:'好み',experience:'経験',emotion:'感情',future:'未来',opinion:'意見',self:'自分について',
    language:'言葉の使い方',meta:'会話そのもの',topic:'話題',choice:'二択',choice_reason:'二択＋理由',
    hypothetical:'もしも',hypothetical_reason:'もしも＋理由',response:'返答',context:'文脈依存',paraphrase:'言い換え'
  })[key]||'QUESTION';
}
function render(state){
  if(state.bankSize)$('bankSize').textContent=Number(state.bankSize).toLocaleString('ja-JP');
  if(state.done){
    $('questionPanel').hidden=true;$('donePanel').hidden=false;return;
  }
  current=state.question;
  $('startPanel').hidden=true;$('donePanel').hidden=true;$('questionPanel').hidden=false;
  $('category').textContent=labelCategory(current.category);
  $('position').textContent=state.position+' / '+state.total;
  $('answered').textContent=state.answered;
  $('skipped').textContent=state.skipped;
  $('trackFill').style.width=(state.position/state.total*100)+'%';
  $('context').hidden=!current.context;$('context').textContent=current.context||'';
  $('question').textContent=current.question;
  $('answer').value='';$('charCount').textContent='0 / 600';$('saveState').textContent='';
  $('answer').focus();
}
async function start(){
  $('startError').textContent='';
  if(!$('consent').checked){$('startError').textContent='学習用保存への同意が必要です。';return;}
  $('start').disabled=true;
  try{
    const data=await api({action:'start',name:$('name').value,consent:true});
    sessionId=data.sessionId;sessionStorage.setItem('questionTrainingSession',sessionId);
    render(data);
    if(data.stored===false)toast('開始できたが、学習DBへの保存状態を確認できなかった');
  }catch(err){$('startError').textContent=err.message;}
  finally{$('start').disabled=false;}
}
async function submit(skip=false){
  if(busy||!sessionId||!current)return;
  const answer=$('answer').value.trim();
  if(!skip&&!answer){toast('回答を書くか、スキップしてくれ');return;}
  busy=true;$('submit').disabled=true;$('skip').disabled=true;
  $('saveState').textContent='保存中…';
  try{
    const data=await api({action:'answer',sessionId,questionId:current.id,answer,skip});
    $('saveState').textContent=data.stored===false?'次へ（DB保存は失敗）':'保存済み';
    if(data.stored===false)toast('回答は進んだが、学習DBへの保存に失敗した');
    render(data);
  }catch(err){$('saveState').textContent='';toast(err.message);}
  finally{busy=false;$('submit').disabled=false;$('skip').disabled=false;}
}

$('start').onclick=start;
$('answerForm').addEventListener('submit',e=>{e.preventDefault();submit(false);});
$('skip').onclick=()=>submit(true);
$('answer').addEventListener('input',e=>$('charCount').textContent=[...e.target.value].length+' / 600');
$('answer').addEventListener('keydown',e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)&&!e.isComposing){e.preventDefault();submit(false);}});
$('restart').onclick=()=>{sessionId='';current=null;sessionStorage.removeItem('questionTrainingSession');$('donePanel').hidden=true;$('startPanel').hidden=false;window.scrollTo({top:0,behavior:'smooth'});};
})();