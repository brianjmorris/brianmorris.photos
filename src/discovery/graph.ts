export interface OverlapMember {
  id: string;
  count: number;
}

export interface GraphNode extends OverlapMember {
  kind: 'tag' | 'collection';
  name: string;
  href: string;
  thumbnail?: { src: string; width: number; height: number };
}

export type GraphEdge = [first: number, second: number, shared: number];

export interface PublicGraph {
  version: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  groups: number[][];
  limited: boolean;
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
