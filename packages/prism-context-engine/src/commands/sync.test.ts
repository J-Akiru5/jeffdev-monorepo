import { describe, it, expect } from "vitest";
import { mergeDeltaList } from "./sync.js";

describe("mergeDeltaList", () => {
  it("upserts delta entries by id without dropping cached entries", () => {
    const existing = [
      { id: "a", name: "Rule A", content: "old" },
      { id: "b", name: "Rule B", content: "keep" },
    ];
    const delta = [
      { id: "a", name: "Rule A", content: "new" },
      { id: "c", name: "Rule C", content: "added" },
    ];
    const merged = mergeDeltaList(existing, delta);
    expect(merged).toEqual([
      { id: "a", name: "Rule A", content: "new" },
      { id: "b", name: "Rule B", content: "keep" },
      { id: "c", name: "Rule C", content: "added" },
    ]);
  });

  it("supports _id and slug keys", () => {
    const merged = mergeDeltaList(
      [
        { _id: "mongo-1", name: "Old" },
        { slug: "s1", name: "Slug" },
      ],
      [
        { _id: "mongo-1", name: "Updated" },
        { slug: "s2", name: "New slug" },
      ],
    );
    expect(merged.map((item) => item.name)).toEqual([
      "Updated",
      "Slug",
      "New slug",
    ]);
  });
});
