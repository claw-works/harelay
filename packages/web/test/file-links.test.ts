import { expect, test } from "bun:test";
import { localFilePath, withinWorkspace } from "../src/lib/file-links";

test("worker document links are decoded and resolved relative to the document", () => {
  expect(localFilePath("file:///work/%E6%8A%A5%E5%91%8A.md#intro")).toBe("/work/报告.md");
  expect(localFilePath("report.txt:10:2")).toBe("report.txt");
  expect(withinWorkspace("../docs/readme.md", "/work", "reports")).toBe("docs/readme.md");
  expect(withinWorkspace("/work/file.md", "/work")).toBe("file.md");
});

test("worker links cannot select a different root or a browser URL scheme", () => {
  for (const href of ["javascript:123", "data:text/plain,x", "file://other/file", "//other/file", "%2F%2Fother", "bad%20%XX"]) {
    expect(localFilePath(href)).toBeUndefined();
  }
  for (const path of ["/work2/readme.md", "/work/../../etc/file", "../above", ".git/config"]) {
    expect(withinWorkspace(path, "/work")).toBeUndefined();
  }
});
