import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // The plugins have their own TypeScript settings and checks: see plugins/README.md.
    ignores: ["**/dist/**", "**/coverage/**", "**/node_modules/**", ".enforra/**", "plugins/**"]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["*.js", "*.ts"]
        },
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": "error"
    }
  },
  {
    // TypeScript checks these files too, and knows the names that Node.js has, such as process.
    files: ["examples/**/*.js"],
    rules: {
      "no-undef": "off"
    }
  }
);
