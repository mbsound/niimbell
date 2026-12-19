import { get, readable, writable } from "svelte/store";
import {
  AppConfigSchema,
  CsvParamsSchema,
  UserFontSchema,
  UserIconSchema,
  type CsvParams,
  type UserFont,
  type UserIcon,
  type AppConfig,
  type AutomationProps,
  type ConnectionState,
  type ConnectionType,
  type IdentifiedRoll,
  type ExportedLabelTemplate,
  ExportedLabelTemplateSchema,
} from "$/types";
import {
  CombinedRfidInfo,
  RequestCommandId,
  ResponseCommandId,
  Utils,
  instantiateClient,
  type HeartbeatData,
  type NiimbotAbstractClient,
  type PrinterInfo,
  type PrinterModelMeta,
  createPrinterInfo,
} from "@mmote/niimbluelib";
import { LocalStoragePersistence, writablePersisted } from "$/utils/persistence";
import { APP_CONFIG_DEFAULTS, CSV_DEFAULT, OBJECT_DEFAULTS_TEXT } from "$/defaults";
import z from "zod";
import { FileUtils } from "$/utils/file_utils";
import { RfidIdentifier } from "$/utils/rfid_identifier";
import { Toasts } from "$/utils/toasts";

export const fontCache = writable<string[]>([OBJECT_DEFAULTS_TEXT.fontFamily]);
export const appConfig = writablePersisted<AppConfig>("config", AppConfigSchema, APP_CONFIG_DEFAULTS);
export const userIcons = writablePersisted<UserIcon[]>("user_icons", z.array(UserIconSchema), []);
export const userFonts = writablePersisted<UserFont[]>("user_fonts", z.array(UserFontSchema), []);
export const loadedFonts = writable<FontFace[]>([]);

export const connectionState = writable<ConnectionState>("disconnected");
export const connectedPrinterName = writable<string>("");
export const printerClient = writable<NiimbotAbstractClient>();
export const heartbeatData = writable<HeartbeatData>();
export const printerInfo = writable<PrinterInfo>();
export const rfidInfo = writable<CombinedRfidInfo>({});
export const identifiedRoll = writable<IdentifiedRoll | undefined>();
export const detectedTemplates = writablePersisted<ExportedLabelTemplate[]>(
  "niimbell_detected_templates",
  z.array(ExportedLabelTemplateSchema),
  [],
);
export const activeTemplateRequest = writable<ExportedLabelTemplate | undefined>();
export const currentRollTemplate = writable<ExportedLabelTemplate | undefined>();
export const currentLabelExporter = writable<(() => ExportedLabelTemplate) | undefined>();
export const printerMeta = writable<PrinterModelMeta | undefined>();
export const heartbeatFails = writable<number>(0);
export const csvData = writablePersisted<CsvParams>("csv_params", CsvParamsSchema, { data: CSV_DEFAULT });
export const dimensionsUpdateRequest = writable<{width: number, height: number} | null>(null);

userFonts.subscribe(FileUtils.loadFonts);

export const automation = readable<AutomationProps | undefined>(
  (() => {
    try {
      return LocalStoragePersistence.loadAutomation() ?? undefined;
    } catch (e) {
      console.error(e);
    }
    return undefined;
  })(),
);

/** Barcode of the roll whose template was last loaded automatically */
let lastRecalledBarcode: string | undefined;

/**
 * Identify the inserted roll and load its template.
 *
 * RFID info is re-fetched after every print and on lid open/close, so the template is only
 * loaded when the roll differs from the last one. Otherwise user's canvas would be overwritten.
 */
const onRfidInfoFetched = async (info: CombinedRfidInfo) => {
  rfidInfo.set(info);

  const label = info.labelRfidInfo;

  if (label === undefined) {
    return; // unable to read, keep the current state
  }

  if (!label.tagPresent || !label.barCode) {
    identifiedRoll.set(undefined);
    currentRollTemplate.set(undefined);
    return;
  }

  if (get(appConfig).rfidAutoIdentify === false) {
    return;
  }

  const roll = await RfidIdentifier.identify(label.barCode, label);

  if (get(rfidInfo) !== info) {
    return; // disconnected or newer info received while identifying
  }

  identifiedRoll.set(roll);

  if (!roll) {
    return;
  }

  let tpl = get(detectedTemplates).find((t) => t.barcode === roll.barcode);

  if (roll.barcode === lastRecalledBarcode) {
    if (get(currentRollTemplate) === undefined) {
      currentRollTemplate.set(tpl);
    }
    return;
  }

  if (!tpl) {
    const newTpl = RfidIdentifier.createDefaultTemplateForRoll(roll, RfidIdentifier.getRollLayout(get(printerMeta)));
    detectedTemplates.update((list) => [...list, newTpl]);
    tpl = newTpl;
    Toasts.message(`Created new template for ${roll.name}`);
  } else {
    Toasts.message(`Recalled template for ${roll.name}`);
  }

  lastRecalledBarcode = roll.barcode;
  currentRollTemplate.set(tpl);
  activeTemplateRequest.set(tpl);
};

/** Re-read RFID tags and load the template of the inserted roll, even if the roll is not changed */
export const refreshRfidInfo = () => {
  lastRecalledBarcode = undefined;
  get(printerClient)?.fetchRfidInfo().catch(console.error);
};

export const initClient = (connectionType: ConnectionType) => {
  printerClient.update((prevClient: NiimbotAbstractClient) => {
    let newClient: NiimbotAbstractClient = prevClient;

    if (connectionType !== prevClient?.getType()) {
      if (prevClient !== undefined) {
        prevClient.disconnect();
      }

      newClient = instantiateClient(connectionType);

      const conf = get(appConfig);

      if (conf.packetIntervalMs !== undefined) {
        newClient.setPacketInterval(conf.packetIntervalMs);
      }

      newClient.on("packetsent", (e) => {
        console.log(`>> ${Utils.bufToHex(e.packet.toBytes())} (${RequestCommandId[e.packet.command]})`);
      });

      newClient.on("packetreceived", (e) => {
        console.log(`<< ${Utils.bufToHex(e.packet.toBytes())} (${ResponseCommandId[e.packet.command]})`);
      });

      newClient.on("connect", (e) => {
        heartbeatFails.set(0);
        connectionState.set("connected");
        connectedPrinterName.set(e.info.deviceName ?? "unknown");
      });

      newClient.on("printerinfofetched", (e) => {
        printerInfo.set(e.info);
        printerMeta.set(newClient.getModelMetadata());
      });

      newClient.on("disconnect", () => {
        connectionState.set("disconnected");
        connectedPrinterName.set("");
        printerInfo.set(createPrinterInfo());
        printerMeta.set(undefined);
        rfidInfo.set({});
        identifiedRoll.set(undefined);
        lastRecalledBarcode = undefined;
      });

      newClient.on("heartbeat", (e) => {
        heartbeatFails.set(0);
        heartbeatData.set(e.data);
      });

      newClient.on("rfidinfofetched", (e) => {
        onRfidInfoFetched(e.info).catch(console.error);
      });

      newClient.on("heartbeatfailed", (e) => {
        heartbeatFails.set(e.failedAttempts);
        console.warn(`Heartbeat failed ${e.failedAttempts}/${newClient.getHeartbeatMaxFails()}`);
      });
    }

    return newClient;
  });
};
