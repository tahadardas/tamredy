/** Opt-in stage timing for isolated performance runs. Emits a stage name and a duration, never identifiers. */
export const perfTraceEnabled = process.env.TAMREEDY_PERF_TRACE === 'true';
let sink = (stage, ms) => { process.stdout.write(`${JSON.stringify({ event: 'perf.stage', stage, ms })}\n`); };

/** A harness that hosts the API in its own process collects samples directly. */
export function setPerfSink(next) { sink = next; }

export function perfStage(stage, milliseconds) {
  if (perfTraceEnabled && Number.isFinite(milliseconds)) sink(stage, Math.round(milliseconds * 10) / 10);
}
