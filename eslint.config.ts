import fozy from "@fozy-labs/js-configs/eslint";

export default fozy(
  {
    type: "lib",
    ignores: ["apps/", "src/**/__tests__/**"],
  },
  {
    rules: {
      "ts/no-floating-promises": "off",
      "ts/no-useless-constructor": "off",
      "ts/unified-signatures": "off",
    },
  },
  {
    // Test files are ignored, so these restrictions apply only to shipped code.
    files: ["src/**/*.ts", "src/**/*.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react",
              importNames: ["default"],
              message: "Use named imports: import { useState } from \"react\".",
            },
          ],
          patterns: [
            {
              group: ["@preact/signals-core"],
              message: "@preact/signals-core is a devDependency: import it from test files only.",
            },
            {
              group: ["zod", "zod/*"],
              message: "zod is a devDependency: import it from test files only; use Standard Schema.",
            },
          ],
        },
      ],
    },
  },
);
