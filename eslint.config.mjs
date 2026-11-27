import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", ".next/**", "stock-app/**", "stocks-app/**"] },
  ...tseslint.configs.recommended,
  {
    files: ["client/**/*.{ts,tsx}", "server/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { "argsIgnorePattern": "^_" }],
    },
  },
);
