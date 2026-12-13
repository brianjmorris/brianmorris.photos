import { overlapStrength, type PublicGraph } from '../discovery/graph.ts';

type Point = { x: number; y: number };
type Point3D = Point & { z: number };
export type GraphRotation = Point3D & { w: number };

export const initialGraphRotation = { x: 0, y: 0, z: 0, w: 1 };
const cameraDistanceInRadii = 4;

export function layoutSphere(count: number) {
  const radius = 62 * Math.sqrt(count);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  return Array.from({ length: count }, (_, index) => {
    const y = 1 - (2 * (index + 0.5)) / count;
    const ring = Math.sqrt(1 - y * y);
    const angle = index * goldenAngle;
    return {
      x: radius * ring * Math.sin(angle),
      y: radius * y,
      z: radius * ring * Math.cos(angle),
    };
  });
}

function definitionIndexes(graph: PublicGraph) {
  const indexes = new Map(graph.nodes.map(({ id }, index) => [id, index]));
  return graph.nodes.map(({ definingTags, parentPlace }) =>
    [...(definingTags ?? []), ...(parentPlace ? [parentPlace] : [])].flatMap(
      (id) => {
        const index = indexes.get(id);
        return index === undefined ? [] : [index];
      },
    ),
  );
}

export function layoutSphericalGraph(graph: PublicGraph, weights: number[][]) {
  const slots = layoutSphere(graph.nodes.length);
  const radius = slots.length
    ? Math.hypot(slots[0].x, slots[0].y, slots[0].z)
    : 0;
  const degrees = weights.map(
    (neighbors) => neighbors.filter((weight) => weight > 0).length,
  );
  const minDegree = degrees.length ? Math.min(...degrees) : 0;
  const degreeRange = Math.max(minDegree, ...degrees) - minDegree;
  const prominence = degrees.map((degree) =>
    degreeRange ? (degree - minDegree) / degreeRange : 1,
  );
  const points = assignSphereSlots(graph, weights, slots).map(
    ({ x, y, z }, index) => {
      const depthScale = 0.86 + 0.14 * prominence[index];
      return { x: x * depthScale, y: y * depthScale, z: z * depthScale };
    },
  );
  const markerRadii = prominence.map((value) =>
    degreeRange ? 11 + 10 * Math.sqrt(value) : 16,
  );
  return { points, radius, markerRadii };
}

function assignSphereSlots(
  graph: PublicGraph,
  weights: number[][],
  slots: Point3D[],
) {
  if (
    slots.length < 2 ||
    (!graph.edges.length &&
      !graph.nodes.some(
        ({ definingTags, parentPlace }) => definingTags?.length || parentPlace,
      ))
  )
    return slots;
  const definitions = definitionIndexes(graph);
  const closest = weights.map(
    (neighbors) =>
      new Set(
        neighbors
          .map((weight, i) => ({ weight, i }))
          .filter(({ weight }) => weight > 0)
          .sort((a, b) => b.weight - a.weight || a.i - b.i)
          .slice(0, 3)
          .map(({ i }) => i),
      ),
  );
  const affinity = weights.map((row, a) =>
    row.map((weight, b) => {
      const definition =
        definitions[a].includes(b) || definitions[b].includes(a);
      if (definition) return 4;
      return closest[a].has(b) || closest[b].has(a) ? weight : 0;
    }),
  );
  const distance = slots.map((a) =>
    slots.map((b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2),
  );
  const assignment = slots.map((_, i) => i);
  // Swapping occupied slots shortens strong links while keeping the sphere evenly covered.
  for (let pass = 0; pass < 12; pass++) {
    let improved = false;
    for (let a = 0; a < slots.length - 1; a++) {
      for (let b = a + 1; b < slots.length; b++) {
        const slotA = assignment[a];
        const slotB = assignment[b];
        let change = 0;
        for (let other = 0; other < slots.length; other++) {
          if (other === a || other === b) continue;
          const slot = assignment[other];
          change +=
            (affinity[a][other] - affinity[b][other]) *
            (distance[slotB][slot] - distance[slotA][slot]);
        }
        if (change >= -0.001) continue;
        assignment[a] = slotB;
        assignment[b] = slotA;
        improved = true;
      }
    }
    if (!improved) break;
  }
  return assignment.map((slot) => slots[slot]);
}

export function projectedSphereRadius(radius: number) {
  return (
    (radius * cameraDistanceInRadii) / Math.sqrt(cameraDistanceInRadii ** 2 - 1)
  );
}

export function rotateSphere(rotation: GraphRotation, dx: number, dy: number) {
  const angle = Math.hypot(dx, dy);
  if (!angle) return rotation;
  const sine = Math.sin(angle / 2) / angle;
  const x = -dy * sine;
  const y = dx * sine;
  const w = Math.cos(angle / 2);
  const next = {
    x: w * rotation.x + x * rotation.w + y * rotation.z,
    y: w * rotation.y + y * rotation.w - x * rotation.z,
    z: w * rotation.z + x * rotation.y - y * rotation.x,
    w: w * rotation.w - x * rotation.x - y * rotation.y,
  };
  const norm = Math.hypot(next.x, next.y, next.z, next.w);
  return {
    x: next.x / norm,
    y: next.y / norm,
    z: next.z / norm,
    w: next.w / norm,
  };
}

export function faceSpherePoint({ x, y, z }: Point3D) {
  const horizontal = Math.hypot(x, z);
  return rotateSphere(
    rotateSphere(initialGraphRotation, -Math.atan2(x, z), 0),
    0,
    -Math.atan2(y, horizontal),
  );
}

export function projectGraph(
  sphere: Point3D[],
  radius: number,
  rotation: GraphRotation,
) {
  const perspective = radius * cameraDistanceInRadii;
  const { x: qx, y: qy, z: qz, w: qw } = rotation;
  return sphere.map(({ x, y, z }) => {
    // Apply q × point × q⁻¹ before projecting onto the graph plane.
    const tx = 2 * (qy * z - qz * y);
    const ty = 2 * (qz * x - qx * z);
    const tz = 2 * (qx * y - qy * x);
    const horizontal = x + qw * tx + qy * tz - qz * ty;
    const vertical = y + qw * ty + qz * tx - qx * tz;
    const depth = z + qw * tz + qx * ty - qy * tx;
    const scale = perspective / (perspective - depth);
    return {
      x: horizontal * scale,
      y: vertical * scale,
      scale,
      depth: depth / radius,
    };
  });
}

export function graphWeights({ nodes, edges }: PublicGraph) {
  const weights = nodes.map(() => nodes.map(() => 0));
  for (const [a, b, shared] of edges) {
    weights[a][b] = weights[b][a] = overlapStrength(
      nodes[a].count,
      nodes[b].count,
      shared,
    );
  }
  return weights;
}

// Strongest-product paths over the exact overview weights. Pixel position,
// camera movement and the set of drawn lines never affect relevance.
export function graphEmphasis(weights: number[][], focus: number) {
  const strength = weights.map<number>((_, index) => (index === focus ? 1 : 0));
  const remaining = new Set(weights.keys());
  while (remaining.size) {
    let best = -1;
    for (const index of remaining) {
      if (best < 0 || strength[index] > strength[best]) best = index;
    }
    if (!strength[best]) break;
    remaining.delete(best);
    for (const neighbor of remaining) {
      const path = strength[best] * weights[best][neighbor] * 0.82;
      if (path > strength[neighbor]) strength[neighbor] = path;
    }
  }
  return strength;
}
