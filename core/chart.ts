// The panel's chart, as canvas shapes: the built-in chart can't colour the gap between two lines.

export type Shape =
  | { readonly kind: "polygon"; readonly fill: "status-success" | "status-danger"; readonly points: number[][] }
  | { readonly kind: "polyline"; readonly color: "text-base" | "text-weak"; readonly width: number; readonly points: number[][] };

/** Saved and spent per day in a `width` by `height` box, the gap green where saved is ahead and red where it isn't. */
export function gapShapes(days: readonly { readonly saved: number; readonly spent: number }[], width: number, height: number): Shape[] {
  const max = Math.max(...days.flatMap((d) => [d.saved, d.spent]), 0) || 1;
  const x = (i: number) => (days.length > 1 ? (i * width) / (days.length - 1) : 0);
  const y = (value: number) => height - (value / max) * height;
  const saved = days.map((d, i) => [x(i), y(d.saved)]);
  const spent = days.map((d, i) => [x(i), y(d.spent)]);
  const fill = (ahead: number, points: number[][]): Shape => ({ kind: "polygon", fill: ahead > 0 ? "status-success" : "status-danger", points });

  const gaps: Shape[] = [];
  for (let i = 0; i + 1 < days.length; i++) {
    const before = days[i]!.saved - days[i]!.spent;
    const after = days[i + 1]!.saved - days[i + 1]!.spent;
    if (before === 0 && after === 0) continue;
    if (before * after < 0) {
      const t = before / (before - after);
      const cross = [x(i) + t * (x(i + 1) - x(i)), saved[i]![1]! + t * (saved[i + 1]![1]! - saved[i]![1]!)];
      gaps.push(fill(before, [saved[i]!, cross, spent[i]!]), fill(after, [cross, saved[i + 1]!, spent[i + 1]!]));
    } else gaps.push(fill(before || after, [saved[i]!, saved[i + 1]!, spent[i + 1]!, spent[i]!]));
  }
  return [...gaps, { kind: "polyline", color: "text-base", width: 1.5, points: saved }, { kind: "polyline", color: "text-weak", width: 1.5, points: spent }];
}
