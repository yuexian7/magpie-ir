import { createImageDeduper } from "./lib/image-dedupe.mjs";
import { createImageNormalizer } from "./lib/image-normalize.mjs";

const images = createImageDeduper();
const normalizer = createImageNormalizer({ enabled: true });
const dedupeOn = (ctx) => ctx?.options?.settings?.imageDedupe !== false;
const normalizeOn = (ctx) => ctx?.options?.settings?.imageNormalize === true;

// 识图模型、描述缓存与描述附接仍全部由 magpie 负责。这里只去掉同一
// session 后续请求中重复附带的内联图片，不换模型，也不写入任何描述文字。
// JPEG 标准化与去重各管各的：先标准化，再按标准化后的真实字节去重。
export async function onRequest(body, ctx) {
  const dedupe = dedupeOn(ctx), normalize = normalizeOn(ctx);
  if (!dedupe && !normalize) return undefined;
  // 两个开关都关时零改动；只开标准化时不改写去重记录。
  const out = normalize ? normalizer.request(body, ctx?.protocol, { enabled: true }) : undefined;
  if (dedupe) {
    const after = images.request(out || body, ctx?.session);
    return after || out;
  }
  return out;
}

export async function onResponse(reply, ctx) {
  const status = Number(ctx?.status ?? reply?.status ?? 0);
  const failed = status >= 400 || reply?.ok === false || !!reply?.error || (Array.isArray(reply?.errors) && reply.errors.length > 0);
  if (dedupeOn(ctx)) images.response(ctx?.session, { success: !failed });
  return undefined;
}
