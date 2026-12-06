export interface RepoInfo {
  owner: string
  name: string
  fullName: string
  defaultBranch: string
  private: boolean
}

export interface InstallationAccount {
  login: string
  type: string
}

export interface PullRequestInput {
  installationId: string
  owner: string
  name: string
  head: string
  base: string
  title: string
  body: string
}

export interface PullRequestResult {
  number: number
  url: string
}

export interface MergePullRequestInput {
  installationId: string
  owner: string
  name: string
  pullNumber: number
  mergeMethod?: 'merge' | 'squash' | 'rebase'
  commitTitle?: string
}

export interface MergePullRequestResult {
  merged: boolean
  sha?: string
  message: string
}

/**
 * GitHub port (§7.2): supports GitHub App (installation-scoped tokens),
 * Personal Access Token (self-hosted home PC), or deterministic mock mode.
 */
export interface GitHubPort {
  mode: 'app' | 'pat' | 'mock'
  installationRepos(installationId: string): Promise<RepoInfo[]>
  installationAccount(installationId: string): Promise<InstallationAccount>
  repoInfo(installationId: string, owner: string, name: string): Promise<RepoInfo>
  installationToken(installationId: string): Promise<string>
  createPullRequest(input: PullRequestInput): Promise<PullRequestResult>
  mergePullRequest(input: MergePullRequestInput): Promise<MergePullRequestResult>
  remoteUrl(fullName: string): string
  installUrl(state: string): string
}
