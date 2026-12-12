import { overlapStrength, type PublicGraph } from '../discovery/graph.ts';

export const graphWidth = 1080;
export const graphHeight = 650;
type Point = { x: number; y: number };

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

export function layoutGraph(graph: PublicGraph, weights: number[][]) {
  const center = { x: graphWidth / 2, y: graphHeight / 2 };
  const available = graph.nodes.map((_, index) => {
    const radius = Math.sqrt(index / Math.max(4, graph.nodes.length - 1));
    const angle = index * Math.PI * (3 - Math.sqrt(5));
    return {
      x: center.x + Math.cos(angle) * radius * 435,
      y: center.y + Math.sin(angle) * radius * 265,
    };
  });
  const groupByNode = new Map(
    graph.groups.flatMap((group, index) =>
      group.map((member) => [member, index] as const),
    ),
  );
  const locations: Point[] = [];
  const placed: number[] = [];
  const remaining = new Set(graph.nodes.map((_, index) => index));
  while (remaining.size) {
    let next = remaining.values().next().value!;
    let anchor: number | undefined;
    let strongest = 0;
    for (const candidate of remaining) {
      const group = groupByNode.get(candidate);
      for (const near of placed) {
        const strength =
          weights[candidate][near] +
          (group !== undefined && group === groupByNode.get(near) ? 1 : 0);
        if (strength <= strongest) continue;
        strongest = strength;
        next = candidate;
        anchor = near;
      }
    }
    let slot = 0;
    if (anchor !== undefined) {
      const point = locations[anchor];
      const distance = ({ x, y }: Point) =>
        (x - point.x) ** 2 + (y - point.y) ** 2;
      for (let i = 1; i < available.length; i++) {
        if (distance(available[i]) < distance(available[slot])) slot = i;
      }
    }
    locations[next] = available.splice(slot, 1)[0];
    placed.push(next);
    remaining.delete(next);
  }
  return locations;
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
