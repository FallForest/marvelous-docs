import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type SyntheticEvent,
} from 'react';
import { api } from '../../lib/endpoints';
import {
  copyAiImage,
  downloadAiImage,
  fetchAiChatAsset,
  sanitizeHttpsImageUrl,
  type AiImage,
  type AiImageGalleryItem,
} from '../../lib/ai';
import { copyText } from '../../lib/clipboard';
import { createFocusReturn } from '../../lib/focus';
import AiImageResult from './AiImageResult';
import '../../styles/ai-image-gallery.css';

type AiImageGalleryDialogProps = {
  token: string;
  onClose: () => void;
  onOpenChat: (entry: AiImageGalleryItem) => Promise<boolean>;
  /** Insert one own saved picture into the current document. */
  onInsertImage?: (entry: AiImageGalleryItem) => Promise<void>;
  onEdit?: (entry: AiImageGalleryItem) => void;
  onAnnotate?: (entry: AiImageGalleryItem) => void;
  onCreate?: () => void;
};

type LoadMode = 'replace' | 'append';

/** Formats the annotation canvas can decode; an absent MIME is fine for own assets. */
const ANNOTATABLE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);

/**
 * Mirrors `canMaskImage` in `AiAssistantDialog`: only a persisted raster with no
 * remote URL is annotatable.
 */
function canAnnotateGalleryItem(entry: AiImageGalleryItem): boolean {
  const image = entry.image;
  if (!image.assetId || image.url) return false;
  return !image.mimeType || ANNOTATABLE_MIME.has(image.mimeType);
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : '图片加载失败，请重试';
}

type GalleryThumbProps = {
  token: string;
  entry: AiImageGalleryItem;
};

function GalleryThumb({ token, entry }: GalleryThumbProps) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let disposed = false;
    let objectUrl: string | null = null;

    setSrc(null);
    setFailed(false);

    const directUrl = sanitizeHttpsImageUrl(entry.image.url);
    if (directUrl) {
      setSrc(directUrl);
      return () => {
        disposed = true;
      };
    }

    const controller = new AbortController();
    fetchAiChatAsset(token, entry.image.assetId, controller.signal, true)
      .then((blob) => {
        if (disposed) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {
        if (!disposed && !controller.signal.aborted) setFailed(true);
      });

    return () => {
      disposed = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [token, entry.image.assetId, entry.image.url]);

  const handleImageError = () => {
    if (src?.startsWith('blob:')) URL.revokeObjectURL(src);
    setSrc(null);
    setFailed(true);
  };

  return (
    <span
      className={`ai-gallery-thumb${failed ? ' is-failed' : ''}${
        !src && !failed ? ' is-loading' : ''
      }`}
    >
      {src ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={handleImageError}
        />
      ) : (
        <span className="ai-gallery-preview">
          {failed ? '预览不可用' : '加载中…'}
        </span>
      )}
    </span>
  );
}

export default function AiImageGalleryDialog({
  token,
  onClose,
  onOpenChat,
  onInsertImage,
  onEdit,
  onAnnotate,
  onCreate,
}: AiImageGalleryDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const focusReturnRef = useRef<ReturnType<typeof createFocusReturn> | null>(
    null,
  );
  const requestRef = useRef<AbortController | null>(null);
  const visibilityRef = useRef<AbortController | null>(null);

  const [items, setItems] = useState<AiImageGalleryItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<AiImageGalleryItem | null>(null);
  const [openingChat, setOpeningChat] = useState(false);
  const [inserting, setInserting] = useState(false);
  const [detailFeedback, setDetailFeedback] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [changingVisibility, setChangingVisibility] = useState(false);
  const [lastRemoved, setLastRemoved] = useState<AiImageGalleryItem | null>(
    null,
  );
  const [listFeedback, setListFeedback] = useState<string | null>(null);

  const loadDetailAsset = useCallback(
    (image: AiImage, signal: AbortSignal): Promise<Blob> => {
      if (!image.assetId) {
        return Promise.reject(new Error('图片资源不可用。'));
      }
      return fetchAiChatAsset(token, image.assetId, signal);
    },
    [token],
  );

  const closeDialog = useCallback(() => {
    requestRef.current?.abort();
    requestRef.current = null;
    visibilityRef.current?.abort();
    visibilityRef.current = null;

    const dialog = dialogRef.current;
    if (!dialog) {
      onClose();
      return;
    }

    if (dialog.open) dialog.close();
    focusReturnRef.current?.restore({ overlay: dialog });
    focusReturnRef.current = null;
    onClose();
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const focusReturn = createFocusReturn();
    focusReturnRef.current = focusReturn;
    focusReturn.record();
    if (!dialog.open) dialog.showModal();

    return () => {
      if (dialog.open) dialog.close();
      const current = focusReturnRef.current;
      focusReturnRef.current = null;
      current?.restore({ overlay: dialog });
      visibilityRef.current?.abort();
      visibilityRef.current = null;
    };
  }, []);

  const loadPage = useCallback(
    async (cursor?: string, mode: LoadMode = 'append') => {
      requestRef.current?.abort();
      const controller = new AbortController();
      requestRef.current = controller;
      setLoading(true);
      setError(null);

      try {
        const page = await api.aiImages(
          token,
          cursor,
          controller.signal,
          hidden,
        );
        if (controller.signal.aborted) return;

        setItems((previous) => {
          if (mode === 'replace') return page.items;
          const seen = new Set(previous.map((item) => item.image.assetId));
          const added = page.items.filter((item) => {
            if (seen.has(item.image.assetId)) return false;
            seen.add(item.image.assetId);
            return true;
          });
          return [...previous, ...added];
        });
        setNextCursor(page.nextCursor ?? null);
      } catch (caught) {
        if (controller.signal.aborted) return;
        setError(errorMessageOf(caught));
      } finally {
        if (requestRef.current === controller) {
          requestRef.current = null;
          setLoading(false);
        }
      }
    },
    [token, hidden],
  );

  useEffect(() => {
    setItems([]);
    setNextCursor(null);
    setDetail(null);
    setDetailFeedback(null);
    void loadPage(undefined, 'replace');

    return () => {
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [loadPage]);

  const retry = () => {
    if (items.length === 0) {
      void loadPage(undefined, 'replace');
      return;
    }
    void loadPage(nextCursor ?? undefined, 'append');
  };

  const loadMore = () => {
    if (nextCursor && !loading) void loadPage(nextCursor, 'append');
  };

  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (detail) {
      setDetailFeedback(null);
      setDetail(null);
      return;
    }
    closeDialog();
  };

  const handleOpenChat = async () => {
    if (!detail || openingChat) return;
    setDetailFeedback(null);
    setOpeningChat(true);

    let opened = false;
    try {
      opened = await onOpenChat(detail);
    } catch {
      opened = false;
    }
    setOpeningChat(false);
    if (opened) {
      closeDialog();
      return;
    }
    setDetailFeedback('无法打开原对话，请稍后重试。');
  };

  /**
   * Insert the open detail's picture through the dialog's guarded callback.
   *
   * The pending flag and the feedback line are the ones the detail already
   * owns, so the list, the viewer focus, and the surrounding layout stay put
   * while the parent writes the document.
   */
  const handleInsert = async () => {
    if (!onInsertImage || !detail || inserting) return;
    setDetailFeedback(null);
    setInserting(true);
    try {
      await onInsertImage(detail);
      setDetailFeedback('已插入到文档。');
    } catch (error) {
      setDetailFeedback(
        error instanceof Error && error.message
          ? error.message
          : '插入文档失败，请稍后重试。',
      );
    } finally {
      setInserting(false);
    }
  };

  const switchLibrary = (nextHidden: boolean) => {
    if (changingVisibility || nextHidden === hidden) return;
    // The existing effect in `loadPage` clears the list and the open detail
    // whenever the requested library changes.
    setHidden(nextHidden);
  };

  const handleSetHidden = async (
    entry: AiImageGalleryItem,
    nextHidden: boolean,
  ) => {
    if (changingVisibility) return;
    // Cancelling the in-flight page keeps an older response from overwriting
    // the mutation we are about to make.
    requestRef.current?.abort();

    const controller = new AbortController();
    visibilityRef.current = controller;
    setChangingVisibility(true);
    setDetailFeedback(null);
    setListFeedback(null);

    try {
      await api.setAiImageGalleryHidden(
        token,
        entry.image.assetId,
        nextHidden,
        controller.signal,
      );
      if (controller.signal.aborted) return;

      setItems((previous) =>
        previous.filter((item) => item.image.assetId !== entry.image.assetId),
      );
      setDetail(null);
      setDetailFeedback(null);

      if (nextHidden) {
        setLastRemoved(entry);
        setListFeedback('已从图库移除。');
      } else {
        setLastRemoved((previous) =>
          previous && previous.image.assetId === entry.image.assetId
            ? null
            : previous,
        );
        setListFeedback('已恢复到图库。');
      }
    } catch {
      if (controller.signal.aborted) return;
      setDetailFeedback(
        nextHidden
          ? '从图库移除失败，请稍后重试。'
          : '恢复到图库失败，请稍后重试。',
      );
    } finally {
      if (visibilityRef.current === controller) {
        visibilityRef.current = null;
        setChangingVisibility(false);
      }
    }
  };

  const undoRemove = async () => {
    const entry = lastRemoved;
    if (!entry || changingVisibility) return;
    requestRef.current?.abort();

    const controller = new AbortController();
    visibilityRef.current = controller;
    setChangingVisibility(true);
    setListFeedback(null);

    try {
      await api.setAiImageGalleryHidden(
        token,
        entry.image.assetId,
        false,
        controller.signal,
      );
      if (controller.signal.aborted) return;

      setLastRemoved(null);
      setListFeedback('已撤销移除，图片回到了图库。');
      await loadPage(undefined, 'replace');
    } catch {
      if (controller.signal.aborted) return;
      setListFeedback('撤销移除失败，请稍后重试。');
    } finally {
      if (visibilityRef.current === controller) {
        visibilityRef.current = null;
        setChangingVisibility(false);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="ai-image-gallery"
      aria-labelledby="ai-image-gallery-title"
      onCancel={handleCancel}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <header className="ai-gallery-header">
        <h2 id="ai-image-gallery-title">我的图片</h2>
        <div className="ai-gallery-actions" role="group" aria-label="图片库">
          <button
            type="button"
            aria-pressed={!hidden}
            disabled={changingVisibility}
            onClick={() => switchLibrary(false)}
          >
            图库
          </button>
          <button
            type="button"
            aria-pressed={hidden}
            disabled={changingVisibility}
            onClick={() => switchLibrary(true)}
          >
            已移除
          </button>
          {onCreate ? (
            <button
              type="button"
              disabled={changingVisibility}
              onClick={onCreate}
            >
              新建插图
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="ai-gallery-close"
          aria-label="关闭"
          onClick={closeDialog}
        >
          ×
        </button>
      </header>

      <main className="ai-gallery-body">
        {detail ? (
          <section className="ai-gallery-detail" aria-label="图片详情">
            <div className="ai-gallery-detail-header">
              <button
                type="button"
                className="ai-gallery-back"
                onClick={() => {
                  setDetailFeedback(null);
                  setDetail(null);
                }}
              >
                返回列表
              </button>
              <h3 className="ai-gallery-source" title={detail.chatTitle}>
                {detail.chatTitle || '原对话'}
              </h3>
              <button
                type="button"
                className="ai-gallery-open-chat ai-gallery-visibility"
                aria-busy={changingVisibility}
                disabled={changingVisibility}
                onClick={() => void handleSetHidden(detail, !hidden)}
              >
                {hidden ? '恢复到图库' : '从图库移除'}
              </button>
              <button
                type="button"
                className="ai-gallery-open-chat"
                onClick={() => void handleOpenChat()}
                disabled={openingChat}
              >
                {openingChat ? '正在打开…' : '打开原对话'}
              </button>
              <div className="ai-gallery-actions" role="group" aria-label="图片操作">
                <button
                  type="button"
                  onClick={() => {
                    setDetailFeedback(null);
                    // Start the clipboard write inside the click gesture; the
                    // fallback message only reports what actually happened.
                    void copyAiImage(token, detail.image).then((copied) => {
                      setDetailFeedback(
                        copied
                          ? '已复制图片。'
                          : '复制图片失败，请稍后重试。',
                      );
                    });
                  }}
                >
                  复制图片
                </button>
                {detail.prompt.trim() ? (
                  <button
                    type="button"
                    onClick={() => {
                      const prompt = detail.prompt;
                      setDetailFeedback(null);
                      void copyText(prompt).then((copied) => {
                        setDetailFeedback(
                          copied
                            ? '已复制提示词。'
                            : '复制提示词失败，请稍后重试。',
                        );
                      });
                    }}
                  >
                    复制提示词
                  </button>
                ) : null}
                {onInsertImage ? (
                  <button
                    type="button"
                    aria-busy={inserting}
                    aria-disabled={inserting}
                    onClick={() => void handleInsert()}
                  >
                    {inserting ? '插入中…' : '插入到文档'}
                  </button>
                ) : null}
              </div>
            </div>

            {detailFeedback ? (
              <p className="ai-gallery-status" role="alert">
                {detailFeedback}
              </p>
            ) : null}

            <AiImageResult
              image={detail.image}
              prompt={detail.prompt}
              loadAsset={loadDetailAsset}
              onDownload={() => {
                setDetailFeedback(null);
                void downloadAiImage(detail.image, detail.prompt, token).catch(
                  () => {
                    setDetailFeedback('下载失败，请稍后重试。');
                  },
                );
              }}
              onEdit={onEdit ? () => onEdit(detail) : undefined}
              onAnnotate={
                onAnnotate && canAnnotateGalleryItem(detail)
                  ? () => onAnnotate(detail)
                  : undefined
              }
            />
          </section>
        ) : (
          <div className="ai-gallery-list">
            {loading && items.length === 0 ? (
              <p className="ai-gallery-status" role="status">
                正在加载图片…
              </p>
            ) : null}

            {listFeedback || lastRemoved ? (
              <div className="ai-gallery-actions ai-gallery-status">
                <span role="status">{listFeedback ?? '已从图库移除。'}</span>
                {lastRemoved ? (
                  <button
                    type="button"
                    disabled={changingVisibility}
                    onClick={() => void undoRemove()}
                  >
                    撤销移除
                  </button>
                ) : null}
              </div>
            ) : null}

            {error ? (
              <div className="ai-gallery-error" role="alert">
                <p>{error}</p>
                <button type="button" onClick={retry} disabled={loading}>
                  重试
                </button>
              </div>
            ) : null}

            {!loading && !error && items.length === 0 ? (
              <p className="ai-gallery-empty">
                {hidden ? '没有已移除的图片。' : '还没有图片。'}
              </p>
            ) : null}

            {items.length > 0 ? (
              <ul className="ai-gallery-grid">
                {items.map((entry) => (
                  <li key={entry.image.assetId}>
                    <button
                      type="button"
                      className="ai-gallery-tile"
                      aria-label={`查看图片「${entry.prompt}」`}
                      onClick={() => {
                        setDetailFeedback(null);
                        setDetail(entry);
                      }}
                    >
                      <GalleryThumb token={token} entry={entry} />
                      <span className="ai-gallery-caption">
                        {entry.prompt}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}

            {!error && nextCursor ? (
              <div className="ai-gallery-more">
                <button type="button" onClick={loadMore} disabled={loading}>
                  {loading ? '加载中…' : '加载更多'}
                </button>
              </div>
            ) : null}
          </div>
        )}
      </main>
    </dialog>
  );
}