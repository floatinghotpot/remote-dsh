/**
 * display-name.ts — 账号展示名的纯函数与存量回填。
 *
 * 语义（见 doc/fix/20261217-account-display-name/req.md）：
 * - name 唯一、不可改，继续用于登录/查找/审计；
 * - displayName 可重名、可改；空则运行时回退 name；
 * - 用户输入：trim 后 1–32 grapheme，含控制字符/空白/超长一律拒绝（不截断）；
 * - 第三方昵称：trim 后为空/含控制字符 → 不可用；超长按 grapheme 截断。
 */
import type { UserRow } from "./db.ts";
import type { HubStore } from "./store.ts";

export const MAX_DISPLAY_NAME = 32;

const CONTROL_CHAR = /\p{Cc}/u;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** 按用户可见字符切分（emoji 多码位算一个）。 */
function graphemes(s: string): string[] {
  return Array.from(segmenter.segment(s), (x) => x.segment);
}

/** 有效展示名：displayName 非空则取它，否则回退 name。 */
export function effectiveName(displayName: string | null | undefined, name: string): string {
  return displayName !== null && displayName !== undefined && displayName !== "" ? displayName : name;
}

/** 有效展示名：displayName 非空则取它，否则回退 name。 */
export function effectiveDisplayName(u: UserRow): string {
  return effectiveName(u.displayName, u.name);
}

/** 外部昵称/姓名规范化：trim；空或含控制字符 → null；超长按 grapheme 截断。 */
export function sanitizeExternalName(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "" || CONTROL_CHAR.test(trimmed)) return null;
  const g = graphemes(trimmed);
  return g.length <= MAX_DISPLAY_NAME ? trimmed : g.slice(0, MAX_DISPLAY_NAME).join("");
}

/** 用户/管理员输入校验：trim 后 1–32 grapheme、无控制字符；无效返回 null（不截断）。 */
export function validateDisplayName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (trimmed === "" || CONTROL_CHAR.test(trimmed)) return null;
  const count = graphemes(trimmed).length;
  return count >= 1 && count <= MAX_DISPLAY_NAME ? trimmed : null;
}

/** 默认占位名：中文（及未指定语言）用中文品牌，其它语言回退英文；始终不超过 32 grapheme。 */
export function defaultDisplayName(id: number, lang?: string): string {
  const raw = lang === undefined || lang === "zh" ? `鲸语通用户${id}` : `WhaleLink User ${id}`;
  const g = graphemes(raw);
  return g.length <= MAX_DISPLAY_NAME ? raw : g.slice(g.length - MAX_DISPLAY_NAME).join("");
}

/**
 * 存量回填（一次性，meta 标记防重跑）：
 * - 只处理 displayName 为空、且 name 以 wx_ / apple- 开头的账号；
 * - 优先第三方昵称/姓名（sanitizeExternalName），否则占位名；
 * - 其余账号保持空（运行时回退 name）。
 */
export async function backfillDisplayNames(store: HubStore): Promise<number> {
  if (await store.getMeta("display_name_backfilled")) return 0;
  let count = 0;
  const users = await store.listUsers();
  for (const u of users) {
    if (u.displayName !== null && u.displayName !== "") continue;
    let value: string | null;
    if (u.name.startsWith("wx_")) value = sanitizeExternalName(u.wechatNickname);
    else if (u.name.startsWith("apple-")) value = sanitizeExternalName(u.appleFullName);
    else continue;
    await store.setDisplayName(u.id, value ?? defaultDisplayName(u.id));
    count += 1;
  }
  await store.setMeta("display_name_backfilled", "1");
  return count;
}
