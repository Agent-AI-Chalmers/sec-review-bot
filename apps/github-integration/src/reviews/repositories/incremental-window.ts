import type { Octokit } from 'octokit'

import { exportWorkspaceWindow } from '../../artifacts/git-workspace.js'
import type { RepositoryScanScope } from '../../execution/input.js'
import type { RepositoryContext } from './prepare-review.js'

/**
 * One changed file of the window, typed by the contract's scan scope so `status` cannot drift to a
 * value the scan scope does not accept.
 */
export type ChangedFileRecord = RepositoryScanScope['incremental_changed_files'][number]

/** Read the window's changed files and commits from the workspace, which holds both ends. */
export async function readIncrementalWindow({
  workspace_path,
  base_sha,
  head_sha
}: {
  workspace_path: string
  base_sha: string
  head_sha: string
}): Promise<{
  changed_files: ChangedFileRecord[]
  commit_shas: string[]
}> {
  // The API cannot serve this: `GET /compare` caps its file list at 300, so a large window would
  // list fewer files than it changed.
  const { files, commit_shas } = await exportWorkspaceWindow({
    workspace_path,
    base_sha,
    head_sha
  })

  // The workspace export already reports the contract's status vocabulary and keeps the
  // previous path for a rename or copy, so this is a projection and not a second translation.
  // Re-deriving either value here is what made `removed` reach discovery.
  const changed_files: ChangedFileRecord[] = files
    .map((file) => ({
      path: file.filename,
      status: file.status,
      previous_path: file.previous_path
    }))
    .sort((a, b) => a.path.localeCompare(b.path))

  return {
    changed_files,
    commit_shas
  }
}

export async function isAncestorCommit({
  octokit,
  repo,
  base_sha,
  head_sha
}: {
  octokit: Octokit
  repo: RepositoryContext
  base_sha: string
  head_sha: string
}): Promise<boolean> {
  const compare = await octokit.rest.repos.compareCommitsWithBasehead({
    owner: repo.owner_login,
    repo: repo.repo_name,
    basehead: `${base_sha}...${head_sha}`
  })
  return (
    String(compare.data?.status ?? '')
      .trim()
      .toLowerCase() === 'ahead'
  )
}
