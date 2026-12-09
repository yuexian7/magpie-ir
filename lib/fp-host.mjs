// Host adapter: a bounded file write / process dispatch, never a model call.
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {dir, prepare, newest, validToken, readJson, putOnce, localGateway, targetOf, terminal, finish, publish, harvest} from './fp-mailbox.mjs';

const terminalJob=(token,phase,error='')=>({token,phase,stage:'',error,dialogue:[]});

function launch(root,token) {
  // Executable is NOT a writable plugin option. Bun hosts use Node from PATH.
  const exe=process.versions.bun?'node':process.execPath;
  const child=spawn(exe,[join(root,'lib','fp-service.mjs'),'--work',String(token)],{
    cwd:root,detached:true,windowsHide:true,stdio:'ignore',
    // Magpie can propagate *_PROXY to child processes. Private loopback pin
    // headers must never go through a configured upstream HTTP proxy.
    env:{...process.env,NO_PROXY:'127.0.0.1,localhost,::1,[::1],'+(process.env.NO_PROXY||process.env.no_proxy||''),
      no_proxy:'127.0.0.1,localhost,::1,[::1],'+(process.env.no_proxy||process.env.NO_PROXY||'')},
  });
  const fail=()=>{
    try { if(!terminal(root,token)) finish(root,terminalJob(token,'error','指纹进程意外退出。请确认本机 Node 可用，再重新测试。')); } catch {}
  };
  child.once('error',fail);
  child.once('exit',fail);
  child.unref();
}
function cancelOne(root,token) {
  const progress=readJson(join(dir(root,token),'status.json')) || {};
  return finish(root,{...progress,...terminalJob(token,'cancelled'),detail:'已取消；不会写入这轮结果'});
}
export {mutateHistory} from './fp-mailbox.mjs';
export async function managePageFingerprint({root,request,cancel,gateway}) {
  const token=Number(request?.token);
  if(!validToken(token))return null;
  const prev=newest(root);
  if(prev>token) return null;
  if(prev && token>prev) {
    if(!terminal(root,prev)) cancelOne(root,prev);
    await harvest(root,prev);
  }
  prepare(root,token);
  // Never revive a stored intent just because Magpie rebooted the Bun host.
  if(terminal(root,token)) return harvest(root,token);
  if(Number(cancel?.of)===token){cancelOne(root,token);return harvest(root,token);}
  if(request.transport!=='page' || request.intent!=='sample-v1') {
    finish(root,terminalJob(token,'error','旧版测试请求已停用，请重新点「开始测试」'));return harvest(root,token);
  }
  let target,url;
  try { target=targetOf(request);url=localGateway(gateway); }
  catch { finish(root,terminalJob(token,'error','无效指纹目标；请选择模型和不含凭据的本机 HTTP 网关。'));return harvest(root,token); }
  const d=dir(root,token);
  const cmd={target,gateway:url,at:Date.now()};
  if(putOnce(join(d,'request.json'),cmd)) {
    const job=publish(root,{...target,phase:'running',stage:'start',requestsDone:0,requestsTotal:target.rounds*3,dialogue:[],error:''});
    try { launch(root,token); } catch { finish(root,terminalJob(token,'error','无法启动本机指纹进程'));return harvest(root,token); }
    return job;
  }
  const state=readJson(join(d,'status.json'));
  // Crashes before/after spawn cannot replay potentially billable samples.
  const since=Number(state?.beat || readJson(join(d,'request.json'))?.at);
  if(since && Date.now()-since>30_000) {
    finish(root,terminalJob(token,'error','指纹进程已中断，没有自动重复发题；可重新测试。'));return harvest(root,token);
  }
  return state;
}
