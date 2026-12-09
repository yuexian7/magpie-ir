// From the repository being published: node <this file> inspect|create|release|assets|publish|verify.
// Only the two named projects and official GitHub endpoints are accepted. Never print credentials.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
const owner = 'yuexian7';
const pack = JSON.parse(await readFile('package.json', 'utf8'));
const dsh = pack.name === 'dsh-upstream-auto-continue';
const repo = dsh ? pack.name : pack.name === 'magpie-intelligent-routing' ? 'magpie-ir' : '';
const version = pack.version, tag = 'v' + version, mode = process.argv[2];
if (!repo || !/^\d+\.\d+\.\d+$/.test(version) || !['inspect','create','release','assets','publish','verify'].includes(mode)) throw Error('unexpected repository, version or action');
const api = 'https://api.github.com', path = '/repos/' + owner + '/' + repo;
const git = (...args) => execFileSync('git', args, { encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trim();
const credential = execFileSync('git', ['credential','fill'], { input:'protocol=https\nhost=github.com\npath=' + owner + '/' + repo + '.git\n\n', encoding:'utf8', timeout:10000, stdio:['pipe','pipe','ignore'], env:{...process.env, GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'never'} });
const secret = credential.split(/\r?\n/).find(s => s.startsWith('password='))?.slice(9);
if (!secret) throw Error('no GitHub credential');
async function call(endpoint, {method='GET', json, bytes, type, missing=false}={}) {
  const url = new URL(endpoint, api);
  if (![api,'https://uploads.github.com'].includes(url.origin)) throw Error('unexpected API origin');
  const response = await fetch(url,{method,redirect:'error',signal:AbortSignal.timeout(18000),headers:{Authorization:'Bearer '+secret,Accept:'application/vnd.github+json','User-Agent':'ir-plugin-publisher','X-GitHub-Api-Version':'2022-11-28',...(type||json?{'Content-Type':type||'application/json'}:{})},body:bytes|| (json ? JSON.stringify(json):undefined)});
  if (missing && response.status===404) return null;
  if (!response.ok) throw Error(method+' '+url.pathname+' HTTP '+response.status);
  return response.json();
}
const account=await call('/user'); if(account.login!==owner) throw Error('authenticated account is not repository owner');
const remote=await call(path,{missing:true});
if(mode==='inspect') {
  const latest=remote ? await call(path+'/releases/latest',{missing:true}) : null;
  console.log(JSON.stringify({account:owner,repo,exists:!!remote,private:remote?.private,push:remote?.permissions?.push,latest:latest?.tag_name ?? null}));
} else if(mode==='create') {
  if(!dsh || remote) throw Error('create only applies to a missing DSH repository');
  const ir=await call('/repos/'+owner+'/magpie-ir');
  const created=await call('/user/repos',{method:'POST',json:{name:repo,description:pack.description,private:ir.private,auto_init:false}});
  console.log(created.html_url, 'private='+created.private);
} else {
  if(remote?.permissions?.push!==true || git('remote','get-url','origin')!=='https://github.com/'+owner+'/'+repo+'.git') throw Error('unexpected push target');
  const head=git('rev-parse','HEAD'), tagged=git('rev-parse',tag+'^{commit}');
  const ref=await call(path+'/git/ref/tags/'+tag);
  // Lightweight and annotated tags both resolve to the pushed commit.
  const remoteCommit=ref.object.type==='tag' ? (await call('/repos/'+owner+'/'+repo+'/git/tags/'+ref.object.sha)).object?.sha : ref.object.sha;
  if(head!==tagged || remoteCommit!==head) throw Error('checks require a pushed tag pointing at local HEAD');
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  const bundle='dsh-upstream-auto-continue-'+version+'.tgz';
  const assets=dsh ? [bundle,bundle+'.sha256'] : [];
  const inspectAssets=async(rel,upload=false)=>{
    if (!dsh) return;
    const dir=process.argv[3]; if (!dir) throw Error('verified asset directory required');
    const report=JSON.parse(await readFile(join(dir,'verification.json'),'utf8'));
    if(!report.ok||!report.offlineInstall||!report.payloadMatchesSource||report.tarball!==bundle) throw Error('invalid package verification');
    const files=await call(path+'/releases/'+rel.id+'/assets');
    for(const name of assets){
      const data=await readFile(join(dir,name)), hash=sha(data);
      if(name===bundle && (hash!==report.sha256||data.length!==report.bytes))throw Error('package no longer matches verification');
      if(name!==bundle && !data.toString('utf8').trim().startsWith(report.sha256+' '))throw Error('checksum file mismatch');
      let asset=files.find(f=>f.name===name);
      if(!asset && upload){
        const url=new URL(rel.upload_url.split('{')[0]);if(url.origin!=='https://uploads.github.com'||url.pathname!==path+'/releases/'+rel.id+'/assets')throw Error('unexpected asset endpoint');
        url.searchParams.set('name',basename(name));asset=await call(url.href,{method:'POST',bytes:data,type:name===bundle?'application/gzip':'text/plain'});
      }
      if(!asset||asset.state!=='uploaded'||asset.size!==data.length||asset.digest!=='sha256:'+hash)throw Error('remote asset missing or mismatched: '+name);
      console.log(name,asset.digest);
    }
  };
  const list=await call(path+'/releases?per_page=40'); let rel=list.find(r=>r.tag_name===tag);
  if(mode==='release') {
    if(rel)throw Error('release already exists; inspect and resume without recreating');
    const notes=dsh ? [
      '本机 DSH 与 Magpie IR 的上游异常联动。安装下方 tgz，在设置页测试连通，并手工将对应 provider baseURL 指向桥接地址。默认不自动继续。',
      '设置页「测试双向连通」以前点了像没反应：5 秒轮询会无条件清掉动作刚写下的错误。现在有动作在进行时轮询避让，结束后直接显示「测试通过」或具体原因。',
      '连通灯不再每几秒闪一次：改为读 IR 健康接口的 proofAt（最后一次真实回显时间），任一侧测试成功两端都记 2 分钟。灯只用于展示，不构成续发授权。',
      '版本号收敛到 lib/bridge.js 的 VERSION 一处，心跳与测试不再各写死一份（0.1.1 时代就是两处漂移）。',
      '需要 IR 0.9.2。只在原会话、精确终端回执与单次置后 ACK 一致时发送一次「继续」；不会修改原组或停用账户。',
      '验证：node --test 67 项全绿；本地 SDK、离线安装的包内容、合成上游和双插件协议闭环。未使用真实付费模型测试。'
    ] : [
      '模型识别 499 的根因已实测确认：Magpie 的插件后台是所有插件共用的一个进程，只要 plugins.json 变了就重启它，在途请求当场断掉并记成 499「the agent canceled the request」。受控实验：写 plugins.json 会重启一次，写插件目录里的其它文件不会。',
      '因此识别测试改成扛得住重启：499 与 plugin host / context canceled 这类文本判定为可重试，重试从 3 秒起步（日志里 Magpie 退避常见 13 秒一轮）；用户主动取消仍然立刻停下，不重试。',
      '多账号供应商按账号分别显示额度，不再只挑一个账号——mclaw 两个账号各自显示剩余 499595 与 0。账号专属模型也分开显示：账号 1 只能用 A 就只显示 A。',
      '去掉已死的旧插件 ID（kira-plugin / qoder-plugin / qoder-cn-plugin）：它们在 Magpie 里已经没有账号，使用记录各只有 4 条。显示名改为从真实数据取，界面上不会再出现带 -plugin 的名字，也不会再显示这些死条目的模型。',
      '通用模型 ID 解析到同族最新：deepseek-flash → deepseek-v4.1-flash-1017。带版本号的查询仍然精确命中，不会被悄悄改价。',
      '内置 Smart 路由方案默认换成当前在用的五条（先用快过期/快重置的额度，再按总可用量兜底），其他人装完默认看到同一套。',
      '双向连通：健康接口新增 proofAt，任一侧测试成功两端都显示连通，灯不再闪。上游异常避让现在会落盘（带 TTL），插件后台或网关重启后异常模型依然排在最后，不至于「继续」又撞同一个模型。',
      '验证：全量自动化测试 0 个失败文件（新增 27 项断言）；DSH 侧 67 项全绿；实时核对行数 51 → 48、-plugin 行 0、mclaw 双账号各自额度、xingchi 按账号分模型、桥接 version 0.9.2 且 proofAt 有值。'
    ];
    rel=await call(path+'/releases',{method:'POST',json:{tag_name:tag,target_commitish:head,name:(dsh?'上游异常自动继续 ':'IR ')+version,body:notes.join('\n\n'),draft:dsh,prerelease:false}});
  } else if(!rel)throw Error('release not found');
  if(mode==='assets') {if(!dsh||!rel.draft)throw Error('uploads require matching draft');await inspectAssets(rel,true);}
  if(mode==='publish') {if(!dsh||!rel.draft)throw Error('only publish matching draft');await inspectAssets(rel);rel=await call(path+'/releases/'+rel.id,{method:'PATCH',json:{draft:false}});}
  if(mode==='verify') {await inspectAssets(rel);const latest=await call(path+'/releases/latest');if(latest.tag_name!==tag||rel.draft||rel.prerelease)throw Error('release is not the published latest version');}
  console.log(JSON.stringify({action:mode,tag,commit:head,draft:rel.draft,url:rel.html_url}));
}
