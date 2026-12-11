/**
 * A small GitHub REST and GraphQL client. `KONDUCTOR_GITHUB_API_URL` and
 * `KONDUCTOR_GITHUB_WEB_URL` point it elsewhere (GitHub Enterprise, tests).
 */

export function githubApiUrl(): string {
  return (process.env["KONDUCTOR_GITHUB_API_URL"] ?? "https://api.github.com").replace(/\/+$/, "");
}

export function githubWebUrl(): string {
  return (process.env["KONDUCTOR_GITHUB_WEB_URL"] ?? "https://github.com").replace(/\/+$/, "");
}

export class GitHubError extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown = null) {
    super(message);
    this.name = "GitHubError";
  }
}

export type RestResult<T> = { status: number; data: T; etag: string | null };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GitHubClient {
  private readonly fetcher: FetchLike;

  constructor(
    private readonly token: string | null,
    options: { fetch?: FetchLike } = {},
  ) {
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Konductor",
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      ...extra,
    };
  }

  /** A REST call. With `etag`, a 304 comes back as `{ status: 304, data: null }`. */
  async rest<T = unknown>(method: string, path: string, body?: unknown, options: { etag?: string | null; allow?: number[] } = {}): Promise<RestResult<T>> {
    const response = await this.fetcher(`${githubApiUrl()}${path}`, {
      method,
      headers: this.headers({
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(options.etag ? { "If-None-Match": options.etag } : {}),
      }),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const etag = response.headers.get("etag");
    if (response.status === 304) return { status: 304, data: null as T, etag };
    const text = await response.text();
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!response.ok && !(options.allow ?? []).includes(response.status)) {
      const message = (data && typeof data === "object" && "message" in data && typeof data.message === "string") ? data.message : `HTTP ${response.status}`;
      throw new GitHubError(`GitHub ${method} ${path}: ${message}`, response.status, data);
    }
    return { status: response.status, data: data as T, etag };
  }

  async graphql<T = unknown>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const { data } = await this.rest<{ data?: T; errors?: Array<{ message: string }> }>("POST", "/graphql", { query, variables });
    if (data.errors?.length) throw new GitHubError(`GitHub GraphQL: ${data.errors.map((error) => error.message).join("; ")}`, 200, data.errors);
    return data.data as T;
  }
}

export function splitRepo(repo: string): { owner: string; name: string } {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`Not an owner/name repository: ${repo}`);
  return { owner, name };
}
