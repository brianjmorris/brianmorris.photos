import {
  graphNeighborhoodHref,
  graphNodeLabel,
  graphStartingNode,
  type GraphNode,
  type PublicGraph,
} from '../discovery/graph.ts';
import { graphLabelOpacities } from './graph-labels.ts';
import { initializeGraphTheme } from './graph-theme.ts';
import {
  faceSpherePoint,
  graphEmphasis,
  graphWeights,
  layoutSphericalGraph,
  projectGraph,
  projectedSphereRadius,
  rotateSphere,
  type GraphRotation,
} from './graph-layout.ts';

const svgNamespace = 'http://www.w3.org/2000/svg';
const nodeIconPaths: Record<GraphNode['kind'], string> = {
  tag: 'M20.7 13.7l-7 7a2 2 0 0 1-2.8 0L3 12.8V3h9.8l7.9 7.9a2 2 0 0 1 0 2.8ZM8 8h.01',
  collection:
    'M7 3h12a2 2 0 0 1 2 2v11M5 7h11a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm-2 10 4-4 4 4 2-2 3 3',
  place:
    'M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0ZM14.5 10a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z',
};

const root = document.querySelector<HTMLElement>('[data-public-graph]');
const data = root?.querySelector<HTMLScriptElement>('[data-graph-data]');
if (root && data)
  initializeGraph(root, JSON.parse(data.textContent!) as PublicGraph);

function initializeGraph(root: HTMLElement, graph: PublicGraph) {
  initializeGraphTheme(
    root.querySelector<HTMLButtonElement>('button[data-graph-theme]') ??
      undefined,
  );
  const interactive = root.querySelector<HTMLElement>(
    '[data-graph-interactive]',
  )!;
  const stage = root.querySelector<HTMLElement>('[data-graph-stage]')!;
  const world = root.querySelector<HTMLElement>('[data-graph-world]')!;
  const lines = root.querySelector<SVGSVGElement>('[data-graph-lines]')!;
  const directory = root.querySelector<HTMLDetailsElement>(
    '[data-graph-directory]',
  )!;
  const nodeLayer = root.querySelector<HTMLElement>('[data-graph-nodes]')!;
  const title = root.querySelector<HTMLElement>('[data-graph-title]')!;
  const kind = root.querySelector<HTMLElement>('[data-graph-kind]')!;
  const count = root.querySelector<HTMLElement>('[data-graph-count]')!;
  const preview = root.querySelector<HTMLImageElement>('[data-graph-preview]')!;
  const open = root.querySelector<HTMLAnchorElement>('[data-graph-open]')!;
  const around = root.querySelector<HTMLAnchorElement>('[data-graph-around]')!;
  const pageContext = root.querySelector<HTMLElement>(
    '[data-graph-page-context]',
  );
  const groupPanel = root.querySelector<HTMLElement>('[data-graph-group]')!;
  const memberList = root.querySelector<HTMLUListElement>(
    '[data-graph-members]',
  )!;
  const neighborList = root.querySelector<HTMLUListElement>(
    '[data-graph-neighbors]',
  )!;
  const geography = root.querySelector<HTMLElement>('[data-graph-geography]')!;
  const places = root.querySelector<HTMLUListElement>('[data-graph-places]')!;
  const disconnected = root.querySelector<HTMLElement>('[data-graph-none]')!;
  const connections = root.querySelector<HTMLElement>(
    '[data-graph-connections]',
  )!;
  const weights = graphWeights(graph);
  const {
    points: sphere,
    radius,
    markerRadii: radii,
  } = layoutSphericalGraph(graph, weights);
  const sphereRadius = projectedSphereRadius(radius);
  let projectionDirty = true;
  const segments = new Map<number, SVGLineElement>();
  const memberGroup = new Map(
    graph.groups.flatMap((group) =>
      group.map((index) => [index, group] as const),
    ),
  );
  const counts = new Intl.NumberFormat();
  const describeCount = (value: number) =>
    `${counts.format(value)} ${value === 1 ? 'photograph' : 'photographs'}`;
  const maxPhotoCount = Math.max(...graph.nodes.map((node) => node.count));
  const adjacency = graph.nodes.map(
    () => [] as { node: number; edge: number; shared: number }[],
  );
  for (const [edge, [first, second, shared]] of graph.edges.entries()) {
    adjacency[first].push({ node: second, edge, shared });
    adjacency[second].push({ node: first, edge, shared });
  }
  const placeEdges = new Set(
    graph.edges.flatMap(([first, second], edge) => {
      const a = graph.nodes[first];
      const b = graph.nodes[second];
      return a.parentPlace === b.id || b.parentPlace === a.id ? [edge] : [];
    }),
  );
  const shownEdges = new Set(
    graph.edges.flatMap(([a, b], edge) =>
      graph.nodes[a].kind !== 'place' ||
      graph.nodes[b].kind !== 'place' ||
      placeEdges.has(edge)
        ? [edge]
        : [],
    ),
  );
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
      neighbors
        .filter(({ edge }) => shownEdges.has(edge))
        .slice(0, 2)
        .map(({ edge }) => edge),
    ),
  );
  for (const edge of placeEdges) overviewEdges.add(edge);
  let active = 0;
  let keyboardNode = 0;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const params = new URL(window.location.href).searchParams;
  const savedCamera = history.state?.graphCamera;
  const requestedFocus = params.get('focus') ?? graph.around;
  const savedRotation = savedCamera?.rotation;
  const cursor = graph.connectionPage?.cursor;
  const windowKey = cursor && `${cursor.direction}:${cursor.node}`;
  const hasSavedCamera =
    savedCamera?.version === graph.version &&
    savedCamera.around === graph.around &&
    savedCamera.windowKey === windowKey &&
    (!requestedFocus || savedCamera.nodeId === requestedFocus) &&
    Number.isFinite(savedCamera.zoom) &&
    Math.abs(
      Math.hypot(
        savedRotation?.x,
        savedRotation?.y,
        savedRotation?.z,
        savedRotation?.w,
      ) - 1,
    ) < 0.001;
  const requestedNode = graph.nodes.findIndex(
    ({ id }) =>
      id ===
      (requestedFocus ?? (hasSavedCamera ? savedCamera.nodeId : undefined)),
  );
  const initialNode =
    requestedNode < 0 ? graphStartingNode(graph) : requestedNode;
  const openingZoom = graph.nodes.length >= 12 ? 1.6 : 1.2;
  let rotation: GraphRotation = hasSavedCamera
    ? savedRotation
    : faceSpherePoint(sphere[initialNode]);
  let zoom = hasSavedCamera
    ? Math.min(3.2, Math.max(0.3, savedCamera.zoom))
    : openingZoom;
  let displayedZoom = zoom;
  let points = projectGraph(sphere, radius, rotation);
  let suppressClick = false;
  let frame = 0;
  let lastFrame = 0;
  let animateCamera = false;
  let focused = -1;
  let hovered = -1;
  let lastWidth = 0;
  let lastHeight = 0;

  const buttons = graph.nodes.map((node, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.tabIndex = -1;
    button.dataset.kind = node.kind;
    button.className = 'graph-node';
    button.classList.toggle('is-grouped', memberGroup.has(index));
    button.setAttribute(
      'aria-label',
      `${node.name}, ${graphNodeLabel(node.kind)}, ${describeCount(node.count)}`,
    );
    button.setAttribute('aria-pressed', 'false');
    button.style.setProperty('--size', `${2 * radii[index]}px`);
    const dot = document.createElement('span');
    dot.className = 'graph-node-dot';
    dot.setAttribute('aria-hidden', 'true');
    const icon = document.createElementNS(svgNamespace, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    const iconPath = document.createElementNS(svgNamespace, 'path');
    iconPath.setAttribute('d', nodeIconPaths[node.kind]);
    icon.append(iconPath);
    dot.append(icon);
    const label = document.createElement('span');
    label.className = 'graph-node-label';
    label.setAttribute('aria-hidden', 'true');
    const labelName = document.createElement('span');
    labelName.className = 'graph-node-name';
    labelName.textContent = node.name;
    const labelCount = document.createElement('span');
    labelCount.className = 'graph-node-photo-count';
    labelCount.textContent = `${counts.format(node.count)} ${node.count === 1 ? 'photo' : 'photos'}`;
    label.append(labelName, labelCount);
    button.append(dot, label);
    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return;
      hovered = index;
      queueFrame();
    });
    button.addEventListener('pointerleave', () => {
      if (hovered !== index) return;
      hovered = -1;
      queueFrame();
    });
    button.addEventListener('pointerup', (event) => {
      if (
        event.pointerType === 'touch' &&
        pointers.has(event.pointerId) &&
        !suppressClick
      )
        select(index);
    });
    button.addEventListener('click', (event) => {
      if (
        event instanceof PointerEvent &&
        event.pointerType === 'touch' &&
        active === index &&
        event.detail > 0
      )
        return;
      if (!suppressClick || event.detail === 0) select(index);
    });
    button.addEventListener('focus', () => {
      if (!button.matches(':focus-visible')) return;
      focused = index;
      reveal(index);
      queueFrame();
    });
    button.addEventListener('blur', () => {
      if (focused === index) {
        focused = -1;
        queueFrame();
      }
    });
    nodeLayer.append(button);
    return button;
  });

  function scaleAt(zoom: number) {
    const diameter = Math.max(
      1,
      Math.min(stage.clientWidth, stage.clientHeight) - 56,
    );
    return Math.min(1, diameter / (2 * sphereRadius)) * zoom;
  }

  function renderCamera(time = 0) {
    frame = 0;
    if (projectionDirty) {
      points = projectGraph(sphere, radius, rotation);
      for (const [index, button] of buttons.entries()) {
        const { x, y, scale, depth } = points[index];
        button.style.left = `${x}px`;
        button.style.top = `${y}px`;
        button.style.setProperty('--depth-scale', String(scale));
        button.style.setProperty(
          '--depth-order',
          String(Math.round(100 + depth * 100)),
        );
        button.style.setProperty('--depth-fraction', String((depth + 1) / 2));
      }
      for (const [edge, line] of segments) positionLine(line, edge);
      projectionDirty = false;
    }
    if (animateCamera && !reducedMotion.matches) {
      const fraction = 1 - Math.exp(-(lastFrame ? time - lastFrame : 16) / 55);
      displayedZoom += (zoom - displayedZoom) * fraction;
      animateCamera = Math.abs(zoom - displayedZoom) > 0.001;
    }
    if (!animateCamera || reducedMotion.matches) displayedZoom = zoom;
    const scale = scaleAt(displayedZoom);
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    lastWidth = width;
    lastHeight = height;
    const x = width / 2;
    const y = height / 2;
    world.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
    world.style.setProperty('--label-scale', String(1 / scale));
    world.style.setProperty('--tap', `${44 / scale}px`);
    updateLabels(width, height, scale);
    lastFrame = 0;
    if (animateCamera && !reducedMotion.matches) {
      lastFrame = time;
      frame = requestAnimationFrame(renderCamera);
    }
  }

  function updateLabels(width: number, height: number, scale: number) {
    const markers = points.map((point, index) => {
      const dotX = width / 2 + point.x * scale;
      const dotY = height / 2 + point.y * scale;
      const radius = radii[index] * point.scale * scale;
      const label = labelSizes[index];
      const halfLabel = label.width / 2;
      const top = dotY + radius + 6 * scale;
      return {
        x: dotX,
        y: dotY,
        radius,
        depth: point.depth,
        label: {
          left: dotX - halfLabel,
          top,
          right: dotX + halfLabel,
          bottom: top + label.height,
        },
      };
    });
    const rotating = stage.classList.contains('is-rotating');
    const preferred = [focused, rotating ? -1 : hovered, active].filter(
      (index) => index >= 0,
    );
    const opacities = graphLabelOpacities(
      markers,
      { width, height },
      preferred,
    );
    buttons.forEach((button, index) =>
      button.style.setProperty('--label-opacity', opacities[index].toFixed(4)),
    );
  }

  function refreshCamera(smooth = false) {
    animateCamera = smooth;
    queueFrame();
  }

  function queueFrame() {
    if (!frame) frame = requestAnimationFrame(renderCamera);
  }

  function reveal(index: number) {
    const { clientWidth: width, clientHeight: height } = stage;
    const scale = scaleAt(zoom);
    const { x, y, depth } = points[index];
    if (
      Math.abs(x) * scale > width / 2 - 52 ||
      Math.abs(y) * scale > height / 2 - 76 ||
      depth < 0
    ) {
      setRotation(faceSpherePoint(sphere[index]));
    }
  }

  function setRotation(next: GraphRotation) {
    rotation = next;
    projectionDirty = true;
    queueFrame();
  }

  function rotate(dx: number, dy: number) {
    if (sphere.length > 1) setRotation(rotateSphere(rotation, dx, dy));
  }

  function adjustZoom(factor: number, smooth = true) {
    zoom = Math.min(3.2, Math.max(0.3, zoom * factor));
    refreshCamera(smooth);
  }

  function positionLine(line: SVGLineElement, edge: number) {
    const [first, second] = graph.edges[edge];
    const a = points[first];
    const b = points[second];
    line.setAttribute('x1', String(a.x));
    line.setAttribute('y1', String(a.y));
    line.setAttribute('x2', String(b.x));
    line.setAttribute('y2', String(b.y));
    line.style.opacity = String(
      0.22 + (0.78 * (Math.min(a.depth, b.depth) + 1)) / 2,
    );
  }

  function drawLines(emphasis: number[]) {
    const selected = graph.nodes[active];
    const definitionEdges = adjacency[active].filter(({ node }) => {
      const other = graph.nodes[node];
      return (
        selected.definingTags?.includes(other.id) ||
        other.definingTags?.includes(selected.id)
      );
    });
    const visible = new Set([
      ...overviewEdges,
      ...adjacency[active]
        .filter(({ edge }) => shownEdges.has(edge))
        .slice(0, 8)
        .map(({ edge }) => edge),
      ...definitionEdges.map(({ edge }) => edge),
    ]);
    segments.clear();
    for (const edge of visible) {
      const [first, second, shared] = graph.edges[edge];
      const fromFocus = first === active || second === active;
      const strength = Math.min(emphasis[first], emphasis[second]);
      const line = document.createElementNS(svgNamespace, 'line');
      positionLine(line, edge);
      line.setAttribute(
        'stroke-width',
        String(0.65 + Math.sqrt(shared / maxPhotoCount)),
      );
      line.setAttribute(
        'stroke-opacity',
        String(fromFocus ? 0.92 : 0.48 + strength * 0.32),
      );
      line.classList.toggle('is-connected', fromFocus);
      line.classList.toggle('is-geography', placeEdges.has(edge));
      segments.set(edge, line);
    }
    lines.replaceChildren(...segments.values());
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
      reveal(index);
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
    drawLines(emphasis);
    queueFrame();
    kind.textContent = graphNodeLabel(node.kind);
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
    around.hidden = !graph.limited || graph.around === node.id;
    around.href = graphNeighborhoodHref(node.id);
    if (pageContext) pageContext.hidden = node.id === graph.around;
    const group = memberGroup.get(index) ?? [];
    const members = adjacency[index].filter(({ node }) => group.includes(node));
    const directPlaces = adjacency[index].filter(({ edge }) =>
      placeEdges.has(edge),
    );
    geography.hidden = !directPlaces.length;
    places.replaceChildren(
      ...directPlaces.map(({ node: other }) =>
        neighborButton(
          other,
          node.parentPlace === graph.nodes[other].id ? 'Within' : 'Contains',
        ),
      ),
    );
    const neighbors = adjacency[index]
      .filter(
        ({ node, edge }) =>
          shownEdges.has(edge) &&
          !group.includes(node) &&
          !placeEdges.has(edge),
      )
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
    connections.hidden =
      !!(members.length || directPlaces.length) && !neighbors.length;
    disconnected.hidden = !!(
      members.length ||
      neighbors.length ||
      directPlaces.length
    );
    neighborList.replaceChildren(...neighbors.map(connection));
    if (remember) {
      const url = new URL(window.location.href);
      url.searchParams.set('focus', node.id);
      if (graph.around) url.searchParams.set('around', graph.around);
      history.replaceState(history.state, '', url);
    }
  }

  const pointers = new Map<number, { x: number; y: number }>();
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || pointers.size > 1) return;
    if (!pointers.size) {
      suppressClick = false;
      zoom = displayedZoom;
      refreshCamera();
    } else {
      suppressClick = true;
    }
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
    if (!stage.hasPointerCapture(event.pointerId))
      stage.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, next);
    suppressClick = true;
    stage.classList.add('is-rotating');
    if (other) {
      const before = Math.hypot(other.x - current.x, other.y - current.y);
      const after = Math.hypot(other.x - next.x, other.y - next.y);
      if (before && after) adjustZoom(after / before, false);
    } else {
      rotate(dx * 0.006, dy * 0.006);
    }
  });
  function finishPointer(event: PointerEvent) {
    if (!pointers.delete(event.pointerId) || pointers.size) return;
    if (stage.classList.contains('is-rotating')) {
      stage.classList.remove('is-rotating');
      queueFrame();
    }
  }
  window.addEventListener('pointerup', finishPointer);
  window.addEventListener('pointercancel', finishPointer);
  stage.addEventListener('lostpointercapture', (event) => {
    if (event.target === stage) finishPointer(event);
  });
  stage.addEventListener(
    'wheel',
    (event) => {
      if (event.ctrlKey || event.metaKey) return;
      if (!dialog.open && document.activeElement !== stage) return;
      event.preventDefault();
      const units =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? stage.clientHeight
            : 1;
      adjustZoom(Math.exp(-event.deltaY * units * 0.002));
    },
    { passive: false },
  );
  const directions: Record<string, [number, number] | undefined> = {
    ArrowLeft: [-0.15, 0],
    ArrowRight: [0.15, 0],
    ArrowUp: [0, -0.15],
    ArrowDown: [0, 0.15],
  };
  stage.addEventListener('keydown', (event) => {
    if (!Object.hasOwn(directions, event.key)) return;
    const direction = directions[event.key]!;
    event.preventDefault();
    if (event.target === stage) {
      rotate(...direction);
      return;
    }
    const step = direction[0] < 0 || direction[1] < 0 ? -1 : 1;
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
    zoom = openingZoom;
    setRotation(faceSpherePoint(sphere[active]));
    refreshCamera(true);
  });
  const dialog = root.querySelector<HTMLDialogElement>('[data-graph-dialog]')!;
  const expand = root.querySelector<HTMLButtonElement>('[data-graph-expand]')!;
  const collapse = root.querySelector<HTMLButtonElement>(
    '[data-graph-collapse]',
  )!;
  let pageScroll = 0;
  function openGraph() {
    pageScroll = window.scrollY;
    dialog.append(interactive);
    expand.hidden = true;
    collapse.hidden = false;
    dialog.showModal();
    collapse.focus({ preventScroll: true });
  }
  expand.addEventListener('click', openGraph);
  let exitTouch: PointerEvent | undefined;
  collapse.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch' && event.isPrimary) exitTouch = event;
  });
  collapse.addEventListener('pointerup', (event) => {
    if (
      exitTouch?.pointerId === event.pointerId &&
      Math.hypot(
        event.clientX - exitTouch.clientX,
        event.clientY - exitTouch.clientY,
      ) < 8
    )
      dialog.close();
    exitTouch = undefined;
  });
  collapse.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    dialog.before(interactive);
    collapse.hidden = true;
    expand.hidden = false;
    expand.focus({ preventScroll: true });
    window.scrollTo({ top: pageScroll, behavior: 'instant' });
    const url = new URL(window.location.href);
    if (url.searchParams.get('view') === '3d') {
      url.searchParams.delete('view');
      history.replaceState(history.state, '', url);
    }
  });
  interactive.hidden = false;
  directory.open = false;
  const labelSizes = Array.from(
    nodeLayer.querySelectorAll<HTMLElement>('.graph-node-label'),
    (label) => ({ width: label.offsetWidth, height: label.offsetHeight }),
  );
  select(initialNode, false);
  cancelAnimationFrame(frame);
  renderCamera();
  open.addEventListener('click', () => {
    history.replaceState(
      {
        ...history.state,
        graphCamera: {
          version: graph.version,
          around: graph.around,
          windowKey,
          nodeId: graph.nodes[active].id,
          zoom,
          rotation,
        },
      },
      '',
    );
  });
  new ResizeObserver(() => {
    if (stage.clientWidth !== lastWidth || stage.clientHeight !== lastHeight) {
      queueFrame();
    }
  }).observe(stage);
  if (params.get('view') === '3d') openGraph();
}
