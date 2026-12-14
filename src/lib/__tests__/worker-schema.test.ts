import { createRetryableEnsurer } from '@/lib/worker-schema';

test('retries after a failed initialization', async () => {
  let calls = 0;
  const ensure = createRetryableEnsurer(async () => {
    calls += 1;
    if (calls === 1) throw new Error('boom');
    return 'ok';
  });
  await expect(ensure()).rejects.toThrow('boom');
  await expect(ensure()).resolves.toBe('ok');
  expect(calls).toBe(2);
});

test('caches a successful initialization', async () => {
  let calls = 0;
  const ensure = createRetryableEnsurer(async () => {
    calls += 1;
    return calls;
  });
  expect(await ensure()).toBe(1);
  expect(await ensure()).toBe(1);
  expect(calls).toBe(1);
});
