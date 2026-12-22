import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import prettierConfig from "eslint-config-prettier";
import globals from "globals";

export default tseslint.config(
	{ ignores: ["dist/", "ui/dist/", "node_modules/"] },
	eslint.configs.recommended,
	...tseslint.configs.recommended,
	prettierConfig,
	{
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
			globals: {
				...globals.node,
			},
		},
		rules: {
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
			"@typescript-eslint/no-explicit-any": "error",
			"@typescript-eslint/consistent-type-imports": "error",
		},
	},
	{
		// A dropped promise here is a transaction nobody waited for, or an error
		// nobody sees. These rules read types, so they cover the shipped source.
		files: ["src/**/*.ts", "ui/src/**/*.{ts,tsx}"],
		ignores: ["**/*.test.{ts,tsx}"],
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			"@typescript-eslint/no-floating-promises": "error",
			"@typescript-eslint/no-misused-promises": [
				"error",
				{ checksVoidReturn: { attributes: false } },
			],
			"@typescript-eslint/switch-exhaustiveness-check": [
				"error",
				{ considerDefaultExhaustiveForUnions: true },
			],
		},
	},
	{
		files: ["ui/**/*.{ts,tsx}"],
		languageOptions: { globals: { ...globals.browser } },
	}
);
