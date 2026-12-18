import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

// Baseline lint for remote-dsh.
//
// The type-aware baseline is enforced in CI through `pnpm lint`; the warning
// cap lives in package.json and only ratchets down. It starts from the upstream
// recommended sets plus the type-aware variant (no-floating-promises /
// no-misused-promises come from the type checker). `no-base-to-string` is a
// warning pending triage. Scope is package sources: every package tsconfig only
// includes src/, so test files have no project yet.
export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "packages/portal/**",
      "packages/hub/portal/**",
      "e2e/**",
      "media/**",
      "scripts/**",
      "**/*.d.ts",
    ],
  },
  {
    files: ["**/*.{js,mjs}"],
    ...js.configs.recommended,
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
  {
    files: ["packages/*/src/**/*.ts"],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // TypeScript already reports undefined identifiers; the core rule only
      // produces false positives against Node globals here.
      "no-undef": "off",
      // Pure style: 103 hits, `tsc` already proves the assertions are safe.
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      // Pure style, low signal for this codebase (let/union shapes are valid).
      "prefer-const": "off",
      "@typescript-eslint/no-redundant-type-constituents": "off",
      // Real signal (the `'$e'` class), but most hits are `String(unknown)`
      // after an explicit null guard — needs per-site triage, so warn for now.
      "@typescript-eslint/no-base-to-string": "warn",
      // `_`-prefixed params/locals are the repo's convention for
      // "intentionally unused" (interface conformance, destructuring).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
);
