/**
 * content-width.test.ts — guard for the Portal content-width policy
 * (lists/tables use the full width; form pages keep a narrow column).
 *
 * Rationale: AppShell used to hard-code maxWidth: 720, squeezing wide tables and
 * lists. The fix lets list/table pages follow the browser width while form pages
 * opt into the Shell `narrow` mode. This test pins both constraints so nobody
 * reintroduces a global cap or makes a form page full-width.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const readPages = (): string => readFileSync(fileURLToPath(new URL("../src/pages.tsx", import.meta.url)), "utf8");

/**
 * Extract a top-level function body (from `function Name(` to the next `}` at column 0).
 * All functions under test are top-level declarations with no column-0 `}` inside.
 */
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`function ${name} not found in pages.tsx`);
  const end = src.indexOf("\n}", start);
  if (end === -1) throw new Error(`function ${name} is not terminated`);
  return src.slice(start, end + 2);
}

const FORM_PAGES = ["AccountPage", "EmailSettingsPage", "PhoneSettingsPage", "TwoFaSettingsPage", "DangerZonePage", "AddHostPage"] as const;
const WIDE_PAGES = ["LlmKeysPage", "HostsPage", "BillingPage", "CreditsPage", "CreditsPricingPage", "UsagePage"] as const;

describe("portal 内容区宽度策略", () => {
  const src = readPages();

  it("AppShell 外层容器不再设置 maxWidth（全局宽度上限已移除）", () => {
    const outer = /return \(\s*<div style=\{\{([^}]*)\}\}>/.exec(functionBody(src, "AppShell"));
    expect(outer, "找不到 AppShell 的外层容器").not.toBeNull();
    expect(outer![1]).not.toMatch(/\bmaxWidth\b/);
  });

  it("Shell 仅在 narrow 时应用 maxWidth: 720", () => {
    const shell = functionBody(src, "Shell");
    expect(shell).toMatch(/\bnarrow\b/);
    expect(shell).toMatch(/narrow\s*\?\s*\{\s*maxWidth:\s*720\s*\}\s*:\s*undefined/);
  });

  it("6 个表单页显式使用 narrow", () => {
    for (const name of FORM_PAGES) {
      expect(functionBody(src, name), name).toMatch(/<Shell[^>]*\bnarrow\b/);
    }
  });

  it("6 个列表/卡片/统计页存在 Shell 且不传 narrow（跟随 AppShell 用满宽度）", () => {
    for (const name of WIDE_PAGES) {
      const body = functionBody(src, name);
      expect(body, name).toMatch(/<Shell/);
      expect(body, name).not.toMatch(/<Shell[^>]*\bnarrow\b/);
    }
  });

  it("修改密码页保留内层 maxWidth: 420", () => {
    expect(functionBody(src, "PasswordPage")).toMatch(/maxWidth:\s*420/);
  });

  it("管理后台内联表单（AdminNodes 添加中继节点）仍限宽 720px", () => {
    expect(functionBody(src, "AdminNodes")).toMatch(/maxWidth:\s*720/);
  });

  it("管理后台配置参数查看/编辑区限宽 720，但不连 API Keys 表格一起限宽", () => {
    const body = functionBody(src, "AdminProviderConfigs");
    expect(body).toMatch(/<pre[^>]*maxWidth:\s*720/);
    expect(body).toMatch(/<textarea[\s\S]*?style=\{\{[^}]*maxWidth:\s*720/);
    // The panel container (including the API Keys table) must not carry maxWidth, or the table would be narrowed
    const panel = /\{current !== undefined && \(\s*<div style=\{\{([^}]*)\}\}>/.exec(body);
    expect(panel, "找不到 AdminProviderConfigs 的展开面板容器").not.toBeNull();
    expect(panel![1]).not.toMatch(/\bmaxWidth\b/);
  });
});
