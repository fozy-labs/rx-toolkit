import { fileURLToPath, URL } from "node:url";

import sharedConfig from "@fozy-labs/js-configs/vitest";
import { defineConfig, mergeConfig } from "vitest/config";

export default mergeConfig(
    sharedConfig,
    defineConfig({
        resolve: {
            alias: {
                "@": fileURLToPath(new URL("./src", import.meta.url)),
            },
        },
        test: {
            // Give Mootant's baseline and mutants identical generated inputs.
            seed: process.env.npm_lifecycle_event === "test:mutation" ? 42 : "random",
            setupFiles: ["src/__tests__/setup.ts"],
            include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
            coverage: {
                include: ["src/common/**", "src/signals/**", "src/query/**"],
            },
        },
    }),
);
