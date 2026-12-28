import { BASE_RATE_ARCHIVE_CATEGORIES, type CoreEventCategory } from '@veritas/shared/types';
import type { ArchivedEvent, BaseRateOptions, BaseRateService } from './base-rate.service';
import { benjaminiHochberg } from './multiple-comparisons';
import type { NullComparison } from './null-model';

/**
 * Default archive category family for multi-category base-rate testing.
 *
 * Intentionally pinned to the original 5 archive categories rather than the
 * expanded 10-category `CORE_EVENT_CATEGORIES` union so adding plugin-extensible
 * INT categories never inflates or distorts historical Benjamini-Hochberg FDR
 * denominators. Callers testing newer INT categories must opt in explicitly.
 */
export const DEFAULT_CATEGORY_WINDOW_CATEGORIES = BASE_RATE_ARCHIVE_CATEGORIES;

export interface AssessCategoryWindowsOptions extends BaseRateOptions {
  /** Categories to evaluate. Defaults to `DEFAULT_CATEGORY_WINDOW_CATEGORIES` (5 legacy archive categories). */
  categories?: readonly CoreEventCategory[];
  /** Acceptable false-discovery rate for Benjamini-Hochberg correction (default 0.05). */
  fdr?: number;
}

export interface CategoryWindowResult {
  category: CoreEventCategory;
  comparison: NullComparison;
  /** BH-adjusted p-value, or null when the category abstained (no finite p-value). */
  qValue: number | null;
  /** Whether the category survives FDR control (always false when abstained). */
  significant: boolean;
}

export interface CategoryWindowsAssessment {
  categoriesEvaluated: readonly CoreEventCategory[];
  results: CategoryWindowResult[];
  /** Number of finite p-value tests passed to Benjamini-Hochberg. */
  testsPerformed: number;
  significantCount: number;
  fdr: number;
}

/**
 * Evaluate a statistic across multiple event categories against matched
 * control windows, then apply Benjamini-Hochberg FDR correction across the
 * categories with finite p-values.
 */
export async function assessCategoryWindows(
  baseRateService: BaseRateService,
  startMs: number,
  endMs: number,
  measure: (events: ArchivedEvent[]) => number,
  options: AssessCategoryWindowsOptions = {},
): Promise<CategoryWindowsAssessment> {
  const fdr = options.fdr ?? 0.05;
  const requested = options.categories ?? DEFAULT_CATEGORY_WINDOW_CATEGORIES;
  const categoriesEvaluated: CoreEventCategory[] = [];
  const seen = new Set<CoreEventCategory>();
  for (const cat of requested) {
    if (seen.has(cat)) continue;
    seen.add(cat);
    categoriesEvaluated.push(cat);
  }

  const baseFilter = options.filter
    ? (({ category: _category, categories: _categories, ...rest }) => rest)(options.filter)
    : undefined;

  const rawResults: Array<{ category: CoreEventCategory; comparison: NullComparison }> = [];
  for (let idx = 0; idx < categoriesEvaluated.length; idx++) {
    const category = categoriesEvaluated[idx]!;
    const comparison = await baseRateService.compare(startMs, endMs, measure, {
      samples: options.samples,
      tail: options.tail,
      seed: options.seed === undefined ? undefined : (options.seed + idx) >>> 0,
      filter: {
        ...baseFilter,
        category,
      },
    });
    rawResults.push({ category, comparison });
  }

  const finiteItems = rawResults
    .filter(
      (entry): entry is { category: CoreEventCategory; comparison: NullComparison & { pValue: number } } =>
        entry.comparison.pValue !== null && Number.isFinite(entry.comparison.pValue),
    )
    .map((entry) => ({ item: entry.category, pValue: entry.comparison.pValue }));

  const correction = benjaminiHochberg(finiteItems, fdr);
  const correctedByCategory = new Map(correction.results.map((r) => [r.item, r]));

  const results: CategoryWindowResult[] = rawResults.map(({ category, comparison }) => {
    const corrected = correctedByCategory.get(category);
    return {
      category,
      comparison,
      qValue: corrected ? corrected.qValue : null,
      significant: corrected ? corrected.significant : false,
    };
  });

  return {
    categoriesEvaluated,
    results,
    testsPerformed: correction.testsPerformed,
    significantCount: correction.significantCount,
    fdr,
  };
}
