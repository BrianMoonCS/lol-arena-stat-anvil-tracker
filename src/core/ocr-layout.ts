import { preprocessValueRegion, type PreprocessOptions } from "./ocr-preprocess";
import { normalizeStatInput } from "./output-format";
import { cropPixels, pixelLuminance, type PixelImage, type PixelRect } from "./pixels";

export interface RecognizedText {
  value: string;
  confidence: number;
}

export interface ExtractedStat extends RecognizedText {
  id: string;
  /** False when the screenshot doesn't show this stat (the panel's top half is collapsed). */
  visible: boolean;
}

export interface PanelValueRegion {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

// Right-column boxes stop at 94% of the panel width so the panel's light right border stays out.
const VALUE_BOXES: Record<string, Omit<PanelValueRegion, "id" | "width" | "height"> & {
  width: number;
  height: number;
}> = {
  healAndShieldPower: { x: 0.64, y: 0.012, width: 0.3, height: 0.095 },
  armorPenetration: { x: 0.18, y: 0.125, width: 0.35, height: 0.095 },
  // "45 | 18%" is the longest value and reaches nearer the border; with the usual 0.3 its "%"
  // was clipped and read as "7%". The border itself touches the box edges and is dropped.
  magicPenetration: { x: 0.64, y: 0.125, width: 0.34, height: 0.095 },
  omnivamp: { x: 0.64, y: 0.238, width: 0.3, height: 0.095 },
  tenacity: { x: 0.64, y: 0.352, width: 0.3, height: 0.095 },
  attackDamage: { x: 0.18, y: 0.526, width: 0.35, height: 0.095 },
  abilityPower: { x: 0.64, y: 0.526, width: 0.3, height: 0.095 },
  armor: { x: 0.18, y: 0.636, width: 0.35, height: 0.095 },
  magicResistance: { x: 0.64, y: 0.636, width: 0.3, height: 0.095 },
  attackSpeed: { x: 0.18, y: 0.752, width: 0.35, height: 0.095 },
  abilityHaste: { x: 0.64, y: 0.752, width: 0.3, height: 0.095 },
  criticalStrikeChance: { x: 0.18, y: 0.868, width: 0.35, height: 0.095 },
  movementSpeed: { x: 0.64, y: 0.868, width: 0.3, height: 0.095 },
};

export const PANEL_STAT_CELLS = [
  { id: "healAndShieldPower", row: 0, column: 1 },
  { id: "armorPenetration", row: 1, column: 0 },
  { id: "magicPenetration", row: 1, column: 1 },
  { id: "omnivamp", row: 2, column: 1 },
  { id: "tenacity", row: 3, column: 1 },
  { id: "attackDamage", row: 4, column: 0 },
  { id: "abilityPower", row: 4, column: 1 },
  { id: "armor", row: 5, column: 0 },
  { id: "magicResistance", row: 5, column: 1 },
  { id: "attackSpeed", row: 6, column: 0 },
  { id: "abilityHaste", row: 6, column: 1 },
  { id: "criticalStrikeChance", row: 7, column: 0 },
  { id: "movementSpeed", row: 7, column: 1 },
] as const;

/** Stats shown as "flat | percent"; each half is read separately and rejoined with "|". */
export const COMPOUND_STATS: ReadonlySet<string> = new Set(["armorPenetration", "magicPenetration"]);

export function getPanelValueRegions(width: number, height: number): PanelValueRegion[] {
  return PANEL_STAT_CELLS.map(({ id }) => {
    const box = VALUE_BOXES[id];
    return {
      id,
      x: Math.round(width * box.x),
      y: Math.round(height * box.y),
      width: Math.max(1, Math.round(width * box.width)),
      height: Math.max(1, Math.round(height * box.height)),
    };
  });
}

// Horizontal slice of each column where a row's value starts, used to find text rows.
const ROW_PROBE_X = { start: 0.19, end: 0.3 };
const RIGHT_ROW_PROBE_X = { start: 0.65, end: 0.76 };
const TEXT_LUMINANCE = 140;
/**
 * Row centers above the bottom row, in row pitches. The bottom block (rows 4-7) is always on
 * screen; the top block (rows 0-3) sits above a divider 1.5 pitches tall and can be collapsed.
 */
const ROW_OFFSETS_IN_PITCH = [7.47, 6.47, 5.47, 4.47, 3, 2, 1, 0];
/** Panel width (left border to right edge) in row pitches, measured on the example screenshots. */
const PANEL_WIDTH_IN_PITCH = 6.75;
/** Bottom border below the bottom row's center, and border-to-border panel heights, in pitches. */
const BOTTOM_BORDER_IN_PITCH = 0.81;
const FULL_HEIGHT_IN_PITCH = 9.07;
const COLLAPSED_HEIGHT_IN_PITCH = 4.52;

interface Band {
  top: number;
  bottom: number;
}

export interface PanelRow {
  center: number;
  height: number;
}

export interface PanelLocation {
  left: number;
  width: number;
  pitch: number;
  /** Rows 0-7 per column (left, right); the top four are undefined when the panel is collapsed. */
  rows: [Array<PanelRow | undefined>, Array<PanelRow | undefined>];
  /** The panel from its top border to its bottom border, clipped to the image. */
  rect: PixelRect;
  collapsed: boolean;
}

function textBands(image: PixelImage, left: number, right: number, top: number, bottom: number): Band[] {
  const bands: Band[] = [];
  for (let y = Math.max(0, top); y < Math.min(image.height, bottom); y += 1) {
    let bright = 0;
    for (let x = Math.max(0, left); x < Math.min(image.width, right); x += 1) {
      if (pixelLuminance(image, x, y) > TEXT_LUMINANCE) bright += 1;
    }
    // One pixel is enough: on a small capture a "1" is a one-pixel stroke, and requiring two
    // split "1.29" into slivers too short to count as a row. Stray specks still drop out below.
    if (bright < 1) continue;
    const previous = bands[bands.length - 1];
    if (previous && y - previous.bottom <= 2) previous.bottom = y;
    else bands.push({ top: y, bottom: y });
  }
  // Borders and dividers are a pixel or two tall; text rows are several pixels.
  return bands.filter((band) => band.bottom - band.top >= 3);
}

const centerOf = (band: Band) => (band.top + band.bottom) / 2;

/** The lowest run of four evenly spaced text rows: the panel's always-visible bottom block. */
function findBottomBlock(bands: Band[]): { rows: Band[]; pitch: number } | undefined {
  for (let start = bands.length - 4; start >= 0; start -= 1) {
    const rows = bands.slice(start, start + 4);
    const gaps = rows.slice(1).map((band, index) => centerOf(band) - centerOf(rows[index]!));
    const pitch = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
    const tallest = Math.max(...rows.map((band) => band.bottom - band.top + 1));
    if (gaps.every((gap) => Math.abs(gap - pitch) <= pitch * 0.15) && pitch > tallest * 1.5) {
      return { rows, pitch };
    }
  }
  return undefined;
}

/** Strongest light/dark change between rows, scanned from `from` toward `to`, across the panel. */
function findBorder(image: PixelImage, left: number, right: number, from: number, to: number): number | undefined {
  const step = from <= to ? 1 : -1;
  let best: { y: number; strength: number } | undefined;
  for (let y = from; step > 0 ? y <= to : y >= to; y += step) {
    if (y < 1 || y >= image.height) continue;
    let difference = 0;
    let sampled = 0;
    for (let x = Math.max(0, left); x < Math.min(image.width, right); x += 2) {
      difference += Math.abs(pixelLuminance(image, x, y) - pixelLuminance(image, x, y - 1));
      sampled += 1;
    }
    const strength = sampled > 0 ? difference / sampled : 0;
    if (!best || strength > best.strength) best = { y, strength };
  }
  // A weak "edge" is just texture; a real border stands out clearly.
  return best && best.strength >= 12 ? best.y : undefined;
}

/**
 * Finds the stat panel's rows inside `region` from the text itself, so it works when the panel's
 * borders are cut off by the screenshot or the top half of the panel is collapsed. The region's
 * left edge is taken as the panel's left border; scale comes from the row spacing.
 */
export function locatePanel(image: PixelImage, region: PixelRect): PanelLocation | undefined {
  const top = region.y;
  const bottom = region.y + region.height;
  let width = region.width;
  let block: { rows: Band[]; pitch: number } | undefined;
  let bands: Band[] = [];
  // The region's width may be off (the panel's right edge touches the portrait ring), so locate
  // once with it, derive the width from the row spacing, then locate again with that width.
  for (let pass = 0; pass < 2; pass += 1) {
    bands = textBands(
      image,
      Math.round(region.x + width * ROW_PROBE_X.start),
      Math.round(region.x + width * ROW_PROBE_X.end),
      top,
      bottom,
    );
    block = findBottomBlock(bands);
    if (!block) return undefined;
    width = block.pitch * PANEL_WIDTH_IN_PITCH;
  }
  const { rows: bottomRows, pitch } = block!;
  const toRow = (band: Band): PanelRow => ({ center: centerOf(band), height: band.bottom - band.top + 1 });
  const bottomCenter = centerOf(bottomRows[3]!);

  // The top block counts as shown when at least three of its rows sit where the layout puts them.
  const topRows = [0, 1, 2, 3].map((row) => {
    const expected = bottomCenter - ROW_OFFSETS_IN_PITCH[row]! * pitch;
    return bands.find((band) => Math.abs(centerOf(band) - expected) <= pitch * 0.25);
  });
  const collapsed = topRows.filter(Boolean).length < 3;
  const typicalHeight = bottomRows[0]!.bottom - bottomRows[0]!.top + 1;
  const rows: Array<PanelRow | undefined> = [
    ...topRows.map((band, row) => {
      if (collapsed) return undefined;
      // A shown block with one faint row still gets that row, at its layout position.
      return band
        ? toRow(band)
        : { center: bottomCenter - ROW_OFFSETS_IN_PITCH[row]! * pitch, height: typicalHeight };
    }),
    ...bottomRows.map(toRow),
  ];

  // The right column's text can sit a pixel off the left column's, so snap it separately.
  const left = region.x;
  const right = Math.round(region.x + width);
  const rightBands = textBands(
    image,
    Math.round(left + width * RIGHT_ROW_PROBE_X.start),
    Math.round(left + width * RIGHT_ROW_PROBE_X.end),
    top,
    bottom,
  );
  const rightRows = rows.map((row) => {
    if (!row) return undefined;
    const band = rightBands.find((candidate) => Math.abs(centerOf(candidate) - row.center) <= pitch * 0.3);
    return band ? toRow(band) : row;
  });

  // Anchor at the bottom-left corner: the bottom border is found near where the layout puts it
  // (or computed when the screenshot cuts it off), and the top follows from the panel's known
  // height. Searching for the top edge instead is easily fooled by scene or overlapping windows.
  const expectedBottom = bottomCenter + pitch * BOTTOM_BORDER_IN_PITCH;
  const foundBottom = findBorder(image, left, right, Math.round(bottomCenter + pitch * 0.45), Math.round(bottomCenter + pitch * 1.1));
  const bottomBorder = foundBottom !== undefined && Math.abs(foundBottom - expectedBottom) <= pitch * 0.25
    ? foundBottom
    : expectedBottom;
  const panelHeight = pitch * (collapsed ? COLLAPSED_HEIGHT_IN_PITCH : FULL_HEIGHT_IN_PITCH);
  const rectTop = Math.max(0, Math.round(bottomBorder - panelHeight));
  const rectBottom = Math.min(image.height, Math.round(bottomBorder));
  return {
    left,
    width,
    pitch,
    rows: [rows, rightRows],
    rect: { x: left, y: rectTop, width: Math.min(image.width - left, right - left), height: rectBottom - rectTop },
    collapsed,
  };
}

/** Value boxes in image pixels, for the rows the screenshot shows. */
export function panelValueRegions(location: PanelLocation): PanelValueRegion[] {
  const regions: PanelValueRegion[] = [];
  // A compound row's "|" runs taller than its digits and can set the row's measured height
  // (22 px against 14 px digits). A box padded from that is so tall that the digits fall
  // under the preprocessor's minimum-height cut, so size every box from the typical row.
  const heights = location.rows.flat().filter((row): row is PanelRow => !!row).map((row) => row.height).sort((a, b) => a - b);
  const typicalHeight = heights[Math.floor((heights.length - 1) / 2)]!;
  for (const { id, row, column } of PANEL_STAT_CELLS) {
    const panelRow = location.rows[column][row];
    if (!panelRow) continue;
    const box = VALUE_BOXES[id]!;
    const textHeight = Math.min(panelRow.height, Math.round(typicalHeight * 1.15));
    // Generous room above and below so a row that is off by a few pixels never clips the
    // text against the box edge (shapes touching an edge are dropped as portrait frame).
    // Rows are ~2.3 text heights apart, so this still stays clear of neighbouring rows.
    const padding = Math.max(3, Math.round(textHeight * 0.6));
    const top = Math.round(panelRow.center - textHeight / 2) - padding;
    regions.push({
      id,
      x: Math.round(location.left + box.x * location.width),
      y: top,
      width: Math.max(1, Math.round(box.width * location.width)),
      height: textHeight + padding * 2,
    });
  }
  return regions;
}

export function normalizeOcrText(value: string): string {
  return value
    .replace(/[\s,]/g, "")
    .replace(/[^\d.%|+-]/g, "");
}

export function parseAnvilCount(
  reading: RecognizedText,
  minimumConfidence = 0.55,
): RecognizedText | undefined {
  const value = reading.value.replace(/\s/g, "");
  if (!/^\d{1,3}$/.test(value) || reading.confidence < minimumConfidence) {
    return undefined;
  }
  return { value, confidence: reading.confidence };
}

/**
 * Reads the shard item's stack count, the number printed on its inventory icon (e.g. "215").
 * Same clean-ups and vote as the Anvil count, with room for a fourth digit.
 */
export async function readShardValue(
  source: PixelImage,
  region: PixelRect,
  recognize: PixelRecognizer,
): Promise<RecognizedText> {
  return readAnvilValue(source, region, recognize, 4, true);
}

/** A shard stack count read well enough to use, or undefined. */
export function parseShardCount(reading: RecognizedText, minimumConfidence = 0.55): RecognizedText | undefined {
  const value = reading.value.replace(/\s/g, "");
  if (!/^\d{1,4}$/.test(value) || reading.confidence < minimumConfidence) return undefined;
  return { value, confidence: reading.confidence };
}

/** Characters in the health bar text, e.g. "2870 / 3160". */
export const HEALTH_CHARACTERS = "0123456789/";

/**
 * Parses health bar text into max health, the stat being tracked (current health drops
 * with damage). Rejects anything that isn't exactly "current / max" with current <= max.
 */
export function parseHealth(reading: RecognizedText): RecognizedText | undefined {
  const match = /^(\d{1,5})\/(\d{1,5})$/.exec(reading.value.replace(/\s/g, ""));
  if (!match || Number(match[1]) > Number(match[2])) return undefined;
  return { value: match[2]!, confidence: reading.confidence };
}

/** Stats shown as percentages in the stat panel. */
const PERCENT_PANEL_STATS = new Set(["healAndShieldPower", "omnivamp", "tenacity", "criticalStrikeChance"]);

/**
 * Whether a read value has the shape its stat always has: "12%" for percent stats, "1.34"
 * for Attack Speed, "32|23%" for compound stats, and a whole number otherwise. A broken read
 * such as a lone "%" fails this and is flagged instead of passing as a value.
 */
export function isPlausibleStat(id: string, value: string): boolean {
  if (COMPOUND_STATS.has(id)) return /^\d+\|\d+%$/.test(value);
  if (PERCENT_PANEL_STATS.has(id)) return /^\d+%$/.test(value);
  if (id === "attackSpeed") return /^\d+\.\d{2}$/.test(value);
  return /^\d+$/.test(value);
}

export type PixelRecognizer = (image: PixelImage) => Promise<RecognizedText>;

/** Reads max health from the health bar crop. `recognize` must allow HEALTH_CHARACTERS. */
export async function readHealth(
  source: PixelImage,
  region: PixelRect,
  recognize: PixelRecognizer,
): Promise<RecognizedText | undefined> {
  const [text] = preprocessValueRegion(source, region, { wordGap: 2.5, textSignal: "white", splitVerticalLines: true });
  return parseHealth(await recognize(text!));
}

/** Reads one value box: isolates its text, reads each part, and rejoins compound halves with "|". */
export async function readValueRegion(
  source: PixelImage,
  region: PixelRect,
  recognize: PixelRecognizer,
  compound = false,
  options: PreprocessOptions = {},
): Promise<RecognizedText> {
  const parts = preprocessValueRegion(source, region, { ...options, compound });
  const readings: RecognizedText[] = [];
  // One Tesseract worker handles one image at a time, so read the parts in order.
  for (const part of parts) readings.push(await recognize(part));
  return {
    value: readings.map((reading) => normalizeOcrText(reading.value)).join("|"),
    confidence: Math.max(0, Math.min(1, ...readings.map((reading) => reading.confidence))),
  };
}

/**
 * Ways to isolate the Anvil count's digits. Each fails on a different capture: plain
 * thresholding takes in the icon's light frame as one more digit ("6" as "61"); dropping
 * shapes on the box edge loses a "1" that touches it; whiteness alone or a high threshold
 * thins digits anti-aliased into the green icon. They rarely fail on the same capture.
 */
const ANVIL_READS: PreprocessOptions[] = [
  {},
  { dropEdgeShapes: true },
  { textSignal: "white", minThreshold: 150 },
  { minThreshold: 170 },
];

/**
 * Reads the Anvil count by majority over several clean-ups of its value box (ANVIL_READS).
 * Only well-formed counts vote; a tie goes to the more confident side. A count only one read gave,
 * while others disagree, comes back with low confidence so the user is asked to check it.
 */
export async function readAnvilValue(
  source: PixelImage,
  region: PixelRect,
  recognize: PixelRecognizer,
  maxDigits = 3,
  leadingDigitsMayDrop = false,
): Promise<RecognizedText> {
  const readings: RecognizedText[] = [];
  for (const options of ANVIL_READS) {
    readings.push(await readValueRegion(source, region, recognize, false, options));
  }
  return voteCount(readings, maxDigits, leadingDigitsMayDrop);
}

/**
 * The majority count among several reads of one box (see readAnvilValue). With
 * leadingDigitsMayDrop, a read that is the tail of a longer, at-least-as-confident read
 * ("15" beside "215") votes for the longer one: the shard's first digit sits over its
 * bright crystal, and clean-ups that keep the crystal lose that digit.
 */
export function voteCount(readings: RecognizedText[], maxDigits = 3, leadingDigitsMayDrop = false): RecognizedText {
  const isCount = new RegExp(`^\\d{1,${maxDigits}}$`);
  const counts = readings.filter((reading) => isCount.test(reading.value));
  if (counts.length === 0) return readings[0] ?? { value: "", confidence: 0 };
  const votes = new Map<string, RecognizedText[]>();
  for (const reading of counts) votes.set(reading.value, [...(votes.get(reading.value) ?? []), reading]);
  const best = (group: RecognizedText[]) => Math.max(...group.map((reading) => reading.confidence));
  if (leadingDigitsMayDrop) {
    // Shortest first, so "5" can join "15", which then joins "215".
    for (const value of [...votes.keys()].sort((a, b) => a.length - b.length)) {
      const group = votes.get(value)!;
      const longer = [...votes.entries()]
        .filter(([candidate, agreeing]) =>
          candidate.length > value.length && candidate.endsWith(value) && best(agreeing) >= best(group))
        .sort((a, b) => best(b[1]) - best(a[1]))[0];
      if (!longer) continue;
      longer[1].push(...group);
      votes.delete(value);
    }
  }
  // Most votes wins; a tie goes to the side read more confidently (anvil31.png: the two
  // clean-ups that lose a thin final "1" read "3" at 80%, the two that keep it "31" at 96%).
  const [value, agreeing] = [...votes.entries()].reduce((top, entry) =>
    entry[1].length > top[1].length || (entry[1].length === top[1].length && best(entry[1]) > best(top[1])) ? entry : top);
  const confidence = best(agreeing);
  const contested = agreeing.length === 1 && counts.length > 1;
  return { value, confidence: contested ? Math.min(confidence, 0.5) : confidence };
}

/**
 * Reads all 13 tracked stats from a screenshot. `region` is where to look for the stat panel
 * (the detected or user-adjusted crop). Stats the screenshot doesn't show come back empty
 * with visible: false. If no panel rows are found, falls back to the fixed annotated boxes.
 */
export async function extractPanelStats(
  image: PixelImage,
  region: PixelRect,
  recognize: PixelRecognizer,
): Promise<ExtractedStat[]> {
  const location = locatePanel(image, region);
  const regions = location
    ? panelValueRegions(location)
    : getPanelValueRegions(region.width, region.height)
      .map((box) => ({ ...box, x: box.x + region.x, y: box.y + region.y }));
  const results: ExtractedStat[] = [];
  for (const { id } of PANEL_STAT_CELLS) {
    const box = regions.find((candidate) => candidate.id === id);
    if (!box) {
      results.push({ id, value: "", confidence: 0, visible: false });
      continue;
    }
    const reading = await readValueRegion(image, box, recognize, COMPOUND_STATS.has(id), { dropEdgeShapes: true, tallMiddle: true });
    // Same repairs as typed values: a missing "%" is added and a lone "%" becomes "0%".
    const value = normalizeStatInput(id, reading.value);
    // An implausible shape means the read went wrong, whatever Tesseract's confidence says.
    const confidence = isPlausibleStat(id, value) ? reading.confidence : 0;
    results.push({ id, value, confidence, visible: true });
  }
  return results;
}
