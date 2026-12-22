export interface RepositoryFile {
  readonly repository: string;
  readonly path: string;
  readonly branch: string;
  readonly sha: string;
  readonly content: string;
}
export interface RepositoryWriteResult {
  readonly repository: string;
  readonly path: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly contentSha: string;
  readonly operation: "created" | "updated";
}
export interface RepositoryPort {
  readFile(repository: string, path: string): Promise<RepositoryFile>;
  writeFile(repository: string, path: string, content: string, message: string): Promise<RepositoryWriteResult>;
}
export interface GitHubRepositoryConfig {
  readonly token: string;
  readonly allowedRepositories: readonly string[];
  readonly branch: string;
  readonly timeoutMs: number;
  readonly maxFileBytes: number;
}

function safePath(path: string): string {
  const value = path.trim();
  if (value.length < 1 || value.length > 512 || value.startsWith("/") || value.includes("\\") ||
      value.split("/").some(part => part === "" || part === "." || part === "..") ||
      /[\u0000-\u001f]/.test(value)) throw new Error("Invalid repository file path");
  return value;
}
function safeRepository(repository: string): string {
  if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repository)) throw new Error("Invalid repository identifier");
  return repository;
}
function decodeContent(encoded: string, maxBytes: number): string {
  const compact = encoded.replace(/\s/g, "");
  const bytes = Buffer.from(compact, "base64");
  if (bytes.byteLength > maxBytes) throw new Error("Repository file exceeds configured size limit");
  return bytes.toString("utf8");
}

export class GitHubRepositoryAdapter implements RepositoryPort {
  constructor(private readonly config: GitHubRepositoryConfig, private readonly fetcher: typeof fetch = fetch) {
    if (config.token.length < 20 || config.token.length > 4096) throw new Error("GitHub integration token is invalid");
    if (config.allowedRepositories.length < 1) throw new Error("GitHub repository allowlist is empty");
    if (!/^[A-Za-z0-9._/-]{1,128}$/.test(config.branch) || config.branch.includes("..")) throw new Error("Invalid GitHub integration branch");
    if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 120000) throw new Error("Invalid GitHub timeout");
    if (!Number.isSafeInteger(config.maxFileBytes) || config.maxFileBytes < 1024 || config.maxFileBytes > 4 * 1024 * 1024) throw new Error("Invalid GitHub file limit");
  }

  private authorize(repository: string): string {
    const value = safeRepository(repository);
    if (!this.config.allowedRepositories.includes(value)) throw new Error("Repository is not in the configured allowlist");
    return value;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("GitHub request deadline exceeded")), this.config.timeoutMs);
    try {
      const response = await this.fetcher(url, {
        ...init, signal: controller.signal,
        headers: {
          "Accept": "application/vnd.github+json",
          "Authorization": "Bearer " + this.config.token,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "OMEGA-AETHER-Research-Engine",
          ...(init.headers ?? {})
        }
      });
      const reader = response.body?.getReader();
      if (reader === undefined) return new Response(null, { status: response.status, headers: response.headers });
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      const responseLimit = this.config.maxFileBytes * 2 + 65536;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        if (part.value === undefined) continue;
        totalBytes += part.value.byteLength;
        if (totalBytes > responseLimit) {
          await reader.cancel();
          throw new Error("GitHub response exceeds configured size limit");
        }
        chunks.push(part.value);
      }
      return new Response(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))), {
        status: response.status, headers: response.headers
      });
    } catch {
      throw new Error("GitHub repository request failed");
    } finally {
      clearTimeout(timer);
    }
  }

  async readFile(repository: string, path: string): Promise<RepositoryFile> {
    const repo = this.authorize(repository);
    const filePath = safePath(path);
    const url = "https://api.github.com/repos/" + repo + "/contents/" +
      filePath.split("/").map(encodeURIComponent).join("/") + "?ref=" + encodeURIComponent(this.config.branch);
    const response = await this.request(url, { method: "GET" });
    if (!response.ok) throw new Error(response.status === 404 ? "Repository file not found" : "GitHub repository read was rejected");
    const payload: unknown = await response.json();
    if (payload === null || typeof payload !== "object") throw new Error("Unexpected GitHub file response");
    const record = payload as Record<string, unknown>;
    if (record.type !== "file" || typeof record.sha !== "string" || typeof record.content !== "string" || record.encoding !== "base64") {
      throw new Error("GitHub response is not a supported text file");
    }
    return Object.freeze({ repository: repo, path: filePath, branch: this.config.branch, sha: record.sha, content: decodeContent(record.content, this.config.maxFileBytes) });
  }

  async writeFile(repository: string, path: string, content: string, message: string): Promise<RepositoryWriteResult> {
    const repo = this.authorize(repository);
    const filePath = safePath(path);
    if (Buffer.byteLength(content, "utf8") > this.config.maxFileBytes) throw new Error("Repository file exceeds configured size limit");
    if (content.includes("\u0000")) throw new Error("Binary content is not accepted by the text repository adapter");
    const commitMessage = message.trim();
    if (commitMessage.length < 5 || commitMessage.length > 200) throw new Error("Commit message length is invalid");
    let existingSha: string | undefined;
    try { existingSha = (await this.readFile(repo, filePath)).sha; }
    catch (error) { if (!(error instanceof Error) || error.message !== "Repository file not found") throw error; }
    const url = "https://api.github.com/repos/" + repo + "/contents/" +
      filePath.split("/").map(encodeURIComponent).join("/");
    const response = await this.request(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: commitMessage, content: Buffer.from(content, "utf8").toString("base64"),
        branch: this.config.branch, ...(existingSha === undefined ? {} : { sha: existingSha })
      })
    });
    if (!response.ok) throw new Error("GitHub repository write was rejected");
    const payload: unknown = await response.json();
    if (payload === null || typeof payload !== "object") throw new Error("Unexpected GitHub commit response");
    const record = payload as Record<string, unknown>;
    const commit = record.commit as Record<string, unknown> | undefined;
    const file = record.content as Record<string, unknown> | undefined;
    if (typeof commit?.sha !== "string" || typeof file?.sha !== "string") throw new Error("GitHub write response is incomplete");
    return Object.freeze({ repository: repo, path: filePath, branch: this.config.branch, commitSha: commit.sha, contentSha: file.sha, operation: existingSha === undefined ? "created" : "updated" });
  }
}

export function createGitHubRepositoryAdapter(env: NodeJS.ProcessEnv = process.env): GitHubRepositoryAdapter | null {
  const token = env.AETHER_GITHUB_TOKEN;
  const allowlist = (env.AETHER_GITHUB_ALLOWED_REPOS ?? "").split(",").map(value => value.trim()).filter(Boolean);
  if (!token || allowlist.length === 0) return null;
  return new GitHubRepositoryAdapter({
    token, allowedRepositories: Object.freeze([...new Set(allowlist)]),
    branch: env.AETHER_GITHUB_BRANCH ?? "main",
    timeoutMs: Number(env.AETHER_GITHUB_TIMEOUT_MS ?? "15000"),
    maxFileBytes: Number(env.AETHER_GITHUB_MAX_FILE_BYTES ?? "1048576")
  });
}
