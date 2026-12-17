import { describe, test, expect } from 'bun:test';
import { DataLoader, createDataLoader } from './dataloader';
import { DataLoaderContext, createDataLoaderContext, Loader, DATALOADER_METADATA } from './context';

describe('DataLoader', () => {
  test('batches concurrent loads into one call and preserves order', async () => {
    const batches: number[][] = [];
    const loader = createDataLoader<number, string>(async (keys) => {
      batches.push(keys);
      return keys.map((k) => `v${k}`);
    });

    const [a, b, c] = await Promise.all([loader.load(1), loader.load(2), loader.load(3)]);
    expect([a, b, c]).toEqual(['v1', 'v2', 'v3']);
    expect(batches).toEqual([[1, 2, 3]]);
  });

  test('caches results, supports clear, clearAll and prime', async () => {
    let calls = 0;
    const loader = new DataLoader<number, number>({ batchFn: async (keys) => { calls++; return keys.map((k) => k * 10); } });

    expect(await loader.load(1)).toBe(10);
    expect(await loader.load(1)).toBe(10);
    expect(calls).toBe(1);

    loader.clear(1);
    expect(await loader.load(1)).toBe(10);
    expect(calls).toBe(2);

    loader.prime(5, 50);
    expect(await loader.load(5)).toBe(50);
    expect(calls).toBe(2);

    loader.clearAll();
    expect(await loader.load(1)).toBe(10);
    expect(calls).toBe(3);
  });

  test('cache: false disables memoization; cacheKeyFn customizes keys', async () => {
    let calls = 0;
    const uncached = new DataLoader<number, number>({ cache: false, batchFn: async (keys) => { calls++; return keys; } });
    await uncached.load(1);
    await uncached.load(1);
    expect(calls).toBe(2);

    let keyedCalls = 0;
    const keyed = new DataLoader<{ id: number }, number>({
      cacheKeyFn: (k) => String(k.id),
      batchFn: async (keys) => { keyedCalls++; return keys.map((k) => k.id); },
    });
    await keyed.load({ id: 7 });
    await keyed.load({ id: 7 });
    expect(keyedCalls).toBe(1);
  });

  test('maxBatchSize splits requests into chunks', async () => {
    const batches: number[][] = [];
    const loader = createDataLoader<number, number>(async (keys) => {
      batches.push(keys);
      return keys.map((k) => k + 1);
    }, { maxBatchSize: 2 });

    const results = await Promise.all([1, 2, 3, 4, 5].map((k) => loader.load(k)));
    expect(results).toEqual([2, 3, 4, 5, 6]);
    expect(batches).toEqual([[1, 2], [3, 4], [5]]);
  });

  test('loads issued while a batch is in flight are dispatched, not dropped', async () => {
    const batches: number[][] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const loader = createDataLoader<number, number>(async (keys) => {
      batches.push(keys);
      if (batches.length === 1) await firstGate;
      return keys.map((k) => k * 2);
    });

    const first = loader.load(1);
    // wait until the first batch is awaiting
    await new Promise((r) => setTimeout(r, 0));
    const second = loader.load(2);
    const third = loader.load(3);
    releaseFirst();

    expect(await Promise.all([first, second, third])).toEqual([2, 4, 6]);
    expect(batches[0]).toEqual([1]);
    expect(batches.slice(1).flat().sort()).toEqual([2, 3]);
  });

  test('batch function errors reject all keys; Error results reject individual keys; loadMany catches', async () => {
    const partial = createDataLoader<number, string>(async (keys) =>
      keys.map((k) => (k === 2 ? new Error(`bad ${k}`) : `ok ${k}`))
    );
    expect(await partial.load(1)).toBe('ok 1');
    await expect(partial.load(2)).rejects.toThrow('bad 2');
    const many = await partial.loadMany([1, 2, 3]);
    expect(many[0]).toBe('ok 1');
    expect(many[1]).toBeInstanceOf(Error);
    expect(many[2]).toBe('ok 3');

    const failing = createDataLoader<number, string>(async () => { throw new Error('batch failed'); });
    await expect(failing.load(1)).rejects.toThrow('batch failed');
  });

  test('mismatched batch result length rejects the chunk', async () => {
    const loader = createDataLoader<number, number>(async (keys) => [1] as any);
    await expect(Promise.all([loader.load(1), loader.load(2)])).rejects.toThrow('returned 1 results for 2 keys');
  });

  test('batch failure only rejects the failing chunk when maxBatchSize splits', async () => {
    const loader = createDataLoader<number, number>(async (keys) => {
      if (keys.includes(3)) throw new Error('chunk failed');
      return keys.map((k) => k);
    }, { maxBatchSize: 2 });
    const [r1, r2, r3] = await Promise.allSettled([loader.load(1), loader.load(2), loader.load(3)]);
    expect(r1.status).toBe('fulfilled');
    expect(r2.status).toBe('fulfilled');
    expect(r3.status).toBe('rejected');
  });
});

describe('DataLoaderContext', () => {
  test('registers factories lazily and returns the same instance', () => {
    const ctx = createDataLoaderContext();
    let created = 0;
    ctx.registerLoader('users', () => {
      created++;
      return createDataLoader<number, string>(async (ids) => ids.map(String));
    });
    const first = ctx.getLoader('users');
    const second = ctx.getLoader('users');
    expect(first).toBe(second);
    expect(created).toBe(1);
  });

  test('getLoader throws for unknown loader names', () => {
    const ctx = new DataLoaderContext();
    expect(() => ctx.getLoader('missing')).toThrow('DataLoader "missing" not registered');
  });

  test('clearAll clears cached instances and calls clearAll on each loader', async () => {
    const ctx = new DataLoaderContext();
    let created = 0;
    ctx.registerLoader('x', () => {
      created++;
      return createDataLoader<number, number>(async (keys) => keys);
    });
    const loader = ctx.getLoader<number, number>('x');
    await loader.load(1);
    ctx.clearAll();
    const fresh = ctx.getLoader<number, number>('x');
    expect(fresh).not.toBe(loader);
    expect(created).toBe(2);
  });

  test('@Loader stores parameter index -> loader name metadata', () => {
    class R {
      method(@Loader('a') a: any, @Loader('b') b: any, plain: any) { void a; void b; void plain; }
    }
    const meta = Reflect.getMetadata(DATALOADER_METADATA, R.prototype, 'method');
    expect(meta.get(0)).toBe('a');
    expect(meta.get(1)).toBe('b');
    expect(meta.has(2)).toBe(false);
  });
});
