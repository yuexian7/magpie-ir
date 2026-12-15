// Host adapter: a bounded file write / process dispatch, never a model call.
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {dir, prepare, newest, validToken, readJson, putOnce, localGateway, targetOf, terminal, finish, publish, harvest, workerAlive} from './fp-mailbox.mjs';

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
  const fail=(reason)=>{
    const missing=reason?.code==='ENOENT';
    const detail=missing ? '没有找到本机 Node，识别工作进程无法启动；请安装或修复 Node 后手动重新测试。'
      : '识别工作进程意外退出'+(Number.isInteger(reason)?'（退出码 '+reason+'）':'')+'；这一轮不会自动重发题目，请检查本机 Node 后重新测试。';
    try { if(!terminal(root,token)) finish(root,{...terminalJob(token,'error',detail),stage:'start',failureCode:'worker-start'}); } catch {}
  };
  child.once('error',fail);
  child.once('exit',fail);
  child.unref();
}
function cancelOne(root,token) {
  const progress=readJson(join(dir(root,token),'status.json')) || {};
  return finish(root,{...progress,...terminalJob(token,'cancelled'),detail:'已取消，这一轮不会写入结果'});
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
  // 用户点「取消」必须马上有反应：先处理取消，再谈已经写好的终局。
  // 顺序反了会出现「按了取消毫无反应」——一条旧终局把取消挡在门外，
  // 用户就只能等进程自己结束。
  if(Number(cancel?.of)===token && !terminal(root,token)) {
    cancelOne(root,token);
    return harvest(root,token);
  }
  // Never revive a stored intent just because Magpie rebooted the Bun host.
  if(terminal(root,token)) return harvest(root,token);
  if(request.transport!=='page' || request.intent!=='sample-v1') {
    finish(root,terminalJob(token,'error','旧的测试请求已停用，请重新点「开始测试」'));return harvest(root,token);
  }
  let target,url;
  try { target=targetOf(request);url=localGateway(gateway); }
  catch { finish(root,terminalJob(token,'error','测试目标无效；请选好模型，并确认网关是不带账号密码的本机地址。'));return harvest(root,token); }
  const d=dir(root,token);
  const cmd={target,gateway:url,at:Date.now()};
  if(putOnce(join(d,'request.json'),cmd)) {
    const job=publish(root,{...target,phase:'running',stage:'start',requestsDone:0,requestsTotal:target.rounds*3,dialogue:[],error:''});
    try { launch(root,token); } catch { finish(root,terminalJob(token,'error','没法在本机启动识别进程'));return harvest(root,token); }
    return job;
  }
  const state=readJson(join(d,'status.json'));
  // Crashes before/after spawn cannot replay potentially billable samples.
  const since=Number(state?.beat || readJson(join(d,'request.json'))?.at);
  const waited=since && Date.now()-since>30_000;
  // 进程还活着就继续等：进度慢不等于断掉，判断要连进程一并核对。
  if(waited && !workerAlive(root,token)) {
    finish(root,terminalJob(token,'error','识别进程已经中断，这一轮没有自动重新发题；可以重新测试。'));return harvest(root,token);
  }
  return state;
}
