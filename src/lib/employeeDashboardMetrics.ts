import { formatShortDate } from './format';
import { aggregateEmployeeMonth, normalizeRecordPeriod } from './incentiveEngine';
import type { EmployeeDepartmentRank, PublishedIncentive } from '../types/incentive';

type MonthlyEmployeeAggregate = ReturnType<typeof aggregateEmployeeMonth>;

export interface RankedIncentiveInput {
  employeeId: string;
  incentivePaise: number;
}

export interface RankedIncentiveEntry extends RankedIncentiveInput {
  rank: number;
  tied: boolean;
}

export interface EmployeeRankCardModel {
  rank: number | null;
  totalParticipants: number;
  tied: boolean;
  scopeLabelEn: string;
  scopeLabelMr: string;
  isTopThree: boolean;
  hasPublishedRank: boolean;
}

export interface EmployeeDailyIncentiveModel {
  amountPaise: number;
  saleAmtPaise: number;
  dateIso: string | null;
  shortDateLabel: string | null;
  isToday: boolean;
  hasDailyRecord: boolean;
  recordCountOnDate: number;
}

export interface EmployeeMonthlyIncentiveModel {
  totalPaise: number;
  grossPaise: number;
  adjustmentsNetPaise: number;
  activeDaysCount: number;
  sourceType: MonthlyEmployeeAggregate['sourceType'] | 'NO_DATA';
  monthKey: string;
}

/**
 * Formats paise cleanly in Indian Rupees with Indian comma grouping.
 * Whole-rupee values omit trailing ".00" (e.g. "₹1,250"), while fractional
 * paise keep exact 2 decimal places (e.g. "₹1,250.50").
 */
export function formatCleanINRFromPaise(paise: number): string {
  const safePaise = Math.round(Number.isFinite(paise) ? paise : 0);
  const hasFractionalPaise = Math.abs(safePaise) % 100 !== 0;
  const rupees = safePaise / 100;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: hasFractionalPaise ? 2 : 0,
    maximumFractionDigits: hasFractionalPaise ? 2 : 0,
  }).format(rupees);
}

/**
 * Formats an ISO YYYY-MM-DD date as a compact day-month label (e.g. "07 Dec").
 */
export function formatCompactDayMonth(dateIso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) return dateIso;
  const [y, m, d] = dateIso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
  });
}

/**
 * Standard competition ranking (1, 2, 2, 4) by total earned incentive (paise).
 * Employees with the exact same positive incentive share the exact same rank.
 * Employees with <= 0 incentive receive rank 0 (unranked).
 */
export function computeCompetitionRanksByIncentive(
  entries: RankedIncentiveInput[],
): RankedIncentiveEntry[] {
  const normalized = entries.map((e) => ({
    employeeId: e.employeeId.trim(),
    incentivePaise: Math.max(0, Math.round(e.incentivePaise || 0)),
  }));

  normalized.sort(
    (a, b) =>
      b.incentivePaise - a.incentivePaise || a.employeeId.localeCompare(b.employeeId),
  );

  const positiveCountByAmt = new Map<number, number>();
  for (const item of normalized) {
    if (item.incentivePaise > 0) {
      positiveCountByAmt.set(
        item.incentivePaise,
        (positiveCountByAmt.get(item.incentivePaise) || 0) + 1,
      );
    }
  }

  let currentRank = 0;
  return normalized.map((item, idx) => {
    if (item.incentivePaise <= 0) {
      return { ...item, rank: 0, tied: false };
    }
    if (idx === 0) {
      currentRank = 1;
    } else if (item.incentivePaise === normalized[idx - 1].incentivePaise) {
      // Exact tie -> keep same rank
    } else {
      currentRank = idx + 1;
    }
    return {
      ...item,
      rank: currentRank,
      tied: (positiveCountByAmt.get(item.incentivePaise) || 0) > 1,
    };
  });
}

/**
 * Derives Card 1 (Employee Ranking) purely from already-loaded state
 * (EmployeeDepartmentRank doc or optional peer incentive list) with zero extra DB reads.
 */
export function buildEmployeeRankCardModel(params: {
  employeeId: string;
  deptRank: EmployeeDepartmentRank | null;
  departmentName?: string;
  branchName?: string;
  peerIncentives?: RankedIncentiveInput[];
}): EmployeeRankCardModel {
  const { employeeId, deptRank, departmentName, branchName, peerIncentives } = params;

  // Optional direct peer-list ranking (used when full month peers are already in memory)
  if (peerIncentives && peerIncentives.length > 0) {
    const ranked = computeCompetitionRanksByIncentive(peerIncentives);
    const mine = ranked.find(
      (r) => r.employeeId.toUpperCase() === employeeId.trim().toUpperCase(),
    );
    const rankVal = mine && mine.rank > 0 ? mine.rank : null;
    const scopeSuffix = departmentName || branchName || 'All 12 Branches';
    return {
      rank: rankVal,
      totalParticipants: ranked.length,
      tied: Boolean(mine?.tied),
      scopeLabelEn: `Overall Company Ranking · ${scopeSuffix}`,
      scopeLabelMr: `संपूर्ण कंपनी रँकिंग · ${scopeSuffix}`,
      isTopThree: rankVal !== null && rankVal >= 1 && rankVal <= 3,
      hasPublishedRank: true,
    };
  }

  // Standard privacy-safe single-doc EmployeeDepartmentRank already subscribed in EmployeePortal
  if (deptRank && deptRank.totalParticipants > 0) {
    const rankVal = deptRank.rank > 0 ? deptRank.rank : null;
    const deptLabel = deptRank.departmentName || departmentName || 'Department';
    return {
      rank: rankVal,
      totalParticipants: deptRank.totalParticipants,
      tied: false,
      scopeLabelEn: `Overall 12-Branch Ranking · ${deptLabel}`,
      scopeLabelMr: `सर्व १२ शाखा रँकिंग · ${deptLabel}`,
      isTopThree: rankVal !== null && rankVal >= 1 && rankVal <= 3,
      hasPublishedRank: true,
    };
  }

  const fallbackScopeEn = departmentName
    ? `Overall 12-Branch · ${departmentName}`
    : branchName
      ? `Branch · ${branchName}`
      : 'Overall Company Ranking';
  const fallbackScopeMr = departmentName
    ? `सर्व १२ शाखा · ${departmentName}`
    : branchName
      ? `शाखा · ${branchName}`
      : 'संपूर्ण कंपनी रँकिंग';

  return {
    rank: null,
    totalParticipants: 0,
    tied: false,
    scopeLabelEn: fallbackScopeEn,
    scopeLabelMr: fallbackScopeMr,
    isTopThree: false,
    hasPublishedRank: false,
  };
}

/**
 * Derives Card 2 (Today's / Daily Incentive) from the already-fetched employee incentives array.
 * - Uses today's date (IST) if a daily record exists for today in the selected month.
 * - Otherwise falls back cleanly to the latest uploaded daily working date in the selected month
 *   (or across loaded daily records if the selected month has none), summing same-day splits safely.
 */
export function computeEmployeeDailyIncentiveMetric(params: {
  incentives: PublishedIncentive[];
  employeeId: string;
  selectedMonth: string;
  todayIso: string;
}): EmployeeDailyIncentiveModel {
  const cleanEmpId = params.employeeId.trim().toUpperCase();
  const dailyRecords = params.incentives.filter((rec) => {
    if (rec.status !== 'PUBLISHED') return false;
    if (rec.employeeId.trim().toUpperCase() !== cleanEmpId) return false;
    const norm = normalizeRecordPeriod(rec);
    return norm.importType === 'DAILY' && /^\d{4}-\d{2}-\d{2}$/.test(norm.periodStart);
  });

  if (dailyRecords.length === 0) {
    return {
      amountPaise: 0,
      saleAmtPaise: 0,
      dateIso: null,
      shortDateLabel: null,
      isToday: false,
      hasDailyRecord: false,
      recordCountOnDate: 0,
    };
  }

  const monthDaily = params.selectedMonth
    ? dailyRecords.filter((rec) => {
        const norm = normalizeRecordPeriod(rec);
        return rec.monthKey === params.selectedMonth || norm.periodStart.startsWith(params.selectedMonth);
      })
    : dailyRecords;

  const pool = monthDaily.length > 0 ? monthDaily : dailyRecords;

  // Prefer today's IST date when present in the active pool
  const todayMatches = pool.filter((rec) => normalizeRecordPeriod(rec).periodStart === params.todayIso);
  if (todayMatches.length > 0) {
    const amountPaise = todayMatches.reduce((sum, r) => sum + (r.totalPaise || 0), 0);
    const saleAmtPaise = todayMatches.reduce((sum, r) => sum + (r.totalSaleAmtPaise || 0), 0);
    return {
      amountPaise,
      saleAmtPaise,
      dateIso: params.todayIso,
      shortDateLabel: formatCompactDayMonth(params.todayIso),
      isToday: true,
      hasDailyRecord: true,
      recordCountOnDate: todayMatches.length,
    };
  }

  // Otherwise pick the latest uploaded working date in the pool
  let latestDate = '';
  for (const rec of pool) {
    const d = normalizeRecordPeriod(rec).periodStart;
    if (d > latestDate) latestDate = d;
  }

  const latestMatches = pool.filter((rec) => normalizeRecordPeriod(rec).periodStart === latestDate);
  const amountPaise = latestMatches.reduce((sum, r) => sum + (r.totalPaise || 0), 0);
  const saleAmtPaise = latestMatches.reduce((sum, r) => sum + (r.totalSaleAmtPaise || 0), 0);

  return {
    amountPaise,
    saleAmtPaise,
    dateIso: latestDate || null,
    shortDateLabel: latestDate ? formatCompactDayMonth(latestDate) : null,
    isToday: latestDate === params.todayIso,
    hasDailyRecord: latestMatches.length > 0,
    recordCountOnDate: latestMatches.length,
  };
}

/**
 * Derives Card 3 (Monthly Total Incentive) strictly from already-computed selectedMonthAgg
 * and active month adjustments, counting unique active working/incentive days cleanly.
 */
export function computeEmployeeMonthlyIncentiveMetric(params: {
  selectedMonth: string;
  selectedMonthAgg: MonthlyEmployeeAggregate | null;
  adjustmentsNetPaise: number;
  monthDailyRecords: PublishedIncentive[];
}): EmployeeMonthlyIncentiveModel {
  const grossPaise = params.selectedMonthAgg?.grandTotalPaise || 0;
  const adjustmentsNetPaise = params.adjustmentsNetPaise || 0;
  const totalPaise = grossPaise + adjustmentsNetPaise;

  const uniqueDailyDates = new Set<string>();
  for (const rec of params.monthDailyRecords) {
    if (rec.status !== 'PUBLISHED') continue;
    const norm = normalizeRecordPeriod(rec);
    if (norm.periodStart) uniqueDailyDates.add(norm.periodStart);
  }

  const activeDaysCount =
    uniqueDailyDates.size > 0
      ? uniqueDailyDates.size
      : params.selectedMonthAgg?.publishedDaysCount || 0;

  return {
    totalPaise,
    grossPaise,
    adjustmentsNetPaise,
    activeDaysCount,
    sourceType: params.selectedMonthAgg?.sourceType || 'NO_DATA',
    monthKey: params.selectedMonth,
  };
}

export function formatDailyDateFull(dateIso: string | null): string {
  return dateIso ? formatShortDate(dateIso) : '';
}
