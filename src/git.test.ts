import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchGitContext } from './git';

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
});
