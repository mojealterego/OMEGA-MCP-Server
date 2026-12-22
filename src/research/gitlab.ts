export interface GitLabRepositoryFile {
  readonly project: string;
  readonly path: string;
  readonly branch: string;
  readonly blobId: string;
  readonly lastCommitId: string;
  readonly content: string;
}
export interface GitLabWriteResult {
  readonly project: string;
  readonly path: string;
  readonly branch: string;
  readonly commitId: string;
  readonly blobId: string;
  readonly operation: "created" | "updated";
}
export interface GitLabRepositoryConfig {
  readonly token: string;
  readonly allowedProjects: readonly string[];
  readonly branch: string;
  readonly timeoutMs: number;
  readonly maxFileBytes: number;
}

function safeProject(project: string): string {
  if (project.length > 255 || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,9}$/.test(project) ||
      project.split("/").some(part => part === "." || part === "..")) {
    throw new Error("Invalid GitLab project path");
  }
  return project;
}
function safeFilePath(path: string): string {
  const value = path.trim();
  if (value.length < 1 || value.length > 512 || value.startsWith("/") || value.includes("\\") ||
      value.split("/").some(part => part === "" || part === "." || part === "..") ||
      /[\u0000-\u001f]/.test(value)) throw new Error("Invalid repository file path");
  return value;
}
function decodeGitLabContent(encoded: string, limit: number): string {
  const bytes = Buffer.from(encoded.replace(/\s/g, ""), "base64");
  if (bytes.byteLength > limit) throw new Error("Repository file exceeds configured size limit");
  return bytes.toString("utf8");
}

export class GitLabRepositoryAdapter {
  constructor(private readonly config: GitLabRepositoryConfig, private readonly fetcher: typeof fetch = fetch) {
    if (config.token.length < 20 || config.token.length > 4096) throw new Error("GitLab token is invalid");
    if (config.allowedProjects.length === 0) throw new Error("GitLab project allowlist is empty");
    if (!/^[A-Za-z0-9._/-]{1,128}$/.test(config.branch) || config.branch.includes("..")) throw new Error("Invalid GitLab branch");
    if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 120000) throw new Error("Invalid GitLab timeout");
    if (!Number.isSafeInteger(config.maxFileBytes) || config.maxFileBytes < 1024 || config.maxFileBytes > 4 * 1024 * 1024) throw new Error("Invalid GitLab file limit");
  }

  private authorize(project: string): string {
    const value = safeProject(project);
    if (!this.config.allowedProjects.includes(value)) throw new Error("Project is not in the configured allowlist");
    return value;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("GitLab request deadline exceeded")), this.config.timeoutMs);
    try {
      const response = await this.fetcher(url, {
        ...init, signal: controller.signal,
        headers: {
          "Accept": "application/json",
          "PRIVATE-TOKEN": this.config.token,
          ...(init.headers ?? {})
        }
      });
      const reader = response.body?.getReader();
      if (reader === undefined) return new Response(null, { status: response.status, headers: response.headers });
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      const limit = this.config.maxFileBytes * 2 + 65536;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        if (part.value === undefined) continue;
        totalBytes += part.value.byteLength;
        if (totalBytes > limit) {
          await reader.cancel();
          throw new Error("GitLab response exceeds configured size limit");
        }
        chunks.push(part.value);
      }
      return new Response(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))), { status: response.status, headers: response.headers });
    } catch {
      throw new Error("GitLab repository request failed");
    } finally {
      clearTimeout(timer);
    }
  }

  async readFile(project: string, path: string): Promise<GitLabRepositoryFile> {
    const target = this.authorize(project);
    const filePath = safeFilePath(path);
    const url = "https://gitlab.com/api/v4/projects/" + encodeURIComponent(target) +
      "/repository/files/" + filePath.split("/").map(encodeURIComponent).join("/") +
      "?ref=" + encodeURIComponent(this.config.branch);
    const response = await this.request(url, { method: "GET" });
    if (!response.ok) throw new Error(response.status === 404 ? "Repository file not found" : "GitLab repository read was rejected");
    const payload: unknown = await response.json();
    if (payload === null || typeof payload !== "object") throw new Error("Unexpected GitLab file response");
    const record = payload as Record<string, unknown>;
    if (typeof record.blob_id !== "string" || typeof record.last_commit_id !== "string" || typeof record.content !== "string" || record.encoding !== "base64") {
      throw new Error("GitLab response is not a supported text file");
    }
    return Object.freeze({ project: target, path: filePath, branch: this.config.branch, blobId: record.blob_id, lastCommitId: record.last_commit_id, content: decodeGitLabContent(record.content, this.config.maxFileBytes) });
  }

  async writeFile(project: string, path: string, content: string, message: string): Promise<GitLabWriteResult> {
    const target = this.authorize(project);
    const filePath = safeFilePath(path);
    if (Buffer.byteLength(content, "utf8") > this.config.maxFileBytes || content.includes("\u0000")) throw new Error("Repository file content is invalid or too large");
    const commitMessage = message.trim();
    if (commitMessage.length < 5 || commitMessage.length > 200) throw new Error("Commit message length is invalid");
    let operation: "created" | "updated" = "created";
    let lastCommitId: string | undefined;
    try {
      lastCommitId = (await this.readFile(target, filePath)).lastCommitId;
      operation = "updated";
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "Repository file not found") throw error;
    }
    const url = "https://gitlab.com/api/v4/projects/" + encodeURIComponent(target) +
      "/repository/files/" + filePath.split("/").map(encodeURIComponent).join("/");
    const response = await this.request(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch: this.config.branch, commit_message: commitMessage, content, encoding: "text", ...(lastCommitId === undefined ? {} : { last_commit_id: lastCommitId }) })
    });
    if (!response.ok) throw new Error("GitLab repository write was rejected");
    const payload: unknown = await response.json();
    if (payload === null || typeof payload !== "object") throw new Error("Unexpected GitLab commit response");
    const record = payload as Record<string, unknown>;
    if (typeof record.commit_id !== "string" || typeof record.content_sha256 !== "string") {
      throw new Error("GitLab write response is incomplete");
    }
    return Object.freeze({ project: target, path: filePath, branch: this.config.branch, commitId: record.commit_id, blobId: record.content_sha256, operation });
  }
}

export function createGitLabRepositoryAdapter(env: NodeJS.ProcessEnv = process.env): GitLabRepositoryAdapter | null {
  const token = env.AETHER_GITLAB_TOKEN;
  const allowlist = (env.AETHER_GITLAB_ALLOWED_PROJECTS ?? "").split(",").map(value => value.trim()).filter(Boolean);
  if (!token || allowlist.length === 0) return null;
  return new GitLabRepositoryAdapter({
    token, allowedProjects: Object.freeze([...new Set(allowlist)]),
    branch: env.AETHER_GITLAB_BRANCH ?? "main",
    timeoutMs: Number(env.AETHER_GITLAB_TIMEOUT_MS ?? "15000"),
    maxFileBytes: Number(env.AETHER_GITLAB_MAX_FILE_BYTES ?? "1048576")
  });
}
