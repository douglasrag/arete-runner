/**
 * StorageBackend — the read/write surface the pipeline stores depend on.
 *
 * Both savedPipelineStore and runStateStore speak this interface instead of
 * touching `fs` directly, so the SAME store code works in two places:
 *   • the Actions runner / local dev → LocalFsBackend (repo checked out on disk)
 *   • the hosted Vercel app          → GitHubRepoBackend (commits to user's repo)
 *
 * Paths are always repo-relative POSIX paths, e.g. ".pipelines/<id>.json".
 * Implementations must not throw on a missing path — read()/list() return
 * null/[] so callers can treat "absent" as empty.
 */

export interface StorageBackend {
  /** File contents as UTF-8, or null if the path doesn't exist. */
  read(path: string): Promise<string | null>;
  /** Create or overwrite a file. `message` is the commit message for git-backed
   *  implementations; ignored by the local filesystem. */
  write(path: string, content: string, message?: string): Promise<void>;
  /** Basenames of entries directly under `dir` (files and subdirs). [] if absent. */
  list(dir: string): Promise<string[]>;
  /** Remove a file. Returns false if it didn't exist or couldn't be removed. */
  delete(path: string, message?: string): Promise<boolean>;
}
