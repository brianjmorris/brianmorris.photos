import {
  derivativeRecipe,
  watermarkPlacements,
  type WatermarkPlacement,
} from './derivative-recipe.ts';

const style = derivativeRecipe.watermark;

function anchor(placement: WatermarkPlacement, width: number, height: number) {
  const index = watermarkPlacements.indexOf(placement);
  const column = index % 3;
  const row = Math.floor(index / 3);
  const shortEdge = Math.min(width, height);
  const font = Math.min(
    shortEdge - 4,
    Math.max(9, Math.round(shortEdge * style.scale)),
  );
  const padding = Math.max(2, Math.round(shortEdge * 0.025));
  const align = (['left', 'center', 'right'] as const)[column];
  const inset = padding + font / 2;
  return {
    x: [padding, width / 2, width - padding][column],
    y: [inset, height / 2, height - inset][row],
    align,
    font,
    maxWidth: width - 2 * padding,
  };
}

export function suggestWatermark(bitmap: ImageBitmap) {
  const scale = Math.min(1, 160 / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', {
    colorSpace: 'srgb',
    willReadFrequently: true,
  });
  if (!context)
    throw new Error('This browser could not evaluate watermark placement.');
  context.drawImage(bitmap, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  const luminance = new Float32Array(width * height);
  for (let pixel = 0; pixel < luminance.length; pixel++) {
    const index = pixel * 4;
    luminance[pixel] =
      0.2126 * data[index] +
      0.7152 * data[index + 1] +
      0.0722 * data[index + 2];
  }

  let best: WatermarkPlacement = 'Bottom right';
  let lowestScore = Infinity;
  // Start at the bottom right so equally quiet regions keep a consistent default.
  for (const placement of [...watermarkPlacements].reverse()) {
    const mark = anchor(placement, bitmap.width, bitmap.height);
    context.font = `600 ${mark.font * scale}px sans-serif`;
    const textWidth = Math.min(
      mark.maxWidth * scale,
      context.measureText(style.text).width,
    );
    const x = mark.x * scale;
    const y = mark.y * scale;
    const left =
      x -
      (mark.align === 'center'
        ? textWidth / 2
        : mark.align === 'right'
          ? textWidth
          : 0);
    const radius = Math.max(2, mark.font * scale * 0.8);
    const startX = Math.max(0, Math.floor(left - 1));
    const endX = Math.min(width, Math.ceil(left + textWidth + 1));
    const startY = Math.max(0, Math.floor(y - radius));
    const endY = Math.min(height, Math.ceil(y + radius));
    let detail = 0;
    for (let row = startY; row < endY; row++) {
      for (let col = startX; col < endX; col++) {
        const index = row * width + col;
        if (col > 0)
          detail += Math.abs(luminance[index] - luminance[index - 1]);
        if (row > 0)
          detail += Math.abs(luminance[index] - luminance[index - width]);
      }
    }
    const score = detail / ((endX - startX) * (endY - startY));
    if (score < lowestScore) {
      lowestScore = score;
      best = placement;
    }
  }
  return best;
}

export function drawWatermark(
  context: OffscreenCanvasRenderingContext2D,
  placement: WatermarkPlacement,
  width: number,
  height: number,
) {
  const { x, y, align, font, maxWidth } = anchor(placement, width, height);
  context.font = `600 ${font}px sans-serif`;
  context.textAlign = align;
  context.textBaseline = 'middle';
  context.globalAlpha = style.opacity;
  context.lineJoin = 'round';
  context.lineWidth = Math.max(1, font / 7);
  context.strokeStyle = '#111';
  context.fillStyle = '#fff';
  context.strokeText(style.text, x, y, maxWidth);
  context.fillText(style.text, x, y, maxWidth);
}
