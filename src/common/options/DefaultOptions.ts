import type { DevtoolsLike } from "@/common/devtools";

import { SharedOptions } from "./SharedOptions";

type Update = Partial<{
    DEVTOOLS: DevtoolsLike | null;
    getScopeName: () => string | null;
}>;

export class DefaultOptions {
    static update(part: Update) {
        if (part.DEVTOOLS !== undefined) SharedOptions.DEVTOOLS = part.DEVTOOLS;
        if (part.getScopeName !== undefined) SharedOptions.getScopeName = part.getScopeName;
    }
}
