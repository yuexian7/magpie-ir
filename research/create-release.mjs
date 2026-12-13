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
const preview = repo === 'magpie-ir' && /^\d+\.\d+\.\d+-preview\.[1-9]\d*$/.test(version);
const modes = preview ? ['inspect','snapshot','release','assets','publish','verify'] : ['inspect','create','release','assets','publish','verify'];
if (!repo || (!preview && !/^\d+\.\d+\.\d+$/.test(version)) || !modes.includes(mode)) throw Error('unexpected repository, version or action');
const api = 'https://api.github.com', path = '/repos/' + owner + '/' + repo;
const git = (...args) => execFileSync('git', args, { encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trim();
const credential = execFileSync('git', ['credential','fill'], { input:'protocol=https\nhost=github.com\npath=' + owner + '/' + repo + '.git\n\n', encoding:'utf8', timeout:10000, stdio:['pipe','pipe','ignore'], env:{...process.env, GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'never'} });
const secret = credential.split(/\r?\n/).find(s => s.startsWith('password='))?.slice(9);
if (!secret) throw Error('no GitHub credential');
async function call(endpoint, {method='GET', json, bytes, type, missing=false}={}) {
  const url = new URL(endpoint, api);
  if (![api,'https://uploads.github.com'].includes(url.origin)) throw Error('unexpected API origin');
  const response = await fetch(url,{method,redirect:'error',signal:AbortSignal.timeout(preview && bytes ? 480000 : 18000),headers:{Authorization:'Bearer '+secret,Accept:'application/vnd.github+json','User-Agent':'ir-plugin-publisher','X-GitHub-Api-Version':'2022-11-28',...(type||json?{'Content-Type':type||'application/json'}:{})},body:bytes|| (json ? JSON.stringify(json):undefined)});
  if (missing && response.status===404) return null;
  if (!response.ok) throw Error(method+' '+url.pathname+' HTTP '+response.status);
  return response.json();
}
const account=await call('/user'); if(account.login!==owner) throw Error('authenticated account is not repository owner');
const remote=await call(path,{missing:true});
if(mode==='inspect') {
  const latest=remote ? await call(path+'/releases/latest',{missing:true}) : null;
  console.log(JSON.stringify({account:owner,repo,exists:!!remote,private:remote?.private,push:remote?.permissions?.push,latest:latest?.tag_name ?? null}));
} else if(preview) {
  if(remote?.permissions?.push!==true || git('remote','get-url','origin')!=='https://github.com/'+owner+'/'+repo+'.git') throw Error('unexpected preview repository');
  const { publishPreview } = await import('./preview-release.mjs');
  await publishPreview({call,git,path,tag,version,mode,dir:process.argv[3]});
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
      '移除无意义的 IR 工作区字段和开发者项目目录硬编码。默认从 Magpie 标准安装发现文件获取 IR 桥接，不要求其他用户具有同一个项目目录。',
      '忽略历史 irWorkspace 配置，保留可选的手动桥接信息文件；保存设置会只写当前有效字段。',
      '保留双向 challenge 确认、共享最近测试记录、原生设置入口和严格来源身份校验；连通灯仅证明桥接可达，不代表真实付费模型恢复已经成功。',
      '支持范围不变：仅在精确终端回执、原会话和单次置后 ACK 一致时发送一次「继续」；默认关闭，不修改原组或停用账户。',
      '发布包通过构建、80 项回归、独立离线安装、payload 校验、真实 Cordis/DSH SDK 及 Desktop 等价载体门禁。真实付费模型恢复未测。'
    ] : [
      '页面使用完整可用宽高，设置页取消限宽；模型名称与ID各占一行，超长省略并可悬停查看全称。',
      '真实模型候选和搜索结果用绿色勾标记自动匹配结果；菜单内部滚动不关闭，动态内容重新校准位置。',
      '模型能力分档同步调整为强≥80、中70–<80、弱<70，实际路由与页面预览一致。',
      '添加模型默认仅列最近四个日历月已发布模型，搜索仍检索全部；已有组成员显示为模型ID·供应商名称。',
      '修复HTTP/SSE 499被当作不可恢复失败：原账号、原模型、原题退避重试一次，不换模型或补题；用户取消仍立即中断，其他拒绝、超时与协议错误不重试。',
      '验证：60个测试文件全部通过，含隔离Chromium的499恢复、次数上限、账号pin和原题一致性、用户取消回归，以及8项页面DOM布局验收。完整真实收费指纹轮次未实测。'
    ];
    rel=await call(path+'/releases',{method:'POST',json:{tag_name:tag,target_commitish:head,name:(dsh?'上游异常自动继续 ':'IR ')+version,body:notes.join('\n\n'),draft:dsh,prerelease:false}});
  } else if(!rel)throw Error('release not found');
  if(mode==='assets') {if(!dsh||!rel.draft)throw Error('uploads require matching draft');await inspectAssets(rel,true);}
  if(mode==='publish') {if(!dsh||!rel.draft)throw Error('only publish matching draft');await inspectAssets(rel);rel=await call(path+'/releases/'+rel.id,{method:'PATCH',json:{draft:false}});}
  if(mode==='verify') {await inspectAssets(rel);const latest=await call(path+'/releases/latest');if(latest.tag_name!==tag||rel.draft||rel.prerelease)throw Error('release is not the published latest version');}
  console.log(JSON.stringify({action:mode,tag,commit:head,draft:rel.draft,url:rel.html_url}));
}
