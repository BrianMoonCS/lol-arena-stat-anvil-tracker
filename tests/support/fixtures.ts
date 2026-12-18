import { fileURLToPath } from "node:url";
import { detectAnvilCounter, detectHealthBar, detectShardCounter, detectStatPanel } from "../../src/core/detect";
import { toPixelRect, type PixelImage, type PixelRect } from "../../src/core/pixels";
import { readPng } from "./png";

export type Side = "before" | "after";

interface SideTruth {
  /** Normalized OCR form (no spaces); "" for a stat the screenshot doesn't show. */
  stats: Record<string, string>;
  anvilCount: string;
  health: string;
  /** The shard item's stack count, for screenshots that show the inventory. */
  shard?: string;
}

export interface ExamplePair {
  name: string;
  files: Record<Side, string>;
  truth: Record<Side, SideTruth>;
}

const HIDDEN_TOP_HALF = {
  healAndShieldPower: "",
  armorPenetration: "",
  magicPenetration: "",
  omnivamp: "",
  tenacity: "",
};

/** Screenshot pairs in public/screenshots with hand-verified values. */
export const EXAMPLE_PAIRS: ExamplePair[] = [
  {
    name: "tight crop, full panels",
    files: { before: "before.png", after: "after.png" },
    truth: {
      after: {
        stats: {
          healAndShieldPower: "0%",
          armorPenetration: "101|0%",
          magicPenetration: "0|0%",
          omnivamp: "0%",
          tenacity: "0%",
          attackDamage: "139",
          abilityPower: "30",
          armor: "233",
          magicResistance: "223",
          attackSpeed: "1.49",
          abilityHaste: "290",
          criticalStrikeChance: "0%",
          movementSpeed: "577",
        },
        anvilCount: "16",
        health: "3160",
      },
      before: {
        stats: {
          healAndShieldPower: "0%",
          armorPenetration: "96|0%",
          magicPenetration: "0|0%",
          omnivamp: "0%",
          tenacity: "0%",
          attackDamage: "89",
          abilityPower: "0",
          armor: "227",
          magicResistance: "216",
          attackSpeed: "1.34",
          abilityHaste: "259",
          criticalStrikeChance: "0%",
          movementSpeed: "577",
        },
        anvilCount: "13",
        health: "3160",
      },
    },
  },
  {
    // The user's sample output 4 was made from this pair.
    name: "collapsed Before panel",
    files: { before: "collapsed-before.png", after: "collapsed-after.png" },
    truth: {
      after: {
        stats: {
          healAndShieldPower: "0%",
          armorPenetration: "32|23%",
          magicPenetration: "0|0%",
          omnivamp: "9%",
          tenacity: "0%",
          attackDamage: "72",
          abilityPower: "0",
          armor: "75",
          magicResistance: "57",
          attackSpeed: "0.91",
          abilityHaste: "20",
          criticalStrikeChance: "0%",
          movementSpeed: "330",
        },
        anvilCount: "1",
        health: "1713",
      },
      before: {
        stats: {
          ...HIDDEN_TOP_HALF,
          attackDamage: "107",
          abilityPower: "20",
          armor: "75",
          magicResistance: "91",
          attackSpeed: "0.91",
          abilityHaste: "20",
          criticalStrikeChance: "0%",
          movementSpeed: "370",
        },
        anvilCount: "1",
        health: "1713",
      },
    },
  },
  {
    // AP "0" was read as "4" and MR came back with low confidence on these.
    name: "AP 0 and MR",
    files: { before: "ap-mr-before.png", after: "ap-mr-after.png" },
    truth: {
      after: {
        stats: {
          healAndShieldPower: "0%",
          armorPenetration: "15|0%",
          magicPenetration: "0|0%",
          omnivamp: "0%",
          tenacity: "0%",
          attackDamage: "84",
          abilityPower: "0",
          armor: "135",
          magicResistance: "116",
          attackSpeed: "1.08",
          abilityHaste: "158",
          criticalStrikeChance: "0%",
          movementSpeed: "577",
        },
        anvilCount: "10",
        health: "2775",
      },
      before: {
        stats: {
          ...HIDDEN_TOP_HALF,
          attackDamage: "84",
          abilityPower: "0",
          armor: "145",
          magicResistance: "126",
          attackSpeed: "1.08",
          abilityHaste: "158",
          criticalStrikeChance: "0%",
          movementSpeed: "536",
        },
        anvilCount: "10",
        health: "2775",
      },
    },
  },
  {
    // The After's MR "213" touches the portrait frame and read as "21".
    name: "MR touching the portrait",
    files: { before: "mr-overlap-before.png", after: "mr-overlap-after.png" },
    truth: {
      after: {
        stats: {
          healAndShieldPower: "0%",
          armorPenetration: "58|0%",
          magicPenetration: "0|0%",
          omnivamp: "0%",
          tenacity: "0%",
          attackDamage: "86",
          abilityPower: "0",
          armor: "221",
          magicResistance: "213",
          attackSpeed: "1.32",
          abilityHaste: "275",
          criticalStrikeChance: "0%",
          movementSpeed: "581",
        },
        anvilCount: "12",
        health: "2965",
      },
      before: {
        stats: {
          ...HIDDEN_TOP_HALF,
          attackDamage: "86",
          abilityPower: "0",
          armor: "141",
          magicResistance: "119",
          attackSpeed: "1.10",
          abilityHaste: "174",
          criticalStrikeChance: "0%",
          movementSpeed: "581",
        },
        anvilCount: "10",
        health: "2965",
      },
    },
  },
  {
    // ~1000px wide captures with the shop bar and a LEVEL UP prompt around the panel;
    // MR "216" touched the portrait frame through faint pixels and read as "21".
    name: "higher resolution",
    files: { before: "hires-before.png", after: "hires-after.png" },
    truth: {
      after: {
        stats: {
          healAndShieldPower: "0%",
          armorPenetration: "96|0%",
          magicPenetration: "0|0%",
          omnivamp: "0%",
          tenacity: "0%",
          attackDamage: "89",
          abilityPower: "0",
          armor: "227",
          magicResistance: "216",
          attackSpeed: "1.34",
          abilityHaste: "259",
          criticalStrikeChance: "0%",
          movementSpeed: "577",
        },
        anvilCount: "13",
        health: "3160",
      },
      before: {
        stats: {
          ...HIDDEN_TOP_HALF,
          attackDamage: "89",
          abilityPower: "0",
          armor: "227",
          magicResistance: "216",
          attackSpeed: "1.34",
          abilityHaste: "259",
          criticalStrikeChance: "0%",
          movementSpeed: "577",
        },
        anvilCount: "12",
        health: "3160",
      },
    },
  },
];

/** Builds a truth record for a panel; `top` is undefined when the top half is collapsed. */
function panel(
  top: [heal: string, armorPen: string, magicPen: string, omnivamp: string, tenacity: string] | undefined,
  bottom: [ad: string, ap: string, armor: string, mr: string, as: string, ah: string, crit: string, ms: string],
): Record<string, string> {
  const [healAndShieldPower, armorPenetration, magicPenetration, omnivamp, tenacity] = top ?? ["", "", "", "", ""];
  const [attackDamage, abilityPower, armor, magicResistance, attackSpeed, abilityHaste, criticalStrikeChance, movementSpeed] = bottom;
  return {
    healAndShieldPower, armorPenetration, magicPenetration, omnivamp, tenacity,
    attackDamage, abilityPower, armor, magicResistance, attackSpeed, abilityHaste, criticalStrikeChance, movementSpeed,
  };
}

export interface ExampleScreenshot {
  file: string;
  /** What made it hard for the crop detection before it was fixed. */
  note: string;
  /** anvilCount "" means the screenshot has no anvil icon. */
  truth: SideTruth;
  /**
   * Values too small to read reliably. Each must come back flagged for the user (confidence
   * 0) rather than as a wrong value that looks fine.
   */
  flagged?: string[];
}

/**
 * Single screenshots in tests/fixtures/screenshots, with hand-verified values, that the
 * automatic crops used to get wrong. Kept out of public/ so they don't ship with the site.
 */
export const EXAMPLE_SCREENSHOTS: ExampleScreenshot[] = [
  {
    file: "image1.png", note: "damaged Health bar, LEVEL UP prompt",
    truth: { stats: panel(undefined, ["369", "40", "102", "60", "0.81", "40", "52%", "388"]), anvilCount: "11", health: "2506" },
  },
  {
    file: "image3.png", note: "damaged Health bar",
    truth: { stats: panel(["0%", "30|0%", "0|0%", "30%", "2%"], ["1017", "260", "130", "65", "0.85", "100", "51%", "387"]), anvilCount: "22", health: "2864" },
  },
  {
    file: "image4.png", note: "sandy scenery around the panel",
    truth: { stats: panel(undefined, ["1191", "260", "136", "68", "0.87", "100", "86%", "387"]), anvilCount: "22", health: "3048" },
  },
  {
    file: "image5.png", note: "max health past the green part of the bar",
    truth: { stats: panel(["0%", "201|0%", "0|0%", "34%", "5%"], ["3025", "469", "178", "101", "0.90", "156", "100%", "453"]), anvilCount: "44", health: "5326" },
  },
  {
    file: "image6.png", note: "sandy scenery, max health past the green",
    truth: { stats: panel(undefined, ["3078", "469", "185", "104", "0.92", "156", "100%", "453"]), anvilCount: "44", health: "5560" },
  },
  {
    file: "image7.png", note: "grey (not gold) border, no anvil icon",
    truth: { stats: panel(undefined, ["56", "0", "35", "37", "0.65", "20", "50%", "330"]), anvilCount: "", health: "1031" },
  },
  {
    file: "image8.png", note: "grey border, dark scenery",
    truth: { stats: panel(undefined, ["56", "0", "65", "67", "0.81", "20", "50%", "330"]), anvilCount: "1", health: "1031" },
  },
  {
    file: "image9.png", note: "very small capture (panel ~115 px wide)",
    // Its "%" signs are a few loose pixels; "0|0%" comes back as "0|".
    flagged: ["armorPenetration"],
    truth: { stats: panel(["0%", "0|0%", "45|0%", "0%", "0%"], ["139", "409", "119", "92", "1.29", "125", "100%", "345"]), anvilCount: "19", health: "3043" },
  },
  {
    file: "image10.png", note: "shop bar overlapping the panel top",
    truth: { stats: panel(["0%", "0|0%", "45|18%", "0%", "0%"], ["145", "461", "132", "97", "1.33", "125", "100%", "345"]), anvilCount: "22", health: "3411" },
  },
  {
    file: "image12.png", note: "tooltip and scenery around the panel",
    truth: { stats: panel(["0%", "0|0%", "75|18%", "0%", "0%"], ["186", "576", "145", "103", "1.43", "165", "100%", "345"]), anvilCount: "34", health: "4193" },
  },
  {
    file: "image13.png", note: "panel at the very left edge, red scenery",
    truth: { stats: panel(undefined, ["68", "25", "51", "45", "0.72", "0", "0%", "428"]), anvilCount: "1", health: "942" },
  },
  {
    file: "image14.png", note: "DPS overlay left of the panel, green scenery",
    truth: { stats: panel(["0%", "0|0%", "30|0%", "50%", "5%"], ["115", "248", "322", "264", "1.53", "169", "0%", "390"]), anvilCount: "22", health: "4662" },
  },
  {
    file: "image15.png", note: "collapsed panel",
    truth: { stats: panel(undefined, ["97", "40", "260", "93", "1.69", "45", "0%", "352"]), anvilCount: "6", health: "2428" },
  },
  {
    file: "image16.png", note: "sandy scenery, LEVEL UP prompt",
    truth: { stats: panel(undefined, ["306", "662", "414", "115", "2.47", "75", "0%", "352"]), anvilCount: "14", health: "3013" },
  },
  {
    file: "shard1.png", note: "wide capture with the inventory: shard 215",
    truth: { stats: panel(["0%", "149|0%", "0|0%", "54%", "6%"], ["139", "0", "272", "200", "1.75", "300", "0%", "347"]), anvilCount: "16", health: "3160", shard: "215" },
  },
  {
    file: "shard2.png", note: "inventory, collapsed panel, no anvil icon: shard 215",
    truth: { stats: panel(undefined, ["225", "0", "442", "295", "5.11", "418", "0%", "443"]), anvilCount: "", health: "3766", shard: "215" },
  },
  {
    file: "shard3.png", note: "small capture, damaged health bar: shard 215",
    truth: { stats: panel(["0%", "149|0%", "0|0%", "54%", "6%"], ["136", "0", "266", "196", "1.73", "300", "0%", "347"]), anvilCount: "16", health: "2965", shard: "215" },
  },
  {
    file: "grey1.png", note: "greyed-out items (dead), marker line through the max health: shard 215",
    truth: { stats: panel(["0%", "214|0%", "0|0%", "54%", "6%"], ["165", "0", "279", "203", "2.91", "396", "0%", "445"]), anvilCount: "22", health: "3358", shard: "215" },
  },
  {
    file: "grey2.png", note: "greyed-out items (dead), marker line through the max health: shard 215",
    truth: { stats: panel(["0%", "246|0%", "0|0%", "54%", "5%"], ["197", "0", "331", "287", "4.07", "418", "0%", "443"]), anvilCount: "32", health: "3358", shard: "215" },
  },
  {
    file: "anvil31.png", note: "anvil counter 31 next to small item icons: shard 213",
    truth: { stats: panel(["0%", "0|0%", "96|0%", "0%", "5%"], ["184", "145", "324", "245", "5.32", "368", "100%", "548"]), anvilCount: "31", health: "5796", shard: "213" },
  },
];

export interface LoadedScreenshot {
  image: PixelImage;
  panel: PixelRect;
  collapsed: boolean;
  health: PixelRect;
  anvilValue: PixelRect;
  /** False when no Anvil icon was found; the app doesn't read the fallback box then. */
  anvilFound: boolean;
  /** Where the shard's stack count is, when the screenshot shows the inventory. */
  shardValue?: PixelRect;
}

const SCREENSHOT_FOLDERS = {
  /** The example pairs, which the app also serves for "Load example pair". */
  public: "../../public/screenshots/",
  /** Test-only screenshots (EXAMPLE_SCREENSHOTS). */
  fixtures: "../fixtures/screenshots/",
} as const;

/** Loads one screenshot and runs the same detection the app does. */
export function loadScreenshot(file: string, folder: keyof typeof SCREENSHOT_FOLDERS = "public"): LoadedScreenshot {
  const image = readPng(fileURLToPath(new URL(`${SCREENSHOT_FOLDERS[folder]}${file}`, import.meta.url)));
  const stats = detectStatPanel(image as ImageData);
  const healthRect = detectHealthBar(image as ImageData, stats.rect).rect;
  const anvil = detectAnvilCounter(image as ImageData, stats.rect, healthRect);
  const shard = detectShardCounter(image as ImageData, healthRect);
  return {
    image,
    panel: toPixelRect(stats.rect, image.width, image.height),
    collapsed: stats.method === "collapsed-panel",
    health: toPixelRect(healthRect, image.width, image.height),
    anvilValue: toPixelRect(anvil.valueRect, image.width, image.height),
    anvilFound: anvil.confidence >= 0.35,
    shardValue: shard && toPixelRect(shard.valueRect, image.width, image.height),
  };
}
