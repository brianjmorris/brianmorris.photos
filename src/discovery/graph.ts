export interface OverlapMember {
  id: string;
  count: number;
}

export interface GraphNode extends OverlapMember {
  kind: 'tag' | 'collection' | 'place';
  name: string;
  href: string;
  definingTags?: string[];
  parentPlace?: string;
  thumbnail?: { src: string; width: number; height: number };
}

export type GraphEdge = [first: number, second: number, shared: number];

export interface GraphConnectionCursor {
  direction: 'after' | 'before';
  node: string;
  version: number;
}

export interface GraphConnectionPage {
  cursor?: GraphConnectionCursor;
  previous?: GraphConnectionCursor;
  next?: GraphConnectionCursor;
}

export interface PublicGraph {
  version: number;
  around?: string;
  connectionPage?: GraphConnectionPage;
  nodes: GraphNode[];
  edges: GraphEdge[];
  groups: number[][];
  limited: boolean;
}

export const graphNodeId = /^(?:tag|collection|place):[A-Za-z0-9_-]{1,80}$/;

export function graphNodeLabel(kind: GraphNode['kind']) {
  return { tag: 'Tag', collection: 'Collection', place: 'Location' }[kind];
}

export function graphStartingNode(graph: PublicGraph, random = Math.random) {
  const connected = new Set(graph.edges.flatMap(([a, b]) => [a, b]));
  const candidates = graph.nodes.flatMap(({ count }, index) =>
    count >= 3 && connected.has(index) ? [index] : [],
  );
  if (candidates.length)
    return candidates[Math.floor(random() * candidates.length)];
  return graph.nodes.reduce((best, node, index) => {
    if (connected.has(index) !== connected.has(best))
      return connected.has(index) ? index : best;
    return node.count > graph.nodes[best].count ? index : best;
  }, 0);
}

export function readGraphConnectionCursor(
  params: URLSearchParams,
): GraphConnectionCursor | undefined {
  const after = params.get('after');
  const before = params.get('before');
  if ((after === null) === (before === null)) return;
  const node = after ?? before ?? '';
  const rawVersion = params.get('v') ?? '';
  const version = Number(rawVersion);
  if (
    graphNodeId.test(node) &&
    /^[1-9]\d*$/.test(rawVersion) &&
    Number.isSafeInteger(version)
  ) {
    return { direction: after === null ? 'before' : 'after', node, version };
  }
}

export function graphNeighborhoodHref(
  around: string,
  cursor?: GraphConnectionCursor,
) {
  const params = new URLSearchParams({ around, focus: around });
  if (cursor) {
    params.set(cursor.direction, cursor.node);
    params.set('v', String(cursor.version));
  }
  return '/explore/graph?' + params;
}

export function overlapStrength(
  firstCount: number,
  secondCount: number,
  shared: number,
) {
  return shared > 0 ? shared / (firstCount + secondCount - shared) : 0;
}

// A member must qualify against every existing member, including the
// weakest connection in the group. Input ordering supplies the tie-break.
export function overlapGroups<T extends OverlapMember>(
  members: readonly T[],
  sharedCount: (first: T, second: T) => number,
  compatible: (first: T, second: T) => boolean = () => true,
) {
  const groups: T[][] = [];
  for (const member of members) {
    const group = groups.find((candidate) =>
      candidate.every((other) => {
        if (!compatible(member, other)) return false;
        const shared = sharedCount(member, other);
        return (
          shared >= 3 && 4 * shared >= 3 * (member.count + other.count - shared)
        );
      }),
    );
    if (group) group.push(member);
    else groups.push([member]);
  }
  return groups;
}

export function overlapKey(first: string, second: string) {
  return first < second ? `${first}\0${second}` : `${second}\0${first}`;
}
