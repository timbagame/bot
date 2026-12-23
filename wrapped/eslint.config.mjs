import js from "@eslint/js";
import globals from "globals";

export default [
  js.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.bunBuiltin } },
    rules: {
      "no-control-regex": "off",
      "no-duplicate-imports": "error",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-unsafe-finally": "off",
    },
  },
  { files: ["public/*.mjs"], languageOptions: { globals: globals.browser } },
];
