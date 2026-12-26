// #region setup-tab
import { startDeviceSync, type DeviceSync, type DeviceSyncOptions, type TabApp } from "@rowtide/sync/browser";
// #endregion setup-tab

/** docs/setup.md: the module a page imports once someone is signed in. */

declare const app: TabApp;

// #region setup-tab
// `app` is your `TabApp`: the names of your locks, your two workers, your hub.
export const startSync = (options: DeviceSyncOptions): DeviceSync => startDeviceSync(options, app);
// #endregion setup-tab
