import test from "node:test";
import assert from "node:assert/strict";
import {
  GitHubReadError,
  GitHubReadOnlyClient,
  type GitHubFetch
} from "../src/integrations/github/read-only-client.ts";

function response(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; }
  };
}

test("repository metadata is mapped from GitHub without exposing write methods", async () => {
  let method = "";
  const fetcher: GitHubFetch = async (_url, init) => {
    method = init.method;
    return response(200, {
      id: 42, full_name: "owner/repo", default_branch: "main",
      private: false, html_url: "https://github.com/owner/repo"
    });
  };
  const client = new GitHubReadOnlyClient(fetcher);
  assert.deepEqual(await client.getRepository("owner", "repo"), {
    id: 42, fullName: "owner/repo", defaultBranch: "main",
    private: false, htmlUrl: "https://github.com/owner/repo"
  });
  assert.equal(method, "GET");
  assert.equal("createFile" in client, false);
  assert.equal("push" in client, false);
});

test("branch listing returns only branch names and commit SHAs", async () => {
  const fetcher: GitHubFetch = async () => response(200, [
    { name: "main", commit: { sha: "abc123" } },
    { name: "feat/example", commit: { sha: "def456" } }
  ]);
  const client = new GitHubReadOnlyClient(fetcher);
  assert.deepEqual(await client.listBranches("owner", "repo"), [
    { name: "main", commitSha: "abc123" },
    { name: "feat/example", commitSha: "def456" }
  ]);
});

test("file content is decoded and ref is explicit", async () => {
  let requestedUrl = "";
  const fetcher: GitHubFetch = async (url) => {
    requestedUrl = url;
    return response(200, {
      type: "file", encoding: "base64",
      content: Buffer.from("safe content").toString("base64"),
      path: "docs/guide.md", sha: "blob123",
      html_url: "https://github.com/owner/repo/blob/main/docs/guide.md"
    });
  };
  const client = new GitHubReadOnlyClient(fetcher);
  const file = await client.readFile("owner", "repo", "docs/guide.md", "main");
  assert.equal(file.content, "safe content");
  assert.match(requestedUrl, /contents\/docs\/guide\.md\?ref=main$/);
});

test("invalid repository and traversal paths are rejected before network access", async () => {
  let calls = 0;
  const fetcher: GitHubFetch = async () => { calls += 1; return response(200, {}); };
  const client = new GitHubReadOnlyClient(fetcher);
  await assert.rejects(client.getRepository("owner/other", "repo"), GitHubReadError);
  await assert.rejects(client.readFile("owner", "repo", "../secret", "main"), GitHubReadError);
  assert.equal(calls, 0);
});

test("remote errors are normalized and do not leak response data", async () => {
  const fetcher: GitHubFetch = async () => response(403, { message: "secret token detail" });
  const client = new GitHubReadOnlyClient(fetcher, "not-a-real-token");
  await assert.rejects(
    client.getRepository("owner", "repo"),
    (error: unknown) => error instanceof GitHubReadError &&
      error.code === "rate_limited" && !error.message.includes("secret")
  );
});
