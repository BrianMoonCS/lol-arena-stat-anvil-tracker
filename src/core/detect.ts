import { clampCropRect, initialCropRect, initialHealthCropRect, type CropRect } from "./crop";
import { locatePanel, type PanelLocation } from "./ocr-layout";

export interface CropDetection {
  rect: CropRect;
  confidence: number;
  method: "left-panel" | "collapsed-panel" | "bottom-default" | "panel-image" | "health-bar" | "health-default" | "anvil-counter" | "anvil-default" | "shard-counter" | "shard-count-text";
  edges?: StatWindowEdges;
}

export interface StatWindowEdges {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface AnvilCounterDetection extends CropDetection {
  valueRect: CropRect;
}

function luminance(image: ImageData, x: number, y: number): number {
  const index = (y * image.width + x) * 4;
  return image.data[index]! * 0.299 +
    image.data[index + 1]! * 0.587 +
    image.data[index + 2]! * 0.114;
}

function averageDarkness(image: ImageData, x: number, top: number, bottom: number): number {
  let darkPixels = 0;
  let sampled = 0;
  const step = Math.max(1, Math.floor(image.height / 240));
  for (let y = top; y < bottom; y += step) {
    if (luminance(image, x, y) < 68) darkPixels += 1;
    sampled += 1;
  }
  return sampled > 0 ? darkPixels / sampled : 0;
}

function verticalEdgeStrength(image: ImageData, x: number, top: number, bottom: number): number {
  let difference = 0;
  let sampled = 0;
  const step = Math.max(1, Math.floor(image.height / 240));
  for (let y = top; y < bottom; y += step) {
    difference += Math.abs(luminance(image, x, y) - luminance(image, x - 1, y));
    sampled += 1;
  }
  return sampled > 0 ? difference / sampled : 0;
}

function horizontalEdgeStrength(image: ImageData, y: number, left: number, right: number): number {
  let difference = 0;
  let sampled = 0;
  const step = Math.max(1, Math.floor(right / 240));
  for (let x = Math.max(1, left); x < right; x += step) {
    difference += Math.abs(luminance(image, x, y, ) - luminance(image, x, y - 1));
    sampled += 1;
  }
  return sampled > 0 ? difference / sampled : 0;
}

function findHorizontalBoundary(
  image: ImageData,
  left: number,
  right: number,
  fromY: number,
  toY: number,
): { y: number; strength: number } {
  let best = { y: fromY, strength: 0 };
  for (let y = Math.max(1, fromY); y < Math.min(image.height, toY); y += 1) {
    const strength = horizontalEdgeStrength(image, y, left, right);
    if (strength > best.strength) best = { y, strength };
  }
  return best;
}

function findFirstHorizontalEdge(
  image: ImageData,
  left: number,
  right: number,
  fromY: number,
  toY: number,
): number {
  for (let y = Math.max(1, fromY); y < Math.min(image.height, toY); y += 1) {
    if (horizontalEdgeStrength(image, y, left, right) >= 8) return y;
  }
  return findHorizontalBoundary(image, left, right, fromY, toY).y;
}

function findLastGoldBorderRow(
  image: ImageData,
  left: number,
  right: number,
  fromY: number,
  toY: number,
): number | undefined {
  let lastBorderRow = -1;
  for (let y = Math.max(0, fromY); y < Math.min(image.height, toY); y += 1) {
    let borderPixels = 0;
    let sampled = 0;
    for (let x = Math.max(0, left); x < Math.min(image.width, right); x += 1) {
      const index = (y * image.width + x) * 4;
      const red = image.data[index]!;
      const green = image.data[index + 1]!;
      const blue = image.data[index + 2]!;
      const isGold = red > 85 && green > 60 && red > green * 1.02 && green > blue * 1.04;
      const isWhite = red > 165 && green > 155 && blue > 135;
      if (isGold || isWhite) borderPixels += 1;
      sampled += 1;
    }
    if (sampled > 0 && borderPixels / sampled >= 0.3) lastBorderRow = y;
  }
  return lastBorderRow < 0 ? undefined : lastBorderRow + 1;
}

function findLeftGoldBorder(
  image: ImageData,
  top: number,
  bottom: number,
  maxX: number,
): { x: number; strength: number } | undefined {
  const step = Math.max(1, Math.floor(image.height / 240));
  const columnStrengths: number[] = [];

  for (let x = 0; x < maxX; x += 1) {
    let goldPixels = 0;
    let sampled = 0;
    for (let y = top; y < bottom; y += step) {
      const index = (y * image.width + x) * 4;
      const red = image.data[index]!;
      const green = image.data[index + 1]!;
      const blue = image.data[index + 2]!;
      const isGold = red > 85 && green > 60 && red > green * 1.02 && green > blue * 1.04;
      const isWhite = red > 165 && green > 155 && blue > 135;
      if (isGold || isWhite) goldPixels += 1;
      sampled += 1;
    }
    columnStrengths.push(sampled > 0 ? goldPixels / sampled : 0);
  }

  let bestStart = -1;
  let bestStrength = 0;
  for (let x = 0; x < columnStrengths.length; x += 1) {
    if (columnStrengths[x]! < 0.3) continue;
    const strength = Math.max(columnStrengths[x]!, columnStrengths[x + 1] ?? 0);
    if (strength > bestStrength) {
      bestStart = x;
      bestStrength = strength;
    }
  }

  return bestStart < 0 ? undefined : { x: bestStart, strength: bestStrength };
}

function detectLeftStatPanel(image: ImageData): CropDetection | undefined {
  const { width, height } = image;
  const topScan = Math.floor(height * 0.03);
  const bottomScan = Math.floor(height * 0.98);
  const minX = Math.floor(width * 0.12);
  const maxX = Math.floor(width * 0.43);
  let best: { x: number; score: number; contrast: number; edge: number } | undefined;

  for (let x = minX; x <= maxX; x += 1) {
    const leftDarkness = averageDarkness(image, Math.max(1, x - 5), topScan, bottomScan);
    const rightDarkness = averageDarkness(image, Math.min(width - 1, x + 5), topScan, bottomScan);
    const contrast = leftDarkness - rightDarkness;
    const edge = verticalEdgeStrength(image, x, topScan, bottomScan);
    const score = Math.max(0, contrast) * 0.75 + Math.min(1, edge / 55) * 0.25;
    if (!best || score > best.score) best = { x, score, contrast, edge };
  }

  if (!best || best.contrast < 0.17 || best.score < 0.28) {
    return undefined;
  }

  const right = Math.min(width - 1, best.x + 2);
  const leftBorder = findLeftGoldBorder(
    image,
    topScan,
    bottomScan,
    Math.min(right, Math.floor(width * 0.1)),
  );
  const left = leftBorder ? Math.max(0, leftBorder.x - 1) : 0;
  const bottomBorder = findLastGoldBorderRow(
    image,
    left,
    right,
    Math.floor(height * 0.76),
    Math.floor(height * 0.995),
  );
  const bottomEdge = bottomBorder ?? findHorizontalBoundary(
    image,
    left,
    right,
    Math.floor(height * 0.76),
    Math.floor(height * 0.995),
  ).y;
  if (right - left < width * 0.12) return undefined;

  const expectedHeight = Math.min(height * 0.99, height * 0.685 * 1.35);
  const topSearchStart = Math.max(1, Math.floor(bottomEdge - height * 0.99));
  const topSearchEnd = Math.max(topSearchStart + 1, Math.floor(bottomEdge - height * 0.8));
  let topEdge = findFirstHorizontalEdge(image, left, right, topSearchStart, topSearchEnd);
  if (
    bottomEdge <= topEdge ||
    (bottomEdge - topEdge) / (right - left + 1) < 1.1 ||
    (bottomEdge - topEdge) / (right - left + 1) > 1.7
  ) {
    topEdge = Math.max(0, Math.round(bottomEdge - expectedHeight));
  }
  if (bottomEdge <= topEdge) return undefined;

  const topY = Math.max(0, topEdge - 1);
  const rect = clampCropRect({
    x: left / width,
    y: topY / height,
    width: Math.min(1, (right + 2 - left) / width),
    height: Math.min(1, (bottomEdge - topY) / height),
  });
  const borderConfidence = leftBorder ? Math.min(0.18, leftBorder.strength * 0.2) : 0;
  const confidence = Math.min(0.99, Math.max(0.35, best.score * 1.15 + borderConfidence));
  return {
    rect,
    confidence,
    method: "left-panel",
    edges: { left, right: right + 2, top: topY, bottom: bottomEdge },
  };
}

export function detectStatWindow(image: ImageData): CropDetection {
  const aspectRatio = image.width / image.height;
  if (aspectRatio < 1.1) {
    return {
      rect: { x: 0, y: 0, width: 1, height: 1 },
      confidence: 0.98,
      method: "panel-image",
    };
  }

  if (aspectRatio >= 2) {
    const detected = detectLeftStatPanel(image);
    if (detected) return detected;
  }

  return {
    rect: initialCropRect(image.width, image.height),
    confidence: 0.2,
    method: "bottom-default",
  };
}

/**
 * The Health bar's green. Its shading runs from about G 70 (left, dim) to G 220 (right), so
 * this tests saturation rather than brightness: pale-green scenery has G only ~1.3x R and B.
 */
function isHealthGreen(red: number, green: number, blue: number): boolean {
  return green > 60 && green > red * 1.5 && green > blue * 1.5;
}

/** The Health bar's full length (green plus empty part), in stat panel widths. */
const FULL_BAR_IN_PANEL_WIDTHS = 1.97;

export function detectHealthBar(
  image: ImageData,
  statWindow: CropRect,
): CropDetection {
  const { width, height } = image;
  const startX = Math.min(width - 1, Math.floor((statWindow.x + statWindow.width + 0.035) * width));
  const startY = Math.floor(height * 0.5);
  const rowThreshold = Math.max(20, Math.floor(width * 0.16));
  const greenRows: Array<{ y: number; count: number }> = [];

  for (let y = startY; y < Math.floor(height * 0.99); y += 1) {
    let count = 0;
    for (let x = startX; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const red = image.data[index]!;
      const green = image.data[index + 1]!;
      const blue = image.data[index + 2]!;
      if (isHealthGreen(red, green, blue)) count += 1;
    }
    if (count >= rowThreshold) greenRows.push({ y, count });
  }

  let bestRows: Array<{ y: number; count: number }> = [];
  let group: Array<{ y: number; count: number }> = [];
  for (const row of greenRows) {
    if (group.length > 0 && row.y > group[group.length - 1]!.y + 2) {
      if (group.reduce((sum, entry) => sum + entry.count, 0) > bestRows.reduce((sum, entry) => sum + entry.count, 0)) {
        bestRows = group;
      }
      group = [];
    }
    group.push(row);
  }
  if (group.reduce((sum, entry) => sum + entry.count, 0) > bestRows.reduce((sum, entry) => sum + entry.count, 0)) {
    bestRows = group;
  }

  if (bestRows.length < 3) {
    return {
      rect: initialHealthCropRect(width, height),
      confidence: 0.2,
      method: "health-default",
    };
  }

  const top = bestRows[0]!.y;
  const bottom = bestRows[bestRows.length - 1]!.y;
  const columnCounts = new Uint16Array(width);
  for (const row of bestRows) {
    for (let x = startX; x < width; x += 1) {
      const index = (row.y * width + x) * 4;
      const red = image.data[index]!;
      const green = image.data[index + 1]!;
      const blue = image.data[index + 2]!;
      if (isHealthGreen(red, green, blue)) columnCounts[x] += 1;
    }
  }

  const columnThreshold = Math.max(2, Math.floor(bestRows.length * 0.2));
  const segments: Array<{ left: number; right: number }> = [];
  let runStart = -1;
  for (let x = startX; x <= width; x += 1) {
    const active = x < width && columnCounts[x]! >= columnThreshold;
    if (active && runStart < 0) runStart = x;
    if (!active && runStart >= 0) {
      segments.push({ left: runStart, right: x - 1 });
      runStart = -1;
    }
  }

  const mergedSegments: Array<{ left: number; right: number }> = [];
  const maxTextGap = Math.floor(width * 0.12);
  for (const segment of segments) {
    const previous = mergedSegments[mergedSegments.length - 1];
    if (previous && segment.left - previous.right - 1 <= maxTextGap) {
      previous.right = segment.right;
    } else {
      mergedSegments.push({ ...segment });
    }
  }
  const bestSegment = mergedSegments.reduce<{ left: number; right: number } | undefined>(
    (best, segment) => !best || segment.right - segment.left > best.right - best.left
      ? segment
      : best,
    undefined,
  );

  if (!bestSegment || bestSegment.right - bestSegment.left < width * 0.2) {
    return {
      rect: initialHealthCropRect(width, height),
      confidence: 0.2,
      method: "health-default",
    };
  }

  const left = bestSegment.left;
  // The green only reaches as far as current health; "current / max" is centred on the whole
  // bar, so a damaged bar's text runs on over the dark empty part. The full bar is ~1.97 panel
  // widths on every capture; reaching past it only takes in the regen text ("+2.3"), which the
  // health reader drops as a separate word.
  const fullBarRight = Math.round(left + statWindow.width * width * FULL_BAR_IN_PANEL_WIDTHS);
  const right = Math.min(width - 1, Math.max(bestSegment.right, fullBarRight));
  const paddingX = Math.max(3, Math.round(width * 0.008));
  const paddingY = Math.max(2, Math.round(height * 0.012));
  const rect = clampCropRect({
    x: Math.max(0, left - paddingX) / width,
    y: Math.max(0, top - paddingY) / height,
    width: Math.min(width, right + paddingX) / width - Math.max(0, left - paddingX) / width,
    height: Math.min(height, bottom + paddingY) / height - Math.max(0, top - paddingY) / height,
  });
  const confidence = Math.min(0.99, Math.max(0.35, (right - left) / (width * 0.55)));
  return { rect, confidence, method: "health-bar" };
}

export function detectAnvilCounter(
  image: ImageData,
  statWindow: CropRect,
  healthBar: CropRect,
): AnvilCounterDetection {
  const { width, height } = image;
  const left = Math.min(width - 1, Math.floor((statWindow.x + statWindow.width + 0.025) * width));
  const right = Math.max(left + 1, Math.min(width, Math.floor((healthBar.x + healthBar.width + 0.02) * width)));
  const top = Math.floor(height * 0.025);
  const bottom = Math.max(top + 1, Math.min(height, Math.floor((healthBar.y - 0.035) * height)));
  const regionWidth = right - left;
  const regionHeight = bottom - top;
  const mask = new Uint8Array(regionWidth * regionHeight);

  for (let y = 0; y < regionHeight; y += 1) {
    for (let x = 0; x < regionWidth; x += 1) {
      const index = ((top + y) * width + left + x) * 4;
      const red = image.data[index]!;
      const green = image.data[index + 1]!;
      const blue = image.data[index + 2]!;
      // The icon is a vivid yellow-green with almost no blue; pale-green scenery has G only ~1.3x B.
      if (green > 90 && green > red * 1.18 && green > blue * 1.6) {
        mask[y * regionWidth + x] = 1;
      }
    }
  }

  const visited = new Uint8Array(mask.length);
  let best: { x: number; y: number; width: number; height: number; count: number; score: number } | undefined;
  const minPixels = Math.max(24, Math.floor(width * height * 0.00012));

  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || visited[start]) continue;
    const stack = [start];
    visited[start] = 1;
    let minX = regionWidth;
    let minY = regionHeight;
    let maxX = -1;
    let maxY = -1;
    let count = 0;

    while (stack.length > 0) {
      const current = stack.pop()!;
      const x = current % regionWidth;
      const y = Math.floor(current / regionWidth);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      count += 1;
      for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
        for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
          const nextX = x + offsetX;
          const nextY = y + offsetY;
          if (nextX < 0 || nextX >= regionWidth || nextY < 0 || nextY >= regionHeight) continue;
          const next = nextY * regionWidth + nextX;
          if (!mask[next] || visited[next]) continue;
          visited[next] = 1;
          stack.push(next);
        }
      }
    }

    const componentWidth = maxX - minX + 1;
    const componentHeight = maxY - minY + 1;
    const aspect = componentWidth / componentHeight;
    const normalizedWidth = componentWidth / width;
    const normalizedHeight = componentHeight / height;
    if (
      count < minPixels || aspect < 0.48 || aspect > 1.2 ||
      normalizedWidth < 0.02 || normalizedWidth > 0.1 ||
      normalizedHeight < 0.05 || normalizedHeight > 0.2
    ) continue;

    const relativeY = (top + minY) / height;
    const shapeScore = Math.max(0, 1 - Math.abs(aspect - 0.8) / 0.8);
    const score = count * (0.65 + shapeScore * 0.35) * (1.15 - relativeY * 0.5);
    if (!best || score > best.score) {
      best = {
        x: left + minX,
        y: top + minY,
        width: componentWidth,
        height: componentHeight,
        count,
        score,
      };
    }
  }

  if (!best) {
    const fallback = clampCropRect({
      x: statWindow.x + statWindow.width + 0.12,
      y: Math.max(0, healthBar.y - 0.24),
      width: 0.1,
      height: 0.16,
    });
    return { rect: fallback, valueRect: fallback, confidence: 0.15, method: "anvil-default" };
  }

  const iconRight = best.x + best.width;
  const iconBottom = best.y + best.height;
  const reviewRect = clampCropRect({
    x: Math.max(0, best.x - best.width * 0.12) / width,
    y: Math.max(0, best.y - best.height * 0.12) / height,
    width: Math.min(width, iconRight + best.width * 1.05) / width - Math.max(0, best.x - best.width * 0.12) / width,
    height: Math.min(height, iconBottom + best.height * 0.55) / height - Math.max(0, best.y - best.height * 0.12) / height,
  });
  const valueRect = clampCropRect({
    x: (best.x + best.width * 0.48) / width,
    y: (best.y + best.height * 0.48) / height,
    width: Math.min(width, best.width * 1.15) / width,
    height: Math.min(height, best.height * 0.62) / height,
  });
  const areaRatio = best.count / (width * height);
  const confidence = Math.min(0.96, 0.48 + Math.min(0.28, areaRatio * 140) +
    Math.max(0, 0.18 - Math.abs(best.width / best.height - 0.8) * 0.2));
  return { rect: reviewRect, valueRect, confidence, method: "anvil-counter" };
}

export interface BorderCandidate {
  /** The panel's left edge: one pixel left of the border line, as the value boxes expect. */
  left: number;
  /** Rows the border runs through (top inclusive, bottom exclusive). */
  top: number;
  bottom: number;
}

/** Brightest light-border column must stand this far above the panel's dark interior. */
const BORDER_MIN_LUMINANCE = 75;
const INTERIOR_MAX_LUMINANCE = 60;

/** The shard crystal's deep purple and magenta (lavender highlights don't pass, which is fine). */
function isShardPurple(red: number, green: number, blue: number): boolean {
  return blue > 110 && blue > green * 1.5 && red > green * 1.3;
}

/** An inventory item icon's side, in Health bar widths (the bar crop, padding included). */
const ITEM_ICON_IN_BAR_WIDTHS = 0.085;
/** Share of a shard icon's square that is deep purple; other items stay far below it. */
const SHARD_MIN_PURPLE = 0.18;

/**
 * Share of a stack-count-sized box that is bright white text, for finding the count when the
 * icon is greyed out (dead). Screenshots without an inventory have none right of the bar.
 */
const STACK_COUNT_MIN_WHITE = 0.06;

/** White stack-count text: every channel high (gold, green and red text all fail). */
const isCountWhite = (red: number, green: number, blue: number) => Math.min(red, green, blue) >= 190;

/**
 * Finds the shard's stack count when the inventory is greyed out (while dead) and the crystal
 * has lost its purple: the box right of the Health bar with the most bright white text. The
 * count is the only white number among the items. Starts half an icon past the bar, clear of
 * the white "+2.8" health regen at the bar's end.
 */
function detectGreyedShardCount(image: ImageData, barRight: number, size: number): ShardDetection | undefined {
  const { width, height } = image;
  const left = Math.min(width, barRight + Math.round(size * 0.5));
  const boxWidth = Math.round(size * 0.95);
  const boxHeight = Math.round(size * 0.62);
  const regionWidth = width - left;
  if (regionWidth < boxWidth || height < boxHeight) return undefined;

  const stride = regionWidth + 1;
  const sums = new Uint32Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    for (let x = 0; x < regionWidth; x += 1) {
      const index = (y * width + left + x) * 4;
      if (isCountWhite(image.data[index]!, image.data[index + 1]!, image.data[index + 2]!)) row += 1;
      sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1]! + row;
    }
  }
  let best = { x: 0, y: 0, density: 0 };
  for (let y = 0; y + boxHeight <= height; y += 1) {
    for (let x = 0; x + boxWidth <= regionWidth; x += 1) {
      const white = sums[(y + boxHeight) * stride + x + boxWidth]! - sums[y * stride + x + boxWidth]! -
        sums[(y + boxHeight) * stride + x]! + sums[y * stride + x]!;
      const density = white / (boxWidth * boxHeight);
      if (density > best.density) best = { x, y, density };
    }
  }
  if (best.density < STACK_COUNT_MIN_WHITE) return undefined;

  // The box sits on the text; give it a margin so the outline and edge digits stay whole.
  const boxX = left + best.x;
  const valueRect = clampCropRect({
    x: (boxX - boxWidth * 0.15) / width,
    y: (best.y - boxHeight * 0.2) / height,
    width: (boxWidth * 1.3) / width,
    height: (boxHeight * 1.4) / height,
  });
  // The icon, for the preview: the count sits over its lower right corner.
  const rect = clampCropRect({
    x: Math.max(0, boxX - size * 0.4) / width,
    y: Math.max(0, best.y - size * 0.6) / height,
    width: (size * 1.4) / width,
    height: (size * 1.3) / height,
  });
  return { rect, valueRect, density: best.density, confidence: 0.5, method: "shard-count-text" };
}

export interface ShardDetection extends CropDetection {
  valueRect: CropRect;
  /** Share of the icon square that is shard purple; for diagnostics. */
  density: number;
}

/**
 * Finds the shard item in the inventory, right of the Health bar: the item-sized square with
 * the most shard purple in it. Screenshots cropped before the inventory find nothing (the
 * purple Q ability icon sits left of the bar's end, outside the search).
 */
export function detectShardCounter(image: ImageData, healthBar: CropRect): ShardDetection | undefined {
  const { width, height } = image;
  const left = Math.min(width, Math.round((healthBar.x + healthBar.width) * width));
  const size = Math.round(healthBar.width * width * ITEM_ICON_IN_BAR_WIDTHS);
  if (size < 8 || width - left < size) return undefined;

  // Summed-area table of the purple mask, for the purple count of any square in O(1).
  const regionWidth = width - left;
  const sums = new Uint32Array((regionWidth + 1) * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    for (let x = 0; x < regionWidth; x += 1) {
      const index = (y * width + left + x) * 4;
      if (isShardPurple(image.data[index]!, image.data[index + 1]!, image.data[index + 2]!)) row += 1;
      sums[(y + 1) * (regionWidth + 1) + x + 1] = sums[y * (regionWidth + 1) + x + 1]! + row;
    }
  }
  const purpleIn = (x: number, y: number, side: number) => {
    const stride = regionWidth + 1;
    return sums[(y + side) * stride + x + side]! - sums[y * stride + x + side]! -
      sums[(y + side) * stride + x]! + sums[y * stride + x]!;
  };

  let best = { x: 0, y: 0, density: 0 };
  const step = Math.max(1, Math.floor(size / 16));
  for (let y = 0; y + size <= height; y += step) {
    for (let x = 0; x + size <= regionWidth; x += step) {
      const density = purpleIn(x, y, size) / (size * size);
      if (density > best.density) best = { x, y, density };
    }
  }
  if (best.density < SHARD_MIN_PURPLE) return detectGreyedShardCount(image, left, size);

  const iconX = left + best.x;
  const iconY = best.y;
  const rect = clampCropRect({
    x: Math.max(0, iconX - size * 0.1) / width,
    y: Math.max(0, iconY - size * 0.1) / height,
    width: (size * 1.35) / width,
    height: (size * 1.3) / height,
  });
  // The stack count is printed over the icon's lower right corner and can run past its edge.
  const valueRect = clampCropRect({
    x: (iconX + size * 0.3) / width,
    y: (iconY + size * 0.48) / height,
    width: (size * 0.95) / width,
    height: (size * 0.62) / height,
  });
  return { rect, valueRect, density: best.density, confidence: Math.min(0.95, 0.5 + best.density), method: "shard-counter" };
}

/**
 * Columns that look like the panel's left border: a thin light line (gold, grey or white, by
 * the game's lighting) with the panel's dark interior immediately to its right, running down a
 * long stretch of the image. Sandy or stone scenery is light but has no dark interior beside
 * it, and a grey border isn't "gold", which is what fooled the old colour-only search.
 * Longest runs first.
 */
export function panelBorderCandidates(image: ImageData): BorderCandidate[] {
  const { width, height } = image;
  const maxX = Math.floor(width * 0.5);
  const lum = (x: number, y: number) => luminance(image, x, y);
  const isBorder = (x: number, y: number) => {
    const edge = lum(x, y);
    if (edge < BORDER_MIN_LUMINANCE || lum(x + 1, y) >= edge) return false;
    for (let offset = 2; offset <= 4; offset += 1) {
      const inside = lum(x + offset, y);
      if (inside > INTERIOR_MAX_LUMINANCE || edge - inside < 40) return false;
    }
    return true;
  };

  // Longest vertical run per column, bridging the odd row where a divider or icon touches it.
  const maxGap = Math.max(3, Math.round(height * 0.012));
  const runs: Array<{ length: number; top: number; bottom: number }> = [];
  for (let x = 0; x < maxX; x += 1) {
    let best = { length: 0, top: 0, bottom: 0 };
    let start = -1;
    let last = -1;
    let count = 0;
    for (let y = 0; y < height; y += 1) {
      if (!isBorder(x, y)) continue;
      if (start < 0 || y - last > maxGap) {
        start = y;
        count = 0;
      }
      last = y;
      count += 1;
      if (count > best.length) best = { length: count, top: start, bottom: y + 1 };
    }
    runs.push(best);
  }

  const minRun = Math.max(20, Math.round(height * 0.12));
  const candidates: Array<BorderCandidate & { length: number }> = [];
  for (let x = 0; x < maxX; x += 1) {
    const run = runs[x]!;
    if (run.length < minRun) continue;
    // A 2-3 px border qualifies on several neighbouring columns: keep one, at its left edge.
    const previous = candidates[candidates.length - 1];
    if (previous && x - previous.left <= 4) {
      if (run.length > previous.length) Object.assign(previous, { length: run.length, top: run.top, bottom: run.bottom });
      continue;
    }
    candidates.push({ left: Math.max(0, x - 1), ...run });
  }
  return candidates
    .sort((a, b) => b.length - a.length)
    .map(({ left, top, bottom }) => ({ left, top, bottom }));
}

/** Panel widths to try when nothing else gives the scale; the rows then give the real width. */
const PANEL_WIDTH_GUESSES = [110, 150, 190, 240, 300, 380];

/** The rows found sit beside the border: the border runs down most of the bottom block. */
function borderSpansRows(border: BorderCandidate, location: PanelLocation): boolean {
  const rows = location.rows[0];
  const top = rows[4]!.center - location.pitch * 0.5;
  const bottom = rows[7]!.center + location.pitch * 0.5;
  const overlap = Math.min(bottom, border.bottom) - Math.max(top, border.top);
  return overlap >= (bottom - top) * 0.75;
}

/**
 * Finds the stat panel. Tries each left border line first (see panelBorderCandidates), keeping
 * only a result whose rows sit beside that border, since text rows alone also turn up from a
 * wrong left edge (the other column, or scenery). Then falls back to the left-edge detector,
 * for tight crops whose border is cut off. Either way the rows, scale and top/bottom borders
 * come from the text (see locatePanel), which handles cut-off borders and a collapsed top half.
 */
export function detectStatPanel(image: ImageData): CropDetection {
  const window = detectStatWindow(image);
  const attempts: Array<{ left: number; width: number; border?: BorderCandidate }> = [];
  for (const border of panelBorderCandidates(image)) {
    for (const width of PANEL_WIDTH_GUESSES) attempts.push({ left: border.left, width, border });
  }
  if (window.edges) attempts.push({ left: window.edges.left, width: window.edges.right - window.edges.left });
  for (const { left, width, border } of attempts) {
    const location = locatePanel(image, { x: left, y: 0, width, height: image.height });
    if (!location || (border && !borderSpansRows(border, location))) continue;
    const { rect } = location;
    return {
      rect: clampCropRect({
        x: rect.x / image.width,
        y: rect.y / image.height,
        width: rect.width / image.width,
        height: rect.height / image.height,
      }),
      // Four evenly spaced text rows at the panel's scale are strong evidence on their own.
      confidence: Math.max(window.confidence, 0.85),
      method: location.collapsed ? "collapsed-panel" : "left-panel",
      edges: { left: rect.x, right: rect.x + rect.width, top: rect.y, bottom: rect.y + rect.height },
    };
  }
  return window;
}
