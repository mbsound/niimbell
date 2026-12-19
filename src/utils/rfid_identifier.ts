import type {
  ExportedLabelTemplate,
  IdentifiedRoll,
  LabelProps,
  LabelShape,
  LabelSplit,
  MirrorType,
  TailPosition,
} from "$/types";
import type { PrintDirection, PrinterModelMeta, RfidInfo } from "@mmote/niimbluelib";

const RFID_CACHE_KEY = "niimblue_rfid_roll_cache";
const API_URL = "https://print.niimbot.com/api/template/getCloudTemplateByOneCode";

export const PAPER_TYPE_NAMES: Record<number, string> = {
  1: "Gap label",
  2: "Black mark label",
  3: "Continuous label",
  4: "Perforated label",
  5: "Transparent label",
};

export interface RollLayout {
  printDirection: PrintDirection;
  dpmm: number;
  printheadPixels?: number;
}

interface CachedRoll {
  barcode: string;
  name: string;
  width: number;
  height: number;
  paperType: number;
  paperTypeName?: string;
  previewImage?: string;
  isCable?: boolean;
  cableLength?: number;
  cableDirection?: number;
  /** Missing in entries cached by older versions */
  rotate?: number;
}

const getCache = (): Record<string, CachedRoll> => {
  try {
    const raw = localStorage.getItem(RFID_CACHE_KEY);
    if (raw) {
      return JSON.parse(raw);
    }
  } catch (e) {
    console.error("Failed to read RFID cache", e);
  }
  return {};
};

const saveCache = (barcode: string, data: CachedRoll) => {
  try {
    const cache = getCache();
    cache[barcode] = data;
    localStorage.setItem(RFID_CACHE_KEY, JSON.stringify(cache));
  } catch (e) {
    console.error("Failed to save RFID cache", e);
  }
};

export class RfidIdentifier {
  public static async identify(barcode: string, rfidInfo?: RfidInfo): Promise<IdentifiedRoll | undefined> {
    if (!barcode || barcode.trim() === "") {
      return undefined;
    }

    const cleanBarcode = barcode.trim();
    const cache = getCache();
    let rollData = cache[cleanBarcode];

    if (rollData?.rotate === undefined) {
      try {
        const res = await fetch(API_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "niimbot-user-agent": "AppVersionName/999.0.0",
          },
          body: JSON.stringify({ oneCode: cleanBarcode }),
        });

        if (!res.ok) {
          throw new Error(`Niimbot API returned status ${res.status}`);
        }

        const json = await res.json();
        // data without dimensions is returned for unknown barcodes
        if (json.code === 1 && Number(json.data?.width) > 0 && Number(json.data?.height) > 0) {
          const d = json.data;
          const enName = [d.names, d.labelNames]
            .filter(Array.isArray)
            .flat()
            .find((n: any) => n.languageCode === "en" && n.name?.trim());
          const rollName = enName?.name || d.name || `${d.width}x${d.height}`;

          rollData = {
            barcode: cleanBarcode,
            name: rollName,
            width: Number(d.width) || 0,
            height: Number(d.height) || 0,
            paperType: Number(d.paperType) || 1,
            paperTypeName: PAPER_TYPE_NAMES[Number(d.paperType)] || `Type ${d.paperType}`,
            previewImage: d.previewImage || d.backgroundImage,
            isCable: Boolean(d.isCable),
            cableLength: Number(d.cableLength) || 0,
            cableDirection: Number(d.cableDirection) || 0,
            rotate: Number(d.rotate) || 0,
          };

          saveCache(cleanBarcode, rollData);
        }
      } catch (err) {
        console.error("Failed to query Niimbot cloud API for roll info:", err);
      }
    }

    if (!rollData?.width || !rollData.height) {
      return undefined;
    }

    const remainingPaper =
      rfidInfo?.allPaper !== undefined && rfidInfo?.usedPaper !== undefined && rfidInfo.allPaper > 0
        ? Math.max(0, rfidInfo.allPaper - rfidInfo.usedPaper)
        : undefined;

    return {
      ...rollData,
      allPaper: rfidInfo?.allPaper,
      usedPaper: rfidInfo?.usedPaper,
      remainingPaper,
    };
  }

  /** Get canvas layout parameters for the connected printer */
  public static getRollLayout(meta?: PrinterModelMeta): RollLayout {
    return {
      printDirection: meta?.printDirection ?? "left",
      dpmm: meta?.dpi === 300 ? 11.81 : 8,
      printheadPixels: meta?.printheadPixels,
    };
  }

  /**
   * Computes canvas LabelProps dimensions based on printer orientation.
   *
   * D110/D11 uses "left" print direction (canvas height is along the printhead, width is feed).
   * The tape is always narrower than the label length there.
   *
   * B1/B21 uses "top" print direction (canvas width is along the printhead, height is feed).
   * Roll width/height are given in the design orientation, `rotate` tells how the design is turned before printing:
   * the same 50x30 roll can be described as 50x30 (rotate 0) or 30x50 (rotate 270).
   *
   * For cable labels, sets fold split across the feed and mirrored flip so both sides match.
   */
  public static calculateLabelProps(
    roll: IdentifiedRoll,
    { printDirection, dpmm, printheadPixels }: RollLayout,
  ): Partial<LabelProps> {
    const isTop = printDirection === "top";
    const isTurned = roll.rotate === 90 || roll.rotate === 270;
    const cableLength = roll.isCable ? (roll.cableLength ?? 0) : 0;

    let acrossMm = Math.min(roll.width, roll.height);
    let feedMm = Math.max(roll.width, roll.height);

    if (isTop) {
      acrossMm = isTurned ? roll.height : roll.width;
      feedMm = isTurned ? roll.width : roll.height;
    }

    let acrossPx = Math.floor(acrossMm * dpmm);
    const feedPx = Math.floor((feedMm + cableLength) * dpmm);

    // 50mm labels are slightly wider than the 48mm printhead
    if (isTop && printheadPixels !== undefined) {
      acrossPx = Math.min(acrossPx, printheadPixels);
    }

    // Alignment must be multiple of 8
    acrossPx -= acrossPx % 8;

    const widthPx = isTop ? acrossPx : feedPx;
    const heightPx = isTop ? feedPx : acrossPx;

    const shape: LabelShape = roll.width === roll.height ? "circle" : "rect";

    let split: LabelSplit = "none";
    const splitParts = 2;
    let mirror: MirrorType = "none";
    let tailLength = 0;
    let tailPos: TailPosition = "right";

    if (roll.isCable) {
      split = isTop ? "horizontal" : "vertical";
      mirror = "flip"; // Symmetrical fold-over mirroring!
      if (cableLength > 0) {
        tailLength = Math.floor(cableLength * dpmm);
        const tailRight = roll.cableDirection === 1;

        if (isTop) {
          // turning the design clockwise moves its right side to the bottom, counterclockwise - to the top
          tailPos = tailRight === (roll.rotate !== 270) ? "bottom" : "top";
        } else {
          tailPos = tailRight ? "right" : "left";
        }
      }
    }

    return {
      printDirection,
      size: {
        width: widthPx,
        height: heightPx,
      },
      shape,
      split,
      splitParts,
      mirror,
      tailLength,
      tailPos,
    };
  }

  public static createDefaultTemplateForRoll(
    roll: IdentifiedRoll,
    layout: RollLayout,
  ): ExportedLabelTemplate {
    const labelProps = this.calculateLabelProps(roll, layout) as LabelProps;

    const width = labelProps.size.width;
    const height = labelProps.size.height;
    const tailLength = labelProps.tailLength ?? 0;

    let targetX = width / 2;
    let targetY = height / 2;
    let textWidth = Math.min(200, width * 0.8);

    if (labelProps.split === "vertical") {
      const flagWidth = width - tailLength;
      const sideAWidth = flagWidth / 2;
      const startX = labelProps.tailPos === "left" ? tailLength : 0;
      targetX = startX + sideAWidth / 2;
      targetY = height / 2;
      textWidth = Math.min(160, sideAWidth * 0.85);
    } else if (labelProps.split === "horizontal") {
      const sideAHeight = (height - tailLength) / 2;
      const startY = labelProps.tailPos === "top" ? tailLength : 0;
      targetY = startY + sideAHeight / 2;
      textWidth = Math.min(160, width * 0.85);
    }

    const defaultObject = {
      type: "Textbox",
      version: "6.5.4",
      originX: "center",
      originY: "center",
      left: Math.round(targetX),
      top: Math.round(targetY),
      width: Math.round(textWidth),
      height: 28,
      fill: "black",
      stroke: null,
      strokeWidth: 1,
      strokeDashArray: null,
      strokeLineCap: "butt",
      strokeDashOffset: 0,
      strokeLineJoin: "miter",
      strokeUniform: false,
      strokeMiterLimit: 4,
      scaleX: 1,
      scaleY: 1,
      angle: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      shadow: null,
      visible: true,
      backgroundColor: "",
      fillRule: "nonzero",
      paintFirst: "fill",
      globalCompositeOperation: "source-over",
      skewX: 0,
      skewY: 0,
      fontFamily: "Noto Sans Variable",
      fontWeight: "normal",
      fontSize: 22,
      text: roll.isCable ? "Cable Tag" : "Text",
      underline: false,
      overline: false,
      linethrough: false,
      textAlign: "center",
      fontStyle: "normal",
      lineHeight: 1,
      textBackgroundColor: "",
      charSpacing: 0,
      styles: [],
      direction: "ltr",
      path: null,
      pathStartOffset: 0,
      pathSide: "left",
      pathAlign: "baseline",
      minWidth: 20,
      splitByGrapheme: false,
    };

    return {
      barcode: roll.barcode,
      title: roll.name,
      label: labelProps,
      canvas: {
        version: "6.5.4",
        objects: [defaultObject as any],
      },
      timestamp: Date.now(),
    };
  }
}
