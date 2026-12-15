// Shared by offline tests/manual browser fixtures only. No real Magpie account
// files, no detector downloads, no configurable upstream URLs.
import {createServer} from 'node:http';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const SRC=dirname(dirname(fileURLToPath(import.meta.url)));
export const request=(token,extra={})=>({token,transport:'page',intent:'sample-v1',providerId:'p',modelId:'m',modelApiId:'m',modelName:'M',account:'a',rounds:1,...extra});
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export async function until(label,predicate,ms=10000){const end=Date.now()+ms;while(Date.now()<end){const value=await predicate();if(value)return value;await sleep(25);}throw new Error('Timed out: '+label);}
export function json(file){try{return JSON.parse(readFileSync(file,'utf8'));}catch(e){if(e.code==='ENOENT'||e instanceof SyntaxError)return null;throw e;}}
export const history=root=>json(join(root,'.ir-fingerprints.json'))?.records||[];
// Structurally valid empty bank; the real SDK loads/scores without any download.
export function seedBank(root){
  const stamp='2026-01-01T00:00:00Z';
  const bank=Buffer.from(JSON.stringify({schema:'lmfpd-data-v1',detector_schema:'shared-detector-v2',built_at:stamp,models:[],files:{'shared_detector.bin':{sha256:'fixture',parts:[]}}}));
  const head=Buffer.from(JSON.stringify({schema:'shared-detector-v2',bank_built_at:stamp,model_ids:[],response_counts:[]}));
  const detector=Buffer.alloc(Math.ceil((4+head.length)/4)*4);detector.writeUInt32LE(head.length);head.copy(detector,4);
  const length=Buffer.alloc(4);length.writeUInt32LE(bank.length);writeFileSync(join(root,'.ir-fp-data.bin'),Buffer.concat([length,bank,detector]));
}
export function tempRoot(prefix='ir-fp-offline-'){
  const root=mkdtempSync(join(tmpdir(),prefix));mkdirSync(join(root,'page'));
  for(const path of ['lib','vendor','package.json'])cpSync(join(SRC,path),join(root,path),{recursive:true});
  seedBank(root);return root;
}
export const readAsset=(root,file,fallback='')=>existsSync(join(root,'page',file))?readFileSync(join(root,'page',file),'utf8'):fallback;
export async function fakeGateway({rows=[{providerId:'p',account:'a',models:[{id:'m'}]}],hold=false,chatStatus=200,servedModel,omitStop=false,chunked=false,unlisted=false}={}){
  const seen={accounts:0,chats:0,ordinary:0,explicit:0,pages:0,aborted:0,pins:[],auth:[],models:[],questions:[],cookies:[],origins:[]};
  const pending=new Set();let held=hold;
  // chatModel only honours a listed cookie. A different provider can offer
  // the same short model name; it must not receive the original account pin.
  const listed=unlisted ? [{id:'other/m'}] : rows.flatMap(r=>r.models.map(m=>({id:r.providerId+'/'+(m.apiId||m.id)})));
  const srv=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    if(req.method==='GET'&&url.pathname==='/v1/magpie/accounts'){
      seen.accounts++;const data=rows.map((r,i)=>({provider:r.providerId,label:r.account||r.providerId,pin:'fixture-pin-'+i,id:'account-'+i,on:true,models:r.models.map(m=>({id:r.providerId+'/'+(m.apiId||m.id)}))}));
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data}));return;
    }
    if(req.method==='GET'&&url.pathname==='/deepseek-chat/models'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:listed,default:listed[0]?.id}));return;}
    if(req.method==='GET'&&url.pathname==='/deepseek-chat/'){seen.pages++;res.writeHead(200,{'content-type':'text/html'});res.end('<!doctype html><title>magpie chat</title><script src="page.js"></script><main>offline built-in chat fixture</main>');return;}
    if(req.method==='GET'&&url.pathname==='/deepseek-chat/page.js'){res.writeHead(200,{'content-type':'text/javascript'}).end('/* fixture page script: never automatically sends a message */');return;}
    const dedicated=url.pathname==='/deepseek-chat/anthropic/v1/messages';
    if(req.method!=='POST'||(!dedicated&&url.pathname!=='/v1/chat/completions'&&url.pathname!=='/v1/messages')){res.writeHead(404).end();return;}
    if(url.pathname==='/v1/chat/completions')seen.ordinary++;if(url.pathname==='/v1/messages')seen.explicit++;
    let raw='';for await(const c of req)raw+=c;const body=JSON.parse(raw);seen.chats++;seen.pins.push(req.headers['x-magpie-account']);seen.auth.push(req.headers.authorization);seen.models.push(body.model);seen.questions.push(body.messages.at(-1)?.content);seen.cookies.push(req.headers.cookie);seen.origins.push(req.headers.origin);
    const cookie=decodeURIComponent(req.headers.cookie?.match(/(?:^|; *)magpie_chat_model=([^;]+)/)?.[1]||'');
    const selected=dedicated ? (listed.find(m=>m.id===cookie) || listed[0])?.id : body.model;
    if(dedicated && selected!==body.model){
      res.writeHead(404,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'X-Magpie-Account: no account serves this model; its accounts are other'}}));
      return;
    }
    const send=()=>{pending.delete(send);if(res.destroyed)return;const values=Array.from({length:310},(_,i)=>String(1+(i*7+12)%355)).join(', ');
      const status=Array.isArray(chatStatus)?(chatStatus[seen.chats-1]??200):chatStatus;
      if(status!==200){res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'fixture failure'}}));return;}
      res.writeHead(200,{'content-type':'text/event-stream'});
      if(url.pathname==='/v1/chat/completions'){res.end('data: '+JSON.stringify({model:body.model,choices:[{delta:{content:values+' <script>NO_RAW_UPSTREAM_TEXT</script> sk-offlineSentinel'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');return;}
      const events=[{type:'message_start',message:{model:servedModel??selected,usage:{input_tokens:10}}},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:values+' <script>NO_RAW_UPSTREAM_TEXT</script> sk-offlineSentinel'}},{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:310}},...(!omitStop?[{type:'message_stop'}]:[])];
      const stream=events.map(e=>'event: '+e.type+'\r\ndata: '+JSON.stringify(e)+'\r\n\r\n').join('');
      if(chunked){for(let i=0;i<stream.length;i+=17)res.write(stream.slice(i,i+17));res.end();}else res.end(stream);};
    res.on('close',()=>{pending.delete(send);if(!res.writableEnded)seen.aborted++;});
    if(held)pending.add(send);else send();
  });
  await new Promise((r,j)=>srv.once('error',j).listen(0,'127.0.0.1',r));
  return {url:'http://127.0.0.1:'+srv.address().port,seen,hold(){held=true;},release(){held=false;for(const send of [...pending])send();},async close(){srv.closeAllConnections();await new Promise(r=>srv.close(r));}};
}
