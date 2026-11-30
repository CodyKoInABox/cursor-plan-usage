import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchGitContext, type GitContext } from './git';

const gitMock = vi.hoisted(() => {
  const repoStateListeners: Array<() => void> = [];
  let active = false;
  let activate: () => Promise<unknown> = () => Promise.resolve();
  const repo = {
    rootUri: { fsPath: '/repo', scheme: 'file' },
    state: {
      HEAD: { name: 'feature', commit: 'abc123' } as { name?: string; commit?: string },
      remotes: [] as { name: string }[],
      workingTreeChanges: [] as unknown[],
      indexChanges: [] as unknown[],
      mergeChanges: [] as unknown[],
      onDidChange: (cb: () => void) => {
        repoStateListeners.push(cb);
        return {
          dispose: () => {
            const index = repoStateListeners.indexOf(cb);
            if (index >= 0) {
              repoStateListeners.splice(index, 1);
            }
          },
        };
      },
    },
    getRefs: undefined as undefined | (() => Promise<unknown[]>),
  };
  return {
    repo,
    repoStateListeners,
    setActive: (value: boolean) => {
      active = value;
    },
    isActive: () => active,
    setActivate: (fn: () => Promise<unknown>) => {
      activate = fn;
    },
    activate: () => activate(),
    resetRepoListeners: () => {
      repoStateListeners.splice(0);
    },
  };
});

vi.mock('vscode', () => ({
  window: {
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
  },
  extensions: {
    onDidChange: () => ({ dispose() {} }),
    getExtension: () => ({
      get isActive() {
        return gitMock.isActive();
      },
      activate: () => gitMock.activate(),
      exports: {
        getAPI: () => ({
          repositories: [gitMock.repo],
          onDidOpenRepository: () => ({ dispose() {} }),
          onDidCloseRepository: () => ({ dispose() {} }),
        }),
      },
    }),
  },
}));

describe('watchGitContext', () => {
  afterEach(() => {
    vi.useRealTimers();
    gitMock.setActive(false);
    gitMock.setActivate(() => Promise.resolve());
    gitMock.repo.getRefs = undefined;
    gitMock.repo.rootUri = { fsPath: '/repo', scheme: 'file' };
    gitMock.repo.state.HEAD = { name: 'feature', commit: 'abc123' };
    gitMock.resetRepoListeners();
  });

  it('does not reject when the git extension fails to activate', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    gitMock.setActivate(() => Promise.reject(new Error('git activate failed')));

    const subscription = watchGitContext(() => undefined);
    subscription.dispose();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    process.off('unhandledRejection', onRejection);
    expect(rejections).toEqual([]);
  });

  it('does not resubscribe when git activation finishes after dispose', async () => {
    vi.useFakeTimers();
    let resolveActivate: () => void = () => undefined;
    let pending: Promise<unknown> | undefined;
    gitMock.setActivate(() => {
      pending ??= new Promise((resolve) => {
        resolveActivate = () => {
          gitMock.setActive(true);
          resolve(undefined);
        };
      });
      return pending;
    });

    const seen: unknown[] = [];
    const subscription = watchGitContext((ctx) => {
      seen.push(ctx);
    });
    subscription.dispose();
    resolveActivate();
    await vi.runAllTimersAsync();

    expect(seen).toEqual([]);
    expect(gitMock.repoStateListeners).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not emit a read that finishes after dispose', async () => {
    vi.useFakeTimers();
    gitMock.setActive(true);
    gitMock.repo.rootUri = { fsPath: '/repo-inflight', scheme: 'file' };
    let rejectRefs: (err: Error) => void = () => undefined;
    let calls = 0;
    gitMock.repo.getRefs = () => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          rejectRefs = reject;
        });
      }
      return Promise.reject(new Error('no refs'));
    };

    const seen: unknown[] = [];
    const subscription = watchGitContext((ctx) => {
      seen.push(ctx);
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(1);
    expect(seen).toEqual([]);

    subscription.dispose();
    rejectRefs(new Error('late'));
    await vi.runAllTimersAsync();
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }

    expect(seen).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('swallows a git read failure instead of rejecting', async () => {
    vi.useFakeTimers();
    gitMock.setActive(true);
    gitMock.repo.rootUri = { fsPath: '/repo-throw', scheme: 'file' };
    const head = gitMock.repo.state.HEAD;
    Object.defineProperty(gitMock.repo.state, 'HEAD', {
      configurable: true,
      get() {
        throw new Error('git state failed');
      },
    });

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);

    const seen: unknown[] = [];
    let subscription: { dispose(): void } | undefined;
    try {
      subscription = watchGitContext((ctx) => {
        seen.push(ctx);
      });
      await vi.advanceTimersByTimeAsync(500);
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
      expect(rejections).toEqual([]);
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
      subscription?.dispose();
      Object.defineProperty(gitMock.repo.state, 'HEAD', {
        configurable: true,
        writable: true,
        value: head,
      });
    }
  });

  describe('default branch', () => {
    function useRepo(root: string, branch: string) {
      gitMock.setActive(true);
      gitMock.repo.rootUri = { fsPath: root, scheme: 'file' };
      gitMock.repo.state.HEAD = { name: branch, commit: 'abc123' };
    }

    function installRefs(spec: {
      remote?: { branch: string; commit: string };
      locals?: readonly string[];
      fail?: boolean;
    }) {
      gitMock.repo.getRefs = ((query?: { pattern?: string }) => {
        if (spec.fail) {
          return Promise.reject(new Error('refs failed'));
        }
        const pattern = query?.pattern ?? '';
        if (pattern === 'refs/remotes/*/HEAD') {
          if (!spec.remote) return Promise.resolve([]);
          return Promise.resolve([
            { name: 'refs/remotes/origin/HEAD', commit: spec.remote.commit },
          ]);
        }
        if (pattern === 'refs/remotes/*/*') {
          if (!spec.remote) return Promise.resolve([]);
          return Promise.resolve([
            { name: 'refs/remotes/origin/HEAD', commit: spec.remote.commit },
            {
              name: `refs/remotes/origin/${spec.remote.branch}`,
              commit: spec.remote.commit,
            },
          ]);
        }
        if (pattern.startsWith('refs/heads/')) {
          const name = pattern.slice('refs/heads/'.length);
          if (spec.locals?.includes(name)) {
            return Promise.resolve([{ name: `refs/heads/${name}` }]);
          }
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      }) as typeof gitMock.repo.getRefs;
    }

    async function collect(): Promise<{
      seen: GitContext[];
      dispose: () => void;
      bump: () => Promise<void>;
    }> {
      const seen: GitContext[] = [];
      const subscription = watchGitContext((ctx) => {
        if (ctx) seen.push(ctx);
      });
      await vi.advanceTimersByTimeAsync(500);
      return {
        seen,
        dispose: () => subscription.dispose(),
        bump: async () => {
          for (const cb of [...gitMock.repoStateListeners]) cb();
          await vi.advanceTimersByTimeAsync(500);
        },
      };
    }

    it('does not label an unresolved default checkout as a feature branch', async () => {
      vi.useFakeTimers();
      useRepo('/repo-trunk', 'trunk');
      installRefs({});

      const { seen, dispose } = await collect();
      dispose();

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        branchName: 'trunk',
        isDefaultBranch: true,
      });
      expect(seen[0]?.thisBranchKey).toBeUndefined();
    });

    it('does not cache a missed detection, so a later read can learn trunk', async () => {
      vi.useFakeTimers();
      useRepo('/repo-retry', 'feature');
      installRefs({});

      const { seen, dispose, bump } = await collect();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        branchName: 'feature',
        isDefaultBranch: true,
      });
      expect(seen[0]?.thisBranchKey).toBeUndefined();

      installRefs({ remote: { branch: 'trunk', commit: 'def456' } });
      await bump();

      expect(seen).toHaveLength(2);
      expect(seen[1]).toMatchObject({
        branchName: 'feature',
        isDefaultBranch: false,
        thisBranchKey: '/repo-retry@feature',
      });

      gitMock.repo.state.HEAD = { name: 'trunk', commit: 'def456' };
      await bump();

      expect(seen).toHaveLength(3);
      expect(seen[2]).toMatchObject({
        branchName: 'trunk',
        isDefaultBranch: true,
      });
      expect(seen[2]?.thisBranchKey).toBeUndefined();
      dispose();
    });

    it('does not pin main when getRefs fails on a trunk checkout', async () => {
      vi.useFakeTimers();
      useRepo('/repo-refs-fail', 'trunk');
      installRefs({ fail: true });

      const { seen, dispose, bump } = await collect();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        branchName: 'trunk',
        isDefaultBranch: true,
      });
      expect(seen[0]?.thisBranchKey).toBeUndefined();

      installRefs({ remote: { branch: 'trunk', commit: 'ccc' } });
      await bump();
      expect(seen).toHaveLength(1);

      gitMock.repo.getRefs = () => Promise.reject(new Error('refs failed'));
      gitMock.repo.state.HEAD = { name: 'feature', commit: 'ddd' };
      await bump();
      expect(seen.at(-1)).toMatchObject({
        branchName: 'feature',
        isDefaultBranch: false,
        thisBranchKey: '/repo-refs-fail@feature',
      });
      dispose();
    });

    it('hides This branch when getRefs is missing and HEAD is not a classic default', async () => {
      vi.useFakeTimers();
      useRepo('/repo-no-refs-api', 'feature');
      gitMock.repo.getRefs = undefined;

      const { seen, dispose, bump } = await collect();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        branchName: 'feature',
        isDefaultBranch: true,
      });
      expect(seen[0]?.thisBranchKey).toBeUndefined();

      installRefs({ remote: { branch: 'trunk', commit: 'eee' } });
      gitMock.repo.state.HEAD = { name: 'feature', commit: 'abc123' };
      await bump();
      expect(seen.at(-1)).toMatchObject({
        branchName: 'feature',
        isDefaultBranch: false,
        thisBranchKey: '/repo-no-refs-api@feature',
      });
      dispose();
    });

    it('treats a remote HEAD of trunk as the default and remembers it', async () => {
      vi.useFakeTimers();
      useRepo('/repo-remote-trunk', 'trunk');
      installRefs({ remote: { branch: 'trunk', commit: 'aaa' } });

      const { seen, dispose, bump } = await collect();
      expect(seen[0]).toMatchObject({
        branchName: 'trunk',
        isDefaultBranch: true,
      });
      expect(seen[0]?.thisBranchKey).toBeUndefined();

      gitMock.repo.getRefs = () => Promise.reject(new Error('refs failed'));
      gitMock.repo.state.HEAD = { name: 'feature', commit: 'bbb' };
      await bump();
      expect(seen.at(-1)).toMatchObject({
        branchName: 'feature',
        isDefaultBranch: false,
        thisBranchKey: '/repo-remote-trunk@feature',
      });
      dispose();
    });

    it('still marks a feature branch when a local main exists', async () => {
      vi.useFakeTimers();
      useRepo('/repo-local-main', 'feature');
      installRefs({ locals: ['main'] });

      const { seen, dispose } = await collect();
      dispose();

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        branchName: 'feature',
        isDefaultBranch: false,
        thisBranchKey: '/repo-local-main@feature',
      });
    });

    it('does not let a classic HEAD name stick ahead of a later ref read', async () => {
      vi.useFakeTimers();
      useRepo('/repo-head-then-trunk', 'main');
      installRefs({});

      const { seen, dispose, bump } = await collect();
      expect(seen[0]).toMatchObject({
        branchName: 'main',
        isDefaultBranch: true,
      });
      expect(seen[0]?.thisBranchKey).toBeUndefined();

      installRefs({ remote: { branch: 'trunk', commit: 'fff' } });
      gitMock.repo.state.HEAD = { name: 'trunk', commit: 'fff' };
      await bump();
      expect(seen.at(-1)).toMatchObject({
        branchName: 'trunk',
        isDefaultBranch: true,
      });
      expect(seen.at(-1)?.thisBranchKey).toBeUndefined();

      gitMock.repo.getRefs = () => Promise.reject(new Error('refs failed'));
      gitMock.repo.state.HEAD = { name: 'main', commit: 'abc123' };
      await bump();
      expect(seen.at(-1)).toMatchObject({
        branchName: 'main',
        isDefaultBranch: false,
        thisBranchKey: '/repo-head-then-trunk@main',
      });
      dispose();
    });

    it('treats a classic HEAD name as the default when getRefs is missing', async () => {
      vi.useFakeTimers();
      for (const branch of ['main', 'master', 'develop'] as const) {
        useRepo(`/repo-head-${branch}`, branch);
        gitMock.repo.getRefs = undefined;
        const { seen, dispose } = await collect();
        dispose();
        expect(seen.at(-1)).toMatchObject({
          branchName: branch,
          isDefaultBranch: true,
        });
        expect(seen.at(-1)?.thisBranchKey).toBeUndefined();
      }
    });
  });
});
