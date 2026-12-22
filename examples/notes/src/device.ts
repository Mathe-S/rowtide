// #region quickstart-device
import type { DeviceCodeLoaders } from "@rowtide/sync/browser";
import type { Caller } from "../../shared/tokens";

/** The device code by object kind, each loaded on first use. A second kind is a second entry. */
export const loaders: DeviceCodeLoaders<"notes", Caller> = {
  notes: async () => {
    const [{ deviceRunner }, { notesDefinition }] = await Promise.all([import("../../shared/device"), import("../definition")]);
    return deviceRunner(notesDefinition);
  },
};
// #endregion quickstart-device
