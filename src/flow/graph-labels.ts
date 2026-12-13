type Rectangle = { left: number; top: number; right: number; bottom: number };

interface Marker {
  x: number;
  y: number;
  radius: number;
  depth: number;
  label: Rectangle;
}

function smoothstep(value: number) {
  const position = Math.max(0, Math.min(1, value));
  return position * position * (3 - 2 * position);
}

function labelOverlap(a: Rectangle, b: Rectangle) {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return smoothstep(Math.min(width, height) / 9);
}

function dotOverlap(box: Rectangle, dot: Marker) {
  const dx = Math.max(box.left - dot.x, dot.x - box.right, 0);
  const dy = Math.max(box.top - dot.y, dot.y - box.bottom, 0);
  return smoothstep((dot.radius - Math.hypot(dx, dy)) / 6);
}

export function graphLabelOpacities(
  markers: Marker[],
  viewport: { width: number; height: number },
  preferred: number[],
) {
  const priority = markers.map(({ depth }, index) => {
    const rank = preferred.indexOf(index);
    return rank < 0 ? depth : preferred.length + 1 - rank;
  });
  const visibility = markers.map(({ depth, label }, index) => {
    const edge = Math.min(
      label.left,
      label.top,
      viewport.width - label.right,
      viewport.height - label.bottom,
    );
    const depthOpacity =
      priority[index] > 1 ? 1 : smoothstep((depth + 0.35) / 1.1);
    return depthOpacity * smoothstep(edge / 12);
  });
  return markers.map(({ depth, label }, index) => {
    if (!visibility[index]) return 0;
    let occlusion = 0;
    for (const [otherIndex, other] of markers.entries()) {
      if (index === otherIndex) continue;
      // Similar depths give way gradually as the labels pass each other.
      const inFront = smoothstep(
        (priority[otherIndex] - priority[index] + 0.12) / 0.24,
      );
      const labelCover =
        inFront * visibility[otherIndex] * labelOverlap(label, other.label);
      const dotCover =
        priority[index] > 1
          ? 0
          : smoothstep((other.depth - depth + 0.12) / 0.24) *
            dotOverlap(label, other);
      occlusion = Math.max(occlusion, labelCover, dotCover);
    }
    return visibility[index] * (1 - occlusion) ** 2;
  });
}
