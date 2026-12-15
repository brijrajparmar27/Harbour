import { create } from 'zustand';
import type { JobTelemetry, TelemetryBatch } from '../../shared/ws-protocol';

interface TelemetryState {
  jobs: Record<string, JobTelemetry>;
  applyBatch: (batch: TelemetryBatch) => void;
  clearJob: (jobId: string) => void;
}

export const useTelemetryStore = create<TelemetryState>((set) => ({
  jobs: {},
  applyBatch: (batch) =>
    set((state) => {
      if (!batch.jobs || batch.jobs.length === 0) return state;
      let changed = false;
      const nextJobs = { ...state.jobs };
      for (const item of batch.jobs) {
        const prev = state.jobs[item.job_id];
        if (
          prev &&
          prev.percent === item.percent &&
          prev.speed_bps === item.speed_bps &&
          prev.eta_sec === item.eta_sec &&
          prev.done_segments === item.done_segments &&
          prev.total_segments === item.total_segments &&
          prev.bytes_downloaded === item.bytes_downloaded
        ) {
          continue;
        }
        nextJobs[item.job_id] = item;
        changed = true;
      }
      return changed ? { jobs: nextJobs } : state;
    }),
  clearJob: (jobId) =>
    set((state) => {
      if (!(jobId in state.jobs)) return state;
      const next = { ...state.jobs };
      delete next[jobId];
      return { jobs: next };
    }),
}));
