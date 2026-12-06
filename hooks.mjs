import { createImageDeduper } from "./lib/image-dedupe.mjs";

const images = createImageDeduper();
const enabled = (ctx) => ctx?.options?.settings?.imageDedupe !== false;

// 识图模型、描述缓存与描述附接仍全部由 magpie 负责。这里只去掉同一
// session 后续请求中重复附带的内联图片，不换模型，也不写入任何描述文字。
export async function onRequest(body, ctx) {
  if (!enabled(ctx)) return undefined;
  return images.request(body, ctx?.session);
}

export async function onResponse(reply, ctx) {
  const status = Number(ctx?.status ?? reply?.status ?? 0);
  const failed = status >= 400 || reply?.ok === false || !!reply?.error || (Array.isArray(reply?.errors) && reply.errors.length > 0);
  if (enabled(ctx) && !failed) images.response(ctx?.session);
  return undefined;
}
