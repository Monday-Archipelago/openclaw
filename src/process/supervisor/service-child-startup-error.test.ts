import { describe, expect, it } from "vitest";
import { serializeBrokerError } from "../spawn-broker/protocol.js";
import {
  encodeServiceChildMessage,
  readServiceChildMessage,
} from "./service-child-protocol.js";
import { serializeServiceChildStartupError } from "./service-child-startup-error.js";

function primaryError() {
  return Object.assign(new Error("spawn /missing ENOENT"), {
    code: "ENOENT",
    errno: -2,
    syscall: "spawn /missing",
    path: "/missing",
  });
}

describe("service-child startup error details", () => {
  it("preserves ordinary startup error semantics without close failures", () => {
    const primary = primaryError();
    expect(serializeServiceChildStartupError(primary, {})).toEqual(
      serializeBrokerError(primary),
    );
  });

  it.each(["delegated", "lineage", "both"] as const)(
    "preserves the primary error and %s close failures across the wire",
    (role) => {
      const primary = primaryError();
      const delegated = Object.assign(new Error("injected-close-9"), {
        code: "EIO",
        errno: -5,
        syscall: "close",
      });
      const lineage = Object.assign(new Error("injected-close-4"), {
        code: "EBADF",
        errno: -9,
        syscall: "close",
      });
      const failures = {
        ...(role !== "lineage" && { delegated }),
        ...(role !== "delegated" && { lineage }),
      };
      const details = serializeServiceChildStartupError(primary, failures);
      const message = readServiceChildMessage(
        JSON.parse(
          encodeServiceChildMessage({
            type: "startup-error",
            generation: "test",
            sequence: 1,
            anchorPid: 123,
            error: details.message,
            errorDetails: details,
          }),
        ),
      );
      expect(message.type).toBe("startup-error");
      if (message.type !== "startup-error") {
        throw new Error("unexpected protocol message");
      }
      // Same reconstruction as the host startup-error handler.
      const received = Object.assign(new Error(message.error), message.errorDetails);
      expect(received).toMatchObject({
        code: "ENOENT",
        errno: -2,
        syscall: "spawn /missing",
        path: "/missing",
        primaryError: {
          message: primary.message,
          code: "ENOENT",
          path: "/missing",
        },
        retirementErrors: {
          ...(failures.delegated && {
            delegated: { message: delegated.message, code: "EIO", syscall: "close" },
          }),
          ...(failures.lineage && {
            lineage: { message: lineage.message, code: "EBADF", syscall: "close" },
          }),
        },
      });
      expect(received.message).toContain(primary.message);
      if (failures.delegated) {
        expect(received.message).toContain(delegated.message);
      }
      if (failures.lineage) {
        expect(received.message).toContain(lineage.message);
      }
    },
  );

  it("bounds diagnostic text and does not traverse arbitrary error graphs", () => {
    const primary = Object.assign(new Error("x".repeat(100_000)), {
      path: "/".repeat(100_000),
    });
    Object.assign(primary, { cause: primary });
    const details = serializeServiceChildStartupError(primary, {
      delegated: new AggregateError([primary], "y".repeat(100_000)),
      lineage: new Error("z".repeat(100_000)),
    });
    expect(details.primaryError?.message.length).toBeLessThanOrEqual(2048);
    expect(details.primaryError?.path?.length).toBeLessThanOrEqual(4096);
    expect(details.retirementErrors?.delegated?.message.length).toBeLessThanOrEqual(2048);
    expect(details.retirementErrors?.lineage?.message.length).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThan(32 * 1024);
  });
});
