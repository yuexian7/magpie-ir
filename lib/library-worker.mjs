// Independent download: shared Bun host restarts cannot cancel the library request.
import {readFile,writeFile,rename} from "node:fs/promises";
import {join,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {ensureModelLibrary} from "./model-library.mjs";
const root=dirname(dirname(fileURLToPath(import.meta.url))),token=Number(process.argv[2]);
if(!Number.isSafeInteger(token)||token<1)throw new Error("Invalid library token");
const file=join(root,".ir-library-job.json");
async function atomic(path,text){const tmp=path+"."+process.pid+".tmp";await writeFile(tmp,text);await rename(tmp,path);}
let chain=Promise.resolve(),last=0;
function progress(p){const now=Date.now();if(p.phase==="downloading"&&now-last<200)return;last=now;const job={...p,token,automatic:process.argv[3]==="automatic",pid:process.pid,updatedAt:now};chain=chain.catch(()=>{}).then(async()=>{await atomic(file,JSON.stringify(job));await atomic(join(root,"page","library-progress.js"),"window.__IR_LIBRARY_PROGRESS__ = "+JSON.stringify(job).replace(/</g,"\\u003c")+";\n");});}
progress({phase:"downloading",receivedBytes:0,totalBytes:null,error:""});
const result=await ensureModelLibrary({file:join(root,".ir-model-library.json"),force:true,onProgress:progress});
progress(result.error?{phase:"error",error:result.error,hasCache:!!result.data}:{phase:"ready",fetchedAt:result.data.fetchedAt,count:result.data.count,previousCount:result.data.previousCount,countDelta:result.data.countDelta,dataDate:result.data.dataDate,updatedAtSource:result.data.updatedAt,downloaded:true,error:""});
await chain;
