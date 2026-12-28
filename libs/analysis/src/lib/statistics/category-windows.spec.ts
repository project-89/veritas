import { BASE_RATE_ARCHIVE_CATEGORIES, CORE_EVENT_CATEGORIES } from '@veritas/shared/types';
import { type ArchivedEvent, BaseRateService, type BaseRateStore } from './base-rate.service';
import {
  assessCategoryWindows,
  DEFAULT_CATEGORY_WINDOW_CATEGORIES,
} from './category-windows';

const DAY = 24 * 60 * 60 * 1000;
const CORPUS_START = Date.UTC(2026, 0, 1);
const CORPUS_END = Date.UTC(2026, 6, 1);

function makeMultiCategoryStore(
  categories: readonly string[],
  spike?: { category: string; startMs: number; count: number },
  emptyCategories: readonly string[] = [],
): BaseRateStore {
  const emptySet = new Set(emptyCategories);
  const events: ArchivedEvent[] = [];
  let id = 0;
  let day = 0;

  for (let t = CORPUS_START; t < CORPUS_END; t += DAY) {
    const jitter = [-1, 0, 1, 2, 0, -1, 1][day % 7] as number;
    const count = Math.max(1, 3 + jitter);
    day++;
    for (const category of categories) {
      if (emptySet.has(category)) continue;
      for (let i = 0; i < count; i++) {
        events.push({
          eventId: `${category}-${id++}`,
          timestamp: new Date(t + i * 1000).toISOString(),
          category,
        });
      }
    }
  }

  if (spike) {
    for (let i = 0; i < spike.count; i++) {
      events.push({
        eventId: `spike-${i}`,
        timestamp: new Date(spike.startMs + i * 1000).toISOString(),
        category: spike.category,
      });
    }
  }

  return {
    async findInWindow(startMs, endMs, filter) {
      return events.filter((e) => {
        const ts = Date.parse(e.timestamp);
        if (ts < startMs || ts >= endMs) return false;
        if (filter?.category && e.category !== filter.category) return false;
        if (filter?.categories && !filter.categories.includes(e.category ?? '')) return false;
        return true;
      });
    },
    async timeRange() {
      return { earliestMs: CORPUS_START, latestMs: CORPUS_END };
    },
  };
}

const countEvents = (events: ArchivedEvent[]): number => events.length;

describe('assessCategoryWindows', () => {
  it('defaults to the original 5 archive categories so new INT categories never inflate FDR denominators', async () => {
    expect(DEFAULT_CATEGORY_WINDOW_CATEGORIES).toEqual(BASE_RATE_ARCHIVE_CATEGORIES);
    expect(DEFAULT_CATEGORY_WINDOW_CATEGORIES).toHaveLength(5);
    expect(CORE_EVENT_CATEGORIES).toHaveLength(10);

    const spikeStart = Date.UTC(2026, 3, 15);
    const fiveCatSvc = new BaseRateService(
      makeMultiCategoryStore(BASE_RATE_ARCHIVE_CATEGORIES, {
        category: 'political',
        startMs: spikeStart,
        count: 60,
      }),
    );
    const tenCatSvc = new BaseRateService(
      makeMultiCategoryStore(CORE_EVENT_CATEGORIES, {
        category: 'political',
        startMs: spikeStart,
        count: 60,
      }),
    );

    // With 150 controls, min empirical p-value is 1/151 ≈ 0.00662: significant
    // under m=5 (threshold 0.01) but would be suppressed under m=10 (0.005).
    const fiveResult = await assessCategoryWindows(fiveCatSvc, spikeStart, spikeStart + DAY, countEvents, {
      samples: 150,
      seed: 42,
    });
    const tenResult = await assessCategoryWindows(tenCatSvc, spikeStart, spikeStart + DAY, countEvents, {
      samples: 150,
      seed: 42,
    });

    expect(fiveResult.testsPerformed).toBe(5);
    expect(tenResult.testsPerformed).toBe(5);
    expect(tenResult.categoriesEvaluated).toEqual(BASE_RATE_ARCHIVE_CATEGORIES);
    expect(tenResult.results.map((r) => ({
      category: r.category,
      pValue: r.comparison.pValue,
      qValue: r.qValue,
      significant: r.significant,
    }))).toEqual(
      fiveResult.results.map((r) => ({
        category: r.category,
        pValue: r.comparison.pValue,
        qValue: r.qValue,
        significant: r.significant,
      })),
    );
    const political = tenResult.results.find((r) => r.category === 'political');
    expect(political?.significant).toBe(true);
  });

  it('supports explicit opt-in for new INT categories and abstains cleanly without inflating testsPerformed', async () => {
    const spikeStart = Date.UTC(2026, 3, 15);
    const emptyBaselineStore: BaseRateStore = {
      async findInWindow(startMs, endMs, filter) {
        if (filter?.category === 'aviation') return [];
        return makeMultiCategoryStore(['network'], {
          category: 'network',
          startMs: spikeStart,
          count: 50,
        }).findInWindow(startMs, endMs, filter);
      },
      async timeRange() {
        return null;
      },
    };
    const svc = new BaseRateService(
      makeMultiCategoryStore(['network', 'orbital'], {
        category: 'network',
        startMs: spikeStart,
        count: 50,
      }),
    );

    const optIn = await assessCategoryWindows(svc, spikeStart, spikeStart + DAY, countEvents, {
      categories: ['network', 'orbital'],
      samples: 60,
      seed: 100,
    });
    expect(optIn.categoriesEvaluated).toEqual(['network', 'orbital']);
    expect(optIn.testsPerformed).toBe(2);
    expect(optIn.results.find((r) => r.category === 'network')?.significant).toBe(true);

    // Abstained service returns null pValue -> qValue: null, significant: false, testsPerformed: 0.
    const emptyAssessment = await assessCategoryWindows(
      new BaseRateService(emptyBaselineStore),
      spikeStart,
      spikeStart + DAY,
      countEvents,
      { categories: ['network', 'aviation'], samples: 40, seed: 7 },
    );
    expect(emptyAssessment.testsPerformed).toBe(0);
    expect(emptyAssessment.significantCount).toBe(0);
    expect(emptyAssessment.results.every((r) => r.qValue === null && !r.significant)).toBe(true);

    // Mixed finite + null p-values exclude abstained categories from testsPerformed.
    const mixedSvc = {
      compare: jest
        .fn()
        .mockResolvedValueOnce({
          observed: 50,
          expected: 3,
          pValue: 0.005,
          effectSize: 5,
          percentile: 0.99,
          nullSampleCount: 50,
        })
        .mockResolvedValueOnce({
          observed: Number.NaN,
          expected: null,
          pValue: null,
          effectSize: null,
          percentile: null,
          nullSampleCount: 0,
          insufficientReason: 'insufficient controls',
        }),
    } as unknown as BaseRateService;

    const mixed = await assessCategoryWindows(mixedSvc, spikeStart, spikeStart + DAY, countEvents, {
      categories: ['network', 'aviation'],
      fdr: 0.05,
    });
    expect(mixed.testsPerformed).toBe(1);
    expect(mixed.results[0]?.significant).toBe(true);
    expect(mixed.results[0]?.qValue).toBeCloseTo(0.005, 6);
    expect(mixed.results[1]?.qValue).toBeNull();
    expect(mixed.results[1]?.significant).toBe(false);
  });

  it('deduplicates repeated categories and strips incoming filter.category/categories', async () => {
    const compare = jest.fn().mockResolvedValue({
      observed: 10,
      expected: 5,
      pValue: 0.2,
      effectSize: 1,
      percentile: 0.8,
      nullSampleCount: 20,
    });
    const svc = { compare } as unknown as BaseRateService;

    const res = await assessCategoryWindows(svc, 0, DAY, countEvents, {
      categories: ['network', 'network', 'orbital'],
      filter: { category: 'political', categories: ['media'], severity: 'high' },
      seed: 9,
    });

    expect(res.categoriesEvaluated).toEqual(['network', 'orbital']);
    expect(res.testsPerformed).toBe(2);
    expect(compare).toHaveBeenCalledTimes(2);
    expect(compare).toHaveBeenNthCalledWith(
      1,
      0,
      DAY,
      countEvents,
      expect.objectContaining({ seed: 9, filter: { severity: 'high', category: 'network' } }),
    );
    expect(compare).toHaveBeenNthCalledWith(
      2,
      0,
      DAY,
      countEvents,
      expect.objectContaining({ seed: 10, filter: { severity: 'high', category: 'orbital' } }),
    );
  });

  it('is deterministic under an explicit seed', async () => {
    const spikeStart = Date.UTC(2026, 2, 10);
    const svc = new BaseRateService(makeMultiCategoryStore(BASE_RATE_ARCHIVE_CATEGORIES));

    const first = await assessCategoryWindows(svc, spikeStart, spikeStart + DAY, countEvents, {
      samples: 40,
      seed: 1337,
    });
    const second = await assessCategoryWindows(svc, spikeStart, spikeStart + DAY, countEvents, {
      samples: 40,
      seed: 1337,
    });

    expect(first).toEqual(second);
  });
});
