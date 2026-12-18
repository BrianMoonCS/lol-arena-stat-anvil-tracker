import "./styles.css";
import {
  cardRect,
  loadOutputFont,
  renderOutput,
  type BackgroundEntry,
  type OutputConfig,
  type SlotLayout,
} from "./core/render";
import {
  buildSlotRuns,
  DELTA_PRESETS,
  describeDelta,
  normalizeStatInput,
  type DeltaColor,
  type StatPair,
  type TextRun,
} from "./core/output-format";
import {
  clampCropRect,
  cropImageToCanvas,
  type CropRect,
} from "./core/crop";
import {
  detectAnvilCounter,
  detectHealthBar,
  detectShardCounter,
  detectStatPanel,
  type AnvilCounterDetection,
  type ShardDetection,
  type CropDetection,
} from "./core/detect";
import {
  extractPanelStats,
  HEALTH_CHARACTERS,
  parseAnvilCount,
  parseShardCount,
  readHealth,
  readAnvilValue,
  readShardValue,
  type ExtractedStat,
} from "./core/ocr-layout";
import {
  createLocalOcrWorker,
  recognizeOcrPixels,
  type LocalOcrWorker,
} from "./core/ocr-engine";
import { toPixelRect, type PixelImage } from "./core/pixels";
import {
  buildVisionPrompt,
  validateVisionResponse,
  type VisionTask,
  type VisionResult,
} from "./core/vision";
import { readOutputSheet, TOP_PANEL_STATS } from "./core/output-reader";
import { addDecimal, numberOf, shardFromSheet, sheetPair } from "./core/sheet-values";
import { embedSheetMetadata, readSheetMetadata, type SheetMetadata } from "./core/png-metadata";
import {
  deleteBackground,
  deleteImage,
  listStoredBackgrounds,
  loadImage,
  saveImage,
  loadSelectedBackgroundId,
  saveBackground,
  saveSelectedBackgroundId,
} from "./core/background-store";
import {
  loadStates,
  moveItem,
  newStateId,
  saveStates,
  stateImageKey,
  type StoredState,
} from "./core/state-store";
import { createZip } from "./core/zip";

const appElement = document.querySelector<HTMLDivElement>("#app");
if (!appElement) throw new Error("App root is missing");

type Side = "before" | "after";
type CropKind = "stats" | "health" | "anvil";
type StatSource = "panel" | "health" | "anvil" | "shard" | "manual";

const SIDES: Side[] = ["before", "after"];

/** Review rows in output order. Shard shares the anvil slot ("shard | count"). */
const STATS: Array<{ id: string; label: string; source: StatSource }> = [
  { id: "health", label: "Health", source: "health" },
  { id: "attackDamage", label: "Attack Damage", source: "panel" },
  { id: "abilityPower", label: "Ability Power", source: "panel" },
  { id: "attackSpeed", label: "Attack Speed", source: "panel" },
  { id: "armor", label: "Armor", source: "panel" },
  { id: "magicResistance", label: "Magic Resistance", source: "panel" },
  { id: "abilityHaste", label: "Ability Haste", source: "panel" },
  { id: "criticalStrikeChance", label: "Critical Strike Chance", source: "panel" },
  { id: "omnivamp", label: "Omnivamp", source: "panel" },
  { id: "armorPenetration", label: "Armor Pen | Armor Pen %", source: "panel" },
  { id: "magicPenetration", label: "Magic Pen | Magic Pen %", source: "panel" },
  { id: "movementSpeed", label: "Movement Speed", source: "panel" },
  { id: "tenacity", label: "Tenacity", source: "panel" },
  { id: "healAndShieldPower", label: "Heal and Shield Power", source: "panel" },
  { id: "fortune", label: "Fortune", source: "manual" },
  { id: "shard", label: "Shard", source: "shard" },
  { id: "anvilCount", label: "Anvil Count", source: "anvil" },
];

/** OCR confidence below this is flagged yellow for a second look. */
const LOW_CONFIDENCE = 0.75;

/** Shown on the output preview until real values have been read. */
const SAMPLE_PAIRS: Record<string, StatPair> = {
  health: { before: "5187", after: "6297" },
  attackDamage: { before: "97", after: "97" },
  abilityPower: { before: "100", after: "112" },
  attackSpeed: { before: "3.66", after: "5.48" },
  armor: { before: "550", after: "648" },
  magicResistance: { before: "577", after: "726" },
  abilityHaste: { before: "500", after: "500" },
  criticalStrikeChance: { before: "0%", after: "84%" },
  omnivamp: { before: "30%", after: "34%" },
  armorPenetration: { before: "0|0%", after: "0|0%" },
  magicPenetration: { before: "30|0%", after: "34|0%" },
  movementSpeed: { before: "367", after: "367" },
  tenacity: { before: "0%", after: "0%" },
  healAndShieldPower: { before: "0%", after: "0%" },
  fortune: { before: "2000", after: "4000" },
  shard: { before: "100%", after: "124%" },
  anvilCount: { before: "51", after: "65" },
};

interface VisionPreferences {
  enabled: boolean;
  proxyUrl: string;
  apiKey: string;
  confidenceThreshold: number;
}

const VISION_STORAGE_KEY = "stat-anvil-vision-settings-v1";

function loadVisionPreferences(): VisionPreferences {
  const defaults: VisionPreferences = {
    enabled: false,
    proxyUrl: "",
    apiKey: "",
    confidenceThreshold: 55,
  };
  try {
    const saved = localStorage.getItem(VISION_STORAGE_KEY);
    if (!saved) return defaults;
    const parsed: unknown = JSON.parse(saved);
    if (typeof parsed !== "object" || parsed === null) return defaults;
    const candidate = parsed as Partial<VisionPreferences>;
    return {
      enabled: candidate.enabled === true,
      proxyUrl: typeof candidate.proxyUrl === "string" ? candidate.proxyUrl : "",
      apiKey: typeof candidate.apiKey === "string" ? candidate.apiKey : "",
      confidenceThreshold: typeof candidate.confidenceThreshold === "number" &&
          candidate.confidenceThreshold >= 30 && candidate.confidenceThreshold <= 90
        ? candidate.confidenceThreshold
        : 55,
    };
  } catch {
    return defaults;
  }
}

/** Stats whose Before is a standing value, changed only by "Update" (After moves into it). */
const STANDING_STATS = new Set(["shard"]);

/** Stats whose Before can come from the previous output when nothing is saved for them. */
const MANUAL_STATS = ["fortune", "shard", "anvilCount"];

/**
 * Stats whose values are kept between reads, screenshots and visits; a read only replaces
 * them when it finds a value. Their two fields mean:
 * - fortune: Before is the current Fortune, After the amount it goes up by (drawn as "(+x)");
 * - shard: the shard item's stack count as the game shows it (215); the sheet shows 100 less.
 *   Before is the standing value, After a new one (blank: no change); "Update" copies After in;
 */
const STICKY_STATS = ["fortune", "shard"] as const;
type StickyId = (typeof STICKY_STATS)[number];
type StickyValues = Record<StickyId, Record<Side, string>>;
const STICKY_KEY = "stat-anvil-sticky-v1";
const isSticky = (id: string): id is StickyId => (STICKY_STATS as readonly string[]).includes(id);

function emptySticky(): StickyValues {
  return { fortune: { before: "", after: "" }, shard: { before: "", after: "" } };
}

function loadSticky(): StickyValues {
  const values = emptySticky();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STICKY_KEY) ?? "null");
    if (typeof parsed !== "object" || parsed === null) return values;
    for (const id of STICKY_STATS) {
      const saved = (parsed as Record<string, unknown>)[id];
      if (typeof saved !== "object" || saved === null) continue;
      for (const side of SIDES) {
        const value = (saved as Record<string, unknown>)[side];
        if (typeof value === "string") values[id][side] = value;
      }
    }
  } catch {
    // Unreadable storage starts empty.
  }
  return values;
}

function saveSticky(values: StickyValues): void {
  try {
    localStorage.setItem(STICKY_KEY, JSON.stringify(values));
  } catch {
    // Without storage the values last until the page is closed.
  }
}

const LAYOUT_STORAGE_KEY = "stat-anvil-layout-v1";

/** Per-background slot layouts the user adjusted, keyed by background id. */
function loadLayoutOverrides(): Record<string, SlotLayout[]> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY) ?? "null");
    return typeof parsed === "object" && parsed !== null ? parsed as Record<string, SlotLayout[]> : {};
  } catch {
    return {};
  }
}

function saveLayoutOverrides(overrides: Record<string, SlotLayout[]>): void {
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // Without storage, layout tweaks last until the page is closed.
  }
}

const PREVIOUS_OUTPUT_KEY = "stat-anvil-previous-output-v1";
/** IndexedDB key of the previous output's image, shown as a preview. */
const PREVIOUS_IMAGE_KEY = "previous-output";

/** The After values of the last output, used for Before stats a collapsed panel hides. */
interface PreviousOutput {
  savedAt: number;
  source: "download" | "clear" | "upload" | "reset" | "store";
  values: Record<string, string>;
}

function loadPreviousOutput(): PreviousOutput | undefined {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PREVIOUS_OUTPUT_KEY) ?? "null");
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const candidate = parsed as Partial<PreviousOutput>;
    if (typeof candidate.savedAt !== "number" || typeof candidate.values !== "object" || candidate.values === null) {
      return undefined;
    }
    return candidate as PreviousOutput;
  } catch {
    return undefined;
  }
}

function savePreviousOutput(previous: PreviousOutput): void {
  try {
    localStorage.setItem(PREVIOUS_OUTPUT_KEY, JSON.stringify(previous));
  } catch {
    // Without storage the previous output lasts until the page is closed.
  }
}

function colorCss(color: DeltaColor): string {
  if (color.kind === "none") {
    // A slashed circle: the change is hidden.
    return "linear-gradient(135deg, transparent 44%, #ef5f57 44% 56%, transparent 56%), #0c0e0f";
  }
  return color.kind === "solid" ? color.color : `linear-gradient(${color.top}, ${color.bottom})`;
}

function query<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
}

const sideLabel = (side: Side) => (side === "before" ? "Before" : "After");

function dropZoneMarkup(side: Side): string {
  const label = side.toUpperCase();
  return `
    <div class="drop-zone" data-side="${side}" tabindex="0" role="button" aria-label="${label} screenshot: paste, drop or choose an image">
      <div class="drop-zone-head">
        <span class="drop-zone-label">${label}</span>
        <span class="drop-zone-target">PASTE TARGET</span>
      </div>
      <img class="drop-zone-image" alt="${label} screenshot" hidden />
      <div class="drop-zone-empty">
        <span class="drop-zone-key">Ctrl + V</span>
        <span>Paste, drop, or <button class="choose-file" type="button">choose a file</button></span>
      </div>
      <input class="drop-zone-file" type="file" accept="image/*" hidden />
    </div>`;
}

function cropPreviewMarkup(side: Side): string {
  return `
    <figure class="crop-preview" data-side="${side}">
      <figcaption>${side.toUpperCase()} <span class="detection-status" data-side="${side}"></span></figcaption>
      <div class="crop-preview-body">
        <canvas class="crop-canvas" data-kind="stats" data-side="${side}" aria-label="${sideLabel(side)} stat window crop"></canvas>
        <div class="crop-preview-side">
          <span class="crop-caption">HEALTH BAR</span>
          <canvas class="crop-canvas" data-kind="health" data-side="${side}" aria-label="${sideLabel(side)} health bar crop"></canvas>
          <span class="crop-caption">ANVIL COUNT</span>
          <canvas class="crop-canvas" data-kind="anvil" data-side="${side}" aria-label="${sideLabel(side)} anvil count crop"></canvas>
          <div class="crop-shard" data-side="${side}" hidden>
            <span class="crop-caption">SHARD</span>
            <canvas class="crop-canvas" data-kind="shard" data-side="${side}" aria-label="${sideLabel(side)} shard count crop"></canvas>
          </div>
        </div>
      </div>
    </figure>`;
}

function cropEditorMarkup(side: Side): string {
  return `
    <div class="crop-editor-card" data-side="${side}">
      <div class="crop-editor-toolbar">
        <span class="crop-editor-label">${side.toUpperCase()}</span>
        <div class="segmented" data-side="${side}" role="group" aria-label="${sideLabel(side)} crop to adjust">
          <button class="crop-kind-button" type="button" data-kind="stats" aria-pressed="true">Stat window</button>
          <button class="crop-kind-button" type="button" data-kind="health" aria-pressed="false">Health bar</button>
          <button class="crop-kind-button" type="button" data-kind="anvil" aria-pressed="false">Anvil count</button>
        </div>
        <button class="ghost-button reset-crop" type="button" data-side="${side}">Reset</button>
      </div>
      <div class="crop-editor" data-side="${side}">
        <img class="crop-source" alt="${sideLabel(side)} screenshot with crop boxes" />
        <div class="crop-selection" data-kind="stats" aria-hidden="true"></div>
        <div class="crop-selection" data-kind="health" aria-hidden="true"></div>
        <div class="crop-selection" data-kind="anvil" aria-hidden="true"></div>
      </div>
    </div>`;
}

async function initialize(): Promise<void> {
  const app = appElement!;
  const configUrl = `${import.meta.env.BASE_URL}config/output-config.json`;
  const config = await fetch(configUrl).then((response) => {
    if (!response.ok) throw new Error("Could not load background configuration");
    return response.json() as Promise<OutputConfig>;
  });

  app.innerHTML = `
  <main class="app">
    <header class="topbar">
      <div class="wordmark"><span class="wordmark-mark" aria-hidden="true">SA</span>Stat Anvil Tracker</div>
      <span class="topbar-note">Before → After stat sheet for League of Legends</span>
    </header>

    <section class="states-bar" aria-label="Stored states">
      <div id="state-list" class="state-list">
        <button id="state-new" class="state-tile state-new" type="button" aria-pressed="true" title="Work on a new stat sheet">
          <span class="background-upload-plus" aria-hidden="true">+</span>
          <span>New</span>
        </button>
      </div>
      <div class="states-actions">
        <button id="save-all-states" class="ghost-button" type="button" title="Save every stored stat sheet as 1.png, 2.png, … in a folder">Save all</button>
        <button id="delete-all-states" class="ghost-button danger-button" type="button" title="Delete every stored state">Delete all</button>
      </div>
    </section>

    <figure id="state-output" class="state-output" hidden>
      <figcaption id="state-output-caption"></figcaption>
      <img alt="The stat sheet stored in this state" />
    </figure>

    <section class="step" aria-labelledby="step-input-title">
      <div class="step-head">
        <span class="step-number">1</span>
        <div class="step-titles">
          <h2 id="step-input-title">Screenshots</h2>
          <p>Paste with Ctrl+V into the highlighted slot; the next paste goes to the other one.</p>
        </div>
        <div class="step-actions">
          <button id="load-example-pair" class="ghost-button" type="button">Load example pair</button>
          <button id="clear-screenshots" class="ghost-button" type="button">Clear</button>
        </div>
      </div>
      <div class="drop-grid">
        ${dropZoneMarkup("before")}
        ${dropZoneMarkup("after")}
      </div>
    </section>

    <section id="review" class="step" aria-labelledby="step-review-title" hidden>
      <div class="step-head">
        <span class="step-number">2</span>
        <div class="step-titles">
          <h2 id="step-review-title">Review</h2>
          <p>Check the crops and the values read from them. Edit any value to correct it.</p>
        </div>
        <div class="step-actions">
          <span id="review-status" class="status-pill" role="status">Waiting</span>
          <button id="reset-values" class="ghost-button" type="button" title="Start fresh: Fortune goes back to 0, Shard is cleared, and values filled from your previous output become 0">Reset</button>
        </div>
      </div>
      <progress id="ocr-progress" class="ocr-progress" max="1" value="0" hidden></progress>
      <div class="crop-previews">
        ${cropPreviewMarkup("before")}
        ${cropPreviewMarkup("after")}
      </div>
      <details class="disclosure adjust-crops">
        <summary>Crops look off? Adjust them</summary>
        <p class="disclosure-note">Pick a crop, then drag its box to move it or drag on the image to draw a new one. Values are re-read when you let go.</p>
        <div class="crop-editors">
          ${cropEditorMarkup("before")}
          ${cropEditorMarkup("after")}
        </div>
      </details>
      <div id="previous-output" class="previous-output" hidden>
        <button id="previous-output-preview" class="previous-output-thumb" type="button" hidden aria-label="View the previous output">
          <img alt="" />
        </button>
        <span id="previous-output-message"></span>
        <label class="ghost-button previous-output-upload">
          <input id="previous-output-file" type="file" accept="image/*" hidden />
          <span id="previous-output-button">Upload previous PNG</span>
        </label>
      </div>
      <div class="stat-table" role="table" aria-label="Detected stats">
        <div class="stat-row stat-header" role="row">
          <span role="columnheader">Stat</span>
          <span role="columnheader">Before</span>
          <span role="columnheader">After</span>
          <span role="columnheader">Change</span>
          <span role="columnheader" class="visually-hidden">Color</span>
        </div>
        <div id="stat-rows" role="rowgroup"></div>
      </div>
      <div class="legend">
        <span><i class="legend-swatch is-missing"></i>Missing: enter it</span>
        <span><i class="legend-swatch is-low"></i>Double-check: low confidence</span>
        <span><i class="legend-swatch is-previous"></i>From your previous output</span>
      </div>
    </section>

    <section class="step" aria-labelledby="step-output-title">
      <div class="step-head">
        <span class="step-number">3</span>
        <div class="step-titles">
          <h2 id="step-output-title">Output</h2>
          <p>Pick a background. Uploaded backgrounds are saved in this browser.</p>
        </div>
      </div>
      <div class="background-picker" role="group" aria-label="Background">
        <label class="background-upload">
          <input id="background-upload" type="file" accept="image/*" multiple hidden />
          <span class="background-upload-plus" aria-hidden="true">+</span>
          <span>Upload</span>
        </label>
      </div>
      <div class="canvas-frame">
        <span id="sample-badge" class="sample-badge">SAMPLE DATA</span>
        <canvas id="result-canvas" aria-label="Generated stat image"></canvas>
        <div id="layout-overlay" class="layout-overlay" hidden></div>
      </div>
      <div class="output-actions">
        <span id="state-note" class="state-note" hidden></span>
        <button id="layout-reset" class="ghost-button" type="button" hidden>Reset layout</button>
        <button id="layout-toggle" class="ghost-button" type="button" aria-pressed="false">Adjust layout</button>
        <button id="store-state" class="ghost-button" type="button" hidden>Store</button>
        <button id="download-button" class="primary-button" type="button">Download PNG</button>
      </div>
      <p id="layout-hint" class="disclosure-note" hidden>Drag a box to move a line; drag its corner to resize. Changes are saved for this background.</p>
    </section>

    <dialog id="previous-output-dialog" class="image-dialog" aria-label="Previous output">
      <form method="dialog" class="image-dialog-bar">
        <span>Previous output</span>
        <button class="ghost-button" type="submit">Close</button>
      </form>
      <img alt="The previous stat sheet these values came from" />
    </dialog>

    <div id="delta-color-popover" class="color-popover" popover>
      <span class="color-popover-title">Change color</span>
      <div class="color-presets">
        <button class="color-chip" type="button" data-preset="green"><i style="background:${colorCss(DELTA_PRESETS.green)}"></i>Green</button>
        <button class="color-chip" type="button" data-preset="red"><i style="background:${colorCss(DELTA_PRESETS.red)}"></i>Red</button>
        <button class="color-chip" type="button" data-preset="purple"><i style="background:${colorCss(DELTA_PRESETS.purple)}"></i>Purple</button>
        <button class="color-chip" type="button" data-preset="none" title="Leave this stat's (+X) off the sheet"><i style="background:${colorCss(DELTA_PRESETS.none)}"></i>Hide change</button>
      </div>
      <label class="color-custom">Custom <input id="delta-color-custom" type="color" value="#00ff18" /></label>
    </div>

    <section class="step" aria-labelledby="step-swap-title">
      <div class="step-head">
        <span class="step-number" aria-hidden="true">⇄</span>
        <div class="step-titles">
          <h2 id="step-swap-title">Swap background on a stat sheet</h2>
          <p>Upload a finished stat sheet PNG; its values, changes and colours are redrawn on the background you pick.</p>
        </div>
        <div class="step-actions">
          <label class="ghost-button file-button">
            <input id="swap-file" type="file" accept="image/png,image/*" hidden />
            <span>Upload stat sheet</span>
          </label>
        </div>
      </div>
      <p id="swap-message" class="disclosure-note" hidden></p>
      <div id="swap-body" class="swap-body" hidden>
        <div id="swap-backgrounds" class="background-picker" role="group" aria-label="Background for the swapped sheet"></div>
        <div class="canvas-frame">
          <canvas id="swap-canvas" aria-label="Stat sheet on the new background"></canvas>
          <img id="swap-original" class="swap-original" alt="" />
        </div>
        <div class="output-actions swap-actions">
          <label class="swap-blend">
            <span>Original</span>
            <input id="swap-blend" type="range" min="0" max="100" value="100" aria-label="Blend between the original sheet and the new one" />
            <span>New</span>
          </label>
          <button id="swap-download" class="primary-button" type="button">Download PNG</button>
        </div>
      </div>
    </section>

    <details class="disclosure advanced">
      <summary>Advanced: vision fallback</summary>
      <div class="vision-panel">
        <label class="toggle-row">
          <input id="vision-enabled" type="checkbox" />
          <span>Send low-confidence values to a vision proxy (off by default)</span>
        </label>
        <div id="vision-settings" class="vision-fields" hidden>
          <label>Proxy URL
            <input id="vision-proxy-url" type="url" placeholder="https://your-worker.example/extract" autocomplete="url" />
          </label>
          <label>Bring-your-own key (optional)
            <input id="vision-api-key" type="password" autocomplete="off" />
          </label>
          <label>Fallback below confidence <output id="vision-confidence-value">55%</output>
            <input id="vision-confidence" type="range" min="30" max="90" value="55" />
          </label>
          <p class="disclosure-note">The key is stored in this browser and sent only to the configured proxy.</p>
        </div>
        <span id="vision-status" class="disclosure-note" role="status">Disabled</span>
      </div>
    </details>
  </main>`;

  const outputCanvas = query<HTMLCanvasElement>(app, "#result-canvas");
  const backgroundPicker = query<HTMLDivElement>(app, ".background-picker");
  const backgroundUploadInput = query<HTMLInputElement>(app, "#background-upload");
  const layoutToggle = query<HTMLButtonElement>(app, "#layout-toggle");
  const layoutReset = query<HTMLButtonElement>(app, "#layout-reset");
  const layoutHint = query<HTMLParagraphElement>(app, "#layout-hint");
  const layoutOverlay = query<HTMLDivElement>(app, "#layout-overlay");
  // Slot positions are relative to the card, so the layout boxes cover just the card.
  {
    const card = cardRect(config);
    const { width, height } = config.output;
    layoutOverlay.style.inset = [
      card.y / height,
      (width - card.x - card.width) / width,
      (height - card.y - card.height) / height,
      card.x / width,
    ].map((fraction) => `${fraction * 100}%`).join(" ");
  }
  const colorPopover = query<HTMLDivElement>(app, "#delta-color-popover");
  const swapFile = query<HTMLInputElement>(app, "#swap-file");
  const swapMessage = query<HTMLParagraphElement>(app, "#swap-message");
  const swapBody = query<HTMLDivElement>(app, "#swap-body");
  const swapBackgrounds = query<HTMLDivElement>(app, "#swap-backgrounds");
  const swapCanvas = query<HTMLCanvasElement>(app, "#swap-canvas");
  const swapDownload = query<HTMLButtonElement>(app, "#swap-download");
  const swapOriginal = query<HTMLImageElement>(app, "#swap-original");
  const swapBlend = query<HTMLInputElement>(app, "#swap-blend");
  const colorCustomInput = query<HTMLInputElement>(app, "#delta-color-custom");
  const downloadButton = query<HTMLButtonElement>(app, "#download-button");
  const sampleBadge = query<HTMLSpanElement>(app, "#sample-badge");
  const reviewPanel = query<HTMLElement>(app, "#review");
  const reviewStatus = query<HTMLSpanElement>(app, "#review-status");
  const ocrProgress = query<HTMLProgressElement>(app, "#ocr-progress");
  const resetValuesButton = query<HTMLButtonElement>(app, "#reset-values");
  const statRows = query<HTMLDivElement>(app, "#stat-rows");
  const previousOutputBar = query<HTMLDivElement>(app, "#previous-output");
  const previousOutputMessage = query<HTMLSpanElement>(app, "#previous-output-message");
  const previousOutputButton = query<HTMLSpanElement>(app, "#previous-output-button");
  const previousOutputFile = query<HTMLInputElement>(app, "#previous-output-file");
  const previousOutputPreview = query<HTMLButtonElement>(app, "#previous-output-preview");
  const previousOutputDialog = query<HTMLDialogElement>(app, "#previous-output-dialog");
  const visionEnabledControl = query<HTMLInputElement>(app, "#vision-enabled");
  const visionSettingsPanel = query<HTMLDivElement>(app, "#vision-settings");
  const visionProxyUrlInput = query<HTMLInputElement>(app, "#vision-proxy-url");
  const visionApiKeyInput = query<HTMLInputElement>(app, "#vision-api-key");
  const visionConfidenceControl = query<HTMLInputElement>(app, "#vision-confidence");
  const visionConfidenceOutput = query<HTMLOutputElement>(app, "#vision-confidence-value");
  const visionStatusMessage = query<HTMLSpanElement>(app, "#vision-status");
  const stateList = query<HTMLDivElement>(app, "#state-list");
  const stateNewTile = query<HTMLButtonElement>(app, "#state-new");
  const saveAllStatesButton = query<HTMLButtonElement>(app, "#save-all-states");
  const deleteAllStatesButton = query<HTMLButtonElement>(app, "#delete-all-states");
  const storeStateButton = query<HTMLButtonElement>(app, "#store-state");
  const stateNote = query<HTMLSpanElement>(app, "#state-note");
  const stateOutput = query<HTMLElement>(app, "#state-output");
  const stateOutputCaption = query<HTMLElement>(app, "#state-output-caption");
  const stateOutputImage = query<HTMLImageElement>(stateOutput, "img");

  type ScreenshotCrops = Record<CropKind, CropRect>;
  type ScreenshotDetections = {
    stats: CropDetection;
    health: CropDetection;
    anvil: AnvilCounterDetection;
  };
  interface StatReading {
    value: string;
    confidence: number;
    /** Passed a strict format check, so a low OCR score isn't a reason to flag it. */
    verified?: boolean;
    edited?: boolean;
    /** Not in this screenshot (the stat panel's top half is collapsed), so it has to be entered. */
    hidden?: boolean;
    /** Filled in from the previous output because the screenshot doesn't show it. */
    fromPrevious?: boolean;
    /** A saved value kept because this read didn't find one (Fortune, Shard). */
    kept?: boolean;
  }

  /** The stored state on screen; undefined while working on New. */
  let selectedStateId: string | undefined;
  /** Everything a state restores, apart from its screenshots and output image. */
  interface Workspace {
    readings: Array<[string, Record<Side, StatReading>]>;
    deltaColors: Record<string, DeltaColor>;
    crops: Partial<Record<Side, ScreenshotCrops>>;
    backgroundId: string;
    sticky: StickyValues;
    previousForPair?: PreviousOutput;
  }
  let states = loadStates<Workspace>();
  /** The stored state's screenshots were replaced or cleared since it was opened or updated. */
  let stateScreenshotsChanged = false;
  /** The open state as opened or last updated (JSON), to tell whether it has changes. */
  let stateBaseline: string | undefined;
  /** New's work, kept while a stored state is open. */
  let newDraft: { workspace: Workspace; blobs: Partial<Record<Side, Blob>>; previousImage?: Blob } | undefined;
  /** Counts state switches, so a slow one that was overtaken stops. */
  let switchToken = 0;
  let storing = false;
  /** A short message shown beside Store for a moment ("Stored as 3"). */
  let flashMessage: string | undefined;
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const stateThumbs = new Map<string, string>();
  /**
   * Whether changes go to this browser's standing values (saved Fortune/Shard/Anvil, the
   * previous output). Only New does: a stored state keeps its own copies.
   */
  const live = () => selectedStateId === undefined;

  const screenshotBlobs: Partial<Record<Side, Blob>> = {};
  /** Sides given a new screenshot since the last read: their typed values give way to OCR. */
  const freshSides = new Set<Side>();
  const screenshotUrls: Partial<Record<Side, string>> = {};
  const screenshotImages: Partial<Record<Side, HTMLImageElement>> = {};
  const screenshotPixels: Partial<Record<Side, ImageData>> = {};
  const cropRects: Partial<Record<Side, ScreenshotCrops>> = {};
  const cropDetections: Partial<Record<Side, ScreenshotDetections>> = {};
  /** The shard item's count, when a screenshot shows the inventory. */
  const shardDetections: Partial<Record<Side, ShardDetection>> = {};
  const activeCropKinds: Record<Side, CropKind> = { before: "stats", after: "stats" };
  /** Readings per stat and side; empty until the first extraction finishes. */
  const readings = new Map<string, Record<Side, StatReading>>();
  /** Fortune, Shard and Anvil Count as last read or typed; kept through reads and visits. */
  const sticky = loadSticky();
  function setSticky(id: StickyId, side: Side, value: string): void {
    sticky[id][side] = value;
    if (live()) saveSticky(sticky);
  }
  /**
   * The previous output this pair fills hidden Before stats from. Taken when a new Before
   * screenshot arrives, so saving this pair's own output (on download) can't feed back into it.
   */
  let previousForPair = loadPreviousOutput();
  /** Object URL of the image that goes with previousForPair, when one was saved. */
  let previousImageUrl: string | undefined;
  let previousImageBlob: Blob | undefined;

  function setPreviousImage(blob: Blob | undefined): void {
    if (previousImageUrl) URL.revokeObjectURL(previousImageUrl);
    previousImageBlob = blob;
    previousImageUrl = blob ? URL.createObjectURL(blob) : undefined;
    for (const image of [query<HTMLImageElement>(previousOutputPreview, "img"), query<HTMLImageElement>(previousOutputDialog, "img")]) {
      if (previousImageUrl) image.src = previousImageUrl;
      else image.removeAttribute("src");
    }
    if (readings.size > 0) updatePreviousOutputBar();
  }

  /** Takes the saved previous output (values and image) as the one this pair uses. */
  function takePreviousForPair(): void {
    previousForPair = loadPreviousOutput();
    void loadImage(PREVIOUS_IMAGE_KEY).then((blob) => setPreviousImage(previousForPair ? blob : undefined));
  }
  /** Delta colors chosen for this pair; reset when the screenshots are cleared. */
  let deltaColors: Record<string, DeltaColor> = {};
  const layoutOverrides = loadLayoutOverrides();
  let editingLayout = false;
  let pasteTarget: Side = "before";
  let extractionRun = 0;
  let localOcrWorkerPromise: Promise<LocalOcrWorker> | undefined;

  // ---------- Output ----------

  let backgrounds: BackgroundEntry[] = [...config.backgrounds];
  let selectedBackground = backgrounds[0]!;
  let selectedImage: HTMLImageElement | undefined;

  const backgroundUrl = (background: BackgroundEntry) =>
    /^(blob:|data:|https?:)/.test(background.image)
      ? background.image
      : `${import.meta.env.BASE_URL}${background.image}`;

  const deltaColorFor = (id: string): DeltaColor =>
    deltaColors[id] ?? (id === "shard" ? DELTA_PRESETS.purple : DELTA_PRESETS.green);

  const defaultDeltaColor = (id: string): DeltaColor => (id === "shard" ? DELTA_PRESETS.purple : DELTA_PRESETS.green);

  function layoutFor(background: BackgroundEntry): SlotLayout[] {
    return layoutOverrides[background.id] ?? config.layout;
  }

  function currentLayout(): SlotLayout[] {
    return layoutFor(selectedBackground);
  }

  function linesFor(layout: SlotLayout[], values: Record<string, StatPair>, colors: Record<string, DeltaColor>): Record<string, TextRun[]> {
    return Object.fromEntries(layout.map((slot) => [slot.id, buildSlotRuns(slot.id, values, colors)]));
  }

  /** The sheet as data: what is drawn, and what a downloaded PNG carries for later re-rendering. */
  /** A row as the sheet draws it (Fortune's increment, Shard less 100; see sheetPair). */
  const sheetPairOf = (id: string, reading: Record<Side, StatReading>) =>
    sheetPair(id, reading.before.value, reading.after.value);

  function currentSheet(): SheetMetadata {
    const values: Record<string, StatPair> = {};
    if (readings.size === 0) {
      Object.assign(values, SAMPLE_PAIRS);
    } else {
      for (const [id, reading] of readings) values[id] = sheetPairOf(id, reading);
    }
    const colors = Object.fromEntries(STATS.map(({ id }) => [id, deltaColorFor(id)]));
    return { version: 1, values, colors };
  }

  function outputLines(): Record<string, TextRun[]> {
    const { values, colors } = currentSheet();
    return linesFor(currentLayout(), values, colors);
  }

  /** Downloads a canvas as PNG with the sheet's data embedded in the file. */
  async function downloadSheet(canvas: HTMLCanvasElement, sheet: SheetMetadata, name: string): Promise<void> {
    const png = await sheetPng(canvas, sheet);
    if (png) downloadBlob(png, name);
  }

  /** A canvas as PNG with the sheet's data embedded in the file. */
  async function sheetPng(canvas: HTMLCanvasElement, sheet: SheetMetadata): Promise<Blob | undefined> {
    // toBlob snapshots the canvas now, so a redraw while this waits doesn't change it.
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return undefined;
    const png = embedSheetMetadata(new Uint8Array(await blob.arrayBuffer()), sheet);
    return new Blob([png], { type: "image/png" });
  }

  function downloadBlob(blob: Blob, name: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.download = name;
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  /**
   * Gets a stat sheet's data from a PNG: exact when it carries embedded data (downloaded from
   * this tool), otherwise read off the image (older downloads, the Resolve template).
   */
  async function loadSheetFile(file: File): Promise<{ sheet: SheetMetadata; exact: boolean; image: HTMLImageElement } | string> {
    const embedded = readSheetMetadata(new Uint8Array(await file.arrayBuffer()));
    const url = URL.createObjectURL(file);
    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error("not an image"));
        element.src = url;
      });
      if (embedded) return { sheet: embedded, exact: true, image };
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d");
      if (!context) return "That image couldn't be read.";
      context.drawImage(image, 0, 0);
      const { values, colors } = readOutputSheet(
        context.getImageData(0, 0, canvas.width, canvas.height), config.layout, config.output.cardScale,
      );
      if (Object.keys(values).length === 0) return "Couldn't find stat values in that image. Is it a stat sheet?";
      return { sheet: { version: 1, values, colors }, exact: false, image };
    } catch {
      return "That file couldn't be opened as an image.";
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function draw(): void {
    sampleBadge.hidden = readings.size > 0;
    renderOutput(outputCanvas, config, selectedImage, currentLayout(), outputLines());
    updateStoreButton();
  }

  function chooseBackground(background: BackgroundEntry): void {
    selectedBackground = background;
    selectedImage = undefined;
    saveSelectedBackgroundId(background.id);
    for (const option of backgroundPicker.querySelectorAll<HTMLElement>(".background-option")) {
      option.setAttribute("aria-pressed", String(option.dataset.id === background.id));
    }
    draw();
    renderLayoutBoxes();
    const image = new Image();
    image.onload = () => {
      if (selectedBackground.id !== background.id) return;
      selectedImage = image;
      draw();
    };
    image.src = backgroundUrl(background);
  }

  function renderBackgroundPicker(): void {
    for (const option of backgroundPicker.querySelectorAll(".background-option")) option.remove();
    const uploadTile = query<HTMLLabelElement>(backgroundPicker, ".background-upload");
    for (const background of backgrounds) {
      const option = document.createElement("div");
      option.className = "background-option";
      option.dataset.id = background.id;
      option.setAttribute("aria-pressed", String(background.id === selectedBackground.id));

      const select = document.createElement("button");
      select.type = "button";
      select.className = "background-select";
      select.style.backgroundImage = `url("${backgroundUrl(background)}")`;
      select.setAttribute("aria-label", `Use ${background.label}`);
      select.addEventListener("click", () => chooseBackground(background));

      const name = document.createElement("span");
      name.className = "background-name";
      name.textContent = background.label;
      option.append(select, name);

      if (background.id.startsWith("upload-")) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "background-remove";
        remove.textContent = "×";
        remove.setAttribute("aria-label", `Remove ${background.label}`);
        remove.addEventListener("click", async () => {
          await deleteBackground(background.id);
          URL.revokeObjectURL(background.image);
          backgrounds = backgrounds.filter((candidate) => candidate.id !== background.id);
          if (selectedBackground.id === background.id) chooseBackground(backgrounds[0]!);
          renderBackgroundPicker();
        });
        option.append(remove);
      }
      backgroundPicker.insertBefore(option, uploadTile);
    }
    renderSwapPicker();
  }

  function uploadedBackgroundConfig(id: string, name: string, blob: Blob): BackgroundEntry {
    // Uploads start from the default layout; "Adjust layout" can tune it per background.
    return { id, label: name, image: URL.createObjectURL(blob) };
  }

  backgroundUploadInput.addEventListener("change", async () => {
    const files = Array.from(backgroundUploadInput.files ?? []).filter((file) => file.type.startsWith("image/"));
    backgroundUploadInput.value = "";
    let last: BackgroundEntry | undefined;
    for (const file of files) {
      const stored = await saveBackground(file);
      last = uploadedBackgroundConfig(stored.id, stored.name, stored.blob);
      backgrounds.push(last);
    }
    renderBackgroundPicker();
    if (last) chooseBackground(last);
  });

  // Each slot is a box: its top-left is the text start, its height tracks the font size and its
  // width is the space the line may use before it shrinks to fit.
  const BOX_HEIGHT_PER_SIZE = 1;
  const STAT_LABELS = Object.fromEntries(STATS.map(({ id, label }) => [id, label]));

  function renderLayoutBoxes(): void {
    layoutOverlay.hidden = !editingLayout;
    layoutReset.hidden = !editingLayout;
    layoutHint.hidden = !editingLayout;
    if (!editingLayout) return;
    layoutOverlay.replaceChildren(...currentLayout().map((slot) => {
      const box = document.createElement("div");
      box.className = "layout-box";
      box.dataset.id = slot.id;
      box.style.left = `${slot.x * 100}%`;
      box.style.top = `${(slot.y - (slot.size * BOX_HEIGHT_PER_SIZE) / 2) * 100}%`;
      box.style.width = `${slot.maxWidth * 100}%`;
      box.style.height = `${slot.size * BOX_HEIGHT_PER_SIZE * 100}%`;
      const label = document.createElement("span");
      label.className = "layout-label";
      label.textContent = slot.id === "anvilCount" ? "Shard | Anvil Count" : STAT_LABELS[slot.id] ?? slot.id;
      const handle = document.createElement("span");
      handle.className = "layout-handle";
      box.append(label, handle);
      return box;
    }));
  }

  let layoutDrag: {
    id: string;
    mode: "move" | "resize";
    pointerId: number;
    startX: number;
    startY: number;
    initial: SlotLayout;
  } | undefined;

  layoutOverlay.addEventListener("pointerdown", (event) => {
    const box = (event.target as HTMLElement).closest<HTMLElement>(".layout-box");
    const slot = currentLayout().find((candidate) => candidate.id === box?.dataset.id);
    if (!box || !slot) return;
    const bounds = layoutOverlay.getBoundingClientRect();
    layoutDrag = {
      id: slot.id,
      mode: (event.target as HTMLElement).classList.contains("layout-handle") ? "resize" : "move",
      pointerId: event.pointerId,
      startX: (event.clientX - bounds.left) / bounds.width,
      startY: (event.clientY - bounds.top) / bounds.height,
      initial: { ...slot },
    };
    layoutOverlay.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  layoutOverlay.addEventListener("pointermove", (event) => {
    if (!layoutDrag || layoutDrag.pointerId !== event.pointerId) return;
    const bounds = layoutOverlay.getBoundingClientRect();
    const deltaX = (event.clientX - bounds.left) / bounds.width - layoutDrag.startX;
    const deltaY = (event.clientY - bounds.top) / bounds.height - layoutDrag.startY;
    const { initial } = layoutDrag;
    const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
    let next: SlotLayout;
    if (layoutDrag.mode === "move") {
      next = { ...initial, x: clamp(initial.x + deltaX, 0, 0.98), y: clamp(initial.y + deltaY, 0.01, 0.99) };
    } else {
      // Resizing keeps the box's top edge fixed, so the line grows downward like a text box.
      const top = initial.y - (initial.size * BOX_HEIGHT_PER_SIZE) / 2;
      const size = clamp(initial.size + deltaY / BOX_HEIGHT_PER_SIZE, 0.02, 0.25);
      next = {
        ...initial,
        size,
        y: top + (size * BOX_HEIGHT_PER_SIZE) / 2,
        maxWidth: clamp(initial.maxWidth + deltaX, 0.03, 1 - initial.x),
      };
    }
    layoutOverrides[selectedBackground.id] = currentLayout().map((slot) => (slot.id === next.id ? next : slot));
    draw();
    renderLayoutBoxes();
  });

  const finishLayoutDrag = (event: PointerEvent) => {
    if (layoutDrag?.pointerId !== event.pointerId) return;
    layoutDrag = undefined;
    saveLayoutOverrides(layoutOverrides);
  };
  layoutOverlay.addEventListener("pointerup", finishLayoutDrag);
  layoutOverlay.addEventListener("pointercancel", finishLayoutDrag);

  layoutToggle.addEventListener("click", () => {
    editingLayout = !editingLayout;
    layoutToggle.setAttribute("aria-pressed", String(editingLayout));
    layoutToggle.textContent = editingLayout ? "Done adjusting" : "Adjust layout";
    renderLayoutBoxes();
  });

  layoutReset.addEventListener("click", () => {
    delete layoutOverrides[selectedBackground.id];
    saveLayoutOverrides(layoutOverrides);
    draw();
    renderLayoutBoxes();
  });

  // One shared popover edits whichever row's color button opened it.
  let colorTarget: { id: string; apply: () => void } | undefined;

  function setDeltaColor(color: DeltaColor): void {
    if (!colorTarget) return;
    deltaColors[colorTarget.id] = color;
    colorTarget.apply();
    draw();
  }

  for (const chip of colorPopover.querySelectorAll<HTMLButtonElement>(".color-chip")) {
    chip.addEventListener("click", () => {
      setDeltaColor(DELTA_PRESETS[chip.dataset.preset as keyof typeof DELTA_PRESETS]);
      colorPopover.hidePopover();
    });
  }
  colorCustomInput.addEventListener("input", () => {
    setDeltaColor({ kind: "solid", color: colorCustomInput.value });
  });

  function openColorPopover(anchor: HTMLElement, id: string, apply: () => void): void {
    colorTarget = { id, apply };
    const current = deltaColorFor(id);
    colorCustomInput.value = current.kind === "solid"
      ? current.color
      : current.kind === "gradient" ? current.bottom : DELTA_PRESETS.green.color;
    colorPopover.showPopover();
    const rect = anchor.getBoundingClientRect();
    const width = colorPopover.offsetWidth;
    colorPopover.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))}px`;
    // Below the button, or above it when the window has no room below.
    const height = colorPopover.offsetHeight;
    const below = rect.bottom + 6;
    colorPopover.style.top = `${below + height > window.innerHeight - 8 ? Math.max(8, rect.top - 6 - height) : below}px`;
  }

  /** Remembers this pair's After values as the previous output for the next pair. */
  function rememberOutput(source: PreviousOutput["source"]): void {
    if (readings.size === 0) return;
    // A stored state is the latest output only when it is the last one.
    if (!live() && selectedStateId !== states.at(-1)?.id) return;
    // As the sheet shows them, like a sheet uploaded later (Shard less 100, Fortune's total).
    const values: Record<string, string> = {};
    for (const [id, reading] of readings) values[id] = sheetPairOf(id, reading).after;
    savePreviousOutput({ savedAt: Date.now(), source, values });
    // toBlob snapshots the canvas now, before a clear redraws it.
    outputCanvas.toBlob((blob) => {
      if (blob) void saveImage(PREVIOUS_IMAGE_KEY, blob);
    }, "image/png");
  }

  downloadButton.addEventListener("click", () => {
    rememberOutput("download");
    void downloadSheet(outputCanvas, currentSheet(), "stat-anvil-tracker.png");
  });

  // ---------- Swap background on an existing sheet ----------

  let swapSheet: SheetMetadata | undefined;
  let swapBackground = selectedBackground;
  let swapImage: HTMLImageElement | undefined;
  /** Object URL of the uploaded sheet, laid over the preview to compare (preview only). */
  let swapOriginalUrl: string | undefined;

  // The slider runs from the original sheet (0) to the new one (100) by fading the original out.
  const applySwapBlend = () => {
    swapOriginal.style.opacity = String(1 - Number(swapBlend.value) / 100);
  };
  swapBlend.addEventListener("input", applySwapBlend);

  function drawSwap(): void {
    if (!swapSheet) return;
    const colors = Object.fromEntries(STATS.map(({ id }) => [id, swapSheet!.colors[id] ?? defaultDeltaColor(id)]));
    renderOutput(swapCanvas, config, swapImage, layoutFor(swapBackground), linesFor(layoutFor(swapBackground), swapSheet.values, colors));
  }

  function chooseSwapBackground(background: BackgroundEntry): void {
    swapBackground = background;
    for (const option of swapBackgrounds.querySelectorAll<HTMLElement>(".background-option")) {
      option.setAttribute("aria-pressed", String(option.dataset.id === background.id));
    }
    swapImage = undefined;
    drawSwap();
    const image = new Image();
    image.onload = () => {
      if (swapBackground.id !== background.id) return;
      swapImage = image;
      drawSwap();
    };
    image.src = backgroundUrl(background);
  }

  /** Background tiles for the swap; kept in step with the main picker's list. */
  function renderSwapPicker(): void {
    if (!backgrounds.some((background) => background.id === swapBackground.id)) swapBackground = selectedBackground;
    swapBackgrounds.replaceChildren(...backgrounds.map((background) => {
      const option = document.createElement("div");
      option.className = "background-option";
      option.dataset.id = background.id;
      option.setAttribute("aria-pressed", String(background.id === swapBackground.id));
      const select = document.createElement("button");
      select.type = "button";
      select.className = "background-select";
      select.style.backgroundImage = `url("${backgroundUrl(background)}")`;
      select.setAttribute("aria-label", `Use ${background.label}`);
      select.addEventListener("click", () => chooseSwapBackground(background));
      const name = document.createElement("span");
      name.className = "background-name";
      name.textContent = background.label;
      option.append(select, name);
      return option;
    }));
  }

  swapFile.addEventListener("change", async () => {
    const file = swapFile.files?.[0];
    swapFile.value = "";
    if (!file) return;
    swapMessage.hidden = false;
    swapMessage.textContent = "Reading…";
    const loaded = await loadSheetFile(file);
    if (typeof loaded === "string") {
      swapMessage.textContent = loaded;
      swapBody.hidden = !swapSheet;
      return;
    }
    swapSheet = loaded.sheet;
    if (swapOriginalUrl) URL.revokeObjectURL(swapOriginalUrl);
    swapOriginalUrl = URL.createObjectURL(file);
    swapOriginal.src = swapOriginalUrl;
    swapBlend.value = "100";
    applySwapBlend();
    swapMessage.textContent = loaded.exact
      ? `${file.name}: using the exact data saved in this PNG.`
      : `${file.name}: values, changes and colours were read from the image. Check the preview before downloading.`;
    swapBody.hidden = false;
    renderSwapPicker();
    chooseSwapBackground(swapBackground);
  });

  swapDownload.addEventListener("click", () => {
    if (swapSheet) void downloadSheet(swapCanvas, swapSheet, "stat-anvil-tracker.png");
  });

  // ---------- Screenshot input ----------

  function setPasteTarget(side: Side): void {
    pasteTarget = side;
    for (const zone of app.querySelectorAll<HTMLElement>(".drop-zone")) {
      zone.classList.toggle("is-target", zone.dataset.side === side);
    }
  }

  /** Shows a screenshot in its slot and loads its pixels; false if another replaced it meanwhile. */
  function showScreenshot(side: Side, blob: Blob): Promise<boolean> {
    const zone = query<HTMLElement>(app, `.drop-zone[data-side="${side}"]`);
    const preview = query<HTMLImageElement>(zone, ".drop-zone-image");
    const empty = query<HTMLElement>(zone, ".drop-zone-empty");

    const previousUrl = screenshotUrls[side];
    if (previousUrl) URL.revokeObjectURL(previousUrl);
    const url = URL.createObjectURL(blob);
    screenshotUrls[side] = url;
    screenshotBlobs[side] = blob;
    preview.src = url;
    preview.hidden = false;
    empty.hidden = true;
    zone.classList.add("has-image");

    return new Promise((resolve) => {
      const image = new Image();
      image.onload = () => {
        if (screenshotUrls[side] !== url) return resolve(false);
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d");
        if (!context) return resolve(false);
        context.drawImage(image, 0, 0);
        screenshotImages[side] = image;
        screenshotPixels[side] = context.getImageData(0, 0, canvas.width, canvas.height);
        resolve(true);
      };
      image.onerror = () => resolve(false);
      image.src = url;
    });
  }

  function setScreenshot(side: Side, file: File): void {
    if (!file.type.startsWith("image/")) return;
    freshSides.add(side);
    if (selectedStateId) stateScreenshotsChanged = true;
    setPasteTarget(side === "before" ? "after" : "before");
    // A stored state keeps the previous output it was made with.
    if (side === "before" && live()) takePreviousForPair();
    void showScreenshot(side, file).then((loaded) => {
      if (loaded && screenshotPixels.before && screenshotPixels.after) detectAndRead();
    });
  }

  /** Empties both screenshot slots and their crops, without touching the values. */
  function clearScreenshotSlots(): void {
    for (const side of SIDES) {
      const url = screenshotUrls[side];
      if (url) URL.revokeObjectURL(url);
      delete screenshotUrls[side];
      delete screenshotBlobs[side];
      delete screenshotImages[side];
      delete screenshotPixels[side];
      delete cropRects[side];
      delete cropDetections[side];
      delete shardDetections[side];
      const zone = query<HTMLElement>(app, `.drop-zone[data-side="${side}"]`);
      query<HTMLImageElement>(zone, ".drop-zone-image").hidden = true;
      query<HTMLElement>(zone, ".drop-zone-empty").hidden = false;
      zone.classList.remove("has-image");
      for (const canvas of app.querySelectorAll<HTMLCanvasElement>(`.crop-canvas[data-side="${side}"]`)) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    freshSides.clear();
  }

  function clearScreenshots(): void {
    rememberOutput("clear");
    extractionRun += 1;
    if (selectedStateId) stateScreenshotsChanged = true;
    clearScreenshotSlots();
    readings.clear();
    deltaColors = {};
    reviewPanel.hidden = true;
    ocrProgress.hidden = true;
    setPasteTarget("before");
    draw();
  }

  for (const zone of app.querySelectorAll<HTMLElement>(".drop-zone")) {
    const side = zone.dataset.side as Side;
    const input = query<HTMLInputElement>(zone, ".drop-zone-file");
    zone.addEventListener("click", () => setPasteTarget(side));
    zone.addEventListener("focus", () => setPasteTarget(side));
    zone.addEventListener("dragover", (event) => {
      event.preventDefault();
      zone.classList.add("is-dragging");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("is-dragging"));
    zone.addEventListener("drop", (event) => {
      event.preventDefault();
      zone.classList.remove("is-dragging");
      const file = event.dataTransfer?.files[0];
      if (file) setScreenshot(side, file);
    });
    query<HTMLButtonElement>(zone, ".choose-file").addEventListener("click", (event) => {
      event.stopPropagation();
      input.click();
    });
    zone.addEventListener("dblclick", () => input.click());
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file) setScreenshot(side, file);
      input.value = "";
    });
  }

  document.addEventListener("paste", (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea")) return;
    const file = Array.from(event.clipboardData?.items ?? [])
      .find((item) => item.type.startsWith("image/"))?.getAsFile();
    if (!file) return;
    event.preventDefault();
    setScreenshot(pasteTarget, file);
  });

  query<HTMLButtonElement>(app, "#clear-screenshots").addEventListener("click", clearScreenshots);
  query<HTMLButtonElement>(app, "#load-example-pair").addEventListener("click", async () => {
    try {
      await Promise.all(SIDES.map(async (side) => {
        const response = await fetch(`${import.meta.env.BASE_URL}screenshots/${side}.png`);
        if (!response.ok) throw new Error("Example screenshot could not be loaded");
        setScreenshot(side, new File([await response.blob()], `${side}.png`, { type: "image/png" }));
      }));
    } catch {
      reviewStatus.textContent = "Example screenshots are unavailable";
    }
  });

  // ---------- Detection and crop previews ----------

  function detectAndRead(): void {
    if (!detectCrops()) return;
    reviewPanel.hidden = false;
    updateCropViews();
    void readAllStats();
  }

  /** Finds the crops on both screenshots; false until both are loaded. */
  function detectCrops(): boolean {
    const before = screenshotPixels.before;
    const after = screenshotPixels.after;
    if (!before || !after) return false;
    for (const side of SIDES) {
      const pixels = screenshotPixels[side]!;
      const stats = detectStatPanel(pixels);
      const health = detectHealthBar(pixels, stats.rect);
      const anvil = detectAnvilCounter(pixels, stats.rect, health.rect);
      cropDetections[side] = { stats, health, anvil };
      const shard = detectShardCounter(pixels, health.rect);
      if (shard) shardDetections[side] = shard;
      else delete shardDetections[side];
      cropRects[side] = { stats: stats.rect, health: health.rect, anvil: anvil.rect };
    }
    return true;
  }

  function updateCropViews(): void {
    for (const side of SIDES) {
      const image = screenshotImages[side];
      const crops = cropRects[side];
      const detections = cropDetections[side];
      if (!image || !crops || !detections) continue;

      for (const kind of ["stats", "health", "anvil"] as const) {
        const target = query<HTMLCanvasElement>(app, `.crop-canvas[data-kind="${kind}"][data-side="${side}"]`);
        const crop = cropImageToCanvas(image, crops[kind], 3);
        target.width = crop.width;
        target.height = crop.height;
        target.getContext("2d")?.drawImage(crop, 0, 0);
      }
      const shard = shardDetections[side];
      query<HTMLElement>(app, `.crop-shard[data-side="${side}"]`).hidden = !shard;
      if (shard) {
        const target = query<HTMLCanvasElement>(app, `.crop-canvas[data-kind="shard"][data-side="${side}"]`);
        const crop = cropImageToCanvas(image, shard.rect, 3);
        target.width = crop.width;
        target.height = crop.height;
        target.getContext("2d")?.drawImage(crop, 0, 0);
      }

      const status = query<HTMLSpanElement>(app, `.detection-status[data-side="${side}"]`);
      const detection = detections.stats;
      const found = detection.method === "left-panel" || detection.method === "collapsed-panel" ||
        detection.method === "panel-image";
      status.textContent = !found
        ? "not found: adjust"
        : detection.method === "collapsed-panel" ? "collapsed panel: top stats not shown" : "auto";
      status.classList.toggle("is-warning", !found || detection.confidence < 0.5);
      status.title = `Stat window ${detection.method} ${Math.round(detection.confidence * 100)}%, ` +
        `health ${detections.health.method} ${Math.round(detections.health.confidence * 100)}%, ` +
        `anvil ${detections.anvil.method} ${Math.round(detections.anvil.confidence * 100)}%, ` +
        `shard ${shardDetections[side] ? "found" : "not in screenshot"}`;

      const editor = query<HTMLElement>(app, `.crop-editor[data-side="${side}"]`);
      const source = query<HTMLImageElement>(editor, ".crop-source");
      if (source.src !== image.src) source.src = image.src;
      for (const kind of ["stats", "health", "anvil"] as const) {
        const rect = crops[kind];
        const selection = query<HTMLDivElement>(editor, `.crop-selection[data-kind="${kind}"]`);
        selection.style.left = `${rect.x * 100}%`;
        selection.style.top = `${rect.y * 100}%`;
        selection.style.width = `${rect.width * 100}%`;
        selection.style.height = `${rect.height * 100}%`;
        selection.classList.toggle("is-active", activeCropKinds[side] === kind);
      }
    }
  }

  // ---------- Reading ----------

  function getLocalOcrWorker(): Promise<LocalOcrWorker> {
    if (!localOcrWorkerPromise) {
      localOcrWorkerPromise = createLocalOcrWorker(
        import.meta.env.BASE_URL,
        ({ progress }) => {
          ocrProgress.value = progress;
        },
      ).catch((error: unknown) => {
        localOcrWorkerPromise = undefined;
        throw error;
      });
    }
    return localOcrWorkerPromise;
  }

  async function readAnvilCount(side: Side, worker: LocalOcrWorker): Promise<StatReading | undefined> {
    const image = screenshotPixels[side];
    const crops = cropRects[side];
    const detection = cropDetections[side]?.anvil;
    if (!image || !crops || !detection || detection.confidence < 0.35) return undefined;

    // The count sits at a fixed spot relative to the icon crop, which the user may have moved.
    const autoRect = detection.rect;
    const currentRect = crops.anvil;
    const valueRect = clampCropRect({
      x: currentRect.x + ((detection.valueRect.x - autoRect.x) / autoRect.width) * currentRect.width,
      y: currentRect.y + ((detection.valueRect.y - autoRect.y) / autoRect.height) * currentRect.height,
      width: (detection.valueRect.width / autoRect.width) * currentRect.width,
      height: (detection.valueRect.height / autoRect.height) * currentRect.height,
    });
    const reading = await readAnvilValue(
      image,
      toPixelRect(valueRect, image.width, image.height),
      (part) => recognizeOcrPixels(worker, part),
    );
    const count = parseAnvilCount(reading);
    return count && { value: count.value, confidence: Math.min(count.confidence, detection.confidence) };
  }

  /** The shard's stack count from the inventory, when the screenshot shows it. */
  async function readShardCount(side: Side, worker: LocalOcrWorker): Promise<StatReading | undefined> {
    const image = screenshotPixels[side];
    const detection = shardDetections[side];
    if (!image || !detection) return undefined;
    const reading = await readShardValue(
      image,
      toPixelRect(detection.valueRect, image.width, image.height),
      (part) => recognizeOcrPixels(worker, part),
    );
    const count = parseShardCount(reading);
    return count && { value: count.value, confidence: Math.min(count.confidence, detection.confidence) };
  }

  async function readHealthValue(side: Side, worker: LocalOcrWorker): Promise<StatReading | undefined> {
    const image = screenshotPixels[side];
    const crops = cropRects[side];
    if (!image || !crops) return undefined;
    const reading = await readHealth(
      image,
      toPixelRect(crops.health, image.width, image.height),
      (part) => recognizeOcrPixels(worker, part, HEALTH_CHARACTERS),
    );
    // Health is checked by its strict "current / max" format; Tesseract under-scores this text.
    return reading && { ...reading, verified: true };
  }

  async function readAllStats(): Promise<void> {
    const run = ++extractionRun;
    const before = screenshotPixels.before;
    const after = screenshotPixels.after;
    const beforeRects = cropRects.before;
    const afterRects = cropRects.after;
    if (!before || !after || !beforeRects || !afterRects) return;

    reviewStatus.textContent = "Reading…";
    reviewStatus.dataset.state = "busy";
    ocrProgress.hidden = false;
    try {
      const worker = await getLocalOcrWorker();
      if (run !== extractionRun) return;
      const recognize = (part: PixelImage) => recognizeOcrPixels(worker, part);
      const panelStats: Record<Side, ExtractedStat[]> = {
        before: await extractPanelStats(before, toPixelRect(beforeRects.stats, before.width, before.height), recognize),
        after: await extractPanelStats(after, toPixelRect(afterRects.stats, after.width, after.height), recognize),
      };
      const health = { before: await readHealthValue("before", worker), after: await readHealthValue("after", worker) };
      const anvil = { before: await readAnvilCount("before", worker), after: await readAnvilCount("after", worker) };
      const shard = { before: await readShardCount("before", worker), after: await readShardCount("after", worker) };
      if (run !== extractionRun) return;

      const vision = await maybeRequestVision(panelStats);
      if (run !== extractionRun) return;
      if (vision) {
        for (const side of SIDES) panelStats[side] = applyVisionResults(panelStats[side], side, vision);
      }

      // Values typed by hand stay through a re-read (moved crops, a reopened state); only a new
      // screenshot for that side replaces them.
      const typed = new Map(readings);
      const replaced = new Set(freshSides);
      freshSides.clear();
      readings.clear();
      const missing: StatReading = { value: "", confidence: 0 };
      /** A saved value, kept because nothing new was read for it. */
      const saved = (id: StickyId, side: Side): StatReading => {
        const value = sticky[id][side];
        return value ? { value, confidence: 1, kept: true } : missing;
      };
      /** A value read now replaces the saved one; otherwise the saved one stays. */
      const readOrSaved = (id: StickyId, side: Side, read: StatReading | undefined): StatReading => {
        if (!read) return saved(id, side);
        setSticky(id, side, read.value);
        return read;
      };
      for (const { id, source } of STATS) {
        const sideReading = (side: Side): StatReading => {
          if (source === "panel") {
            const stat = panelStats[side].find((candidate) => candidate.id === id);
            if (!stat) return missing;
            return { ...stat, hidden: !stat.visible };
          }
          if (source === "health") return health[side] ?? missing;
          // Anvil Count is read from each screenshot. A Before it can't read comes from the
          // previous output (fillFromPrevious); an After it can't read is left to enter.
          if (source === "anvil") return anvil[side] ?? missing;
          if (source === "shard") {
            // After takes the shard read from the After screenshot. Before is the standing
            // value and only changes with "Update", unless nothing is saved for it yet.
            if (side === "after" || !sticky.shard.before) return readOrSaved("shard", side, shard[side]);
            return saved("shard", side);
          }
          return isSticky(id) ? saved(id, side) : missing;
        };
        const keepTyped = (side: Side): StatReading => {
          const earlier = typed.get(id)?.[side];
          return earlier?.edited && !replaced.has(side) ? earlier : sideReading(side);
        };
        readings.set(id, { before: keepTyped("before"), after: keepTyped("after") });
      }
      fillFromPrevious();
      renderStatRows();
      draw();
    } catch {
      if (run === extractionRun) {
        reviewStatus.textContent = "OCR could not start. Reload and try again.";
        reviewStatus.dataset.state = "error";
      }
    } finally {
      if (run === extractionRun) ocrProgress.hidden = true;
    }
  }

  // ---------- Review table ----------

  /**
   * Puts the previous output's values (its After values) into Before Fortune and Shard, and,
   * when the Before panel is collapsed, into the Before stats it doesn't show. Anything typed
   * for this pair is left alone.
   */
  /**
   * A top stat the After screenshot doesn't show (collapsed panel) takes this pair's Before
   * value: read, or itself filled from the previous output. Anything typed stays.
   * True when it changed.
   */
  function syncHiddenAfter(id: string): boolean {
    const reading = readings.get(id);
    if (!reading?.after.hidden || reading.after.edited) return false;
    const value = reading.before.value.trim();
    const next: StatReading = value
      ? { value, confidence: 1, hidden: true, fromPrevious: true }
      : { value: "", confidence: 0, hidden: true };
    if (next.value === reading.after.value && next.fromPrevious === reading.after.fromPrevious) return false;
    reading.after = next;
    return true;
  }

  function fillFromPrevious(): void {
    for (const id of TOP_PANEL_STATS) {
      const reading = readings.get(id);
      if (!reading?.before.hidden || reading.before.edited) continue;
      const value = previousForPair?.values[id] ?? "";
      reading.before = value
        ? { value, confidence: 1, hidden: true, fromPrevious: true }
        : { value: "", confidence: 0, hidden: true };
    }
    for (const id of TOP_PANEL_STATS) syncHiddenAfter(id);
    // With nothing saved for Fortune or Shard, Before comes from the previous sheet: its
    // Fortune total, and its Shard as the game counts it (the sheet's 115% is a count of 215).
    for (const id of MANUAL_STATS) {
      const reading = readings.get(id);
      const value = previousForPair?.values[id];
      if (!reading || reading.before.value || (isSticky(id) && sticky[id].before) || !value) continue;
      reading.before = { value: id === "shard" ? shardFromSheet(value) : value, confidence: 1, fromPrevious: true };
    }
    updatePreviousOutputBar();
  }

  /** "A", "A and B", "A, B and C". */
  const listOf = (items: string[]) =>
    items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

  function updatePreviousOutputBar(): void {
    previousOutputBar.hidden = readings.size === 0;
    if (readings.size === 0) return;
    const collapsed = TOP_PANEL_STATS.some((id) => readings.get(id)?.before.hidden);
    const filledTop = TOP_PANEL_STATS.some((id) => readings.get(id)?.before.fromPrevious);
    const filledManual = STATS.filter(({ id }) => MANUAL_STATS.includes(id) && readings.get(id)?.before.fromPrevious)
      .map(({ label }) => label);
    const filled = [
      ...(filledTop ? ["The collapsed panel's top stats"] : []),
      ...(filledManual.length > 0 ? [`Before ${listOf(filledManual)}`] : []),
    ];
    previousOutputPreview.hidden = !(previousImageUrl && filled.length > 0);
    if (previousForPair && filled.length > 0) {
      const when = new Date(previousForPair.savedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
      const plural = filled.length > 1 || filledManual.length > 1;
      if (previousForPair.source === "reset") {
        previousOutputMessage.textContent = `${listOf(filled)} ${plural ? "are" : "is"} 0, from your reset (${when}).`;
      } else {
        const how = previousForPair.source === "upload" ? "uploaded PNG" : "last output";
        previousOutputMessage.textContent = `${listOf(filled)} ${plural ? "are" : "is"} filled in blue from your ${how} (${when}).`;
      }
      previousOutputButton.textContent = "Use a different PNG";
    } else {
      previousOutputMessage.textContent = collapsed
        ? "The Before stat panel is collapsed. Upload your previous stat sheet PNG to fill in its top stats, Fortune and Shard, or type them."
        : "Upload your previous stat sheet PNG to fill in Before Fortune and Shard, or type them.";
      previousOutputButton.textContent = "Upload previous PNG";
    }
  }

  previousOutputPreview.addEventListener("click", () => previousOutputDialog.showModal());
  // Clicking the dimmed area around the image closes the viewer.
  previousOutputDialog.addEventListener("click", (event) => {
    if (event.target === previousOutputDialog) previousOutputDialog.close();
  });

  previousOutputFile.addEventListener("change", async () => {
    const file = previousOutputFile.files?.[0];
    previousOutputFile.value = "";
    if (!file) return;
    const loaded = await loadSheetFile(file);
    if (typeof loaded === "string") {
      previousOutputMessage.textContent = loaded;
      return;
    }
    const values = Object.fromEntries(
      Object.entries(loaded.sheet.values).filter(([, pair]) => pair.after).map(([id, pair]) => [id, pair.after]),
    );
    previousForPair = { savedAt: Date.now(), source: "upload", values };
    if (live()) {
      savePreviousOutput(previousForPair);
      void saveImage(PREVIOUS_IMAGE_KEY, file);
    }
    setPreviousImage(file);
    fillFromPrevious();
    renderStatRows();
    draw();
  });

  /**
   * Starts fresh: Fortune goes to 0 and Shard to blank (no shard), and the previous output
   * becomes all zeros, so a collapsed panel's top stats and an unread Anvil Count Before fill
   * in as 0 rather than from an old sheet. Delta colors go back to their defaults. Screenshots, backgrounds
   * and layouts stay.
   */
  function resetValues(): void {
    Object.assign(sticky, {
      fortune: { before: "0", after: "" },
      shard: { before: "", after: "" },
    } satisfies StickyValues);
    if (live()) saveSticky(sticky);
    const zero = (id: string) => (id === "armorPenetration" || id === "magicPenetration" ? "0|0%" : normalizeStatInput(id, "0"));
    previousForPair = {
      savedAt: Date.now(),
      source: "reset",
      values: { fortune: "0", anvilCount: "0", ...Object.fromEntries(TOP_PANEL_STATS.map((id) => [id, zero(id)])) },
    };
    if (live()) {
      savePreviousOutput(previousForPair);
      void deleteImage(PREVIOUS_IMAGE_KEY);
    }
    setPreviousImage(undefined);
    deltaColors = {};
    if (readings.size > 0) {
      for (const id of STICKY_STATS) {
        const reading = readings.get(id);
        if (!reading) continue;
        for (const side of SIDES) {
          const value = sticky[id][side];
          reading[side] = value ? { value, confidence: 1, kept: true } : { value: "", confidence: 0 };
        }
      }
      // An Anvil Count Before taken from the old previous output takes the zero instead.
      const anvil = readings.get("anvilCount");
      if (anvil?.before.fromPrevious) anvil.before = { value: "", confidence: 0 };
      // Stats a collapsed panel hides take the zeros, even if they were typed.
      for (const id of TOP_PANEL_STATS) {
        const reading = readings.get(id);
        if (reading?.before.hidden) reading.before = { value: "", confidence: 0, hidden: true };
      }
      fillFromPrevious();
      renderStatRows();
    }
    draw();
  }

  resetValuesButton.addEventListener("click", () => {
    const confirmed = window.confirm([
      "Start fresh?",
      "",
      "• Fortune goes back to 0, and Shard is cleared",
      "• Values filled from your previous output become 0",
      "• Change colors go back to their defaults",
      "",
      "Your screenshots, backgrounds and layouts are kept.",
    ].join("\n"));
    if (confirmed) resetValues();
  });

  /** Fields that may be left blank: no Fortune increment, no new Shard, or no shard at all. */
  const isOptional = (id: string, side: Side) =>
    (id === "fortune" && side === "after") || id === "shard";

  function readingState(reading: StatReading, id: string, side: Side): "missing" | "low" | "ok" | "previous" {
    if (reading.value.trim() === "") return isOptional(id, side) ? "ok" : "missing";
    if (reading.fromPrevious) return "previous";
    // A kept Anvil count wasn't in this screenshot, so it may be out of date: show it as carried over.
    if (reading.kept) return "ok";
    if (reading.edited || reading.verified) return "ok";
    return reading.confidence < LOW_CONFIDENCE ? "low" : "ok";
  }

  function updateReviewStatus(): void {
    let missing = 0;
    let low = 0;
    for (const [id, reading] of readings) {
      for (const side of SIDES) {
        const state = readingState(reading[side], id, side);
        if (state === "missing") missing += 1;
        if (state === "low") low += 1;
      }
    }
    const parts: string[] = [];
    const fromPrevious = [...readings.values()].filter((reading) => reading.before.fromPrevious).length;
    if (missing) parts.push(`${missing} missing`);
    if (fromPrevious) parts.push(`${fromPrevious} from previous`);
    if (low) parts.push(`${low} to check`);
    reviewStatus.textContent = parts.length ? parts.join(" · ") : "All values read";
    reviewStatus.dataset.state = missing ? "error" : low ? "warning" : "ok";
  }

  /**
   * Shard's "Update": After becomes the standing Before. After keeps its value, so the change
   * reads as none until a new value comes in. False when there was nothing to update.
   */
  function updateShard(): boolean {
    const reading = readings.get("shard");
    const next = reading?.after.value.trim();
    if (!reading || !next || next === reading.before.value.trim()) return false;
    setField("shard", "before", next);
    return true;
  }

  /** Sets one field from a button (Increment by, Update), saving it like a typed value. */
  function setField(id: string, side: Side, value: string): void {
    const reading = readings.get(id);
    if (!reading) return;
    reading[side] = { value, confidence: 1, edited: true };
    if (isSticky(id)) setSticky(id, side, value);
  }

  const PLACEHOLDERS: Record<string, Record<Side, string>> = {
    fortune: { before: "current", after: "amount" },
    shard: { before: "type in After →", after: "no change" },
  };

  const cellButton = (text: string, title: string, onClick: () => void) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cell-button";
    button.textContent = text;
    button.title = title;
    button.addEventListener("click", onClick);
    return button;
  };

  function renderStatRows(): void {
    statRows.replaceChildren();
    for (const { id, label, source } of STATS) {
      const reading = readings.get(id);
      if (!reading) continue;
      const row = document.createElement("div");
      row.className = "stat-row";
      row.setAttribute("role", "row");

      const name = document.createElement("span");
      name.className = "stat-name";
      name.setAttribute("role", "rowheader");
      name.textContent = label;
      if (source === "manual") {
        const tag = document.createElement("span");
        tag.className = "stat-tag";
        tag.textContent = "manual";
        name.append(tag);
      }

      const change = document.createElement("span");
      change.className = "stat-change";
      const updateChange = () => {
        change.textContent = describeDelta(id, sheetPairOf(id, reading)) || "—";
        const color = deltaColorFor(id);
        change.style.color = color.kind === "solid" ? color.color : "";
        change.style.backgroundImage = color.kind === "gradient" ? colorCss(color) : "";
        change.classList.toggle("is-gradient", color.kind === "gradient");
        // Still listed here to check, but marked as left off the sheet.
        change.classList.toggle("is-hidden-change", color.kind === "none");
        change.title = color.kind === "none" ? "Hidden on the sheet" : "";
      };

      const colorButton = document.createElement("button");
      colorButton.type = "button";
      colorButton.className = "delta-color";
      colorButton.setAttribute("aria-label", `${label} change color`);
      const applyColor = () => {
        colorButton.style.background = colorCss(deltaColorFor(id));
        updateChange();
      };
      colorButton.addEventListener("click", () => openColorPopover(colorButton, id, applyColor));

      /** Redraws a field from its reading, for when another field changes it. */
      const refreshField: Partial<Record<Side, () => void>> = {};
      const inputs = SIDES.map((side) => {
        const input = document.createElement("input");
        input.type = "text";
        input.inputMode = "decimal";
        input.className = "stat-input";
        input.value = reading[side].value;
        input.placeholder = PLACEHOLDERS[id]?.[side] ?? (source === "manual" ? "enter" : "—");
        // Shard's and Anvil Count's Before is the standing value: it changes only through
        // After and "Update" (or a reading when nothing is saved), never by typing over it.
        const standing = side === "before" && STANDING_STATS.has(id);
        input.readOnly = standing;
        input.setAttribute("aria-label", `${label} ${id === "fortune" ? (side === "before" ? "current" : "increment") : side}`);
        const applyState = () => {
          const state = readingState(reading[side], id, side);
          input.dataset.state = state;
          if (standing) {
            input.title = "To change this, type the new value in After and click Update";
            return;
          }
          input.title = reading[side].edited
            ? "Edited by you"
            : reading[side].fromPrevious
              ? reading[side].hidden
                ? side === "after"
                  ? "Not in the After screenshot (stat panel collapsed); same as Before"
                  : "Not in the Before screenshot (stat panel collapsed); filled from your previous output"
                : "Filled from your previous output (its After value)"
            : reading[side].kept
              ? "Saved value"
            : state === "missing"
              ? reading[side].hidden
                ? `Not shown in the ${side} screenshot (stat panel collapsed); enter it`
                : source === "manual" ? "Enter this value" : "Could not read this value; enter it"
              : reading[side].value.trim() === ""
                ? "Optional"
              : reading[side].verified
                ? "Read and format-checked"
                : `OCR confidence ${Math.round(reading[side].confidence * 100)}%`;
        };
        applyState();
        refreshField[side] = () => {
          input.value = reading[side].value;
          applyState();
        };
        input.addEventListener("input", () => {
          reading[side] = { value: input.value.trim(), confidence: 1, edited: true };
          if (isSticky(id)) setSticky(id, side, input.value.trim());
          // A hidden After that copies Before follows it.
          if (side === "before" && syncHiddenAfter(id)) refreshField.after?.();
          applyState();
          updateChange();
          updateReviewStatus();
          draw();
        });
        // On leaving the field, show the "%" the output will add ("84" -> "84%"). Shard fields
        // hold the game's count (215), so they lose a "%" instead.
        input.addEventListener("change", () => {
          const normalized = id === "shard" ? input.value.replace(/%/g, "").trim() : normalizeStatInput(id, input.value);
          if (normalized === input.value.trim()) return;
          input.value = normalized;
          input.dispatchEvent(new Event("input"));
        });
        return input;
      });

      const cells: HTMLElement[] = [...inputs];
      if (id === "fortune") {
        // After is the increment: drawn as "(+x)", and added to the current value on click.
        const group = document.createElement("div");
        group.className = "stat-cell";
        group.append(cellButton("Increment by", "Add this amount to the current Fortune", () => {
          const increment = numberOf(reading.after.value);
          if (increment === undefined) return;
          setField(id, "before", String(addDecimal(numberOf(reading.before.value) ?? 0, increment)));
          renderStatRows();
          draw();
        }), inputs[1]!);
        cells[1] = group;
      } else if (id === "shard") {
        // "Update" makes the new value the standing one; a blank After means no change.
        const group = document.createElement("div");
        group.className = "stat-cell";
        group.append(inputs[1]!, cellButton("Update", "Make After the new Before", () => {
          if (!updateShard()) return;
          renderStatRows();
          draw();
        }));
        cells[1] = group;
      }

      applyColor();
      row.append(name, ...cells, change, colorButton);
      statRows.append(row);
    }
    updateReviewStatus();
  }

  // ---------- Optional vision fallback ----------

  function applyVisionResults(localStats: ExtractedStat[], side: Side, visionResults: VisionResult[]): ExtractedStat[] {
    const overrides = new Map(
      visionResults.filter((result) => result.side === side).map((result) => [result.id, result]),
    );
    return localStats.map((stat) => {
      const override = overrides.get(stat.id);
      return override ? { ...stat, value: override.value, confidence: override.confidence } : stat;
    });
  }

  async function maybeRequestVision(panelStats: Record<Side, ExtractedStat[]>): Promise<VisionResult[] | undefined> {
    if (!visionEnabledControl.checked) return undefined;
    const threshold = Number(visionConfidenceControl.value) / 100;
    const tasks: VisionTask[] = SIDES.flatMap((side) => panelStats[side]
      .filter((stat) => stat.confidence < threshold)
      .map(({ id }) => ({ id, side })));
    if (tasks.length === 0) {
      visionStatusMessage.textContent = "No values below the fallback threshold; no proxy request was made.";
      return undefined;
    }

    let endpoint: URL;
    try {
      endpoint = new URL(visionProxyUrlInput.value.trim());
    } catch {
      visionStatusMessage.textContent = "Enter a valid proxy URL.";
      return undefined;
    }
    const isLocalhost = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
    if (
      endpoint.username || endpoint.password ||
      (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && isLocalhost))
    ) {
      visionStatusMessage.textContent = "Use an HTTPS proxy URL (HTTP is allowed only on localhost).";
      return undefined;
    }

    const images: Partial<Record<Side, string>> = {};
    for (const task of tasks) {
      const image = screenshotImages[task.side];
      const crops = cropRects[task.side];
      if (images[task.side] || !image || !crops) continue;
      images[task.side] = cropImageToCanvas(image, crops.stats, 4).toDataURL("image/png");
    }

    visionStatusMessage.textContent = `Sending ${tasks.length} low-confidence value${tasks.length === 1 ? "" : "s"} to proxy…`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const apiKey = visionApiKeyInput.value.trim();
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 45_000);
    try {
      const response = await fetch(endpoint.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: buildVisionPrompt(tasks), expectedCount: tasks.length, tasks, images }),
        signal: controller.signal,
      });
      if (!response.ok) {
        visionStatusMessage.textContent = `Proxy returned HTTP ${response.status}.`;
        return undefined;
      }
      const results = validateVisionResponse(await response.json() as unknown, tasks);
      visionStatusMessage.textContent = results
        ? `Proxy returned ${results.length} validated value${results.length === 1 ? "" : "s"}.`
        : "Proxy response did not match the requested JSON values.";
      return results;
    } catch (error) {
      visionStatusMessage.textContent = error instanceof DOMException && error.name === "AbortError"
        ? "Proxy request timed out."
        : "Proxy request failed. Check the URL and CORS settings.";
      return undefined;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  function saveVisionPreferences(): void {
    const preferences: VisionPreferences = {
      enabled: visionEnabledControl.checked,
      proxyUrl: visionProxyUrlInput.value.trim(),
      apiKey: visionApiKeyInput.value,
      confidenceThreshold: Number(visionConfidenceControl.value),
    };
    try {
      localStorage.setItem(VISION_STORAGE_KEY, JSON.stringify(preferences));
      visionStatusMessage.textContent = preferences.enabled ? "Enabled" : "Disabled";
    } catch {
      visionStatusMessage.textContent = "Could not save settings in this browser";
    }
  }

  const visionPreferences = loadVisionPreferences();
  visionEnabledControl.checked = visionPreferences.enabled;
  visionProxyUrlInput.value = visionPreferences.proxyUrl;
  visionApiKeyInput.value = visionPreferences.apiKey;
  visionConfidenceControl.value = String(visionPreferences.confidenceThreshold);
  visionConfidenceOutput.value = `${visionPreferences.confidenceThreshold}%`;
  visionSettingsPanel.hidden = !visionPreferences.enabled;
  visionStatusMessage.textContent = visionPreferences.enabled ? "Enabled" : "Disabled";
  visionEnabledControl.addEventListener("change", () => {
    visionSettingsPanel.hidden = !visionEnabledControl.checked;
    saveVisionPreferences();
  });
  visionProxyUrlInput.addEventListener("input", saveVisionPreferences);
  visionApiKeyInput.addEventListener("input", saveVisionPreferences);
  visionConfidenceControl.addEventListener("input", () => {
    visionConfidenceOutput.value = `${visionConfidenceControl.value}%`;
    saveVisionPreferences();
  });

  // ---------- Manual crop adjustment ----------

  function setActiveCropKind(side: Side, kind: CropKind): void {
    activeCropKinds[side] = kind;
    for (const button of app.querySelectorAll<HTMLButtonElement>(`.segmented[data-side="${side}"] .crop-kind-button`)) {
      button.setAttribute("aria-pressed", String(button.dataset.kind === kind));
    }
    updateCropViews();
  }

  for (const editor of app.querySelectorAll<HTMLElement>(".crop-editor")) {
    const side = editor.dataset.side as Side;
    let dragState: {
      mode: "move" | "create";
      kind: CropKind;
      pointerId: number;
      startX: number;
      startY: number;
      initialRect: CropRect;
    } | undefined;

    const pointerPosition = (event: PointerEvent) => {
      const bounds = query<HTMLImageElement>(editor, ".crop-source").getBoundingClientRect();
      return {
        x: Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)),
        y: Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)),
      };
    };

    editor.addEventListener("pointerdown", (event) => {
      const crops = cropRects[side];
      if (!crops) return;
      const clicked = (event.target as HTMLElement).closest<HTMLDivElement>(".crop-selection");
      const kind = (clicked?.dataset.kind as CropKind | undefined) ?? activeCropKinds[side];
      setActiveCropKind(side, kind);
      const { x, y } = pointerPosition(event);
      dragState = {
        mode: clicked ? "move" : "create",
        kind,
        pointerId: event.pointerId,
        startX: x,
        startY: y,
        initialRect: crops[kind],
      };
      editor.setPointerCapture(event.pointerId);
      event.preventDefault();
    });

    editor.addEventListener("pointermove", (event) => {
      const crops = cropRects[side];
      if (!dragState || dragState.pointerId !== event.pointerId || !crops) return;
      const { x, y } = pointerPosition(event);
      const deltaX = x - dragState.startX;
      const deltaY = y - dragState.startY;
      crops[dragState.kind] = dragState.mode === "move"
        ? clampCropRect({ ...dragState.initialRect, x: dragState.initialRect.x + deltaX, y: dragState.initialRect.y + deltaY })
        : clampCropRect({
          x: Math.min(dragState.startX, x),
          y: Math.min(dragState.startY, y),
          width: Math.max(0.005, Math.abs(deltaX)),
          height: Math.max(0.005, Math.abs(deltaY)),
        });
      updateCropViews();
    });

    const finishDrag = (event: PointerEvent) => {
      if (dragState?.pointerId !== event.pointerId) return;
      dragState = undefined;
      void readAllStats();
    };
    editor.addEventListener("pointerup", finishDrag);
    editor.addEventListener("pointercancel", finishDrag);
  }

  for (const button of app.querySelectorAll<HTMLButtonElement>(".crop-kind-button")) {
    button.addEventListener("click", () => {
      const side = button.closest<HTMLElement>(".segmented")?.dataset.side as Side;
      setActiveCropKind(side, button.dataset.kind as CropKind);
    });
  }

  for (const button of app.querySelectorAll<HTMLButtonElement>(".reset-crop")) {
    button.addEventListener("click", () => {
      const side = button.dataset.side as Side;
      const crops = cropRects[side];
      const detections = cropDetections[side];
      if (!crops || !detections) return;
      const kind = activeCropKinds[side];
      crops[kind] = detections[kind].rect;
      updateCropViews();
      void readAllStats();
    });
  }

  // ---------- Stored states ----------

  const stateNumber = (id: string | undefined) => states.findIndex((state) => state.id === id) + 1;

  function captureWorkspace(): Workspace {
    return structuredClone({
      readings: [...readings],
      deltaColors,
      crops: { ...cropRects },
      backgroundId: selectedBackground.id,
      sticky,
      previousForPair,
    });
  }

  function stateIsChanged(): boolean {
    if (!selectedStateId || stateBaseline === undefined) return false;
    return stateScreenshotsChanged || JSON.stringify(captureWorkspace()) !== stateBaseline;
  }

  function flash(message: string): void {
    flashMessage = message;
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashMessage = undefined;
      updateStoreButton();
    }, 2500);
    updateStoreButton();
  }

  /** Store on New (once there is a sheet), Update on a stored state (once it has changes). */
  function updateStoreButton(): void {
    const hasSheet = readings.size > 0;
    if (live()) {
      storeStateButton.hidden = !hasSheet;
      storeStateButton.textContent = "Store";
      storeStateButton.disabled = storing;
      storeStateButton.title = "Keep this stat sheet and its values as a new numbered state";
      stateNote.hidden = !flashMessage;
      stateNote.textContent = flashMessage ?? "";
      return;
    }
    const changed = stateIsChanged();
    storeStateButton.hidden = false;
    storeStateButton.textContent = "Update";
    storeStateButton.disabled = storing || !changed || !hasSheet;
    storeStateButton.title = changed ? "Save your changes to this state" : "No changes to save";
    stateNote.hidden = false;
    stateNote.textContent = flashMessage ??
      `State ${stateNumber(selectedStateId)}${changed ? ": changed, Update to keep it" : ""}`;
  }

  async function saveStateImages(id: string, output: Blob, withScreenshots: boolean): Promise<void> {
    await saveImage(stateImageKey(id, "output"), output);
    if (!withScreenshots) return;
    for (const side of SIDES) {
      const blob = screenshotBlobs[side];
      if (blob) await saveImage(stateImageKey(id, side), blob);
      else await deleteImage(stateImageKey(id, side));
    }
  }

  function setThumb(id: string, blob: Blob | undefined): void {
    const old = stateThumbs.get(id);
    if (old) URL.revokeObjectURL(old);
    if (blob) stateThumbs.set(id, URL.createObjectURL(blob));
    else stateThumbs.delete(id);
  }

  async function storeOrUpdateState(): Promise<void> {
    if (readings.size === 0 || storing) return;
    storing = true;
    updateStoreButton();
    try {
      // Taken together, before anything can change: the values and the sheet drawn from them.
      const workspace = captureWorkspace();
      const png = await sheetPng(outputCanvas, currentSheet());
      if (!png) return;
      const now = Date.now();
      if (live()) {
        const state: StoredState<Workspace> = { id: newStateId(), savedAt: now, updatedAt: now, workspace };
        if (!saveStates([...states, state])) {
          window.alert("This browser's storage is full, so the state couldn't be stored. Delete some states and try again.");
          return;
        }
        states = [...states, state];
        await saveStateImages(state.id, png, true);
        setThumb(state.id, png);
        rememberOutput("store");
        flash(`Stored as ${states.length}`);
        // The stored sheet shows the shard's change; from here on the new value is the standing one.
        if (updateShard()) {
          renderStatRows();
          draw();
        }
      } else {
        const id = selectedStateId!;
        const updated = states.map((state) => (state.id === id ? { ...state, workspace, updatedAt: now } : state));
        if (!saveStates(updated)) {
          window.alert("This browser's storage is full, so the state couldn't be updated.");
          return;
        }
        states = updated;
        await saveStateImages(id, png, stateScreenshotsChanged);
        setThumb(id, png);
        stateBaseline = JSON.stringify(workspace);
        stateScreenshotsChanged = false;
        rememberOutput("store");
        flash(`State ${stateNumber(id)} updated`);
      }
      renderStatesBar();
    } finally {
      storing = false;
      updateStoreButton();
    }
  }

  /** Puts a workspace on screen: values, colours, crops, background and screenshots. */
  async function applyWorkspace(workspace: Workspace, blobs: Partial<Record<Side, Blob>>, token: number): Promise<boolean> {
    extractionRun += 1;
    ocrProgress.hidden = true;
    clearScreenshotSlots();
    readings.clear();
    for (const [id, reading] of workspace.readings) readings.set(id, reading);
    deltaColors = workspace.deltaColors;
    Object.assign(sticky, workspace.sticky);
    previousForPair = workspace.previousForPair;
    const background = backgrounds.find((candidate) => candidate.id === workspace.backgroundId);
    if (background && background.id !== selectedBackground.id) chooseBackground(background);

    const loaded = await Promise.all(SIDES.map((side) => {
      const blob = blobs[side];
      return blob ? showScreenshot(side, blob) : Promise.resolve(false);
    }));
    if (token !== switchToken) return false;
    const both = loaded.every(Boolean) && detectCrops();
    if (both) {
      for (const side of SIDES) {
        const crops = workspace.crops[side];
        if (crops) cropRects[side] = crops;
      }
    }
    setPasteTarget(screenshotBlobs.before && !screenshotBlobs.after ? "after" : "before");
    if (readings.size > 0) {
      reviewPanel.hidden = false;
      updateCropViews();
      updatePreviousOutputBar();
      renderStatRows();
    } else if (both) {
      // New had screenshots but its reading hadn't finished: read them again.
      reviewPanel.hidden = false;
      updateCropViews();
      void readAllStats();
    } else {
      reviewPanel.hidden = true;
    }
    draw();
    return true;
  }

  /** Opens a stored state, or New (undefined). New's work is kept while a state is open. */
  async function selectState(id: string | undefined, force = false): Promise<void> {
    if (id === selectedStateId) return;
    if (!force && stateIsChanged() && !window.confirm(
      `Discard your changes to state ${stateNumber(selectedStateId)}?\n\nTo keep them, cancel and click Update first.`,
    )) return;
    const token = ++switchToken;
    if (live()) newDraft = { workspace: captureWorkspace(), blobs: { ...screenshotBlobs }, previousImage: previousImageBlob };
    selectedStateId = id;
    stateBaseline = undefined;
    stateScreenshotsChanged = false;
    flashMessage = undefined;
    renderStatesBar();

    if (id === undefined) {
      const draft = newDraft;
      newDraft = undefined;
      setPreviousImage(draft?.previousImage);
      await applyWorkspace(draft?.workspace ?? {
        readings: [], deltaColors: {}, crops: {}, backgroundId: selectedBackground.id,
        sticky: loadSticky(), previousForPair: loadPreviousOutput(),
      }, draft?.blobs ?? {}, token);
      return;
    }
    const state = states.find((candidate) => candidate.id === id);
    if (!state) return;
    setPreviousImage(undefined);
    const [before, after] = await Promise.all(SIDES.map((side) => loadImage(stateImageKey(id, side))));
    if (token !== switchToken) return;
    if (await applyWorkspace(structuredClone(state.workspace), { before, after }, token)) {
      stateBaseline = JSON.stringify(captureWorkspace());
      updateStoreButton();
    }
  }

  let draggedStateId: string | undefined;

  function renderStatesBar(): void {
    for (const option of stateList.querySelectorAll(".state-option")) option.remove();
    stateNewTile.setAttribute("aria-pressed", String(live()));
    // The open state's stored sheet, shown up top so it can be seen while its values are edited.
    const shownUrl = selectedStateId ? stateThumbs.get(selectedStateId) : undefined;
    stateOutput.hidden = !shownUrl;
    if (shownUrl) {
      if (stateOutputImage.getAttribute("src") !== shownUrl) stateOutputImage.src = shownUrl;
      stateOutputCaption.textContent = `State ${stateNumber(selectedStateId)}: stored output`;
    } else {
      stateOutputImage.removeAttribute("src");
    }
    states.forEach((state, index) => {
      const number = index + 1;
      const option = document.createElement("div");
      option.className = "state-option";
      option.dataset.id = state.id;
      option.draggable = true;
      option.tabIndex = 0;
      option.setAttribute("role", "button");
      option.setAttribute("aria-pressed", String(state.id === selectedStateId));
      option.setAttribute("aria-label", `Open state ${number}`);
      option.title = `State ${number}: drag to reorder`;

      const thumb = document.createElement("span");
      thumb.className = "state-thumb";
      const url = stateThumbs.get(state.id);
      if (url) thumb.style.backgroundImage = `url("${url}")`;
      const label = document.createElement("span");
      label.className = "state-number";
      label.textContent = String(number);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "state-remove";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `Delete state ${number}`);
      remove.title = `Delete state ${number}`;
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        void deleteStates([state.id]);
      });
      option.append(thumb, label, remove);

      option.addEventListener("click", () => void selectState(state.id));
      option.addEventListener("keydown", (event) => {
        if (event.target !== option || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        void selectState(state.id);
      });

      // Drag to reorder: dropping on a tile's left half puts the dragged one before it.
      const clearMarks = () => option.classList.remove("drop-before", "drop-after");
      const dropsAfter = (event: DragEvent) => {
        const bounds = option.getBoundingClientRect();
        return event.clientX > bounds.left + bounds.width / 2;
      };
      option.addEventListener("dragstart", (event) => {
        draggedStateId = state.id;
        event.dataTransfer?.setData("text/plain", String(number));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        option.classList.add("is-dragging");
      });
      option.addEventListener("dragend", () => {
        draggedStateId = undefined;
        for (const tile of stateList.querySelectorAll(".state-option")) {
          tile.classList.remove("is-dragging", "drop-before", "drop-after");
        }
      });
      option.addEventListener("dragover", (event) => {
        if (!draggedStateId || draggedStateId === state.id) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        const after = dropsAfter(event);
        option.classList.toggle("drop-after", after);
        option.classList.toggle("drop-before", !after);
      });
      option.addEventListener("dragleave", clearMarks);
      option.addEventListener("drop", (event) => {
        clearMarks();
        if (!draggedStateId || draggedStateId === state.id) return;
        event.preventDefault();
        const from = states.findIndex((candidate) => candidate.id === draggedStateId);
        states = moveItem(states, from, index + (dropsAfter(event) ? 1 : 0));
        saveStates(states);
        renderStatesBar();
        updateStoreButton();
      });
      stateList.append(option);
    });
    saveAllStatesButton.disabled = states.length === 0;
    deleteAllStatesButton.disabled = states.length === 0;
  }

  async function deleteStates(ids: string[], all = false): Promise<void> {
    const message = all
      ? `Delete all ${ids.length} stored state${ids.length === 1 ? "" : "s"}?`
      : `Delete state ${stateNumber(ids[0])}?`;
    const detail = all
      ? [
        "Stat sheets, values and screenshots are removed from this browser, and everything starts fresh:",
        "",
        "• Fortune goes back to 0, and Shard is cleared",
        "• The previous output becomes all 0s",
        "• Change colors go back to their defaults",
        "",
        "This can't be undone.",
      ].join("\n")
      : "Stat sheets, values and screenshots are removed from this browser. This can't be undone.";
    if (!window.confirm(`${message}\n\n${detail}`)) return;
    const removed = new Set(ids);
    states = states.filter((state) => !removed.has(state.id));
    saveStates(states);
    for (const id of ids) {
      setThumb(id, undefined);
      for (const part of ["output", ...SIDES] as const) void deleteImage(stateImageKey(id, part));
    }
    if (selectedStateId && removed.has(selectedStateId)) await selectState(undefined, true);
    // Back on New, so the reset reaches the saved values and previous output, not a state's copy.
    if (all) resetValues();
    renderStatesBar();
    updateStoreButton();
  }

  /** The parts of the File System Access API used here (Chrome and Edge have it). */
  interface DirectoryHandle {
    name: string;
    getFileHandle(name: string, options: { create: boolean }): Promise<{
      createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
    }>;
  }
  type DirectoryPicker = (options: { id?: string; mode: "readwrite" }) => Promise<DirectoryHandle>;

  /** Saves every state's sheet as 1.png, 2.png, …: into a chosen folder, or as a zip. */
  async function saveAllStates(): Promise<void> {
    if (states.length === 0) return;
    const showSaveLabel = (text: string) => {
      saveAllStatesButton.textContent = text;
      setTimeout(() => (saveAllStatesButton.textContent = "Save all"), 2500);
    };
    // Ask for the folder first, while the click still counts as the user's.
    const picker = (window as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
    let folder: DirectoryHandle | undefined;
    if (picker) {
      try {
        folder = await picker({ id: "stat-sheets", mode: "readwrite" });
      } catch (error) {
        if ((error as DOMException).name === "AbortError") return;
      }
    }
    const files = (await Promise.all(states.map(async (state, index) => ({
      name: `${index + 1}.png`,
      blob: await loadImage(stateImageKey(state.id, "output")),
    })))).filter((file): file is { name: string; blob: Blob } => file.blob !== undefined);
    if (files.length === 0) return;
    if (folder) {
      try {
        for (const file of files) {
          const writable = await (await folder.getFileHandle(file.name, { create: true })).createWritable();
          await writable.write(file.blob);
          await writable.close();
        }
        showSaveLabel(`Saved ${files.length} ✓`);
        return;
      } catch {
        // Writing was refused: fall back to a zip download.
      }
    }
    const zip = createZip(await Promise.all(files.map(async (file) => ({
      name: file.name,
      data: new Uint8Array(await file.blob.arrayBuffer()),
    }))));
    downloadBlob(new Blob([zip], { type: "application/zip" }), "stat-sheets.zip");
    showSaveLabel(`Saved ${files.length} ✓`);
  }

  stateNewTile.addEventListener("click", () => void selectState(undefined));
  storeStateButton.addEventListener("click", () => void storeOrUpdateState());
  saveAllStatesButton.addEventListener("click", () => void saveAllStates());
  deleteAllStatesButton.addEventListener("click", () => void deleteStates(states.map((state) => state.id), true));

  // ---------- Startup ----------

  await loadOutputFont(`${import.meta.env.BASE_URL}fonts/NavineDemo-SemiCondensedItalic.ttf`);
  takePreviousForPair();
  for (const stored of await listStoredBackgrounds()) {
    backgrounds.push(uploadedBackgroundConfig(stored.id, stored.name, stored.blob));
  }
  const savedId = loadSelectedBackgroundId();
  selectedBackground = backgrounds.find((background) => background.id === savedId) ?? backgrounds[0]!;
  renderBackgroundPicker();
  chooseBackground(selectedBackground);
  setPasteTarget("before");
  renderStatesBar();
  await Promise.all(states.map(async (state) => setThumb(state.id, await loadImage(stateImageKey(state.id, "output")))));
  renderStatesBar();
}

void initialize();
