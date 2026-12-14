import { expect, test } from "bun:test";
import { droppedUploads, ensureUploadFolder, pickedFolder } from "../src/lib/library-upload";
import { RequestError, type Net } from "../src/lib/net";

const file = (name: string) => new File([name], name);
const entry = (name: string) => ({
  name,
  isFile: true,
  file: (resolve: (f: File) => void) => resolve(file(name)),
});
function folder(name: string, ...pages: unknown[][]) {
  return {
    name,
    isDirectory: true,
    createReader: () => {
      let i = 0;
      return { readEntries: (resolve: (entries: unknown[]) => void) => resolve(pages[i++] ?? []) };
    },
  };
}

test("a drop captures all handles before the protected event ends and drains every directory page", async () => {
  let open = true;
  const roots = [
    folder(
      ".资料",
      Array.from({ length: 100 }, (_, i) => entry(String(i))),
      [folder(".设置", [entry(".notes")]), folder("空")],
    ),
    entry("another.txt"),
  ];
  const transfer = {
    items: roots.map((root) => ({
      kind: "file",
      webkitGetAsEntry: () => (open ? root : null),
      getAsFile: () => null,
    })),
  } as unknown as DataTransfer;
  const promise = droppedUploads(transfer);
  open = false;
  const items = await promise;
  expect(items).toHaveLength(103);
  expect(items.slice(-3).map((i) => [i.folders, i.file?.name])).toEqual([
    [[".资料", ".设置"], ".notes"],
    [[".资料", "空"], undefined],
    [[], "another.txt"],
  ]);
  const regular = file(".plain");
  expect(await droppedUploads({ items: [], files: [regular] } as unknown as DataTransfer)).toEqual([
    { folders: [], file: regular },
  ]);
});

test("folder selections keep only validated relative folders", () => {
  function picked(path: string) {
    return Object.defineProperty(file(".notes"), "webkitRelativePath", { value: path });
  }
  const f = picked(".local/files/.notes");
  expect(pickedFolder([f])).toEqual([{ folders: [".local", "files"], file: f }]);
  for (const path of ["../.notes", "/abs/.notes", "dir\\x/.notes", "wrong.txt", "dir/other"])
    expect(() => pickedFolder([picked(path)])).toThrow();
});

test("uploads merge verified directories and keep destinations rooted at the original drop folder", async () => {
  const calls: string[] = [];
  const conflict = new RequestError("bad_request", "同名项目");
  const net = {
    request: async (_: string, m: any) => {
      if (m.t === "library_manage") {
        calls.push("mkdir " + m.operation.folder + "/" + m.operation.name);
        if (m.operation.name === "existing" || m.operation.name === "file") throw conflict;
        return { t: "ok" };
      }
      calls.push("browse " + m.folder);
      if (m.folder.endsWith("/file")) throw Error("not a directory");
      return { t: "library_directory" };
    },
  } as Net;
  const known = new Set<string>();
  expect(await ensureUploadFolder(net, "a", "原目录", ["existing", ".private"], known)).toBe(
    "原目录/existing/.private",
  );
  await ensureUploadFolder(net, "a", "原目录", ["existing", ".private"], known);
  expect(calls).toEqual([
    "mkdir 原目录/existing",
    "browse 原目录/existing",
    "mkdir 原目录/existing/.private",
  ]);
  await expect(ensureUploadFolder(net, "a", "原目录", ["file"], known)).rejects.toThrow("同名项目");
  await expect(ensureUploadFolder(net, "a", "原目录", [".."], known)).rejects.toThrow();
});
