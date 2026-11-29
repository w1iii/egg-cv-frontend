import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { apiClient } from '../api/client';
import { CapturedFrame, HealthStatus, PredictionDetail } from '../types';
import { getErrorMessage } from '../utils/errorHandler';
import { shortCode } from '../utils/decisions';
import { buildCropThumbnails, fileToFrame } from '../utils/frames';
import { ImageDropzone } from '../components/inspector/ImageDropzone';
import { LiveCameraCapture } from '../components/inspector/LiveCameraCapture';
import { ResultsPanel } from '../components/inspector/ResultsPanel';
import { StatusFooter } from '../components/inspector/StatusFooter';
import { Navbar } from '../components/Navbar';

// v2: inspections replaced multi-image batch counts; v1 state is ignored.
const INSPECTOR_STORAGE_KEY = 'egg-cv:inspector-state:v2';
const PENDING_BATCH_KEY = 'egg-cv:pending-batch';

type PendingInspection = Pick<PredictionDetail, 'id' | 'inspection_code' | 'total_detections' | 'acceptable_count' | 'reject_count' | 'needs_review_count'>;

/**
 * Keep only pending inspections that still exist on the server with the same
 * inspection code. A database reset leaves old IDs in this browser; they may be
 * missing or now belong to different inspections. Entries without a code come
 * from before codes were stored and cannot be checked, so they are dropped.
 */
async function stillOnServer(items: PendingInspection[]): Promise<PendingInspection[]> {
  const checked = await Promise.all(items.map(async (item) => {
    if (!item.inspection_code) return null;
    try {
      const detail = await apiClient.getInspection(item.id);
      return detail.inspection_code === item.inspection_code ? item : null;
    } catch (err) {
      // Only a definite 404 removes an entry; keep it if the server is unreachable.
      return axios.isAxiosError(err) && err.response?.status === 404 ? null : item;
    }
  }));
  return checked.filter((item): item is PendingInspection => item !== null);
}

interface PersistedInspectorState {
  result: PredictionDetail | null;
  crops: Record<number, string>;
  pending: PendingInspection[];
}

const emptyState: PersistedInspectorState = { result: null, crops: {}, pending: [] };

function readPersistedState(): PersistedInspectorState {
  try {
    const stored = window.localStorage.getItem(INSPECTOR_STORAGE_KEY);
    const parsed: unknown = stored ? JSON.parse(stored) : {};
    if (!parsed || typeof parsed !== 'object') return emptyState;
    const state = parsed as Record<string, unknown>;
    const result =
      state.result && typeof state.result === 'object' && 'inspection_code' in state.result
        ? (state.result as PredictionDetail)
        : null;
    const crops =
      state.crops && typeof state.crops === 'object'
        ? (state.crops as Record<number, string>)
        : {};
    const savedPending: unknown = JSON.parse(window.localStorage.getItem(PENDING_BATCH_KEY) || '[]');
    const pending = Array.isArray(savedPending) ? savedPending as PendingInspection[] : [];
    return { result, crops, pending };
  } catch {
    return emptyState;
  }
}

export function Inspector() {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const analysisInFlightRef = useRef(false);
  const [persistedState] = useState<PersistedInspectorState>(
    readPersistedState,
  );
  const [result, setResult] = useState<PredictionDetail | null>(
    persistedState.result,
  );
  const [crops, setCrops] = useState<Record<number, string>>(
    persistedState.crops,
  );
  const [previewDataUrl, setPreviewDataUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [pending, setPending] = useState<PendingInspection[]>(persistedState.pending);
  const [saving, setSaving] = useState(false);
  const [savedBatch, setSavedBatch] = useState<number | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        INSPECTOR_STORAGE_KEY,
        JSON.stringify({ result, crops }),
      );
    } catch {
      // Keeping the last result across reloads is a convenience only.
    }
  }, [crops, result]);

  useEffect(() => {
    try {
      window.localStorage.setItem(PENDING_BATCH_KEY, JSON.stringify(pending));
    } catch {
      setError('Unable to preserve the pending batch in this browser. Save it before leaving this page.');
    }
  }, [pending]);

  // Drop pending inspections left over from a previous database (e.g. after a reset).
  const pruneStalePending = useCallback(async (items: PendingInspection[]) => {
    const valid = await stillOnServer(items);
    const removed = items.length - valid.length;
    if (removed) {
      setPending((current) => current.filter((item) => !items.includes(item) || valid.includes(item)));
    }
    return removed;
  }, []);

  useEffect(() => {
    if (persistedState.pending.length) void pruneStalePending(persistedState.pending);
  }, [persistedState, pruneStalePending]);

  useEffect(() => {
    let active = true;
    const loadHealth = async () => {
      try {
        const status = await apiClient.getHealth();
        if (active) setHealth(status);
      } catch {
        if (active) setHealth(null);
      }
    };
    void loadHealth();
    const timer = window.setInterval(loadHealth, 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const analyzeFrame = useCallback(async (frame: CapturedFrame) => {
    if (analysisInFlightRef.current) return;
    analysisInFlightRef.current = true;
    setBusy(true);
    setError(null);
    setPreviewDataUrl(frame.dataUrl);
    try {
      const detail = await apiClient.inspectImage(frame.file);
      let thumbnails: Record<number, string> = {};
      try {
        thumbnails = await buildCropThumbnails(frame, detail.detection_boxes);
      } catch {
        thumbnails = {};
      }
      setResult(detail);
      setCrops(thumbnails);
      setPending((current) => [...current, {
        id: detail.id, inspection_code: detail.inspection_code, total_detections: detail.total_detections,
        acceptable_count: detail.acceptable_count, reject_count: detail.reject_count,
        needs_review_count: detail.needs_review_count,
      }]);
      setSavedBatch(null);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      analysisInFlightRef.current = false;
      setBusy(false);
      setPreviewDataUrl(null);
    }
  }, []);

  const handleUpload = useCallback(() => {
    if (!busy) fileInputRef.current?.click();
  }, [busy]);

  const handleImageFile = useCallback(
    async (file: File) => {
      if (!file) return;
      if (!file.type.startsWith('image/')) {
        setError('Unsupported file. Choose a JPG, PNG, WEBP or BMP image.');
        return;
      }
      try {
        const frame = await fileToFrame(file);
        await analyzeFrame(frame);
      } catch (err) {
        setError(getErrorMessage(err));
      }
    },
    [analyzeFrame],
  );

  const handleFileChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) void handleImageFile(file);
    },
    [handleImageFile],
  );

  useEffect(() => {
    const preventBrowserDrop = (event: DragEvent) => {
      event.preventDefault();
    };
    window.addEventListener('dragover', preventBrowserDrop);
    window.addEventListener('drop', preventBrowserDrop);
    return () => {
      window.removeEventListener('dragover', preventBrowserDrop);
      window.removeEventListener('drop', preventBrowserDrop);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return;
      const target = event.target as HTMLElement | null;
      const isTyping =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;
      if (isTyping) return;

      if (event.key.toLowerCase() === 'u') {
        handleUpload();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUpload]);

  const exportInspection = useCallback(() => {
    if (!result) return;
    const payload = {
      inspection_code: result.inspection_code,
      exported_at: new Date().toISOString(),
      inspection: result,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `egg-inspection-${shortCode(result.inspection_code)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [result]);

  const saveBatch = useCallback(async () => {
    if (!pending.length || saving || busy) return;
    setSaving(true);
    setError(null);
    try {
      const batch = await apiClient.saveBatch(pending.map((inspection) => inspection.id));
      setPending([]);
      setSavedBatch(batch.id);
    } catch (err) {
      const removed = axios.isAxiosError(err) && err.response?.status === 404
        ? await pruneStalePending(pending) : 0;
      setError(removed
        ? `Removed ${removed} inspection${removed === 1 ? '' : 's'} that no longer exist on the server. Press Save batch again.`
        : `Could not save batch: ${getErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  }, [pending, saving, busy, pruneStalePending]);

  return (
    <main className="w-full bg-[#f8fbfe] bg-[radial-gradient(ellipse_90%_70%_at_20%_-10%,rgba(0,102,255,0.09),transparent_60%),radial-gradient(ellipse_80%_60%_at_85%_15%,rgba(39,223,188,0.11),transparent_55%),radial-gradient(ellipse_90%_60%_at_50%_105%,rgba(16,185,129,0.08),transparent_60%),radial-gradient(circle_at_50%_45%,rgba(255,255,255,0.85),rgba(240,246,253,0.95))] min-h-screen relative overflow-hidden">
      <div className="absolute inset-0 pointer-events-none overflow-hidden">
        <div className="absolute -top-32 left-1/4 w-[600px] h-[600px] rounded-full bg-gradient-to-br from-blue-400/15 to-transparent blur-3xl" />
        <div className="absolute top-1/3 -right-36 w-[540px] h-[540px] rounded-full bg-gradient-to-bl from-emerald-300/15 via-teal-200/10 to-transparent blur-3xl" />
        <div className="absolute -bottom-36 left-10 w-[640px] h-[640px] rounded-full bg-gradient-to-tr from-cyan-300/12 to-transparent blur-3xl" />
      </div>

      <div className="relative flex flex-col w-full">
        <div className="p-4 sm:p-gutter-desktop flex flex-col gap-space-lg max-w-[1720px] mx-auto w-full">
          <Navbar />

          <section className="relative flex flex-col gap-space-md overflow-hidden rounded-3xl border border-white/80 bg-white/70 p-space-sm shadow-[0_12px_36px_0_rgba(0,80,203,0.07)] backdrop-blur-2xl sm:p-space-md">
            <p className="text-sm text-slate-600">
              Each image is one inspection: every egg in view is detected and decided on its own.
              For sizing, keep the camera fixed and include the full 50 mm ArUco marker
              (DICT_4X4_50, ID 0) with a white margin in the image.
            </p>
            <p className="sr-only" role="status" aria-live="polite">
              {busy ? 'Analyzing image' : result ? `Inspection complete: ${result.total_detections} eggs` : ''}
            </p>
            <ImageDropzone
              busy={busy}
              previewDataUrl={previewDataUrl}
              onUpload={handleUpload}
              onDropFile={(file) => void handleImageFile(file)}
            />
            <LiveCameraCapture
              busy={busy}
              onCapture={(file) => void handleImageFile(file)}
            />
          </section>

          {error && (
            <div role="alert" className="rounded-2xl border border-red-200 bg-red-50/90 px-4 py-3 shadow-sm">
              <div className="flex items-start gap-2">
                <span className="material-symbols-outlined text-[20px] text-red-600">
                  error
                </span>
                <p className="font-body-md text-body-md text-red-800">{error}</p>
              </div>
            </div>
          )}

          <ResultsPanel result={result} crops={crops} pending={pending} saving={saving} busy={busy} savedBatch={savedBatch} onSaveBatch={() => void saveBatch()} />
          <StatusFooter health={health} result={result} onExport={exportInspection} />
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/bmp"
        aria-label="Choose an egg image to inspect"
        className="hidden"
        onChange={(event) => void handleFileChange(event)}
      />
    </main>
  );
}
