import { expect, it } from "vitest";
import type { SpawnStdioEntry } from "../spawn-secret-input.js";
import {
  reserveDelegatedIpcEntries,
  setStdioEntry,
  validateInheritedDelegatedIpc,
} from "./service-child-stdio.js";

const endpoint = { role: "delegated", direction: "duplex" } as const;

it("keeps ordinary high fd mapping independent of delegated limits", () => {
  const stdio: SpawnStdioEntry[] = ["pipe", "pipe", "pipe"];
  setStdioEntry(stdio, 64, 64);
  expect(stdio[64]).toBe(64);
  expect(() => reserveDelegatedIpcEntries(stdio, [{ ...endpoint, fd: 32 }])).toThrow(
    "below 32",
  );
});

it("bounds automatic allocation and endpoint count before extending stdio", () => {
  const full: SpawnStdioEntry[] = Array.from({ length: 32 }, () => "pipe");
  expect(() => reserveDelegatedIpcEntries(full, [endpoint])).toThrow("below 32");
  expect(full).toHaveLength(32);
  const empty: SpawnStdioEntry[] = ["pipe", "pipe", "pipe"];
  expect(() => reserveDelegatedIpcEntries(empty, [endpoint, endpoint])).toThrow(
    "Only one",
  );
  expect(empty).toHaveLength(3);
});

it("requires a resolved inherited fd and rejects other physical role identities", () => {
  expect(() => validateInheritedDelegatedIpc([endpoint], [])).toThrow("resolved fd");
  for (const fd of [3, 4, 7, 9]) {
    expect(() =>
      validateInheritedDelegatedIpc([{ ...endpoint, fd }], [3, 4, 7, 9]),
    ).toThrow("collides");
  }
  const stdio: SpawnStdioEntry[] = ["pipe", "pipe", "pipe"];
  expect(reserveDelegatedIpcEntries(stdio, [{ ...endpoint, fd: 9 }], true)).toEqual([
    { ...endpoint, fd: 9 },
  ]);
  expect(stdio[9]).toBe(9);
});
