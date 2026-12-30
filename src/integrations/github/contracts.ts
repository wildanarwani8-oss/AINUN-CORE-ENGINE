export type GitHubRepository = {
  id: number;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  htmlUrl: string;
};

export type GitHubBranch = {
  name: string;
  commitSha: string;
};

export type GitHubFile = {
  path: string;
  content: string;
  sha: string;
  htmlUrl: string;
};

/** Minimal provider-neutral boundary for repository inspection. */
export interface GitHubReadClient {
  getRepository(owner: string, repository: string): Promise<GitHubRepository>;
  listBranches(owner: string, repository: string): Promise<GitHubBranch[]>;
  readFile(owner: string, repository: string, path: string, ref: string): Promise<GitHubFile>;
}
