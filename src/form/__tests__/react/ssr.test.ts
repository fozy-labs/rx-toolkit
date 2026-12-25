// @vitest-environment node
// "React", SSR: a form renders on the server with the values of its `state`.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { z } from "zod";

import { createApi } from "@/query";
import { unstable_formsReactPlugin, useSignal } from "@/react";

import { unstable_FormSignal as FormSignal } from "../../index";

const h = createElement;

describe("SSR", () => {
    it("renders a form on the server", () => {
        const api = createApi({ plugins: [unstable_formsReactPlugin()] });
        const Profile = api.defineForm({
            fields: { name: FormSignal.field({ schema: z.string(), defaultValue: "" }) },
        });
        function Editor() {
            const form = Profile.useForm({ state: { name: "Ann" } });
            const name = useSignal(form.fields.name$);
            return h("input", { value: name.value, readOnly: true });
        }
        expect(renderToString(h(Editor))).toContain('value="Ann"');
    });
});
