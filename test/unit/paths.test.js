const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const paths = require("../../lib/paths");

describe("normalizePathKey", () => {
  it("folds Windows case and preserves POSIX case", () => {
    const first = paths.normalizePathKey("C:/Data/A.PNG");
    const second = paths.normalizePathKey("C:/data/a.png");
    if (process.platform === "win32") assert.equal(first, second);
    else assert.notEqual(first, second);
  });

  if (path.sep === "\\") {
    it("folds separators on Windows", () => {
      assert.equal(
        paths.normalizePathKey("C:/Data/Photos/a.png"),
        paths.normalizePathKey("C:\\Data\\Photos\\a.png"),
      );
    });
  }

  it("resolves . and .. segments", () => {
    assert.equal(
      paths.normalizePathKey(path.join("a", "b", "..", "c.png")),
      paths.normalizePathKey(path.join("a", "c.png")),
    );
  });

  it("is idempotent", () => {
    const once = paths.normalizePathKey("C:\\Data\\..\\Data\\A.PNG");
    assert.equal(paths.normalizePathKey(once), once);
  });

  it("keeps genuinely different files apart", () => {
    assert.notEqual(paths.normalizePathKey("/a/b.png"), paths.normalizePathKey("/a/c.png"));
  });
});

describe("cacheKeyForStats", () => {
  it("names one revision by mtime and size together", () => {
    assert.equal(
      paths.cacheKeyForStats({ mtimeMs: 1712345678901.5, size: 9 }),
      "1712345678901.5-9",
    );
  });

  it("changes when either field changes", () => {
    const base = { mtimeMs: 100, size: 10 };
    assert.notEqual(
      paths.cacheKeyForStats(base),
      paths.cacheKeyForStats({ mtimeMs: 101, size: 10 }),
    );
    assert.notEqual(
      paths.cacheKeyForStats(base),
      paths.cacheKeyForStats({ mtimeMs: 100, size: 11 }),
    );
  });

  it("is stable across calls for unchanged stats, which is the whole point", () => {
    const stats = { mtimeMs: 100, size: 10 };
    assert.equal(paths.cacheKeyForStats(stats), paths.cacheKeyForStats(stats));
  });

  it("falls back to a fresh key when there are no stats to go on", () => {
    for (const missing of [null, undefined]) {
      assert.match(paths.cacheKeyForStats(missing), /^\d+$/);
    }
  });
});

describe("the extension lists", () => {
  it("lets the arrow keys reach everything the editor opens", () => {
    // These were two lists that disagreed: .ico opened happily through the
    // opener and then never appeared in the folder it was sitting in, while
    // .svg was navigable but not in the opener's list at all.
    for (const ext of paths.IMAGE_EXTENSIONS) {
      assert.ok(paths.NAVIGABLE_EXTENSIONS.includes(ext), `${ext} is navigable`);
    }
    for (const ext of paths.OPTIONAL_IMAGE_EXTENSIONS) {
      assert.ok(paths.NAVIGABLE_EXTENSIONS.includes(ext), `${ext} is navigable`);
    }
    assert.ok(paths.NAVIGABLE_EXTENSIONS.includes(".ico"));
    assert.ok(paths.NAVIGABLE_EXTENSIONS.includes(".svg"));
  });

  it("keeps the two kinds apart, since only one is opened unasked", () => {
    assert.ok(!paths.IMAGE_EXTENSIONS.includes(".svg"));
    assert.equal(
      paths.NAVIGABLE_EXTENSIONS.length,
      paths.IMAGE_EXTENSIONS.length + paths.OPTIONAL_IMAGE_EXTENSIONS.length,
    );
  });

  it("lists every extension lowercase and dotted, which is how they are matched", () => {
    for (const ext of paths.NAVIGABLE_EXTENSIONS) {
      assert.equal(ext, ext.toLowerCase());
      assert.ok(ext.startsWith("."), ext);
    }
  });
});
