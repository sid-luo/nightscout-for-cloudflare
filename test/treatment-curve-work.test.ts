import { expect, it } from "vitest";
import { createTreatmentCurveFitter, fitTreatmentsToBgCurve } from "../src/data/treatment-to-curve";
import type { RealtimeDocument } from "../src/realtime/ddata-snapshot";

it("fits a dense frame without scanning every glucose row for every treatment", () => {
  let timestampReads = 0;
  const sgvs = Array.from({ length: 900 }, (_, i) => ({
    get mills() { timestampReads++; return i; },
    mgdl: 100 + i % 80,
  }));
  const treatments: RealtimeDocument[] = Array.from({ length: 200 }, (_, i) => ({ mills: 4 * i + 0.5 }));
  fitTreatmentsToBgCurve({ sgvs, treatments });
  expect(treatments.map(t => t.mgdl)).toEqual(treatments.map((_, i) =>
    Math.round((200 + (4 * i) % 80 + (4 * i + 1) % 80) / 2)));
  const inferred = timestampReads;
  timestampReads = 0;
  const explicit = treatments.map(treatment => ({ mills: treatment.mills, glucose: 112 }));
  fitTreatmentsToBgCurve({ sgvs, treatments: explicit });
  console.log("TREATMENT_CURVE_TIMESTAMP_READS", { inferred, explicit: timestampReads });
  expect(inferred).toBeLessThan(6500);
  expect(timestampReads).toBe(0);
});

it("keeps original first/last neighbor semantics for equal timestamps and unordered input", () => {
  const ordered = [
    { mills: 1, mgdl: 90 }, { mills: 2, mgdl: 120 }, { mills: 2, mgdl: 160 },
    { mills: 3, mgdl: 39 }, { mills: 4, mgdl: 180 },
  ];
  const times = [0, 2, 2.5, 5, NaN];
  for (const sgvs of [ordered, [ordered[4]!, ...ordered.slice(0, 4)]]) {
    const treatments: RealtimeDocument[] = times.map(mills => ({ mills }));
    fitTreatmentsToBgCurve({ sgvs, treatments });
    const admissible = sgvs.filter(v => v.mgdl > 39);
    expect(treatments.map(t => t.mgdl)).toEqual(times.map(time => {
      const before = [...admissible].reverse().find(s => s.mills <= time)?.mgdl;
      const after = admissible.find(s => s.mills >= time)?.mgdl;
      return before && after ? Math.round((before + after) / 2) : before || after || 180;
    }));
  }
});

it("uses the retained glucose window after a snapshot discards its oldest rows", () => {
  const sgvs = [{ mills: 1, mgdl: 90 }, { mills: 3, mgdl: 150 }];
  const fit = createTreatmentCurveFitter(sgvs, []);
  const marker: RealtimeDocument = { mills: 2 };
  fit(marker);
  expect(marker.mgdl).toBe(120);
  sgvs.shift();
  fit(marker);
  expect(marker.mgdl).toBe(150);
});
