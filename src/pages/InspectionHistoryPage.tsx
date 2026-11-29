import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { apiClient, resolveApiUrl } from '../api/client';
import { BatchHistory, Decision, PredictionDetail } from '../types';
import { Navbar } from '../components/Navbar';
import { DecisionBadge, ReasonList } from '../components/DecisionBadge';
import { InspectionNotices } from '../components/InspectionNotices';
import type { DetectionBox } from '../types';
import {
  DECISIONS,
  DECISION_META,
  REASON_LABELS,
  countDecisions,
  decisionMeta,
  formatMetric,
  formatPercent,
  gradeLabel,
  isLegacy,
  shortCode,
} from '../utils/decisions';
import { getErrorMessage } from '../utils/errorHandler';

// Saved batches shown per page.
const PAGE_SIZE = 5;

/** Page numbers to show, with null marking a gap: 1 … 4 5 6 … 12 */
function pageWindow(current: number, total: number): (number | null)[] {
  const pages = new Set([1, total, current - 1, current, current + 1]);
  const sorted = [...pages].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  const out: (number | null)[] = [];
  sorted.forEach((p, i) => {
    if (i > 0 && p - sorted[i - 1] > 1) out.push(null);
    out.push(p);
  });
  return out;
}

function Pagination({ page, totalPages, onChange }: { page: number; totalPages: number; onChange: (page: number) => void }) {
  if (totalPages <= 1) return null;
  const button = 'min-w-10 rounded-xl border px-3 py-2 text-sm font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600';
  return (
    <nav aria-label="Batch pages" className="mt-4 flex flex-wrap items-center justify-center gap-2">
      <button
        type="button"
        onClick={() => onChange(page - 1)}
        disabled={page === 1}
        className={`${button} border-slate-300 bg-white text-slate-700 disabled:opacity-40`}
      >
        ‹ Prev
      </button>
      {pageWindow(page, totalPages).map((p, i) =>
        p === null ? (
          <span key={`gap-${i}`} className="px-1 text-slate-500" aria-hidden="true">…</span>
        ) : (
          <button
            key={p}
            type="button"
            onClick={() => onChange(p)}
            aria-current={p === page ? 'page' : undefined}
            aria-label={`Page ${p}`}
            className={`${button} ${p === page ? 'border-blue-700 bg-blue-700 text-white' : 'border-slate-300 bg-white text-slate-700'}`}
          >
            {p}
          </button>
        ),
      )}
      <button
        type="button"
        onClick={() => onChange(page + 1)}
        disabled={page === totalPages}
        className={`${button} border-slate-300 bg-white text-slate-700 disabled:opacity-40`}
      >
        Next ›
      </button>
    </nav>
  );
}

function Metric({ label, value, tone = 'text-slate-900' }: { label: string; value: number | string; tone?: string }) {
  return (
    <div className="rounded-xl bg-slate-50 p-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">{label}</p>
      <p className={`mt-1 text-2xl font-bold ${tone}`}>{value}</p>
    </div>
  );
}

function Field({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        {label}
        {note && (
          <span className="ml-1 rounded bg-slate-100 px-1 py-px text-[10px] font-bold normal-case tracking-normal text-slate-600">
            {note}
          </span>
        )}
      </dt>
      <dd className="truncate text-sm font-medium text-slate-900">{value}</dd>
    </div>
  );
}

function withConfidence(status: string | null | undefined, confidence: number | null | undefined) {
  if (!status) return '—';
  return confidence == null ? status : `${status} · ${formatPercent(confidence)}`;
}

function DetailEgg({ egg, index, cleanlinessApproved }: { egg: DetectionBox; index: number; cleanlinessApproved: boolean }) {
  const eggId = String(egg.egg_id ?? index + 1).padStart(2, '0');
  const meta = decisionMeta(egg.decision);
  const length = egg.geometry.length_mm;
  const breadth = egg.geometry.breadth_mm;
  // Only show size fields when something was measured; otherwise the sizing notice explains why.
  const measured = length != null || breadth != null || (egg.size != null && egg.size !== 'Unknown');
  return (
    <article aria-label={`Egg ${eggId}: ${meta.label}`} className={`rounded-xl border-2 bg-white p-3 ${meta.borderClass}`}>
      <header className="flex items-center justify-between gap-2">
        <h4 className="font-semibold text-slate-900">Egg {eggId}</h4>
        <DecisionBadge decision={egg.decision} size="sm" />
      </header>
      {egg.decision && egg.decision !== 'Acceptable' && (
        <div className="mt-2 rounded-lg bg-slate-50 px-2.5 py-2">
          <p className="text-[11px] font-bold uppercase tracking-wide text-slate-600">
            {egg.decision === 'Reject' ? 'Rejected because' : 'Review because'}
          </p>
          <ReasonList reasons={egg.decision_reason} className="mt-1" />
        </div>
      )}
      <dl className="mt-3 grid grid-cols-3 gap-x-3 gap-y-2">
        <Field label="Damage" value={withConfidence(egg.damage_status, egg.confidence.damage)} />
        <Field
          label="Cleanliness"
          note={cleanlinessApproved ? undefined : 'beta'}
          value={withConfidence(egg.cleanliness_status, egg.confidence.cleanliness)}
        />
        <Field label="Detection" value={formatPercent(egg.confidence.detection)} />
        {measured && (
          <>
            <Field label="Size grade" value={gradeLabel(egg.grade)} />
            <Field label="Size" value={formatMetric(egg.size, '', 'Unknown')} />
            <Field
              label="L × B"
              value={`${length == null ? '—' : length.toFixed(1)} × ${breadth == null ? '—' : breadth.toFixed(1)} mm`}
            />
          </>
        )}
      </dl>
    </article>
  );
}

function DetailDrawer({
  detail,
  loading,
  onClose,
}: {
  detail: PredictionDetail | null;
  loading: boolean;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<Decision | 'all'>('all');
  useEffect(() => setFilter('all'), [detail?.id]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const eggs = detail?.detection_boxes ?? [];
  const visible = filter === 'all' ? eggs : eggs.filter((egg) => egg.decision === filter);
  const counts = countDecisions(eggs);
  const cleanlinessApproved = Boolean(detail?.inference_metadata?.cleanliness_release_approved);

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/35"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="inspection-detail-title"
        className="h-full w-full overflow-y-auto bg-[#f8fafc] p-4 shadow-2xl sm:max-w-xl sm:p-6"
      >
        <header className="mb-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-bold uppercase tracking-wider text-blue-700">Inspection details</p>
            <h2 id="inspection-detail-title" className="mt-0.5 text-xl font-bold text-slate-900">
              {detail ? `Inspection ${shortCode(detail.inspection_code)}` : 'Loading…'}
            </h2>
            {detail && !loading && (
              <p className="mt-1 truncate text-xs text-slate-500">
                {new Date(detail.captured_at ?? detail.created_at).toLocaleString()} · {detail.file_name}
                {detail.processing_time_ms != null && ` · ${detail.processing_time_ms} ms`}
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label="Close details"
            onClick={onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-slate-700 shadow-sm hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </header>
        {loading && <p className="py-12 text-center text-slate-600">Loading details…</p>}
        {!loading && detail && (
          <div className="flex flex-col gap-4">
            {detail.annotated_url && (
              <a
                href={resolveApiUrl(detail.annotated_url)}
                target="_blank"
                rel="noreferrer"
                className="group block overflow-hidden rounded-xl border border-slate-200 bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              >
                <img
                  src={resolveApiUrl(detail.annotated_url)}
                  alt={`Annotated image for inspection ${shortCode(detail.inspection_code)}`}
                  className="max-h-64 w-full object-contain"
                />
                <span className="flex items-center justify-center gap-1 border-t border-slate-200 bg-white py-1.5 text-xs font-semibold text-blue-700 group-hover:underline">
                  Open full size
                  <span aria-hidden="true" className="material-symbols-outlined text-[14px]">open_in_new</span>
                </span>
              </a>
            )}
            <InspectionNotices result={detail} compact />
            {!isLegacy(detail) && (
              <div className="grid grid-cols-3 gap-2" role="group" aria-label="Filter eggs by decision">
                {DECISIONS.map((decision) => {
                  const active = filter === decision;
                  return (
                    <button
                      key={decision}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFilter(active ? 'all' : decision)}
                      className={`rounded-xl border px-3 py-2 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${active ? 'border-blue-600 bg-blue-50' : 'border-slate-200 bg-white hover:border-slate-300'}`}
                    >
                      <span className="block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                        {DECISION_META[decision].label}
                      </span>
                      <span className={`block text-xl font-bold ${DECISION_META[decision].countClass}`}>{counts[decision]}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <section aria-labelledby="egg-results-title">
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <h3 id="egg-results-title" className="font-bold text-slate-900">
                  Egg results {filter !== 'all' && `· ${DECISION_META[filter].label.toLowerCase()}`}
                </h3>
                <span className="text-xs text-slate-500">
                  {visible.length} of {eggs.length}
                  {filter !== 'all' && (
                    <button type="button" onClick={() => setFilter('all')} className="ml-2 font-semibold text-blue-700 underline">
                      Show all
                    </button>
                  )}
                </span>
              </div>
              {eggs.length === 0 && <p className="text-sm text-slate-600">No eggs were detected in this image.</p>}
              <div className="space-y-2">
                {visible.map((egg, index) => (
                  <DetailEgg key={egg.id} egg={egg} index={index} cleanlinessApproved={cleanlinessApproved} />
                ))}
              </div>
            </section>
          </div>
        )}
      </aside>
    </div>
  );
}

export function InspectionHistoryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [history, setHistory] = useState<BatchHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [dateFilter, setDateFilter] = useState('all');
  const [decisionFilter, setDecisionFilter] = useState<Decision | ''>('');
  const [reasonFilter, setReasonFilter] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<PredictionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    const date = new Date();
    if (dateFilter === 'today') date.setHours(0, 0, 0, 0);
    if (dateFilter === '7days') date.setTime(date.getTime() - 7 * 86400000);
    setLoading(true);
    setHistory(null);
    void apiClient.getBatchHistory({
      skip: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE,
      ...(query.trim() ? { search: query.trim() } : {}),
      ...(dateFilter !== 'all' ? { since: date.toISOString().slice(0, -1) } : {}),
      ...(decisionFilter ? { decision: decisionFilter } : {}),
      ...(reasonFilter ? { review_reason: reasonFilter } : {}),
    }).then((result) => {
      if (!active) return;
      const lastPage = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
      if (page > lastPage) { setPage(lastPage); return; }
      setHistory(result);
      setError('');
    }).catch((err: unknown) => {
      if (active) setError(`Could not load saved batches: ${getErrorMessage(err)}`);
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [page, query, dateFilter, decisionFilter, reasonFilter, retry]);

  const openInspection = useCallback(async (id: number) => {
    setDetailLoading(true);
    setSelected(null);
    setSearchParams({ inspection: String(id) });
    try {
      setSelected(await apiClient.getInspection(id));
    } catch (err) {
      setError(`Could not load inspection details: ${getErrorMessage(err)}`);
      setSearchParams({});
    } finally {
      setDetailLoading(false);
    }
  }, [setSearchParams]);

  const closeDetail = useCallback(() => {
    setSelected(null);
    setDetailLoading(false);
    setSearchParams({});
  }, [setSearchParams]);

  useEffect(() => {
    const id = Number(searchParams.get('inspection'));
    if (id && !selected && !detailLoading) void openInspection(id);
  }, []); // Only react to the URL on first load.

  const totalPages = Math.max(1, Math.ceil((history?.total ?? 0) / PAGE_SIZE));
  const totals = history?.totals;

  // Any filter change starts again at page 1.
  const withPageReset = <T,>(setter: (value: T) => void) => (value: T) => {
    setter(value);
    setPage(1);
  };
  const changeQuery = withPageReset(setQuery);
  const changeDate = withPageReset(setDateFilter);
  const changeDecision = withPageReset(setDecisionFilter);
  const changeReason = withPageReset(setReasonFilter);

  const clearFilters = () => {
    setQuery('');
    setDateFilter('all');
    setDecisionFilter('');
    setReasonFilter('');
    setPage(1);
  };

  return (
    <main className="min-h-screen bg-[#f5f8fc] pb-24 sm:pb-8">
      <div className="mx-auto flex w-full max-w-[1500px] flex-col gap-5 p-3 sm:gap-7 sm:p-6 lg:p-8">
        <Navbar />
        <section>
          <p className="text-xs font-bold uppercase tracking-[.18em] text-blue-700">Inspection records</p>
          <h1 className="mt-1 text-2xl font-bold text-slate-900 sm:text-3xl">Inspection History</h1>
          <p className="mt-1 text-sm text-slate-600">Saved batches and their inspections. Unsaved inspections are not listed here. Filters match batches; totals include every inspection in each matching batch.</p>
        </section>
        {error && (
          <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800">
            {error}{' '}
            <button type="button" onClick={() => setRetry((value) => value + 1)} className="ml-2 font-bold underline">Retry</button>
          </div>
        )}
        <section aria-label="Totals for all matching batches" className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <Metric label="Inspections" value={totals?.inspections ?? '—'} />
          <Metric label="Eggs" value={totals?.eggs ?? '—'} />
          <Metric label="Acceptable" value={totals?.acceptable ?? '—'} tone={DECISION_META.Acceptable.countClass} />
          <Metric label="Reject" value={totals?.reject ?? '—'} tone={DECISION_META.Reject.countClass} />
          <Metric label="Needs review" value={totals?.review ?? '—'} tone={DECISION_META['Needs Review'].countClass} />
        </section>
        <section className="rounded-2xl border border-white bg-white/85 p-3 shadow-sm sm:p-5">
          <div className="grid gap-2 sm:grid-cols-[1fr_auto_auto_auto_auto]">
            <input
              aria-label="Search batch number, inspection code or file name"
              value={query}
              onChange={(event) => changeQuery(event.target.value)}
              placeholder="Search batch number, inspection code or file name"
              className="min-w-0 rounded-xl border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-blue-600"
            />
            <select aria-label="Filter by date" value={dateFilter} onChange={(event) => changeDate(event.target.value)} className="rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm">
              <option value="all">All dates</option>
              <option value="today">Today</option>
              <option value="7days">Last 7 days</option>
            </select>
            <select aria-label="Filter by egg decision" value={decisionFilter} onChange={(event) => changeDecision(event.target.value as Decision | '')} className="rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm">
              <option value="">Any decision</option>
              {DECISIONS.map((decision) => (
                <option key={decision} value={decision}>Has {DECISION_META[decision].label.toLowerCase()} eggs</option>
              ))}
            </select>
            <select aria-label="Filter by reason" value={reasonFilter} onChange={(event) => changeReason(event.target.value)} className="rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm">
              <option value="">Any reason</option>
              {Object.entries(REASON_LABELS).map(([code, label]) => (
                <option key={code} value={code}>{label}</option>
              ))}
            </select>
            <button type="button" onClick={clearFilters} className="rounded-xl border border-slate-300 px-3 py-2.5 text-sm font-semibold text-slate-700">
              Clear
            </button>
          </div>
        </section>
        <section aria-busy={loading}>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-bold text-slate-900">Saved batches</h2>
            <span className="text-xs text-slate-600" aria-live="polite">
              {loading ? 'Loading…' : history ? `${history.total} matching batches` : ''}
            </span>
          </div>
          {loading ? (
            <p className="rounded-xl bg-white p-8 text-center text-sm text-slate-600">Loading saved batches…</p>
          ) : history && history.items.length ? (
            <div className="grid gap-3">
              {history.items.map((batch) => (
                <details key={batch.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                  <summary className="cursor-pointer font-bold text-slate-900">
                    Batch #{batch.id} · {new Date(batch.created_at.endsWith('Z') ? batch.created_at : `${batch.created_at}Z`).toLocaleString()}
                  </summary>
                  <p className="mt-2 text-sm text-slate-600">{batch.inspection_ids.length} inspections · {batch.total_detections} eggs · {batch.acceptable_count} acceptable · {batch.reject_count} reject · {batch.needs_review_count} review</p>
                  <div className="mt-3 flex flex-col items-start gap-2">
                    {batch.inspections.map((inspection) => <button key={inspection.id} type="button" onClick={() => void openInspection(inspection.id)} className="text-left text-sm text-blue-700 underline">Inspection {shortCode(inspection.inspection_code)} · {inspection.file_name}</button>)}
                  </div>
                </details>
              ))}
            </div>
          ) : history ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-600">
              No matching saved batches. Save a batch on the inspection page to see it here.
            </div>
          ) : null}
          {history && <Pagination page={page} totalPages={totalPages} onChange={setPage} />}
        </section>
      </div>
      {(selected || detailLoading) && <DetailDrawer detail={selected} loading={detailLoading} onClose={closeDetail} />}
    </main>
  );
}
