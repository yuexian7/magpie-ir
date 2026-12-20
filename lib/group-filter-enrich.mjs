// Magpie 原始模型的「调用限制 / 图片输入」来源。
// 只读 Magpie 自己的配置与原生有效能力。字符串模型清单只表示成员，
// 不能抹掉 plugin-providers 的能力。IR 的 realModel 映射不代表原模型能力。
const IMAGE_TOKEN=/^(image|images|图片)$/i;
function asArray(v){return Array.isArray(v)?v:[];}
function hasImage(input){return asArray(input).some(x=>IMAGE_TOKEN.test(String(x)));}
// 单个原模型对象的白名单摘要：input / image / vision，绝不整份 JSON（含凭据）。
export function magpieCapabilityOf(raw){
  if(!raw||typeof raw!=="object")return null;
  const cap={};
  // Native effective value; ownImages is only the vendor default for reset.
  if(typeof raw.images==="boolean"){
    cap.images=raw.images;
    cap.supportsImage=raw.images;
    return cap;
  }
  const list=Array.isArray(raw.input)?raw.input:Array.isArray(raw.inputs)?raw.inputs:null;
  if(list)cap.input=list.map(String);
  // pluginCatalog carries image:true even without imageSaid. A serialized
  // default false is not explicit unless imageSaid is true (plugins.go).
  if(typeof raw.image==="boolean"&&(raw.image===true||raw.imageSaid!==false))cap.image=raw.image;
  if(typeof raw.vision==="boolean")cap.vision=raw.vision;
  if(!Object.keys(cap).length)return null;
  // 明确的 false 优先于 input 列表：Magpie 关掉图片输入时，即使目录 input 写了 image 也按 false。
  const blocked=cap.image===false||cap.vision===false;
  cap.supportsImage=!blocked&&(cap.image===true||cap.vision===true||hasImage(cap.input));
  return cap;
}
// 新模型键按账号隔离，内部 id 与计费/额度覆盖键一致；旧共享键只作兼容。
export function callLimitKeyOf(r,m){
  const pid=String(r.providerId||r.key||"unknown");
  const account=String(r.account??r.accountId??(String(r.key||"").startsWith(pid+"|")?String(r.key).slice(pid.length+1):""));
  return pid+"|"+account+"|"+String(m.id||m.apiId);
}
function callLimitCandidates(r,m){
  const pid=String(r.providerId||r.key||"unknown"),modelKey=callLimitKeyOf(r,m);
  const out=[modelKey,modelKey.slice(0,modelKey.lastIndexOf("|")+1)+"@account",pid+"|"+String(m.apiId||m.id)];
  if(m.apiId&&m.id)out.push(pid+"|"+String(m.id));
  if(m.apiId)out.push(pid+"|"+String(m.apiId));
  return [...new Set(out)];
}
function limitValue(v){
  if(typeof v==="string")return v;
  if(v&&typeof v==="object"&&typeof v.limit==="string")return v.limit;
  return null;
}
function modelIndex(provider){
  const index=new Map();
  for(const raw of asArray(provider&&provider.models)){
    if(typeof raw==="string"){index.set(raw,raw);continue;}
    if(!raw||typeof raw!=="object")continue;
    for(const key of [raw.id,raw.apiId,raw.canonicalModelId])if(key!=null)index.set(String(key),raw);
  }
  return index;
}
function providerIndex(providersJson,pluginProviders){
  const map=new Map();
  for(const p of asArray(pluginProviders))if(p&&p.id!=null)map.set(String(p.id),modelIndex(p));
  // providers.json 里的对象字段优先：它更接近用户的真实配置；缺失字段时才回到 pluginProviders。
  for(const p of asArray(providersJson&&providersJson.providers)){
    if(!p||p.id==null)continue;
    const id=String(p.id),own=modelIndex(p);
    if(!map.has(id)){map.set(id,own);continue;}
    const merged=new Map(map.get(id));
    for(const [k,v] of own){
      const previous=merged.get(k);
      // Field-by-field prefer providers.json but retain pluginProviders metadata
      // when the current-provider object omitted that field.
      merged.set(k,typeof v==="string"&&previous&&typeof previous==="object"?previous:previous&&typeof previous==="object"&&v&&typeof v==="object"?{...previous,...v}:v);
    }
    map.set(id,merged);
  }
  return map;
}
export function enrichGroupFilterRows(rows,{callLimits={},providersJson={},pluginProviders=[],modelImages={},nativeModelImages={}}={}){
  const byProvider=providerIndex(providersJson,pluginProviders);
  const limits=callLimits&&typeof callLimits==="object"?callLimits:{};
  for(const r of asArray(rows))for(const m of asArray(r.models)){
    const keys=callLimitCandidates(r,m);
    let limit="";
    for(const key of keys){const hit=limitValue(limits[key]);if(hit!=null){limit=hit;break;}}
    // 明确非 chat 的值也要覆盖旧值，否则换回通用模型后仍会被当成仅聊天。
    m.callLimit=limit==="chat"?"chat":"";
    const index=byProvider.get(String(r.providerId||r.key||"unknown"));
    const raw=index?.get(String(m.id))||index?.get(String(m.apiId||m.id))||null;
    let cap=magpieCapabilityOf(raw);
    // settings.modelImages uses provider/model keys, not account override keys.
    const pid=String(r.providerId||r.key||"unknown");
    // Optional native /api/providers effective images: includes vendor facts,
    // catalog.SeesImages defaults and settings. Never use IR realModel.input.
    for(const id of [...new Set([m.id,m.apiId].filter(x=>x!=null).map(String))]){
      const key=pid+"/"+id;
      if(Object.prototype.hasOwnProperty.call(nativeModelImages||{},key)&&typeof nativeModelImages[key]==="boolean"){
        cap={images:nativeModelImages[key],supportsImage:nativeModelImages[key]};
        break;
      }
    }
    for(const id of [...new Set([m.id,m.apiId].filter(x=>x!=null).map(String))]){
      const key=pid+"/"+id;
      if(Object.prototype.hasOwnProperty.call(modelImages||{},key)&&typeof modelImages[key]==="boolean"){
        cap={images:modelImages[key],supportsImage:modelImages[key]};
        break;
      }
    }
    m.magpieCapabilities=cap;
    // 未知一律 false；明确 false/[] 也是 false，绝不回退到模型库能力。
    m.magpieSupportsImage=!!cap&&cap.supportsImage===true;
  }
  return rows;
}
