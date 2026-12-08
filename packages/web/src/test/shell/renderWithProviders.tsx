import type { QueryClient } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import type { AtlasUploader } from "../../atlas";
import type { CoreDeps } from "../../data";
import { ChainNoticeToasts, ColorSchemeProvider, PageFrame, ToastProvider, WriteToasts } from "../../shell";
import { createColorSchemeStore } from "../../theme";
import { TestAtlasProvider } from "../atlas";
import { TestDataProvider } from "../data";
import { renderAtPath, type RoutedRenderResult } from "../routing";
import { WritesInFlightProvider } from "../../wallet";
import { TestWalletProvider, createTestWallet, type TestWallet } from "../wallet";

interface RenderWithProvidersOptions {
  /** The URL the router starts at; default `/1`. The screen renders under the app's `/:chainId` layout. */
  readonly path?: string;
  readonly deps?: CoreDeps;
  readonly client?: QueryClient;
  /** The wallet; default a disconnected `createTestWallet()`. Connect it with `await result.wallet.connect()`. */
  readonly wallet?: TestWallet;
  readonly uploader?: AtlasUploader;
  /** `test` (default): routing's `TestFrame`, children only. `page`: the app's `PageFrame` with header and footer. */
  readonly frame?: "test" | "page";
}

interface ProvidersRenderResult extends RoutedRenderResult {
  readonly wallet: TestWallet;
}

export function renderWithProviders(ui: ReactElement, options: RenderWithProvidersOptions = {}): ProvidersRenderResult {
  const { path = "/1", deps, client, uploader, frame = "test" } = options;
  const wallet = options.wallet ?? createTestWallet();
  // A detached root, so no test themes the document.
  const colorScheme = createColorSchemeStore({ root: document.createElement("div"), media: null, storage: null });
  function Providers({ children }: { readonly children?: ReactNode }) {
    return (
      <TestDataProvider deps={deps} client={client}>
        <TestWalletProvider wallet={wallet}>
          <TestAtlasProvider uploader={uploader}>
            <WritesInFlightProvider>
              <ToastProvider>
                <WriteToasts>
                  <ChainNoticeToasts>
                    <ColorSchemeProvider store={colorScheme}>{children}</ColorSchemeProvider>
                  </ChainNoticeToasts>
                </WriteToasts>
              </ToastProvider>
            </WritesInFlightProvider>
          </TestAtlasProvider>
        </TestWalletProvider>
      </TestDataProvider>
    );
  }
  return { ...renderAtPath(ui, path, { wrapper: Providers, frame: frame === "page" ? PageFrame : undefined }), wallet };
}
