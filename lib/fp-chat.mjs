// Both routes run in the isolated built-in chat page. Decide before any POST;
// never replay a question through another endpoint or drop the account pin.
import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,mkdirSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {parseNumbers} from '../vendor/lmfpd-sdk/index.js';
import {localGateway} from './fp-mailbox.mjs';

// Upstream chatInner clones all request headers and only removes content/encoding/
// beta/cookie headers: x-magpie-account survives into /v1/messages. The outer
// message_start model is t.model (cookie selection), NOT an independent attestation
// of the upstream model. Account isolation relies on that preserved pin contract.
export const CHAT_PATH='/deepseek-chat/';
export const CHAT_MESSAGES=CHAT_PATH+'anthropic/v1/messages';
export function discoverChromium({env=process.env,exists=existsSync,platform=process.platform}={}) {
  const paths=[env.IR_CHROME];
  for(const root of [env.ProgramFiles,env['ProgramFiles(x86)'],env.LOCALAPPDATA]) if(root)
    for(const file of ['Google/Chrome/Application/chrome.exe','Microsoft/Edge/Application/msedge.exe']) paths.push(join(root,file));
  if(platform==='darwin') paths.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge','/Applications/Chromium.app/Contents/MacOS/Chromium');
  if(platform!=='win32') paths.push('/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser','/opt/google/chrome/chrome');
  const found=paths.filter(Boolean).find(exists);
  if(!found) throw new Error('没有找到 Chrome、Edge 或 Chromium；请用 IR_CHROME 指定已安装浏览器（不会安装或唤出前台）');
  return found;
}
// Runs inside the loaded page, not Node fetch. Keep this function self-contained.
export async function pageChatRequest({model,pin,prompt,timeoutMs,explicitModel=false}) {
  const started=Date.now();
  const hostRestartHint=/plugin host|context canceled|agent canceled|宿主/i;
   const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort('timeout'),timeoutMs);
  let reader;
  try {
    if(location.pathname!=='/deepseek-chat/' || !pin) throw new Error('chat page or pin unavailable');
    document.cookie='magpie_chat_model='+encodeURIComponent(model)+'; Path=/deepseek-chat; SameSite=Strict';
    const cookie=document.cookie.split(';').map(x=>x.trim()).find(x=>x.startsWith('magpie_chat_model='));
    if(!cookie || decodeURIComponent(cookie.slice(cookie.indexOf('=')+1))!==model) throw new Error('model cookie mismatch');
    const key=localStorage.getItem('chat-demo:api-key');
    if(!key) throw new Error('chat page key unavailable');
    // chatModel ignores body.model and substitutes its default for an unlisted
    // cookie. Only the same-origin Messages route honours the explicit ID then.
    const path=explicitModel?'/v1/messages':'/deepseek-chat/anthropic/v1/messages';
    const response=await fetch(path,{method:'POST',redirect:'error',credentials:'same-origin',signal:controller.signal,
      headers:{'content-type':'application/json',accept:'text/event-stream',authorization:'Bearer '+key,'x-magpie-account':encodeURIComponent(pin)},
      body:JSON.stringify({model,messages:[{role:'user',content:[{type:'text',text:prompt}]}],stream:true,max_tokens:8192,thinking:{type:'disabled'},...(!explicitModel && {tools:[],title:{enabled:false}})})});
    if(!response.ok) {
      const detail=await response.text().catch(()=>'');
      const hostRestart=response.status===499||hostRestartHint.test(detail);
      return {ok:false,httpStatus:response.status,code:hostRestart?'hostrestart':'http',retryable:false,error:detail||('HTTP '+response.status)};
    }
    if(!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) throw new Error('chat did not return Anthropic SSE');
    reader=response.body.getReader();const decoder=new TextDecoder();
    let buffer='',text='',served='',terminal=false,firstByteMs=null,finish='',usage=null,seenStart=false;
    const frame=raw=>{
      const data=raw.split(/\r\n|\r|\n/).filter(x=>x.startsWith('data:')).map(x=>x.slice(5).replace(/^ /,'')).join('\n');
      if(!data)return;
      const event=JSON.parse(data);
      if(event.type==='error'||event.error) { const status=Number(event.error?.status || event.error?.status_code); const err=new Error(typeof event.error?.message==='string'?event.error.message:JSON.stringify(event.error||event)); err.httpStatus=Number.isInteger(status)?status:null; err.hostRestart=status===499||hostRestartHint.test(String(event.error?.message||'')); throw err; }
      if(event.type==='message_start') {
        if(seenStart) throw new Error('duplicate message_start');
        seenStart=true;served=event.message?.model;
        if(served!==model && !(explicitModel && served===model.slice(model.indexOf('/')+1))) throw new Error('chat response model does not equal selected model');
        usage=event.message?.usage||null;
      } else if(event.type==='content_block_start'&&event.content_block?.type==='text') text+=event.content_block.text||'';
      else if(event.type==='content_block_delta'&&event.delta?.type==='text_delta') {if(!seenStart)throw new Error('delta before message_start');text+=event.delta.text||'';}
      else if(event.type==='message_delta') {finish=event.delta?.stop_reason||finish;usage={...usage,...event.usage};}
      else if(event.type==='message_stop') {if(!seenStart)throw new Error('stop before message_start');terminal=true;}
      if(text.length>1_000_000)throw new Error('chat response too large');
    };
    while(true) {
      const {done,value}=await reader.read();
      if(value?.length&&firstByteMs===null)firstByteMs=Date.now()-started;
      buffer+=done?decoder.decode():decoder.decode(value,{stream:true});
      let cut;while((cut=/\r\n\r\n|\n\n|\r\r/.exec(buffer))) {frame(buffer.slice(0,cut.index));buffer=buffer.slice(cut.index+cut[0].length);}
      if(buffer.length>1_000_000)throw new Error('chat frame too large');
      if(done){if(buffer.trim()&&!terminal)frame(buffer);break;}
    }
    if(!terminal||!seenStart)throw new Error('chat stream ended without message_stop');
    if(['max_tokens','refusal','content_filter','tool_use'].includes(finish))throw new Error('chat response incomplete or refused');
    return {ok:true,text,response_model:served,finish,usage,firstByteMs,ms:Date.now()-started};
  } catch (err) {const hostRestart=!controller.signal.aborted&&(err?.hostRestart===true||err?.httpStatus===499);return {ok:false,httpStatus:err?.httpStatus,retryable:false,code:controller.signal.aborted?'timeout':hostRestart?'hostrestart':'protocol',error:controller.signal.aborted?'聊天网页请求超时，已停止（不自动重试）':String(err?.message||err)};}
   finally {clearTimeout(timer);try{await reader?.cancel();}catch{}}
}
const pause=ms=>new Promise(r=>setTimeout(r,ms));
// Retire rather than permanently delete profiles. No rm fallback. The directory
// remains recoverable in the system temp recovery area; never the user's profile.
function retire(profile) {const recovery=join(tmpdir(),'ir-fp-recovery');mkdirSync(recovery,{recursive:true});renameSync(profile,join(recovery,'chat-'+randomUUID()));}
export async function createChatTransport({url,model,accountPin,signal,browserPath,timeoutMs=180_000,startupMs=15_000,WebSocketImpl=globalThis.WebSocket,onProgress=()=>{}}={}) {
  let stage="browser";
  const progress=(next,detail)=>{stage=next;try{onProgress({stage:"chat",startupStage:next,detail});}catch{/* Display failures cannot interrupt a request. */}};
  progress("browser","正在启动隔离的后台浏览器；尚未发送题目…");
  const base=localGateway(url),pageURL=base+CHAT_PATH;
  if(!accountPin)throw new Error('没有账号 pin；聊天后台未启动');
  if(!model)throw new Error('没有所选模型；聊天后台未启动');
  if(typeof WebSocketImpl!=='function')throw new Error('后台聊天需要 Node 原生 WebSocket；当前运行时不可用，不会安装依赖或回退普通请求');
  if(signal?.aborted)throw new Error('cancelled');
  const browser=browserPath||discoverChromium();
  const profile=mkdtempSync(join(tmpdir(),'ir-chat-'));
  const child=spawn(browser,['--headless=new','--disable-background-networking','--disable-sync','--disable-extensions','--no-first-run','--no-default-browser-check','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','ignore'],windowsHide:true});
  let processError,ws,closed=false,closePromise,id=0,fatal=false,explicitModel=false;
  let requestId=0;
  const pending=new Map();child.once('error',e=>{processError=e;});
  const exited=new Promise(r=>child.once('close',r));
  const failPending=()=>{for(const p of pending.values())p.reject(new Error('chat browser disconnected'));pending.clear();};
  function cdp(method,params={},ms=5000) {
    if(ws?.readyState!==1)return Promise.reject(new Error('chat browser unavailable'));
    return new Promise((resolve,reject)=>{
      const key=++id,timer=setTimeout(()=>{pending.delete(key);reject(new Error('CDP timeout: '+method));},ms);
      pending.set(key,{resolve:r=>{clearTimeout(timer);resolve(r);},reject:e=>{clearTimeout(timer);reject(e);}});
      try{ws.send(JSON.stringify({id:key,method,params}));}catch(e){pending.get(key).reject(e);pending.delete(key);}
    });
  }
  async function evaluate(expression,ms=5000) {const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},ms);if(r.exceptionDetails)throw new Error('chat page evaluation failed');return r.result?.value;}
  function close() {
    if(closePromise)return closePromise;closed=true;signal?.removeEventListener('abort',onAbort);
    closePromise=(async()=>{
    if(ws?.readyState===1) {try{await cdp('Browser.close',{},1000);}catch{}ws.close();}
    if(child.exitCode===null&&!processError) {
      let timer;const done=await Promise.race([exited.then(()=>true),new Promise(r=>{timer=setTimeout(()=>r(false),1500);})]);clearTimeout(timer);
      if(!done){child.kill();let killTimer;await Promise.race([exited,new Promise(r=>{killTimer=setTimeout(r,1500);})]);clearTimeout(killTimer);}
    }
    failPending();try{retire(profile);}catch{/* Locked profile remains recoverable in its original temp path. */}
    })();return closePromise;
  }
  function onAbort(){fatal=true;void close();}
  signal?.addEventListener('abort',onAbort,{once:true});
  try {
    const deadline=Date.now()+startupMs;let port;
    while(Date.now()<deadline) {
      if(closed||signal?.aborted)throw new Error('cancelled');
      if(processError)throw processError;
      if(child.exitCode!==null)throw new Error('headless browser exited before startup');
      try{port=readFileSync(join(profile,'DevToolsActivePort'),'utf8').split(/\r?\n/)[0];}catch(e){if(!['ENOENT','EBUSY','EPERM'].includes(e.code))throw e;}
      if(port)break;await pause(50);
    }
    if(!/^\d+$/.test(port||''))throw new Error('headless browser startup timeout');
    progress("cdp","正在连接后台浏览器；尚未发送题目…");
    const response=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(5000),redirect:'error'});
    if(!response.ok)throw new Error('CDP target discovery failed');
    const target=(await response.json()).find(t=>t.type==='page');
    if(!target)throw new Error('headless page target unavailable');
    ws=new WebSocketImpl(target.webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('CDP connection timeout')),5000);ws.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});ws.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('CDP connection failed'));},{once:true});});
    ws.addEventListener('close',()=>{fatal=true;failPending();});
    ws.addEventListener('message',e=>{let m;try{m=JSON.parse(String(e.data));}catch{return;}if(m.id){const p=pending.get(m.id);pending.delete(m.id);if(m.error)p?.reject(new Error(m.error.message));else p?.resolve(m.result);}});
    await cdp('Page.enable');
    await cdp('Page.addScriptToEvaluateOnNewDocument',{source:'localStorage.setItem("chat-demo:api-key","magpie-deepseek-chat");document.cookie='+JSON.stringify('magpie_chat_model='+encodeURIComponent(model)+'; Path=/deepseek-chat; SameSite=Strict')+';'});
    progress("page","正在载入本机内置聊天页；尚未发送题目…");
    const navigation=await cdp('Page.navigate',{url:pageURL});if(navigation.errorText)throw new Error('built-in chat navigation failed');
    let ready=false;
    // Our request is self-contained: wait for parsed page identity, not unrelated
    // images/styles to finish loading. This does not send or replay a model POST.
    while(Date.now()<deadline){if(closed)throw new Error('cancelled');ready=await evaluate('location.href==='+JSON.stringify(pageURL)+' && document.readyState!=="loading" && document.title==="magpie chat" && !!document.querySelector('+JSON.stringify('script[src="page.js"]')+')');if(ready)break;await pause(50);}
    if(!ready)throw new Error('本地内置聊天网页不可用；不会回退普通 API');
    // The picker ignores cookies for models suppressed by group.unlists.
    // Verify its actual catalog before sending a question, then explicitly
    // address unlisted models inside this same isolated page.
    progress("catalog","正在核对聊天模型目录与固定模型入口；尚未发送题目…");
    const catalogMs=Math.max(1,Math.min(5000,deadline-Date.now()));
    const selection=await evaluate("(async()=>{const model="+JSON.stringify(model)+";localStorage.setItem('magpie:chat-model',model);const key=localStorage.getItem('chat-demo:api-key');const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),"+catalogMs+");try{const r=await fetch('/deepseek-chat/models',{headers:{authorization:'Bearer '+key},redirect:'error',signal:ac.signal});if(!r.ok)return {ok:false,httpStatus:r.status};const j=await r.json();return {ok:Array.isArray(j.data),listed:j.data?.some(m=>m.id===model)};}catch{return {ok:false};}finally{clearTimeout(timer);}})()",catalogMs+1000);
    if(!selection?.ok){const e=new Error("cannot verify chat model catalog");e.httpStatus=selection?.httpStatus;throw e;}
    explicitModel=!selection.listed;
    progress("ready","后台聊天已就绪，即将按固定账号和模型发送题目…");
    return {close,async ask({challenge,signal:askSignal}) {
      const fail=(error,code='protocol')=>({ok:false,error,code,retryable:false,expected_count:Number(challenge?.expected_count)||0});
      if(fatal||closed)return fail('聊天后台已停止，不会补题');
       if(askSignal?.aborted)return {...fail('已取消','cancelled'),cancelled:true};
       const slot=String(++requestId);
      const abort=()=>{fatal=true;void close();};askSignal?.addEventListener('abort',abort,{once:true});
      try {
        const args={model,pin:accountPin,prompt:String(challenge?.prompt||''),timeoutMs,explicitModel};
        // Start in the independent webpage without a long outstanding CDP await.
         await evaluate("globalThis.__irChatSlots??={};globalThis.__irChatSlots["+JSON.stringify(slot)+"]={done:false};("+pageChatRequest.toString()+")("+JSON.stringify(args)+").then(x=>{globalThis.__irChatSlots["+JSON.stringify(slot)+"]={done:true,result:x};},e=>{globalThis.__irChatSlots["+JSON.stringify(slot)+"]={done:true,result:{ok:false,error:String(e.message||e),retryable:false}};});true");
         let out;const deadline=Date.now()+timeoutMs+5000;
         while(Date.now()<deadline){if(askSignal?.aborted||closed)throw new Error("cancelled");const status=await evaluate("globalThis.__irChatSlots?.["+JSON.stringify(slot)+"]");if(status?.done){out=status.result;await evaluate("delete globalThis.__irChatSlots["+JSON.stringify(slot)+"];true");break;}await pause(250);}
        if(!out)throw new Error("聊天网页请求超时");
        if(!out?.ok){fatal=out?.retryable!==true;return {...fail(out?.error||'聊天请求失败',out?.code),retryable:out?.retryable===true,httpStatus:out?.httpStatus};}
        const numbers=parseNumbers(out.text).length,expected=Number(challenge?.expected_count)||0;
        if(expected>=80&&numbers<Math.max(80,Math.ceil(expected*0.55))){fatal=true;return fail('聊天回答数字不足，不作为成功样本','truncated');}
        return {...out,numbers,expected_count:expected,retryable:false};
      }catch(err){fatal=true;return fail(askSignal?.aborted?'已取消':String(err?.message||err),askSignal?.aborted?'cancelled':'network');}
       finally{askSignal?.removeEventListener('abort',abort);}
    }};
  }catch(e){
    await close();
    if(signal?.aborted)throw e;
    // Only fixed, non-secret startup diagnostics reach the public progress file.
    const labels={browser:"启动隔离浏览器失败",cdp:"连接后台浏览器失败",page:"本机内置聊天页载入失败",catalog:"聊天模型目录核对失败"};
    const error=new Error((labels[stage]||"后台聊天启动失败")+"；没有发送题目，也不会自动重试。");
    error.startupStage=stage;error.code="startup";
    if(Number.isInteger(e?.httpStatus))error.httpStatus=e.httpStatus;
    throw error;
  }
}
