import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SyncRunner, type PairStatus, type SyncPair } from '../src/sync/runner.ts';
import { MemorySyncStateStore } from '../src/sync/state.ts';
import { openPod } from './helpers.ts';

const A = 'https://a.example/me/';
const B = 'https://b.example/me/';
const pair: SyncPair = { id: 'p', local: A + 'x/', remote: B + 'x/', intervalMinutes: 5, enabled: true };
const text = (body: string) => ({ method: 'PUT', headers: { 'content-type': 'text/plain' }, body });

beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
afterEach(() => void vi.useRealTimers());

async function setup() {
  const a = await openPod(undefined, A);
  const b = await openPod(undefined, B);
  const state = new MemorySyncStateStore();
  const statuses: PairStatus[] = [];
  let loggedIn = true;
  const runner = new SyncRunner({ localFetch: a.fetch, remoteFetch: () => (loggedIn ? b.fetch : undefined), stateFor: () => state, onStatus: (_, s) => statuses.push(s) });
  await a.fetch(A + 'x/one.txt', text('one'));
  runner.set([pair]);
  /** Wait for the sync started by a timer. */
  const settled = async () => runner.sync('p');
  return { a, b, runner, statuses, settled, logout: () => (loggedIn = false) };
}

it('syncs after a local change and on the interval, and stops when disabled', async () => {
  const { a, b, runner, statuses, settled } = await setup();
  runner.localChanged(A + 'elsewhere.txt');
  await vi.advanceTimersByTimeAsync(2000);
  expect(statuses).toEqual([]);

  runner.localChanged(A + 'x/one.txt');
  runner.localChanged(A + 'x/one.txt');
  await vi.advanceTimersByTimeAsync(2000);
  await settled();
  expect(await (await b.fetch(B + 'x/one.txt')).text()).toBe('one');

  await b.fetch(B + 'x/two.txt', text('two'));
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await settled();
  expect(await (await a.fetch(A + 'x/two.txt')).text()).toBe('two');

  runner.set([{ ...pair, enabled: false }]);
  await vi.waitFor(() => expect(statuses.at(-1)?.state).toBe('idle'));
  const count = statuses.length;
  runner.localChanged(A + 'x/one.txt');
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  expect(statuses.length).toBe(count);
});

it('reports a missing login instead of syncing', async () => {
  const { b, runner, statuses, logout } = await setup();
  logout();
  expect(await runner.sync('p')).toBeUndefined();
  expect(statuses.at(-1)).toMatchObject({ state: 'error', error: 'Log in to the other pod to sync.' });
  expect((await b.fetch(B + 'x/one.txt')).status).toBe(404);
});
