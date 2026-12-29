/**
 * Image navigation module
 * Contains file list management and navigation
 */

const fs = require("fs");
const path = require("path");
const paths = require("./paths");

class ImageNavigator {
  constructor(options = {}) {
    this.extensions = options.extensions || paths.NAVIGABLE_EXTENSIONS;
    this.listDirectoryFiles = options.listDirectoryFiles;
    this.watchDirectory = options.watchDirectory;
    this.invalidationListeners = new Set();
    this.listGeneration = 0;
    this.pendingListing = null;
    this.requestedDirectoryKey = null;
    this.fileListCache = this._buildListing(null, []);
  }

  /**
   * Build a listing with its lookup, independently of any in-flight read.
   *
   * `directory` is kept alongside its normalized key (case-folded on Windows)
   * because it is what a person reads in a debugger.
   */
  _buildListing(directory, files) {
    const index = new Map();
    for (let i = 0; i < files.length; i++) index.set(paths.normalizePathKey(files[i]), i);
    return {
      directory,
      directoryKey: directory && paths.normalizePathKey(directory),
      files,
      index,
      currentIndex: -1,
    };
  }

  /** Return a stable snapshot, with the cursor belonging to this request. */
  async _locate(currentPath, listing, generation, shared) {
    let currentIndex = listing.index.get(paths.normalizePathKey(currentPath)) ?? -1;
    if (currentIndex < 0 && process.platform !== "win32") {
      // A case-insensitive POSIX volume can accept another spelling. Resolve
      // only that rare miss, never stat every entry in a normal listing.
      const name = path.basename(currentPath).toLowerCase();
      const candidates = listing.files.filter((file) => path.basename(file).toLowerCase() === name);
      if (candidates.length === 1) {
        try {
          const [requested, listed] = await Promise.all([
            fs.promises.stat(currentPath, { bigint: true }),
            fs.promises.stat(candidates[0], { bigint: true }),
          ]);
          if (requested.ino !== 0n && requested.dev === listed.dev && requested.ino === listed.ino)
            currentIndex = listing.files.indexOf(candidates[0]);
        } catch {
          // A nonexistent spelling is not an alias.
        }
      }
    }
    if (listing === this.fileListCache && generation === this.listGeneration)
      listing.currentIndex = currentIndex;
    if (shared) return { ...listing, currentIndex };
    return { directory: listing.directory, files: listing.files.slice(), currentIndex };
  }

  // Internal readers share the ordered files and lookup. Invalidation replaces
  // the listing wholesale, so a cursor stays valid across an asynchronous step.
  getCursor(currentPath) {
    return this.getFileList(currentPath, { shared: true });
  }

  // The toolbar can follow a known path in the same turn as the image.
  // A miss still needs getCursor's directory read or filesystem alias check.
  getCachedCursor(currentPath) {
    const listing = this.fileListCache;
    const currentIndex = listing.index.get(paths.normalizePathKey(currentPath));
    if (currentIndex === undefined) return null;
    listing.currentIndex = currentIndex;
    return { ...listing, currentIndex };
  }

  // Narrow the service's ordered, visible files to navigable images.
  async getFileList(currentPath, { shared = false } = {}) {
    if (!currentPath) {
      this.listGeneration++;
      this.pendingListing = null;
      this.requestedDirectoryKey = null;
      this.resetDirectoryWatcher();
      this.fileListCache = this._buildListing(null, []);
      return { directory: null, files: [], currentIndex: -1 };
    }
    const directory = path.dirname(currentPath);
    const directoryKey = paths.normalizePathKey(directory);
    if (this.requestedDirectoryKey !== directoryKey) {
      // Returning to a folder after its watcher was released needs a fresh
      // snapshot, even if its previous read is still in flight.
      if (this.requestedDirectoryKey !== null) this.listGeneration++;
      this.pendingListing = null;
      this.requestedDirectoryKey = directoryKey;
      this.fileListCache = this._buildListing(null, []);
    }
    const generation = this.listGeneration;

    // Normalize separators and fold Windows case across service and item paths.
    if (this.fileListCache.directoryKey === directoryKey) {
      return this._locate(currentPath, this.fileListCache, generation, shared);
    }

    let request = this.pendingListing;
    if (!request) {
      // Publish the request before a watcher can synchronously invalidate it.
      request = this.pendingListing = Promise.withResolvers();
      request.resolve(this._readListing(directory, directoryKey, generation));
    }

    try {
      const listing = await request.promise;
      return listing
        ? this._locate(currentPath, listing, generation, shared)
        : { directory: null, files: [], currentIndex: -1 };
    } finally {
      if (this.pendingListing === request) this.pendingListing = null;
    }
  }

  async _readListing(directory, directoryKey, generation) {
    let files;
    let cacheable = true;
    let watcher;
    try {
      if (this.watchDirectory) cacheable = await this.ensureDirectoryWatcher(directory);
      watcher = this.directoryWatcher;
      const providedFiles = (await this.listDirectoryFiles?.(directory)) ?? [];
      // The service owns order and visibility. Never sort its result again.
      files = providedFiles.filter((file) => paths.isNavigableImage(file, this.extensions));
    } catch (e) {
      console.error("Error reading directory:", e);
      return null;
    }

    const listing = this._buildListing(directory, files);
    if (
      cacheable &&
      generation === this.listGeneration &&
      directoryKey === this.requestedDirectoryKey &&
      (!this.watchDirectory || watcher === this.directoryWatcher)
    )
      this.fileListCache = listing;
    return listing;
  }

  async ensureDirectoryWatcher(directory) {
    const key = paths.normalizePathKey(directory);
    let watcher = this.directoryWatcher;
    try {
      if (watcher?.key !== key) {
        this.resetDirectoryWatcher();
        watcher = this.directoryWatcher = { key };
        watcher.handle = this.watchDirectory(directory, () => {
          if (this.directoryWatcher === watcher) this.invalidateCache();
        });
        if (this.directoryWatcher !== watcher) {
          watcher.handle?.dispose();
          return false;
        }
      } else if (!watcher.handle) {
        // A synchronous change callback can request a new listing while
        // watchDirectory is still constructing the handle.
        await Promise.resolve();
      }
      if (!watcher.handle) {
        if (this.directoryWatcher === watcher) this.resetDirectoryWatcher();
        return false;
      }
      await watcher.handle.ready;
      return watcher === this.directoryWatcher;
    } catch {
      if (this.directoryWatcher === watcher) this.resetDirectoryWatcher();
      // A readable folder can be unavailable to the watcher. Keep navigation
      // working from fresh service snapshots until watching succeeds.
      return false;
    }
  }

  // Invalidate file list cache
  invalidateCache() {
    this.listGeneration++;
    this.pendingListing = null;
    this.fileListCache = this._buildListing(null, []);
    for (const callback of this.invalidationListeners) callback();
  }

  onDidInvalidate(callback) {
    this.invalidationListeners.add(callback);
    return { dispose: () => this.invalidationListeners.delete(callback) };
  }

  resetDirectoryWatcher() {
    const watcher = this.directoryWatcher;
    this.directoryWatcher = null;
    watcher?.handle?.dispose();
  }

  destroy() {
    this.resetDirectoryWatcher();
    this.invalidationListeners.clear();
    this.invalidateCache();
  }

  /**
   * The file `direction` steps away in an already-fetched listing.
   *
   * Synchronous, and takes `cycle` rather than reading it, so a caller can
   * decide about the boundary and take the step from one snapshot of the
   * listing instead of two — and so this is testable without the editor.
   *
   * @param {object} fileList as returned by getFileList
   * @param {number} direction 1 or -1
   * @param {{cycle: boolean}} options
   * @returns {string|null} null at a boundary when not cycling
   */
  stepFrom(fileList, direction, { cycle }) {
    if (fileList.files.length === 0 || fileList.currentIndex === -1) return null;

    let newIndex = fileList.currentIndex + direction;
    if (newIndex < 0) {
      newIndex = cycle ? fileList.files.length - 1 : null;
    } else if (newIndex >= fileList.files.length) {
      newIndex = cycle ? 0 : null;
    }

    return newIndex !== null ? fileList.files[newIndex] : null;
  }

  // Get adjacent image path
  async getAdjacentImage(currentPath, direction) {
    const fileList = await this.getCursor(currentPath);
    const cycle = lumine.config.get("image-editor.scrollCycle") !== false;
    return this.stepFrom(fileList, direction, { cycle });
  }

  // Get next image path
  async getNextImage(currentPath) {
    return this.getAdjacentImage(currentPath, 1);
  }

  // Get previous image path
  async getPreviousImage(currentPath) {
    return this.getAdjacentImage(currentPath, -1);
  }

  // Get first image path
  async getFirstImage(currentPath, { skipCurrent = false } = {}) {
    const fileList = await this.getCursor(currentPath);
    if (skipCurrent && fileList.currentIndex === 0) return null;
    return fileList.files.length > 0 ? fileList.files[0] : null;
  }

  // Get last image path
  async getLastImage(currentPath, { skipCurrent = false } = {}) {
    const fileList = await this.getCursor(currentPath);
    if (skipCurrent && fileList.currentIndex === fileList.files.length - 1) return null;
    return fileList.files.length > 0 ? fileList.files[fileList.files.length - 1] : null;
  }

  // Check if at start of file list
  async isAtStart(currentPath) {
    const fileList = await this.getCursor(currentPath);
    return fileList.files.length > 0 && fileList.currentIndex === 0;
  }

  // Check if at end of file list
  async isAtEnd(currentPath) {
    const fileList = await this.getCursor(currentPath);
    return fileList.files.length > 0 && fileList.currentIndex === fileList.files.length - 1;
  }

  // Where this file sits among the images beside it, for the properties dialog.
  async getPositionInfo(currentPath) {
    const fileList = await this.getCursor(currentPath);
    if (fileList.currentIndex >= 0 && fileList.files.length > 0) {
      return `${fileList.currentIndex + 1} / ${fileList.files.length}`;
    }
    return null;
  }
}

module.exports = ImageNavigator;
