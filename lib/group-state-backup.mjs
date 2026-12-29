import { mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
export const GROUP_STATE_KEYS=["groupModelSelections","groupModelOwnership","groupModelFilters","groupModelProviders","groupModelSelectAll","groupModelChatOff","groupAbilitySources","groupModelAbilitySources"];
export function groupStateChanged(before,after) {
  return before && typeof before==="object" && GROUP_STATE_KEYS.some(key=>JSON.stringify(before[key])!==JSON.stringify(after[key]));
}
// Local-only private snapshots, covered by backups/ in .gitignore.
// The previous state must be durable before any group map change is published.
export async function backupGroupState(dir,before,after,writeAtomic) {
  if(!groupStateChanged(before,after))return false;
  const folder=join(dir,"backups"),prefix="ir-group-state-";
  await mkdir(folder,{recursive:true});
  const name=prefix+Date.now()+"-"+Math.random().toString(36).slice(2,10)+".json";
  await writeAtomic(join(folder,name),JSON.stringify(before,null,1)+"\n");
  // Only files in our namespace are rotated; other backup types are untouched.
  const files=(await readdir(folder)).filter(x=>/^ir-group-state-[0-9]+-[a-z0-9]+\.json$/.test(x)).sort().reverse();
  for(const old of files.slice(10)){try{await unlink(join(folder,old));}catch{ /* retain rather than lose backups */ }}
  return true;
}
