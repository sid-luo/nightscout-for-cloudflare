import type { RealtimeDocument } from "../realtime/ddata-snapshot";
import { MMOL_TO_MGDL } from "../runtime/units";
import { calculateRawBg } from "../plugins/rawbg";

const MAX_BG_MMOL = 22;
const MAX_BG_MGDL = MAX_BG_MMOL * MMOL_TO_MGDL;

export interface TreatmentCurveData {
  sgvs: RealtimeDocument[];
  cals?: RealtimeDocument[];
  treatments: RealtimeDocument[];
}

export interface TreatmentCurveSettings {
  units?: unknown;
  rawBgEnabled?: boolean;
}

function mgdlValue(entry: RealtimeDocument | undefined): number {
  return entry && Number(entry.mgdl) >= 39 ? Number(entry.mgdl) : 0;
}

function rawValue(
  entry: RealtimeDocument | undefined,
  calibration: RealtimeDocument | undefined,
  enabled: boolean,
): number {
  return entry !== undefined && calibration !== undefined && enabled
    ? calculateRawBg(entry, calibration)
    : 0;
}

/** First position at or after time (or strictly after it for the upper bound). */
function timeBoundary(rows: RealtimeDocument[], time: number, upper: boolean): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const timestamp = Number(rows[middle]!.mills);
    if (timestamp < time || (upper && timestamp === time)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Fit display markers within one frame, which may discard its oldest SGVs to fit. */
export function createTreatmentCurveFitter(
  sgvs: RealtimeDocument[],
  cals: RealtimeDocument[] | undefined,
  settings: TreatmentCurveSettings = {},
): (treatment: RealtimeDocument) => void {
  const rawEnabled = settings.rawBgEnabled === true;
  const calibration = cals?.at(-1);
  let sourceLength = -1;
  let eligible: RealtimeDocument[] = [];
  let ordered = false;

  function glucoseAt(time: number): number {
    if (Number.isNaN(time)) return 180;
    if (sourceLength !== sgvs.length) {
      eligible = sgvs.filter(entry => rawEnabled || Number(entry.mgdl) > 39);
      let previous = -Infinity;
      ordered = eligible.every(entry => {
        const current = Number(entry.mills);
        const inOrder = current >= previous;
        previous = current;
        return inOrder;
      });
      sourceLength = sgvs.length;
    }
    let before: RealtimeDocument | undefined;
    let after: RealtimeDocument | undefined;
    if (ordered) {
      after = eligible[timeBoundary(eligible, time, false)];
      before = eligible[timeBoundary(eligible, time, true) - 1];
    } else {
      // Legacy rows can disagree with their indexed sort time. Match the
      // upstream first/last selection in original array order for such data.
      for (const entry of eligible) {
        const mills = Number(entry.mills);
        if (mills <= time) before = entry;
        if (after === undefined && mills >= time) after = entry;
      }
    }
    const left = mgdlValue(before) || rawValue(before, calibration, rawEnabled);
    const right = mgdlValue(after) || rawValue(after, calibration, rawEnabled);
    return Math.round(left && right ? (left + right) / 2 : left || right) || 180;
  }

  return treatment => {
    treatment.eventType = treatment.eventType || "";
    if (treatment.glucose && Number.isNaN(Number(treatment.glucose))) {
      console.warn("found an invalid glucose value", treatment);
    } else if (treatment.glucose && treatment.units) {
      if (treatment.units === "mmol") {
        treatment.mmol = Math.min(Number(treatment.glucose), MAX_BG_MMOL);
      } else {
        treatment.mgdl = Math.min(Number(treatment.glucose), MAX_BG_MGDL);
      }
    } else if (treatment.glucose) {
      const units = settings.units === "mmol" ? "mmol" : "mgdl";
      treatment[units] = settings.units === "mmol"
        ? Math.min(Number(treatment.glucose), MAX_BG_MMOL)
        : Math.min(Number(treatment.glucose), MAX_BG_MGDL);
    } else {
      treatment.mgdl = glucoseAt(Number(treatment.mills));
    }
  };
}

export function fitTreatmentsToBgCurve(data: TreatmentCurveData, settings: TreatmentCurveSettings = {}): void {
  data.treatments.forEach(createTreatmentCurveFitter(data.sgvs, data.cals, settings));
}
