import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { ToolError } from './execution.js';
import { checkNoNul, Orca } from './orca.js';

const localAddress = z.object({ environment: z.string(), worktree: z.string() });
export const worktreeSelector = z.string().max(4096).regex(/^(id|identity):[^\0\r\n]+$/);
export const repoId = z.string().min(1).max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const repository = z.object({
  id: repoId, path: z.string(), displayName: z.string().optional(),
  kind: z.string().optional(), hostId: z.string().nullish(),
});
const worktree = z.object({
  id: z.string(), repoId: z.string(), path: z.string(), branch: z.string().nullish(),
  displayName: z.string().nullish(), hostId: z.string().nullish(), isBare: z.boolean().optional(),
  address: localAddress.nullish(), workspaceKind: z.string().optional(),
});
const worktreeRow = worktree.omit({ id: true }).extend({ worktreeId: z.string().nullable() });

export const worktreeOutput = z.object({
  id: z.string(), repoId: z.string(), path: z.string(), selector: worktreeSelector,
  branch: z.string().optional(), name: z.string(), environment: z.string().optional(),
});
export const repositoryOutput = z.object({ id: z.string(), path: z.string(), name: z.string(), environment: z.string().optional() });

function validWorkspace(row: z.infer<typeof worktree>, environment: string) {
  const gitWorkspace = row.isBare !== true && (row.workspaceKind === undefined || row.workspaceKind === 'git');
  if (!gitWorkspace) return false;
  if (environment === 'local') {
    return row.hostId === 'local' && row.address?.environment === 'local';
  }
  return true;
}

function summarize(row: z.infer<typeof worktree>, selector: string, environment: string) {
  return {
    id: row.id, repoId: row.repoId, path: row.path, selector,
    branch: row.branch ?? undefined, name: row.displayName ?? row.path, environment,
  };
}

function validRepository(repo: z.infer<typeof repository>, environment: string) {
  if (repo.kind !== 'git' || !isAbsolute(repo.path)) return false;
  if (environment === 'local') {
    return repo.hostId == null || repo.hostId === 'local';
  }
  return true;
}

export async function listRepositories(orca: Orca, signal: AbortSignal, environment = 'local') {
  const { repos } = await orca.call(['repo', 'list'], z.object({ repos: z.array(repository) }), { signal, environment });
  return repos.filter(repo => validRepository(repo, environment))
    .map(({ id, path, displayName }) => ({ id, path, name: displayName ?? path, environment }));
}

export async function listWorktrees(orca: Orca, limit: number, signal: AbortSignal, environment = 'local') {
  const result = await orca.call(['worktree', 'ps', '--limit=' + limit], z.object({
    worktrees: z.array(worktreeRow), totalCount: z.number().int(), truncated: z.boolean(),
  }), { signal, environment });
  const rows = result.worktrees.flatMap(row => {
    if (row.worktreeId === null || !row.address) return [];
    const candidate = { ...row, id: row.worktreeId };
    if (!validWorkspace(candidate, environment) || !worktreeSelector.safeParse(row.address.worktree).success) return [];
    return [summarize(candidate, row.address.worktree, environment)];
  });
  return { worktrees: rows, totalCount: result.totalCount, truncated: result.truncated };
}

export async function showWorktree(orca: Orca, selector: string, signal: AbortSignal, environment = 'local') {
  checkNoNul(selector);
  const result = await orca.call(['worktree', 'show', '--worktree=' + selector], z.object({ worktree }), { signal, environment });
  const row = result.worktree;
  if (!validWorkspace(row, environment) || !isAbsolute(row.path)) {
    throw new ToolError('worktree_out_of_scope', 'Select a registered Git worktree from orca_worktrees for environment "' + environment + '".');
  }
  return summarize(row, row.address?.worktree ?? selector, environment);
}

export async function createWorktree(
  orca: Orca,
  id: string,
  name: string,
  base: string | undefined,
  setup: 'skip' | 'run',
  signal: AbortSignal,
  environment = 'local',
) {
  if (base !== undefined) checkNoNul(base);
  const { repo } = await orca.call(['repo', 'show', '--repo=id:' + id], z.object({ repo: repository }), { signal, environment });
  if (!validRepository(repo, environment)) throw new ToolError('repository_out_of_scope', 'Select a registered Git repository for environment "' + environment + '".');
  const result = await orca.call([
    'worktree', 'create', '--repo=id:' + id, '--name=' + name, '--no-parent',
    ...(setup === 'skip' ? ['--setup=skip'] : []),
    ...(base ? ['--base-branch=' + base] : []),
  ], z.object({ worktree }), { signal, environment, timeoutMs: 20_000 });
  const row = result.worktree;
  const selector = row.address?.worktree ?? 'id:' + row.id;
  return summarize(row, selector, environment);
}
