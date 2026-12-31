import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/router.js';
import { Registry } from '../src/registry.js';
import { MemoryStorage, QuotaLedger } from '../src/ledger.js';
import { InferenceMesh } from '../src/mesh.js';
import { HealthTracker } from '../src/health.js';
import type { ProviderConfig } from '../src/types.js';

const configs: ProviderConfig[] = [{ id: 'fixture', kind: 'openai-compat', baseUrl: 'https://fixture.invalid/v1', apiKeyEnv: 'KEY', maxPrivacy: 'public', models: [
  { id: 'free-a', capabilities: ['text'], contextWindow: 4096, price: { inPerMTok: 0, outPerMTok: 0 } },
  { id: 'free-b', capabilities: ['text'], contextWindow: 4096, price: { inPerMTok: 0, outPerMTok: 0 } },
  { id: 'paid', capabilities: ['text'], contextWindow: 4096, price: { inPerMTok: 1, outPerMTok: 1 } },
  { id: 'unknown', capabilities: ['text'], contextWindow: 4096, price: { inPerMTok: Number.NaN, outPerMTok: 0 } },
]}];

describe('explicit zero-cost routing', () => {
  it('filters paid and unknown prices, including an explicit pin', () => {
    const registry = new Registry(configs, { env: { KEY: 'fixture-key' } });
    const router = new Router(registry);
    const decision = router.route({ mesh: 'best', zeroCostOnly: true });
    assert.deepEqual(decision.ranked.map((x) => x.candidate.model.id).sort(), ['free-a', 'free-b']);
    const pinned = router.route({ pin: 'fixture/paid', zeroCostOnly: true });
    assert.equal(pinned.ranked.length, 0);
    assert.match(pinned.rejected[0]?.reason ?? '', /zero-cost-only/);
    const unknown = router.route({ pin: 'fixture/unknown', zeroCostOnly: true });
    assert.equal(unknown.ranked.length, 0);
  });
});

describe('quota wait hints', () => {
  it('returns the next UTC-day reset for a shared daily quota', async () => {
    let now = Date.UTC(2026, 11, 28, 23, 59, 0);
    const ledger = new QuotaLedger(new MemoryStorage(), () => now);
    await ledger.admit('provider-account', { requestsPerDay: 1 });
    assert.equal(await ledger.retryAfterMs('provider-account', { requestsPerDay: 1 }), 60_000);
    now += 60_000;
    assert.equal(await ledger.retryAfterMs('provider-account', { requestsPerDay: 1 }), undefined);
  });


  it('checks every free candidate and returns a waitable exhaustion error on 429', async () => {
    const registry = new Registry(configs, { env: { KEY: 'fixture-key' } });
    let calls = 0;
    const mesh = new InferenceMesh({
      registry,
      health: new HealthTracker(),
      fetchImpl: async () => {
        calls++;
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: 429,
          headers: { 'retry-after': '120' },
        });
      },
    });
    await assert.rejects(
      () => mesh.chat({ model: 'mesh/best', messages: [{ role: 'user', content: 'x' }], mesh: { zeroCostOnly: true } }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, 'free_quota_exhausted');
        assert.equal((err as { status?: number }).status, 429);
        assert.equal(((err as { detail?: { retryAfterMs?: number } }).detail?.retryAfterMs), 120_000);
        return true;
      },
    );
    assert.equal(calls, 2, 'both active zero-cost models were checked');
  });


  it('shares one provider quota across different free model IDs', async () => {
    const base = configs[0] as ProviderConfig;
    const shared: ProviderConfig = {
      ...base,
      quota: { requestsPerMinute: 1 },
      models: base.models.filter((m) => m.id === 'free-a' || m.id === 'free-b'),
    };
    let calls = 0;
    const mesh = new InferenceMesh({
      registry: new Registry([shared], { env: { KEY: 'fixture-key' } }),
      fetchImpl: async () => {
        calls++;
        return new Response(JSON.stringify({
          id: 'fixture', object: 'chat.completion', created: 1, model: 'free-a',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    await mesh.chat({ model: 'fixture/free-a', messages: [{ role: 'user', content: 'x' }], mesh: { zeroCostOnly: true } });
    await assert.rejects(
      () => mesh.chat({ model: 'fixture/free-b', messages: [{ role: 'user', content: 'x' }], mesh: { zeroCostOnly: true } }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, 'free_quota_exhausted');
        const wait = (err as { detail?: { retryAfterMs?: number } }).detail?.retryAfterMs;
        assert.ok(typeof wait === 'number' && wait > 0 && wait <= 60_000);
        return true;
      },
    );
    assert.equal(calls, 1, 'the second model ID cannot multiply the shared key quota');
  });

  it('does not promise a retry when one request can never fit a token cap', async () => {
    const ledger = new QuotaLedger(new MemoryStorage(), () => Date.UTC(2026, 11, 28, 23, 59, 0));
    assert.equal(await ledger.retryAfterMs('provider-account', { tokensPerDay: 10 }, 11), undefined);
  });
});
