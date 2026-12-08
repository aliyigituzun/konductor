import { ApiError } from "./router.js";

export type VerifiedGitHubAccount = {
  login: string;
  id: number | null;
  name: string | null;
  avatar_url: string | null;
  html_url: string | null;
  connected_at: string;
};

/**
 * Checks a GitHub personal access token against `GET /user` and returns the public
 * account it belongs to. The token itself is never returned or logged.
 */
export async function verifyGitHubToken(rawToken: unknown): Promise<{ token: string; account: VerifiedGitHubAccount }> {
  if (typeof rawToken !== "string" || !rawToken.trim()) {
    throw new ApiError("A GitHub personal access token is required.", { status: 400, code: "GITHUB_TOKEN_REQUIRED" });
  }
  const token = rawToken.trim();
  let profile: { login?: unknown; id?: unknown; name?: unknown; avatar_url?: unknown; html_url?: unknown };
  try {
    const response = await fetch("https://api.github.com/user", {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "Konductor",
      },
    });
    if (response.status === 401) {
      throw new ApiError("GitHub did not accept that token.", { status: 401, code: "GITHUB_TOKEN_INVALID" });
    }
    if (!response.ok) throw new Error(`GitHub returned ${response.status}.`);
    profile = await response.json() as typeof profile;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("Could not verify the GitHub connection. Check your network and try again.", {
      status: 502,
      code: "GITHUB_VERIFICATION_FAILED",
    });
  }
  if (typeof profile.login !== "string" || !profile.login) {
    throw new ApiError("GitHub returned an invalid account profile.", { status: 502, code: "GITHUB_PROFILE_INVALID" });
  }
  return {
    token,
    account: {
      login: profile.login,
      id: typeof profile.id === "number" && Number.isInteger(profile.id) ? profile.id : null,
      name: typeof profile.name === "string" ? profile.name : null,
      avatar_url: typeof profile.avatar_url === "string" ? profile.avatar_url : null,
      html_url: typeof profile.html_url === "string" ? profile.html_url : null,
      connected_at: new Date().toISOString(),
    },
  };
}
