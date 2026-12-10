import { isSafeNavigationUrl } from "@dispute-resolver/core";
import { Button, Modal } from "@kleros/ui-components-library";
import { useState, type ReactNode } from "react";
import { ExternalLink } from "./ExternalLink";
import { toGatewayUrl } from "./imageGuard";
import { useCheckedImage } from "./useCheckedImage";

const NOTE_CLASS = "text-klerosUIComponentsSecondaryText";

/** Not the library's Button: it renders a `<p>`, and this sits inside a markdown paragraph. */
const TRIGGER_CLASS =
  "inline rounded-base border border-dashed border-klerosUIComponentsStroke px-2 text-klerosUIComponentsPrimaryBlue hover:cursor-pointer hover:border-klerosUIComponentsPrimaryBlue focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-klerosUIComponentsPrimaryBlue [overflow-wrap:anywhere]";

interface ImageLinkProps {
  readonly url: string;
  readonly label: string;
}

/** Opens `url` in a new tab only after the reader confirms; the image itself is never fetched here. */
function ConfirmedImageLink({ url, label }: ImageLinkProps) {
  const [open, setOpen] = useState(false);
  const { host } = new URL(url);
  return (
    <>
      <button
        type="button"
        className={TRIGGER_CLASS}
        onClick={(event) => {
          // The placeholder can sit inside a markdown link, which would otherwise open on the same click.
          event.preventDefault();
          setOpen(true);
        }}
      >
        {label}
      </button>
      <Modal isOpen={open} isDismissable onOpenChange={setOpen} ariaLabel="Open an external image" className="h-auto w-[calc(100vw-32px)] max-w-[480px]">
        <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-6">
          <h2 className="font-semibold text-klerosUIComponentsPrimaryText">Open an external image?</h2>
          <p className="text-klerosUIComponentsPrimaryText">This image is not shown here. Opening it loads the file from {host} in a new tab, without the size check.</p>
          <p className="[overflow-wrap:anywhere]">
            <ExternalLink href={url}>{url}</ExternalLink>
          </p>
          <div className="flex justify-end">
            <Button
              text="Close"
              variant="secondary"
              onPress={() => {
                setOpen(false);
              }}
            />
          </div>
        </div>
      </Modal>
    </>
  );
}

interface CheckedImageProps {
  readonly url: string;
  readonly alt: string;
  readonly title?: string;
  readonly fallback: ReactNode;
}

/** Shows the image only once its check accepts it, and `fallback` when the check refuses it or the browser cannot decode it. */
function CheckedImage({ url, alt, title, fallback }: CheckedImageProps) {
  const { ref, ...checked } = useCheckedImage(url);
  const [broken, setBroken] = useState(false);
  if (checked.status === "failed" || broken) return <>{fallback}</>;
  if (checked.status === "loading") {
    return (
      <span ref={ref} className={NOTE_CLASS}>
        {alt === "" ? "Loading image" : alt}
      </span>
    );
  }
  return (
    <img
      src={checked.src}
      alt={alt}
      title={title}
      referrerPolicy="no-referrer"
      onError={() => {
        setBroken(true);
      }}
      className="inline-block h-auto max-h-[600px] max-w-full object-contain align-middle"
    />
  );
}

interface MarkdownImageProps {
  readonly src?: string;
  readonly alt?: string;
  readonly title?: string;
}

/**
 * IPFS images load from the Kleros gateway, other https images from their own host, each only after the size check.
 * When another host refuses the check, a placeholder names the host. Any other URL keeps only its alt text.
 */
export function MarkdownImage({ src, alt = "", title }: MarkdownImageProps) {
  const gatewayUrl = toGatewayUrl(src);
  if (gatewayUrl !== null) {
    const notice = (
      <span className="inline-flex flex-wrap items-center gap-2 align-middle">
        <span className={NOTE_CLASS}>Image could not be shown</span>
        <ConfirmedImageLink url={gatewayUrl} label="Open file" />
      </span>
    );
    return <CheckedImage key={gatewayUrl} url={gatewayUrl} alt={alt} title={title} fallback={notice} />;
  }
  if (src === undefined || !isSafeNavigationUrl(src)) return alt ? <span>{alt}</span> : null;
  const url = src.trim();
  const placeholder = <ConfirmedImageLink url={url} label={`Image from ${new URL(url).host}`} />;
  return <CheckedImage key={url} url={url} alt={alt} title={title} fallback={placeholder} />;
}
