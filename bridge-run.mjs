// Detached companion owns only loopback nonces. Never starts a replacement GUI.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridgeService } from './lib/bridge-service.mjs';
import { createBridgeRuntime } from './lib/bridge-runtime.mjs';
const pluginDir=dirname(fileURLToPath(import.meta.url));
const version=process.env.IR_BRIDGE_VERSION||'0.9.2';
const arg=process.argv.find(a=>a.startsWith('--port='));
const port=arg?Number(arg.slice(7)):34679;
const magpieUrl=process.env.IR_BRIDGE_MAGPIE||'http://127.0.0.1:3425';
const runtime=createBridgeRuntime(pluginDir);
const service=createBridgeService({pluginDir,version,port,magpieUrl,...runtime});
try{await service.start();}catch{console.error('IR bridge could not start on its loopback port');process.exit(2);}
let stopping=false;
const stop=async()=>{if(stopping)return;stopping=true;await service.stop();process.exit(0);};
process.on('SIGINT',stop);process.on('SIGTERM',stop);
