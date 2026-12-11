/**
 * Lightweight zero-dependency GitHub REST API client using Node 22 native fetch.
 * Handles Pull Request discovery, file diff fetching, PR creation, merging, and closing.
 */

const GITHUB_API = 'https://api.github.com';

async function ghRequest(token, endpoint, options = {}) {
  if (!token) {
    throw new Error('GitHub token is not configured.');
  }
  const url = endpoint.startsWith('http') ? endpoint : `${GITHUB_API}${endpoint}`;
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'handoff',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    const msg = (data && data.message) || `GitHub API error (${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export async function listOpenPullRequests(repo, token) {
  return ghRequest(token, `/repos/${repo}/pulls?state=open&per_page=50`);
}

export async function getPullRequestFiles(repo, token, prNumber) {
  return ghRequest(token, `/repos/${repo}/pulls/${prNumber}/files?per_page=100`);
}

export async function getFileContentAtRef(repo, token, filePath, ref) {
  try {
    const data = await ghRequest(
      token,
      `/repos/${repo}/contents/${encodeURIComponent(filePath).replace(/%2F/g, '/')}?ref=${encodeURIComponent(ref)}`
    );
    if (data && data.content) {
      return Buffer.from(data.content, 'base64').toString('utf8');
    }
    return null;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

export async function createPullRequest(repo, token, { title, body, head, base = 'main' }) {
  return ghRequest(token, `/repos/${repo}/pulls`, {
    method: 'POST',
    body: { title, body, head, base },
  });
}

export async function mergePullRequest(repo, token, prNumber, commitTitle) {
  return ghRequest(token, `/repos/${repo}/pulls/${prNumber}/merge`, {
    method: 'PUT',
    body: {
      merge_method: 'squash',
      ...(commitTitle ? { commit_title: commitTitle } : {}),
    },
  });
}

export async function closePullRequest(repo, token, prNumber, comment) {
  if (comment && comment.trim()) {
    await ghRequest(token, `/repos/${repo}/issues/${prNumber}/comments`, {
      method: 'POST',
      body: { body: comment.trim() },
    });
  }
  return ghRequest(token, `/repos/${repo}/pulls/${prNumber}`, {
    method: 'PATCH',
    body: { state: 'closed' },
  });
}

export async function deleteRemoteBranch(repo, token, branchName) {
  try {
    await ghRequest(
      token,
      `/repos/${repo}/git/refs/heads/${encodeURIComponent(branchName).replace(/%2F/g, '/')}`,
      { method: 'DELETE' }
    );
  } catch {
    // Ignore if branch was already deleted by GitHub auto-delete setting
  }
}

export async function verifyGithubConnection(repo, token) {
  const data = await ghRequest(token, `/repos/${repo}`);
  return {
    fullName: data.full_name,
    private: Boolean(data.private),
    defaultBranch: data.default_branch,
    htmlUrl: data.html_url,
  };
}
