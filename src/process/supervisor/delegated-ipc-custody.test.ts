import { expect, it } from "vitest";
import { assertDelegatedNativeCustody } from "./delegated-ipc-custody.js";

it("requires retained native ownership without a process-group fallback", () => {
  expect(() => assertDelegatedNativeCustody(false)).toThrow(
    "Delegated IPC requires retained Linux native custody",
  );
  expect(() => assertDelegatedNativeCustody(true)).not.toThrow();
});
