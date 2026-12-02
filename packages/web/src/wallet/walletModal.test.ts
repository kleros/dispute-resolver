import { describe, expect, it, vi } from "vitest";
import { buildAppConfig } from "../env";
import { createAppKitSetup } from "./appKitSetup";
import { createWalletSetupStore, type CreateAppKitSetup } from "./setup";

const appKitState = vi.hoisted(() => ({ open: false }));

vi.mock("@reown/appkit", () => ({
  createAppKit: () => ({
    getThemeMode: () => "light",
    setThemeMode: () => undefined,
    ready: () => Promise.resolve(),
    getConnectors: () => [],
    getState: () => ({ ...appKitState }),
  }),
}));

vi.mock("@reown/appkit-adapter-wagmi", () => ({
  WagmiAdapter: class {
    readonly wagmiConfig = {};
  },
}));

const CONFIG = buildAppConfig({ REACT_APP_WALLETCONNECT_PROJECT_ID: "modal-test" }, { host: "localhost", origin: "http://localhost" });

describe("the wallet modal's open state", () => {
  it("is AppKit's own, read at each call", () => {
    const { modal } = createAppKitSetup(CONFIG, "modal-test");
    appKitState.open = true;
    expect(modal.isOpen()).toBe(true);
    appKitState.open = false;
    expect(modal.isOpen()).toBe(false);
  });

  it("is closed while AppKit is not loaded, and reading it loads nothing", () => {
    const load = vi.fn<() => Promise<CreateAppKitSetup>>(() => new Promise<never>(() => undefined));
    const { setup } = createWalletSetupStore(CONFIG, load).getSnapshot();
    if (setup.mode !== "appkit") throw new Error("Expected the AppKit stand-in.");
    expect(setup.modal.isOpen()).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });
});
