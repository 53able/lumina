import { describe, expect, it } from "vitest";

describe("CI失敗の起床確認（t3-issue-flow の試行）", () => {
  it("意図的に失敗するテスト", () => {
    expect("failed").toBe("passed");
  });
});
