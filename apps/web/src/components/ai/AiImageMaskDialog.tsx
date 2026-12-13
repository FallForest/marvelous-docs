import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { createFocusReturn } from "../../lib/focus";
import AiImageAnnotationPicker from "./AiImageAnnotationPicker";
import AiImageMaskBrush from "./AiImageMaskBrush";
import "../../styles/ai-image-mask.css";

const MAX_PIXELS = 8_388_608;

type BrushModeProps = {
  /** Brush selection: it hands over one mask and the caller decides what to do. */
  annotation?: undefined;
  onApply: (maskBase64: string) => void;
};

type AnnotationModeProps = {
  /**
   * Multi-point annotation: the picker paints marks and sends one prompt. A
   * resolved `true` means the turn was accepted, so the dialog closes; `false`
   * or a rejection keeps it open for another attempt.
   */
  annotation: {
    onApply: (mask: string, prompt: string) => Promise<boolean>;
  };
  onApply?: never;
};

export type AiImageMaskDialogProps = {
  /** Source-agnostic loader in the parent; remounting picks up a new source. */
  loadImage: (signal: AbortSignal) => Promise<Blob>;
  onClose: () => void;
} & (BrushModeProps | AnnotationModeProps);

type Ready = { url: string; width: number; height: number };

export default function AiImageMaskDialog({ loadImage, annotation, onApply, onClose }: AiImageMaskDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const focusReturn = useRef<ReturnType<typeof createFocusReturn> | null>(null);
  // Set synchronously on close and on unmount, so an encode that settles after
  // the picker is gone can never dispatch into the parent.
  const closedRef = useRef(false);
  const [asset, setAsset] = useState<Ready | null>(null);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    const dialog = dialogRef.current;
    if (closedRef.current || !dialog?.open) return;
    closedRef.current = true;
    dialog.close();
    // The parent unmounts this dialog on close, so the effect cleanup owns the
    // restore. Restoring here as well would hand focus back twice.
    onClose();
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handle = createFocusReturn();
    focusReturn.current = handle;
    handle.record();
    // StrictMode runs mount, cleanup, then mount again: the cleanup marks the
    // dialog closed, so a fresh mount has to clear that before showing it.
    closedRef.current = false;
    dialog.showModal();
    return () => {
      closedRef.current = true;
      // Close the native dialog first: focus cannot be handed back while the
      // modal still holds the focus trap.
      if (dialog.open) dialog.close();
      handle.restore({ overlay: dialog });
      focusReturn.current = null;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    const revoke = () => {
      if (!url) return;
      URL.revokeObjectURL(url);
      url = undefined;
    };
    setAsset(null);
    setError(null);

    void (async () => {
      try {
        const blob = await loadImage(controller.signal);
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        const probe = new Image();
        probe.src = url;
        await probe.decode(); // decoding applies EXIF orientation first
        if (controller.signal.aborted) return;
        const { naturalWidth: width, naturalHeight: height } = probe;
        if (!width || !height) throw new Error("empty");
        if (width * height > MAX_PIXELS) {
          revoke();
          setError("图片超过 8,388,608 像素，无法编辑。");
          return;
        }
        setAsset({ url, width, height });
      } catch {
        revoke();
        if (!controller.signal.aborted) setError("图片加载失败，请重试。");
      }
    })();

    return () => {
      controller.abort();
      revoke();
    };
  }, [loadImage]);

  const onCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.target === event.currentTarget) close();
  };

  const annotationMode = annotation !== undefined;

  return (
    <dialog
      ref={dialogRef}
      className="ai-image-mask-dialog"
      aria-labelledby="ai-image-mask-title"
      aria-busy={!asset && !error}
      onCancel={onCancel}
    >
      <header className="ai-image-mask-header">
        <h2 id="ai-image-mask-title">{annotationMode ? "标注编辑" : "圈选编辑"}</h2>
        <button type="button" className="ai-image-mask-dialog__cancel" onClick={close}>
          {annotationMode ? "取消标注" : "取消圈选"}
        </button>
      </header>
      {error ? (
        <p className="ai-image-mask-dialog__error" role="alert">
          {error}
        </p>
      ) : asset ? (
        annotationMode ? (
          <AiImageAnnotationPicker
            url={asset.url}
            width={asset.width}
            height={asset.height}
            onApply={async (mask, prompt) => {
              // A submit that lands after the picker was dismissed or unmounted
              // is dropped instead of reaching the assistant.
              if (closedRef.current || !dialogRef.current?.open) return false;
              try {
                const accepted = await annotation.onApply(mask, prompt);
                if (!accepted) return false;
                // The controller accepted the turn without waiting for the
                // provider, so the picker closes now.
                close();
                return true;
              } catch {
                // A rejected submission is not an accepted turn: stay open.
                return false;
              }
            }}
          />
        ) : (
          <AiImageMaskBrush
            url={asset.url}
            width={asset.width}
            height={asset.height}
            onApply={(mask) => {
              if (dialogRef.current?.open) onApply?.(mask);
            }}
          />
        )
      ) : (
        <p className="ai-image-mask-dialog__status" role="status">
          正在加载图片…
        </p>
      )}
    </dialog>
  );
}