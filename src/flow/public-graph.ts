import type { PublicGraph } from '../discovery/graph.ts';
import {
  graphEmphasis,
  graphHeight,
  graphWeights,
  graphWidth,
  layoutGraph,
} from './graph-layout.ts';

const root = document.querySelector<HTMLElement>('[data-public-graph]');
const data = root?.querySelector<HTMLScriptElement>('[data-graph-data]');
if (root && data)
  initializeGraph(root, JSON.parse(data.textContent!) as PublicGraph);

function initializeGraph(root: HTMLElement, graph: PublicGraph) {
  const interactive = root.querySelector<HTMLElement>(
    '[data-graph-interactive]',
  )!;
  const stage = root.querySelector<HTMLElement>('[data-graph-stage]')!;
  const world = root.querySelector<HTMLElement>('[data-graph-world]')!;
  const canvas = root.querySelector<HTMLCanvasElement>('[data-graph-lines]')!;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const directory = root.querySelector<HTMLDetailsElement>(
    '[data-graph-directory]',
  )!;
  const nodeLayer = root.querySelector<HTMLElement>('[data-graph-nodes]')!;
  const title = root.querySelector<HTMLElement>('[data-graph-title]')!;
  const kind = root.querySelector<HTMLElement>('[data-graph-kind]')!;
  const count = root.querySelector<HTMLElement>('[data-graph-count]')!;
  const preview = root.querySelector<HTMLImageElement>('[data-graph-preview]')!;
  const open = root.querySelector<HTMLAnchorElement>('[data-graph-open]')!;
  const groupPanel = root.querySelector<HTMLElement>('[data-graph-group]')!;
  const memberList = root.querySelector<HTMLUListElement>(
    '[data-graph-members]',
  )!;
  const neighborList = root.querySelector<HTMLUListElement>(
    '[data-graph-neighbors]',
  )!;
  const disconnected = root.querySelector<HTMLElement>('[data-graph-none]')!;
  const connections = root.querySelector<HTMLElement>(
    '[data-graph-connections]',
  )!;
  const weights = graphWeights(graph);
  const locations = layoutGraph(graph, weights);
  const memberGroup = new Map(
    graph.groups.flatMap((group) =>
      group.map((index) => [index, group] as const),
    ),
  );
  const counts = new Intl.NumberFormat();
  const describeCount = (value: number) =>
    `${counts.format(value)} ${value === 1 ? 'photograph' : 'photographs'}`;
  const maxCount = Math.max(...graph.nodes.map((node) => node.count));
  const adjacency = graph.nodes.map(
    () => [] as { node: number; edge: number; shared: number }[],
  );
  for (const [edge, [first, second, shared]] of graph.edges.entries()) {
    adjacency[first].push({ node: second, edge, shared });
    adjacency[second].push({ node: first, edge, shared });
  }
  for (const [node, neighbors] of adjacency.entries()) {
    neighbors.sort(
      (a, b) =>
        weights[node][b.node] - weights[node][a.node] ||
        b.shared - a.shared ||
        a.node - b.node,
    );
  }
  const overviewEdges = new Set(
    adjacency.flatMap((neighbors) =>
      neighbors.slice(0, 2).map(({ edge }) => edge),
    ),
  );
  let active = 0;
  let keyboardNode = 0;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  const savedCamera = history.state?.graphCamera;
  if (
    savedCamera?.version === graph.version &&
    [savedCamera.zoom, savedCamera.panX, savedCamera.panY].every(
      Number.isFinite,
    )
  ) {
    zoom = savedCamera.zoom;
    panX = savedCamera.panX;
    panY = savedCamera.panY;
  }
  let suppressClick = false;
  let frame = 0;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = graphWidth * ratio;
  canvas.height = graphHeight * ratio;
  canvas.style.width = `${graphWidth}px`;
  canvas.style.height = `${graphHeight}px`;
  world.style.width = `${graphWidth}px`;
  world.style.height = `${graphHeight}px`;

  const buttons = graph.nodes.map((node, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.tabIndex = -1;
    button.dataset.kind = node.kind;
    button.className = 'graph-node';
    button.classList.toggle('is-grouped', memberGroup.has(index));
    button.classList.toggle('is-labelled', graph.nodes.length <= 10);
    button.setAttribute(
      'aria-label',
      `${node.name}, ${node.kind}, ${describeCount(node.count)}`,
    );
    button.setAttribute('aria-pressed', 'false');
    const point = locations[index];
    button.style.left = `${point.x}px`;
    button.style.top = `${point.y}px`;
    button.style.setProperty(
      '--size',
      `${20 + 42 * Math.sqrt(node.count / maxCount)}px`,
    );
    const dot = document.createElement('span');
    dot.className = 'graph-node-dot';
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'graph-node-label';
    label.setAttribute('aria-hidden', 'true');
    label.textContent = node.name;
    button.append(dot, label);
    button.addEventListener('click', (event) => {
      if (!suppressClick || event.detail === 0) select(index);
    });
    button.addEventListener('focus', () => reveal(index));
    nodeLayer.append(button);
    return button;
  });

  function camera() {
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const fit = Math.min(width / graphWidth, height / graphHeight);
    const scale = fit * zoom;
    return {
      width,
      height,
      scale,
      x: (width - graphWidth * scale) / 2 + panX,
      y: (height - graphHeight * scale) / 2 + panY,
    };
  }

  function renderCamera() {
    frame = 0;
    const { x, y, scale, width } = camera();
    if (!scale) return;
    stage.classList.toggle('has-label-room', width >= 560);
    world.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    world.style.setProperty('--label-scale', String(Math.max(0.8, 1 / scale)));
    world.style.setProperty('--tap', `${Math.min(108, 44 / scale)}px`);
  }

  function refreshCamera() {
    if (!frame) frame = requestAnimationFrame(renderCamera);
  }

  function reveal(index: number) {
    const { x, y, scale, width, height } = camera();
    const point = locations[index];
    const screenX = point.x * scale + x;
    const screenY = point.y * scale + y;
    panX += Math.max(38, Math.min(width - 38, screenX)) - screenX;
    panY += Math.max(94, Math.min(height - 60, screenY)) - screenY;
    refreshCamera();
  }

  function adjustZoom(
    factor: number,
    x = stage.clientWidth / 2,
    y = stage.clientHeight / 2,
  ) {
    const old = camera();
    zoom = Math.min(4, Math.max(0.8, zoom * factor));
    const next = camera();
    if (!old.scale) return;
    const change = next.scale / old.scale;
    panX += x - (next.x + (x - old.x) * change);
    panY += y - (next.y + (y - old.y) * change);
    refreshCamera();
  }

  function drawLines(context: CanvasRenderingContext2D, emphasis: number[]) {
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, graphWidth, graphHeight);
    for (const group of graph.groups) {
      context.strokeStyle = group.includes(active) ? '#a9d67e38' : '#e2d7a922';
      context.lineWidth = 18;
      context.lineCap = 'round';
      context.beginPath();
      for (const [i, member] of group.entries()) {
        const point = locations[member];
        if (i === 0) context.moveTo(point.x, point.y);
        else context.lineTo(point.x, point.y);
      }
      context.stroke();
    }
    const visible = new Set([
      ...overviewEdges,
      ...adjacency[active].slice(0, 8).map(({ edge }) => edge),
    ]);
    for (const edge of visible) {
      const [first, second, shared] = graph.edges[edge];
      const a = locations[first];
      const b = locations[second];
      const fromFocus = first === active || second === active;
      const strength = Math.min(emphasis[first], emphasis[second]);
      context.beginPath();
      context.moveTo(a.x, a.y);
      context.quadraticCurveTo(
        (a.x + b.x) / 2 + (b.y - a.y) * 0.13,
        (a.y + b.y) / 2 - (b.x - a.x) * 0.13,
        b.x,
        b.y,
      );
      context.lineWidth = 1 + 3 * Math.sqrt(shared / maxCount);
      context.strokeStyle = fromFocus
        ? `rgba(194, 240, 155, ${0.32 + strength * 0.68})`
        : `rgba(171, 208, 184, ${0.17 + strength * 0.48})`;
      context.stroke();
    }
  }

  function neighborButton(index: number, detail: string) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = graph.nodes[index].name;
    const meta = document.createElement('small');
    meta.textContent = detail;
    button.append(meta);
    button.addEventListener('click', () => {
      select(index);
      buttons[index].focus({ preventScroll: true });
    });
    item.append(button);
    return item;
  }

  function select(index: number, remember = true) {
    active = index;
    keyboardNode = index;
    const node = graph.nodes[index];
    const emphasis = graphEmphasis(weights, index);
    for (const [i, button] of buttons.entries()) {
      button.tabIndex = i === index ? 0 : -1;
      button.setAttribute('aria-pressed', String(i === index));
      button.style.setProperty('--emphasis', String(0.56 + emphasis[i] * 0.44));
    }
    if (ctx) drawLines(ctx, emphasis);
    kind.textContent = node.kind === 'tag' ? 'Tag' : 'Collection';
    title.textContent = node.name;
    count.textContent = describeCount(node.count);
    preview.hidden = !node.thumbnail;
    if (node.thumbnail) {
      preview.width = node.thumbnail.width;
      preview.height = node.thumbnail.height;
      preview.src = node.thumbnail.src;
    } else {
      preview.removeAttribute('src');
    }
    open.href = node.href;
    open.setAttribute('aria-label', `View photographs in ${node.name}`);
    const group = memberGroup.get(index) ?? [];
    const members = adjacency[index].filter(({ node }) => group.includes(node));
    const neighbors = adjacency[index]
      .filter(({ node }) => !group.includes(node))
      .slice(0, 5);
    const connection = ({
      node: other,
      shared,
    }: (typeof adjacency)[number][number]) =>
      neighborButton(
        other,
        `${counts.format(shared)} shared · ${Math.round(weights[index][other] * 100)}% overlap`,
      );
    groupPanel.hidden = !members.length;
    memberList.replaceChildren(...members.map(connection));
    connections.hidden = !!members.length && !neighbors.length;
    disconnected.hidden = !!adjacency[index].length;
    neighborList.replaceChildren(...neighbors.map(connection));
    if (remember) {
      const url = new URL(window.location.href);
      url.searchParams.set('focus', node.id);
      history.replaceState(history.state, '', url);
    }
  }

  const pointers = new Map<number, { x: number; y: number }>();
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || pointers.size > 1) return;
    if (!pointers.size) suppressClick = false;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (!(
      event.target instanceof HTMLElement && event.target.closest('button')
    ))
      stage.setPointerCapture(event.pointerId);
  });
  stage.addEventListener('pointermove', (event) => {
    const current = pointers.get(event.pointerId);
    if (!current) return;
    const other = [...pointers].find(([id]) => id !== event.pointerId)?.[1];
    const next = { x: event.clientX, y: event.clientY };
    const dx = next.x - current.x;
    const dy = next.y - current.y;
    if (!other && !suppressClick && Math.hypot(dx, dy) < 5) return;
    pointers.set(event.pointerId, next);
    suppressClick = true;
    stage.classList.add('is-panning');
    if (other) {
      const before = Math.hypot(other.x - current.x, other.y - current.y);
      const after = Math.hypot(other.x - next.x, other.y - next.y);
      const bounds = stage.getBoundingClientRect();
      if (before && after)
        adjustZoom(
          after / before,
          (other.x + current.x) / 2 - bounds.left,
          (other.y + current.y) / 2 - bounds.top,
        );
    }
    panX += other ? dx / 2 : dx;
    panY += other ? dy / 2 : dy;
    refreshCamera();
  });
  function finishPointer(event: PointerEvent) {
    pointers.delete(event.pointerId);
    if (!pointers.size) stage.classList.remove('is-panning');
  }
  window.addEventListener('pointerup', finishPointer);
  window.addEventListener('pointercancel', finishPointer);
  stage.addEventListener('lostpointercapture', finishPointer);
  stage.addEventListener('keydown', (event) => {
    if (
      !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
    )
      return;
    event.preventDefault();
    if (event.target === stage) {
      if (event.key === 'ArrowLeft') panX += 50;
      if (event.key === 'ArrowRight') panX -= 50;
      if (event.key === 'ArrowUp') panY += 50;
      if (event.key === 'ArrowDown') panY -= 50;
      refreshCamera();
      return;
    }
    const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
    buttons[keyboardNode].tabIndex = -1;
    keyboardNode = (keyboardNode + step + buttons.length) % buttons.length;
    buttons[keyboardNode].tabIndex = 0;
    buttons[keyboardNode].focus({ preventScroll: true });
  });
  root
    .querySelector('[data-zoom-in]')!
    .addEventListener('click', () => adjustZoom(1.26));
  root
    .querySelector('[data-zoom-out]')!
    .addEventListener('click', () => adjustZoom(1 / 1.26));
  root.querySelector('[data-zoom-reset]')!.addEventListener('click', () => {
    zoom = 1;
    panX = panY = 0;
    refreshCamera();
  });
  const savedFocus = new URL(window.location.href).searchParams.get('focus');
  const index = graph.nodes.findIndex(({ id }) => id === savedFocus);
  interactive.hidden = false;
  directory.open = false;
  select(Math.max(0, index), false);
  renderCamera();
  open.addEventListener('click', () => {
    history.replaceState(
      {
        ...history.state,
        graphCamera: { version: graph.version, zoom, panX, panY },
      },
      '',
    );
  });
  new ResizeObserver(refreshCamera).observe(stage);
}
