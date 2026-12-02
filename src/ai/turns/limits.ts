import type { User } from 'ohnejs/auth';
import type { RateLimiter } from 'ohnejs/utils';

import {
  applyHook,
  DEFAULT_RATE_LIMIT_STORE,
  enforceRateLimit,
  ohneError,
  tooManyRequests,
  tryUseEvent,
  useConfig,
  useRateLimitStore,
  useRequest,
  useResponse,
} from 'ohnejs';
import {
  createPermits,
  createRateLimiter,
  hasKey,
  isNull,
  isUndefined,
  parseDuration,
} from 'ohnejs/utils';

import type { Usage } from '../providers/provider.ts';

import { useAIConfig } from '../config.ts';
import {
  DEFAULT_MAX_OUTPUT,
  estimatedUsage,
  isProviderError,
  usageCost,
} from '../providers/provider.ts';

declare module 'ohnejs' {
  interface Hooks {
    /**
     * Filters the key `ai.limits` and the open-step cap count a user under.
     * The threaded value is the user's `UUID`.
     */
    'ai:subject': (
      subject: string,
      context: { user: User },
    ) => void | string | Promise<void | string>;
  }
}

/**
 * The most steps one process streams at once.
 */
const MAX_OPEN_STEPS = 32;

/**
 * The most steps one person streams at once.
 */
const MAX_OPEN_STEPS_PER_USER = 2;

interface Limiters {
  turns: RateLimiter | false;
  tokens: RateLimiter | false;
}

/**
 * The route options of a route that streams a step: its `waitUntil` outlives `api.waitUntilTimeout`.
 * Each provider call is bounded by `ai.limits.step` instead, and the step count by `ai.limits.steps`.
 */
export const STREAMED = { waitUntilTimeout: false } as const;

const permits = createPermits(MAX_OPEN_STEPS, MAX_OPEN_STEPS_PER_USER);
const limiters = new WeakMap<object, Limiters>();

// Every limit a request touches must count under the same key, even if the hook's answer changes meanwhile.
const subjects = new WeakMap<object, Map<string, Promise<string>>>();

/**
 * Counts one turn against the person, and answers `429` past `ai.limits.turns`.
 */
export async function enforceTurnsLimit(user: User): Promise<void> {
  const { turns } = rateLimiters();
  if (turns !== false) await enforceRateLimit(turns, await limitSubject(user));
}

/**
 * Answers `429` with `Retry-After` while the person's token budget is spent, and counts nothing.
 * Asked before every step, so a person past `ai.limits.tokens` runs no more of them.
 */
export async function probeTokens(user: User): Promise<void> {
  const wait = await tokenWait(user);
  if (wait === 0) return;
  useResponse().headers.set('Retry-After', String(Math.ceil(wait / 1000)));
  throw tooManyRequests();
}

/**
 * How long the person waits before `ai.limits.tokens` admits another call, `0` while it does; counts nothing.
 * A stream asks it between provider calls, where a `429` can no longer be answered.
 */
export async function tokenWait(user: User): Promise<number> {
  const { tokens } = rateLimiters();
  return tokens === false ? 0 : tokens.charge(await limitSubject(user), 0);
}

/**
 * Counts a step's tokens against the person, even past the budget, so the crossing step counts.
 */
export async function chargeTokens(user: User, usage: Usage): Promise<void> {
  const { tokens } = rateLimiters();
  if (tokens !== false) await tokens.charge(await limitSubject(user), usageCost(usage));
}

/**
 * Counts a call to `model` that threw before its usage was known: its estimated input.
 * An answer cut at the model's `maxOutput` adds that cap as output, since the provider bills it.
 */
export async function chargeFailedCall(
  user: User,
  model: string,
  request: unknown,
  error: unknown,
): Promise<void> {
  const usage = estimatedUsage(request);
  const cut = isProviderError(error) && error.code === 'truncated';
  const { models } = useAIConfig();
  const cap = hasKey(models, model) ? models[model].maxOutput : undefined;
  await chargeTokens(user, cut ? { ...usage, output: cap ?? DEFAULT_MAX_OUTPUT } : usage);
}

/**
 * Takes a permit to stream one step, and returns the release fn to call once the stream ends.
 * A person already streaming two steps, or a process streaming its cap, gets `429`.
 */
export async function acquireStepPermit(user: User): Promise<() => void> {
  const release = permits.acquire(await limitSubject(user));
  if (isNull(release)) throw tooManyRequests();
  return release;
}

/**
 * The signal one provider step runs under: the request's own, or `ai.limits.step` elapsing.
 * Valid only within a request.
 */
export function stepSignal(): AbortSignal {
  const { step } = useAIConfig().limits;
  return AbortSignal.any([useRequest().signal, AbortSignal.timeout(parseDuration(step))]);
}

/**
 * Refuses an `ai.limits.tokens` the app's rate-limit store cannot count, with an error block naming it.
 * Tokens are weighted hits, so the store needs `charge`; the shipped stores have it.
 */
export function assertTokenStore(): void {
  if (useAIConfig().limits.tokens === false || !isUndefined(useRateLimitStore().charge)) return;
  const name = useConfig().api.rateLimitStore ?? DEFAULT_RATE_LIMIT_STORE;
  throw ohneError({
    title: `The rate-limit store \`${name}\` cannot count tokens`,
    body: [
      '`ai.limits.tokens` charges each step by its tokens, which needs `charge` on the store.',
      `The store \`${name}\` under \`api.rateLimitStore\` has no \`charge\`.`,
      '',
      'Add `charge` to the store, pick one that has it, or set `ai.limits.tokens: false`.',
    ],
  });
}

/**
 * The key `user`'s limits count under, as `ai:subject` filters their `UUID`, kept for the request.
 */
export function limitSubject(user: User): Promise<string> {
  const event = tryUseEvent();
  if (isUndefined(event)) return resolveSubject(user);
  let cache = subjects.get(event);
  if (isUndefined(cache)) subjects.set(event, (cache = new Map()));
  let pending = cache.get(user.UUID);
  if (isUndefined(pending)) cache.set(user.UUID, (pending = resolveSubject(user)));
  return pending;
}

/**
 * The `ai:subject` hook's key for `user`.
 */
function resolveSubject(user: User): Promise<string> {
  return applyHook('ai:subject', user.UUID, { user });
}

/**
 * The turns and tokens limiters, built once per resolved config in the app's rate-limit store.
 */
function rateLimiters(): Limiters {
  const config = useConfig();
  let built = limiters.get(config);
  if (isUndefined(built)) {
    const { turns, tokens } = useAIConfig().limits;
    const store = useRateLimitStore();
    built = {
      turns:
        turns === false ? false : createRateLimiter({ ...turns, name: 'ohne:ai:turns', store }),
      tokens:
        tokens === false ? false : createRateLimiter({ ...tokens, name: 'ohne:ai:tokens', store }),
    };
    limiters.set(config, built);
  }
  return built;
}
