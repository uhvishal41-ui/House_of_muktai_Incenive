import React, { useEffect, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatMonthLabel, formatQty } from '../../lib/format';
import {
  formatCleanINRFromPaise,
  type EmployeeCommissionChartData,
} from '../../lib/employeeDashboardMetrics';

interface Props {
  monthKey: string;
  data: EmployeeCommissionChartData;
  isMr: boolean;
  saleLabel: string;
  qtyLabel: string;
}

type ChartMode = 'daily' | 'slabs';

const SLAB_COLORS = ['#0F1F3D', '#B8923A', '#1E3A5F'] as const;

function formatCompactAxisRupees(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '₹0';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 100000) return `${sign}₹${(abs / 100000).toFixed(1)}L`;
  if (abs >= 1000) return `${sign}₹${(abs / 1000).toFixed(abs >= 10000 ? 0 : 1)}k`;
  return `${sign}₹${Math.round(abs)}`;
}

export function EmployeeCommissionChart({
  monthKey,
  data,
  isMr,
  saleLabel,
  qtyLabel,
}: Props) {
  const hasDailyPoints = data.dailySeries.length > 0;
  const hasSlabValues = data.slabSeries.some((s) => s.incentivePaise !== 0 || s.saleAmtPaise > 0);
  const [mode, setMode] = useState<ChartMode>(hasDailyPoints ? 'daily' : 'slabs');

  useEffect(() => {
    if (!hasDailyPoints && mode === 'daily') {
      setMode('slabs');
    } else if (hasDailyPoints && !hasSlabValues && mode === 'slabs') {
      setMode('daily');
    }
  }, [hasDailyPoints, hasSlabValues, mode]);

  const monthLabel = monthKey ? formatMonthLabel(monthKey) : '';

  return (
    <div className="bg-white border border-slate-200/90 rounded-2xl overflow-hidden shadow-2xs">
      {/* Header + Segmented View Control */}
      <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-[#0F1F3D]/[0.07] text-[#0F1F3D] flex items-center justify-center shrink-0">
            <BarChart3 className="w-4 h-4 text-[#B8923A]" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-[#0F1F3D] truncate">
              {isMr ? 'कमिशन चार्ट' : 'Commission Chart'}
            </h3>
            <p className="text-xs text-slate-500 truncate">
              {monthLabel
                ? isMr
                  ? `${monthLabel} · दैनिक व स्लॅबनुसार कमिशन`
                  : `${monthLabel} · Daily trend & slab breakdown`
                : isMr
                  ? 'तुमचा कमिशन आलेख'
                  : 'Your commission breakdown'}
            </p>
          </div>
        </div>

        <div
          role="group"
          aria-label={isMr ? 'चार्ट प्रकार' : 'Chart view mode'}
          className="inline-flex p-1 rounded-lg bg-slate-100 border border-slate-200/80 self-start sm:self-auto shrink-0"
        >
          <button
            type="button"
            disabled={!hasDailyPoints}
            onClick={() => setMode('daily')}
            className={`h-7 px-3 rounded-md text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
              mode === 'daily'
                ? 'bg-[#0F1F3D] text-white shadow-2xs'
                : 'text-slate-600 hover:text-[#0F1F3D]'
            }`}
          >
            {isMr ? 'दैनिक आलेख' : 'Daily Trend'}
          </button>
          <button
            type="button"
            onClick={() => setMode('slabs')}
            className={`h-7 px-3 rounded-md text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'slabs'
                ? 'bg-[#0F1F3D] text-white shadow-2xs'
                : 'text-slate-600 hover:text-[#0F1F3D]'
            }`}
          >
            {isMr ? 'स्लॅबनुसार' : 'Commission Slabs'}
          </button>
        </div>
      </div>

      {/* Inline 3-Metric Summary Strip */}
      <div className="grid grid-cols-3 divide-x divide-slate-100 border-b border-slate-100 bg-[#F8FAFC]/70">
        <div className="px-3 sm:px-5 py-3">
          <p className="text-[11px] font-medium text-slate-500 truncate">
            {isMr ? 'एकूण कमिशन' : 'Total Commission'}
          </p>
          <p className="mt-0.5 text-sm sm:text-base font-bold font-mono tabular-nums text-[#0F1F3D] truncate">
            {formatCleanINRFromPaise(data.totalCommissionPaise)}
          </p>
        </div>
        <div className="px-3 sm:px-5 py-3">
          <p className="text-[11px] font-medium text-slate-500 truncate">
            {isMr ? 'सरासरी / दिवस' : 'Avg / Active Day'}
          </p>
          <p className="mt-0.5 text-sm sm:text-base font-bold font-mono tabular-nums text-[#0F1F3D] truncate">
            {data.avgPerDayPaise > 0 ? formatCleanINRFromPaise(data.avgPerDayPaise) : '—'}
          </p>
        </div>
        <div className="px-3 sm:px-5 py-3">
          <p className="text-[11px] font-medium text-slate-500 truncate">
            {isMr ? 'सर्वोत्तम दिवस' : 'Best Day'}
          </p>
          <p className="mt-0.5 text-sm sm:text-base font-bold font-mono tabular-nums text-[#9A7625] truncate">
            {data.peakDayPaise > 0
              ? `${formatCleanINRFromPaise(data.peakDayPaise)}${data.peakDayLabel ? ` · ${data.peakDayLabel}` : ''}`
              : '—'}
          </p>
        </div>
      </div>

      {/* Chart Body */}
      <div className="p-4 sm:p-5">
        {!hasDailyPoints && !hasSlabValues ? (
          <div className="py-8 px-4 text-center rounded-xl bg-slate-50 border border-slate-200/70">
            <p className="text-xs font-medium text-slate-600">
              {isMr
                ? 'या महिन्याचा कमिशन चार्ट पाहण्यासाठी अद्याप प्रसिद्ध नोंदी उपलब्ध नाहीत.'
                : 'No published commission records available yet to plot for this month.'}
            </p>
          </div>
        ) : mode === 'daily' && hasDailyPoints ? (
          <div className="space-y-2.5">
            <div className="h-[220px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={data.dailySeries}
                  margin={{ top: 8, right: 8, left: -12, bottom: 2 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 11, fill: '#64748B' }}
                    axisLine={{ stroke: '#CBD5E1' }}
                    tickLine={false}
                    interval="preserveStartEnd"
                  />
                  <YAxis
                    tickFormatter={formatCompactAxisRupees}
                    tick={{ fontSize: 11, fill: '#64748B' }}
                    axisLine={false}
                    tickLine={false}
                    width={54}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(15, 31, 61, 0.05)' }}
                    content={({ active, payload }) => {
                      if (!active || !payload || !payload.length) return null;
                      const pt = payload[0].payload as EmployeeCommissionChartData['dailySeries'][number];
                      return (
                        <div className="rounded-xl bg-[#0F1F3D] text-white px-3 py-2 text-xs shadow-md border border-[#B8923A]/40">
                          <p className="font-semibold text-[#DFC27D]">{pt.label}</p>
                          <p className="font-mono tabular-nums font-bold text-sm mt-0.5">
                            {formatCleanINRFromPaise(pt.incentivePaise)}
                          </p>
                          <p className="text-[11px] text-slate-300 font-mono tabular-nums mt-0.5">
                            {saleLabel}: {formatCleanINRFromPaise(pt.saleAmtPaise)} · {qtyLabel}:{' '}
                            {formatQty(pt.qty)}
                          </p>
                        </div>
                      );
                    }}
                  />
                  <Bar dataKey="incentiveRupees" radius={[6, 6, 0, 0]} maxBarSize={32}>
                    {data.dailySeries.map((entry) => (
                      <Cell
                        key={entry.dateIso}
                        fill={entry.isPeak ? '#B8923A' : '#0F1F3D'}
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
            <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1">
              <span>
                {isMr
                  ? `${data.dailySeries.length} कार्यरत दिवसांचा कमिशन आलेख`
                  : `Showing ${data.dailySeries.length} published working ${
                      data.dailySeries.length === 1 ? 'day' : 'days'
                    }`}
              </span>
              {data.peakDayLabel && (
                <span className="font-medium text-[#9A7625]">
                  {isMr ? `सोनेरी बार: सर्वोत्तम दिवस (${data.peakDayLabel})` : `Gold bar: Best day (${data.peakDayLabel})`}
                </span>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="h-[200px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={data.slabSeries}
                  margin={{ top: 8, right: 12, left: -12, bottom: 2 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 11, fill: '#334155' }}
                    axisLine={{ stroke: '#CBD5E1' }}
                    tickLine={false}
                  />
                  <YAxis
                    tickFormatter={formatCompactAxisRupees}
                    tick={{ fontSize: 11, fill: '#64748B' }}
                    axisLine={false}
                    tickLine={false}
                    width={54}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(15, 31, 61, 0.05)' }}
                    content={({ active, payload }) => {
                      if (!active || !payload || !payload.length) return null;
                      const pt = payload[0].payload as EmployeeCommissionChartData['slabSeries'][number];
                      return (
                        <div className="rounded-xl bg-[#0F1F3D] text-white px-3 py-2 text-xs shadow-md border border-[#B8923A]/40">
                          <p className="font-semibold text-[#DFC27D]">{pt.label}</p>
                          <p className="font-mono tabular-nums font-bold text-sm mt-0.5">
                            {formatCleanINRFromPaise(pt.incentivePaise)} ({pt.sharePct}%)
                          </p>
                          <p className="text-[11px] text-slate-300 font-mono tabular-nums mt-0.5">
                            {saleLabel}: {formatCleanINRFromPaise(pt.saleAmtPaise)} · {qtyLabel}:{' '}
                            {formatQty(pt.qty)}
                          </p>
                        </div>
                      );
                    }}
                  />
                  <Bar dataKey="incentiveRupees" radius={[6, 6, 0, 0]} maxBarSize={48}>
                    {data.slabSeries.map((entry, idx) => (
                      <Cell key={entry.key} fill={SLAB_COLORS[idx % SLAB_COLORS.length]} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>

            {/* Clean Tabular Slab Summary Row */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-2 border-t border-slate-100">
              {data.slabSeries.map((slab) => (
                <div
                  key={slab.key}
                  className="px-3 py-2 rounded-xl bg-[#F8FAFC] border border-slate-200/70 flex items-center justify-between sm:block"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[#0F1F3D] truncate">{slab.label}</p>
                    <p className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                      {saleLabel}: {formatCleanINRFromPaise(slab.saleAmtPaise)} · {slab.sharePct}%
                    </p>
                  </div>
                  <p className="text-sm font-mono tabular-nums font-bold text-[#9A7625] shrink-0 sm:mt-1">
                    {formatCleanINRFromPaise(slab.incentivePaise)}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
