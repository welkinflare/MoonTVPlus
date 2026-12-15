import {
  createBuildTimeKvNamespace,
  isNextProductionBuild,
} from '@/lib/kv-build-stub';

const ORIGINAL_PHASE = process.env.NEXT_PHASE;

afterEach(() => {
  if (ORIGINAL_PHASE === undefined) {
    delete process.env.NEXT_PHASE;
  } else {
    process.env.NEXT_PHASE = ORIGINAL_PHASE;
  }
});

test('detects the Next production build phase', () => {
  process.env.NEXT_PHASE = 'phase-production-build';
  expect(isNextProductionBuild()).toBe(true);

  process.env.NEXT_PHASE = 'phase-development-server';
  expect(isNextProductionBuild()).toBe(false);
});

test('build-time KV round-trips values in memory', async () => {
  const kv = createBuildTimeKvNamespace();
  await kv.put('a', '1');
  expect(await kv.get('a')).toBe('1');
  await kv.delete('a');
  expect(await kv.get('a')).toBeNull();
});

test('build-time KV pages list results with prefix and cursor', async () => {
  const kv = createBuildTimeKvNamespace();
  await kv.put('u:1', '1');
  await kv.put('u:2', '2');
  await kv.put('u:3', '3');
  await kv.put('x:1', 'x');

  const first = await kv.list({ prefix: 'u:', limit: 2 });
  expect(first.keys.map((entry) => entry.name)).toEqual(['u:1', 'u:2']);
  expect(first.list_complete).toBe(false);

  const second = await kv.list({
    prefix: 'u:',
    limit: 2,
    cursor: first.cursor,
  });
  expect(second.keys.map((entry) => entry.name)).toEqual(['u:3']);
  expect(second.list_complete).toBe(true);
});
