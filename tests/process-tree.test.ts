import { expect, test } from "bun:test";
import { descendantPids } from "../src/lib/process-tree.ts";

test("finds descendants and preserves their exact creation times", () => {
  const snapshot = [
    "103 101 134100000000000003",
    "100 0 134100000000000000",
    "101 100 134100000000000001",
    "102 100 134100000000000002",
    "201 200 134100000000000004",
  ].join("\r\n");

  expect(descendantPids(100, snapshot)).toEqual([
    { pid: 101, created: 134100000000000001n },
    { pid: 102, created: 134100000000000002n },
    { pid: 103, created: 134100000000000003n },
  ]);
});

test("excludes a child older than its parent and the child's entire subtree", () => {
  const snapshot = [
    "100 0 134100000000000000",
    "101 100 134100000000000002",
    "102 101 134100000000000001",
    "103 102 134100000000000003",
    "104 101 134100000000000002",
    "105 100 134099999999999999",
  ].join("\n");

  expect(descendantPids(100, snapshot)).toEqual([
    { pid: 101, created: 134100000000000002n },
    { pid: 104, created: 134100000000000002n },
  ]);
});

test("finds Unix descendants without creation times or a root row", () => {
  expect(descendantPids(100, " 102\t101\n 101  100\n 201 200\n")).toEqual([
    { pid: 101 },
    { pid: 102 },
  ]);
});

test("finds Windows descendants when the launcher has exited", () => {
  const snapshot = ["101 100 134100000000000001", "102 101 134100000000000002"].join("\n");

  expect(descendantPids(100, snapshot)).toEqual([
    { pid: 101, created: 134100000000000001n },
    { pid: 102, created: 134100000000000002n },
  ]);
});

test("excludes the root even when a descendant points back to it", () => {
  expect(descendantPids(100, "100 101\n101 100")).toEqual([{ pid: 101 }]);
});

test("ignores malformed snapshot lines", () => {
  const snapshot = [
    "",
    "not-a-pid 100",
    "101 not-a-parent",
    "102",
    "103 100 not-a-time",
    "104 100 134100000000000000 extra",
    "105 100",
  ].join("\n");

  expect(descendantPids(100, snapshot)).toEqual([{ pid: 105 }]);
});
