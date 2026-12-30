import type { GitHubBranch, GitHubFile, GitHubReadClient, GitHubRepository } from "./contracts.ts";

export type GitHubResponse = {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
};

export type GitHubFetch = (
  input: string,
  init: { method: "GET"; headers: Readonly<Record<string, string>> }
) => Promise<GitHubResponse>;

export class GitHubReadError extends Error {
  readonly code: "invalid_request" | "not_found" | "rate_limited" | "remote_error" | "invalid_response";

  constructor(code: "invalid_request" | "not_found" | "rate_limited" | "remote_error" | "invalid_response") {
    super(code);
    this.code = code;
    this.name = "GitHubReadError";
  }
}

const validSegment = (value: string): boolean =>
  /^[A-Za-z0-9_.-]+$/.test(value) && value !== "." && value !== "..";

function requireRepository(owner: string, repository: string): void {
  if (!validSegment(owner) || !validSegment(repository)) {
    throw new GitHubReadError("invalid_request");
  }
}

function requirePath(path: string): void {
  if (!path || path.startsWith("/") || path.split("/").some((part) =>
    !part || part === "." || part === ".." || part.includes("\\")
  )) throw new GitHubReadError("invalid_request");
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GitHubReadError("invalid_response");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new GitHubReadError("invalid_response");
  }
  return value;
}

function requiredNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new GitHubReadError("invalid_response");
  }
  return value;
}

/**
 * Read-only GitHub REST adapter. It only issues GET requests, accepts owner/repo
 * identifiers rather than arbitrary URLs, and never includes remote response
 * bodies or credentials in thrown errors.
 */
export class GitHubReadOnlyClient implements GitHubReadClient {
  private readonly fetcher: GitHubFetch;
  private readonly headers: Readonly<Record<string, string>>;

  constructor(fetcher: GitHubFetch, token?: string) {
    this.fetcher = fetcher;
    this.headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  }

  private async get(path: string): Promise<unknown> {
    const response = await this.fetcher(`https://api.github.com${path}`, {
      method: "GET",
      headers: this.headers
    });
    if (!response.ok) {
      if (response.status === 404) throw new GitHubReadError("not_found");
      if (response.status === 403 || response.status === 429) {
        throw new GitHubReadError("rate_limited");
      }
      throw new GitHubReadError("remote_error");
    }
    try {
      return await response.json();
    } catch {
      throw new GitHubReadError("invalid_response");
    }
  }

  async getRepository(owner: string, repository: string): Promise<GitHubRepository> {
    requireRepository(owner, repository);
    const value = asRecord(await this.get(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`));
    return {
      id: requiredNumber(value.id),
      fullName: requiredString(value.full_name),
      defaultBranch: requiredString(value.default_branch),
      private: value.private === true,
      htmlUrl: requiredString(value.html_url)
    };
  }

  async listBranches(owner: string, repository: string): Promise<GitHubBranch[]> {
    requireRepository(owner, repository);
    const value = await this.get(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/branches?per_page=100`
    );
    if (!Array.isArray(value)) throw new GitHubReadError("invalid_response");
    return value.map((entry) => {
      const branch = asRecord(entry);
      const commit = asRecord(branch.commit);
      return { name: requiredString(branch.name), commitSha: requiredString(commit.sha) };
    });
  }

  async readFile(owner: string, repository: string, path: string, ref: string): Promise<GitHubFile> {
    requireRepository(owner, repository);
    requirePath(path);
    if (!ref.trim()) throw new GitHubReadError("invalid_request");
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const value = asRecord(await this.get(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`
    ));
    if (value.type !== "file" || value.encoding !== "base64") {
      throw new GitHubReadError("invalid_response");
    }
    const encoded = requiredString(value.content).replace(/\\s/g, "");
    return {
      path: requiredString(value.path),
      content: Buffer.from(encoded, "base64").toString("utf8"),
      sha: requiredString(value.sha),
      htmlUrl: requiredString(value.html_url)
    };
  }
}
