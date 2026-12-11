import { describe, expect, it } from "vitest";

import type { IPlugin } from "@/query/types";

// docs/query/usage/plugins.md — the `loggingPlugin` example
const loggingPlugin: IPlugin = {
    name: "LoggingPlugin",
    install() {},
    augmentResource(resource) {
        return {
            logState(args: Parameters<typeof resource.getEntry>[0]) {
                // Упрощённый пример — getEntry принимает аргументы для идентификации кэш-записи
                console.log(resource.getEntry(args));
            },
        };
    },
};

describe("docs examples", () => {
    it("typecheck", () => {
        expect(loggingPlugin.name).toBe("LoggingPlugin");
    });
});
