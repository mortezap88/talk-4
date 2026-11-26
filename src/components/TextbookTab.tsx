import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  GripVertical,
  ImagePlus,
  Loader2,
  Merge,
  Pencil,
  Scissors,
  Trash2,
  X,
} from 'lucide-react';
import { motion } from 'motion/react';
import type {
  ChatAttachment,
  RightPanelMode,
  TextbookConvertedBlock,
  TextbookData,
  TextbookFigure,
  TextbookFigureAlign,
} from '../types/talk';
import { talkApi } from '../api/talkClient';
import {
  cropNormalizedRegion,
  mergeContinuousTextbookBlocks,
  preparePageImageDataUrl,
  sortImageFilesNaturally,
} from '../utils/imageCrop';
import {
  findInitialLineTargetIndex,
  measureDragBaseLineTargets,
} from '../utils/lineMetrics';
import {
  getNextTextbookImageCode,
  normalizeTextbookFigureCodes,
} from '../utils/textbookImages';
import {
  appendDroppedTextToTextbook,
  applyLineDraggedFigurePlacement,
  buildDragBaseFlow,
  coalesceAdjacentTextBlocks,
  computeResizedFigureWidthPct,
  formatTextbookImageLabel,
  getBlockFigureAlign,
  getBlockFigureWidthPct,
  inferFigureBoxLayout,
  type LineSnapTarget,
  mergeTextBlockWithNext,
  MIN_FIGURE_WIDTH_PCT,
  moveTextbookBlock,
  moveTextbookBlockToTail,
  normalizeFigureWidthPct,
  reorderTextbookBlock,
  resolveCardHorizontalSnapAlign,
  resolveLineDragTarget,
  resolveSplitTextParts,
  splitTextBlockAtOffset,
  updateFigureBlockLayout,
} from '../utils/textbookLayout';
import { createId } from '../utils/formatters';
import { RichMessage } from './RichMessage';

const BLOCK_DRAG_MIME = 'application/x-talk-block-id';
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif|svg)$/i;
const TEXT_EXT_RE = /\.(txt|md|markdown)$/i;
const SPRING_LAYOUT = {
  type: 'spring' as const,
  stiffness: 440,
  damping: 32,
  mass: 0.85,
};

interface ActiveFigureDragState {
  blockId: string;
  figureId: string;
  src: string;
  caption: string;
  imageLabel: string;
  pageNumber: number;
  figCode?: string;
  startRect: { left: number; top: number; width: number; height: number };
  startFlowTop: number;
  startCardTopInFlow: number;
  startScrollTop: number;
  baseWidthPct: number;
  baseHeightPx: number;
  baseBlocks: TextbookConvertedBlock[];
  hadTailText: boolean;
  lineTargets: LineSnapTarget[] | null;
  targetIdx: number;
  targetAlign: 'left' | 'center' | 'right';
}

interface TextbookTabProps {
  chatId: string;
  textbook: TextbookData;
  mode?: RightPanelMode;
  onSaveTextbook: (chatId: string, next: TextbookData) => Promise<void>;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result) {
        resolve(reader.result);
      } else {
        reject(new Error(`Could not read ${file.name || 'image'}`));
      }
    };
    reader.onerror = () => reject(new Error(`Failed reading ${file.name || 'image'}`));
    reader.readAsDataURL(file);
  });
}

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name || '');
}

function isTextFile(file: File): boolean {
  return (
    file.type === 'text/plain' ||
    file.type === 'text/markdown' ||
    TEXT_EXT_RE.test(file.name || '')
  );
}

function buildTextbookImages(
  figures: TextbookFigure[],
  blocks: TextbookConvertedBlock[]
): ChatAttachment[] {
  const normalizedFigures = normalizeTextbookFigureCodes(figures);
  const activeFigureIds = new Set(
    blocks.filter((b) => b.type === 'figure' && b.figureId).map((b) => b.figureId!)
  );
  return normalizedFigures
    .filter((f) => activeFigureIds.has(f.id))
    .map((f) => f.image);
}

/**
 * Normalizes any existing TextbookData (including legacy separate `body` + `images` fields)
 * into a single ordered sequence of blocks + figures, separating any trailing user-authored
 * text block so the bottom composer stays seamlessly editable.
 */
function hydrateUnifiedTextbook(textbook: TextbookData): {
  committedBlocks: TextbookConvertedBlock[];
  tailText: string;
  tailBlockId: string;
  figures: TextbookFigure[];
  sourcePageCount: number;
} {
  let blocks: TextbookConvertedBlock[] = [...(textbook.convertedBlocks ?? [])];
  let figures: TextbookFigure[] = normalizeTextbookFigureCodes(textbook.convertedFigures ?? []);

  // Migrate legacy Box 1 text if present
  if (textbook.body && textbook.body.trim()) {
    const bodyTrimmed = textbook.body.trim();
    const alreadyPresent = blocks.some(
      (b) => b.type === 'text' && (b.content || '').trim() === bodyTrimmed
    );
    if (!alreadyPresent) {
      blocks = [
        {
          id: createId('tbb'),
          type: 'text',
          pageNumber: 0,
          content: textbook.body,
        },
        ...blocks,
      ];
    }
  }

  // Migrate legacy unconverted images if no converted blocks/figures were stored yet
  if (blocks.length === 0 && figures.length === 0 && textbook.images?.length > 0) {
    const migratedFigures: TextbookFigure[] = [];
    const migratedBlocks: TextbookConvertedBlock[] = [];
    textbook.images
      .filter((img) => img.kind === 'image' && Boolean(img.dataUrl))
      .forEach((img) => {
        const figId = img.id || createId('tbfig');
        const code = img.textbookCode || getNextTextbookImageCode(migratedFigures);
        const fallbackLabel = formatTextbookImageLabel(code, migratedFigures.length + 1);
        const caption = (img.caption || img.name || fallbackLabel).trim();
        migratedFigures.push({
          id: figId,
          code,
          pageNumber: img.pageNumber ?? 0,
          caption,
          image: {
            ...img,
            id: figId,
            textbookCode: code,
            caption,
          },
        });
        migratedBlocks.push({
          id: createId('tbb'),
          type: 'figure',
          pageNumber: img.pageNumber ?? 0,
          figureId: figId,
          figureCode: code,
          caption,
          align: 'center',
          widthPct: 58,
        });
      });
    figures = normalizeTextbookFigureCodes(migratedFigures);
    blocks = migratedBlocks;
  }

  const last = blocks[blocks.length - 1];
  if (last && last.type === 'text' && last.pageNumber === 0) {
    return {
      committedBlocks: blocks.slice(0, -1),
      tailText: last.content ?? '',
      tailBlockId: last.id,
      figures,
      sourcePageCount: textbook.sourcePageCount ?? 0,
    };
  }

  return {
    committedBlocks: blocks,
    tailText: '',
    tailBlockId: createId('tbb'),
    figures,
    sourcePageCount: textbook.sourcePageCount ?? 0,
  };
}

function cleanImageLabel(fileName: string | undefined): string {
  if (!fileName) return '';
  const withoutExt = fileName.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
  if (!withoutExt || /^image$/i.test(withoutExt)) {
    return '';
  }
  return withoutExt;
}

export function TextbookTab({
  chatId,
  textbook,
  mode = 'edit',
  onSaveTextbook,
}: TextbookTabProps) {
  const initial = useMemo(() => hydrateUnifiedTextbook(textbook), []);

  const [committedBlocks, setCommittedBlocks] = useState<TextbookConvertedBlock[]>(
    initial.committedBlocks
  );
  const [tailText, setTailText] = useState<string>(initial.tailText);
  const [tailBlockId, setTailBlockId] = useState<string>(initial.tailBlockId);
  const [figures, setFigures] = useState<TextbookFigure[]>(initial.figures);
  const [sourcePageCount, setSourcePageCount] = useState<number>(initial.sourcePageCount);

  const [saveError, setSaveError] = useState<string | null>(null);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [draggingBlockId, setDraggingBlockId] = useState<string | null>(null);
  const [dragOverBlockId, setDragOverBlockId] = useState<string | null>(null);
  const [editingBlockIds, setEditingBlockIds] = useState<Set<string>>(() => new Set());
  const [focusBlockId, setFocusBlockId] = useState<string | null>(null);
  const [selectedFigureBlockId, setSelectedFigureBlockId] = useState<string | null>(null);
  const [activeFigureDrag, setActiveFigureDrag] = useState<ActiveFigureDragState | null>(null);
  const [resizingBlockId, setResizingBlockId] = useState<string | null>(null);
  const [analyzeProgress, setAnalyzeProgress] = useState<{
    current: number;
    total: number;
    fileName: string;
  } | null>(null);
  const [analyzeNotice, setAnalyzeNotice] = useState<string | null>(null);
  const [lightboxFigure, setLightboxFigure] = useState<{
    src: string;
    caption: string;
    label: string;
  } | null>(null);

  const textAreaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const tailTextAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const flowRootRef = useRef<HTMLDivElement | null>(null);
  const tailDropZoneRef = useRef<HTMLDivElement | null>(null);
  const blockRefs = useRef<Record<string, HTMLElement | null>>({});
  const dragFloatingCardRef = useRef<HTMLDivElement | null>(null);
  const dragPlaceholderRef = useRef<HTMLDivElement | null>(null);
  const activeFigureDragRef = useRef<ActiveFigureDragState | null>(null);
  const lineTargetsRef = useRef<LineSnapTarget[] | null>(null);
  const restoreScrollTopRef = useRef<number | null>(null);
  const internalDragRef = useRef(false);
  const suppressFigureClickRef = useRef(false);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSaveRef = useRef(false);
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  const onSaveTextbookRef = useRef(onSaveTextbook);
  onSaveTextbookRef.current = onSaveTextbook;
  const lastSavedUpdatedAtRef = useRef<number>(textbook.updatedAt);

  const latestRef = useRef({
    committedBlocks: initial.committedBlocks,
    tailText: initial.tailText,
    tailBlockId: initial.tailBlockId,
    figures: initial.figures,
    sourcePageCount: initial.sourcePageCount,
  });

  useEffect(() => {
    if (textbook.updatedAt === lastSavedUpdatedAtRef.current) {
      return;
    }
    const hydrated = hydrateUnifiedTextbook(textbook);
    setCommittedBlocks(hydrated.committedBlocks);
    setTailText(hydrated.tailText);
    setTailBlockId(hydrated.tailBlockId);
    setFigures(hydrated.figures);
    setSourcePageCount(hydrated.sourcePageCount);
    latestRef.current = hydrated;
    lastSavedUpdatedAtRef.current = textbook.updatedAt;
  }, [textbook]);

  useEffect(() => {
    if (!focusBlockId) return;
    const el = textAreaRefs.current[focusBlockId];
    if (el) {
      el.focus();
      setFocusBlockId(null);
    }
  }, [focusBlockId, committedBlocks, editingBlockIds]);

  // Auto-grow seamless bottom text editor without internal scrollbars inside the frame
  useEffect(() => {
    const el = tailTextAreaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const minH = committedBlocks.length > 0 ? 110 : 320;
    el.style.height = `${Math.max(minH, el.scrollHeight)}px`;
  }, [tailText, committedBlocks.length, mode]);

  useEffect(() => {
    setSelectedFigureBlockId(null);
    activeFigureDragRef.current = null;
    lineTargetsRef.current = null;
    setActiveFigureDrag(null);
  }, [chatId, mode]);

  useLayoutEffect(() => {
    if (!activeFigureDrag) {
      restoreScrollTopRef.current = null;
      return;
    }
    if (activeFigureDrag.lineTargets !== null) {
      if (restoreScrollTopRef.current !== null && scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = restoreScrollTopRef.current;
        restoreScrollTopRef.current = null;
      }
      return;
    }

    const flowTop =
      flowRootRef.current?.getBoundingClientRect().top ?? activeFigureDrag.startFlowTop;
    const rawTargets = measureDragBaseLineTargets(
      activeFigureDrag.baseBlocks,
      (id) => blockRefs.current[id],
      activeFigureDrag.startCardTopInFlow + flowTop
    );
    const targets = rawTargets.map((t) => ({
      ...t,
      lineTop: t.lineTop - flowTop,
      lineBottom: t.lineBottom - flowTop,
    }));
    const initIdx = findInitialLineTargetIndex(targets, activeFigureDrag.startCardTopInFlow);
    lineTargetsRef.current = targets;
    restoreScrollTopRef.current = activeFigureDrag.startScrollTop;
    const nextDrag: ActiveFigureDragState = {
      ...activeFigureDrag,
      lineTargets: targets,
      targetIdx: initIdx,
    };
    activeFigureDragRef.current = nextDrag;
    setActiveFigureDrag(nextDrag);
  }, [activeFigureDrag]);

  useEffect(() => {
    if (!draggingBlockId) return;
    const resetDragState = () => {
      internalDragRef.current = false;
      setDraggingBlockId(null);
      setDragOverBlockId(null);
    };
    window.addEventListener('dragend', resetDragState);
    window.addEventListener('drop', resetDragState);
    return () => {
      window.removeEventListener('dragend', resetDragState);
      window.removeEventListener('drop', resetDragState);
    };
  }, [draggingBlockId]);

  useEffect(() => {
    if (!lightboxFigure) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxFigure(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxFigure]);

  const buildTextbookPayload = (snapshot: typeof latestRef.current): TextbookData => {
    const normalizedFigures = normalizeTextbookFigureCodes(snapshot.figures);
    const fullBlocks: TextbookConvertedBlock[] = snapshot.tailText.trim()
      ? [
          ...snapshot.committedBlocks,
          {
            id: snapshot.tailBlockId,
            type: 'text',
            pageNumber: 0,
            content: snapshot.tailText,
          },
        ]
      : snapshot.committedBlocks;

    const images = buildTextbookImages(normalizedFigures, fullBlocks);
    const updatedAt = Date.now();
    lastSavedUpdatedAtRef.current = updatedAt;

    return {
      title: '',
      body: '',
      images,
      convertedBlocks: fullBlocks,
      convertedFigures: normalizedFigures,
      sourcePageCount: snapshot.sourcePageCount,
      updatedAt,
    };
  };

  useEffect(() => {
    const mountedChatId = chatId;
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (pendingSaveRef.current) {
        pendingSaveRef.current = false;
        const payload = buildTextbookPayload(latestRef.current);
        void onSaveTextbookRef.current(mountedChatId, payload).catch(() => {});
      }
    };
  }, [chatId]);

  const persistSnapshot = async (
    snapshot: typeof latestRef.current,
    targetChatId = chatIdRef.current
  ) => {
    pendingSaveRef.current = false;
    const payload = buildTextbookPayload(snapshot);
    await onSaveTextbookRef.current(targetChatId, payload);
    setSaveError(null);
  };

  const scheduleSave = (snapshot: typeof latestRef.current, immediate = false) => {
    latestRef.current = snapshot;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (immediate) {
      pendingSaveRef.current = false;
      void persistSnapshot(snapshot, chatIdRef.current).catch((err) => {
        setSaveError((err as Error).message || 'Could not save textbook.');
      });
      return;
    }

    pendingSaveRef.current = true;
    const targetChatId = chatIdRef.current;
    timerRef.current = setTimeout(async () => {
      timerRef.current = null;
      try {
        await persistSnapshot(latestRef.current, targetChatId);
      } catch (err) {
        setSaveError((err as Error).message || 'Could not save textbook.');
      }
    }, 500);
  };

  const flushTailTextToCommitted = (snapshot: typeof latestRef.current) => {
    if (!snapshot.tailText.trim()) {
      return {
        blocks: [...snapshot.committedBlocks],
        tailText: '',
        tailBlockId: snapshot.tailBlockId,
      };
    }
    return {
      blocks: [
        ...snapshot.committedBlocks,
        {
          id: snapshot.tailBlockId,
          type: 'text' as const,
          pageNumber: 0,
          content: snapshot.tailText.trim(),
        },
      ],
      tailText: '',
      tailBlockId: createId('tbb'),
    };
  };

  const appendPlainText = (rawText: string) => {
    const cur = latestRef.current;
    const newId = createId('tbb');
    const result = appendDroppedTextToTextbook(
      cur.committedBlocks,
      cur.tailText,
      rawText,
      cur.tailBlockId,
      newId
    );
    const nextSnapshot = {
      ...cur,
      committedBlocks: result.committedBlocks,
      tailText: result.tailText,
      tailBlockId: result.addedBlockId ? createId('tbb') : cur.tailBlockId,
    };
    setCommittedBlocks(nextSnapshot.committedBlocks);
    setTailText(nextSnapshot.tailText);
    setTailBlockId(nextSnapshot.tailBlockId);
    scheduleSave(nextSnapshot, true);
  };

  /**
   * Unified smart ingestion for dropped, pasted, or uploaded images & text files:
   * - Standalone simple images (e.g. heart diagram) -> inserted cleanly in a figure frame with "Image N" + title
   * - Mixed book pages (image + text) -> cropped figure frame + "Image N" + title + text placed beside/below
   * - Text-only pages or .txt/.md files -> verbatim editable text blocks
   * - Resilient fallback: if AI page analysis is unavailable (e.g. offline / missing API key), inserts image directly
   */
  const processDroppedFiles = async (fileList: FileList | File[]) => {
    const allFiles = Array.from(fileList);
    const rawImages = allFiles.filter(isImageFile);
    const rawTextFiles = allFiles.filter((f) => !isImageFile(f) && isTextFile(f));

    if ((rawImages.length === 0 && rawTextFiles.length === 0) || analyzeProgress) return;

    setAnalyzeNotice(null);
    setEditingBlockIds(new Set());

    // Read any dropped text files first and append cleanly
    if (rawTextFiles.length > 0) {
      const texts: string[] = [];
      for (const tf of sortImageFilesNaturally(rawTextFiles)) {
        try {
          const txt = await tf.text();
          if (txt.trim()) texts.push(txt.trim());
        } catch {
          // ignore unreadable text file
        }
      }
      if (texts.length > 0) {
        appendPlainText(texts.join('\n\n'));
      }
    }

    if (rawImages.length === 0) return;

    const sortedFiles = sortImageFilesNaturally(rawImages);
    const flushed = flushTailTextToCommitted(latestRef.current);
    let runningBlocks = [...flushed.blocks];
    let runningFigures = [...latestRef.current.figures];
    let runningPageCount = latestRef.current.sourcePageCount;

    setCommittedBlocks(runningBlocks);
    setTailText(flushed.tailText);
    setTailBlockId(flushed.tailBlockId);
    latestRef.current = {
      committedBlocks: runningBlocks,
      tailText: flushed.tailText,
      tailBlockId: flushed.tailBlockId,
      figures: runningFigures,
      sourcePageCount: runningPageCount,
    };

    let fallbackUsed = false;
    let lastFallbackReason = '';

    try {
      for (let i = 0; i < sortedFiles.length; i++) {
        const file = sortedFiles[i];
        const nextPageNumber = runningPageCount + 1;
        setAnalyzeProgress({
          current: i + 1,
          total: sortedFiles.length,
          fileName: file.name || `Image ${i + 1}`,
        });

        const rawDataUrl = await readFileAsDataUrl(file);
        const isSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name || '');

        let prepared: { dataUrl: string; mimeType: string };
        if (isSvg) {
          prepared = { dataUrl: rawDataUrl, mimeType: 'image/svg+xml' };
        } else {
          prepared = await preparePageImageDataUrl(rawDataUrl, file.type || 'image/jpeg');
        }
        const dataUrl = prepared.dataUrl;

        let analysis: Awaited<ReturnType<typeof talkApi.analyzeTextbookPage>> | null = null;
        let pageErr: unknown = null;

        if (!isSvg) {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              analysis = await talkApi.analyzeTextbookPage({
                imageDataUrl: dataUrl,
                mimeType: prepared.mimeType,
                pageNumber: nextPageNumber,
              });
              break;
            } catch (err) {
              pageErr = err;
              const msg = (err as Error)?.message || '';
              // Do not retry non-transient key/config errors
              if (/GEMINI_API_KEY|not configured|401|403|400/i.test(msg)) {
                break;
              }
              if (attempt === 0) {
                await new Promise((r) => setTimeout(r, 900));
              }
            }
          }
        }

        const pageBlocks: TextbookConvertedBlock[] = [];
        const newFigures: TextbookFigure[] = [];

        if (!analysis) {
          // Graceful direct image insertion (simple image mode / offline fallback)
          if (!isSvg && pageErr) {
            fallbackUsed = true;
            lastFallbackReason = (pageErr as Error).message || 'Smart scan unavailable';
          }
          const figureId = createId('tbfig');
          const figureCode = getNextTextbookImageCode([...runningFigures, ...newFigures]);
          const caption = cleanImageLabel(file.name);
          newFigures.push({
            id: figureId,
            code: figureCode,
            pageNumber: 0,
            caption,
            image: {
              id: figureId,
              kind: 'image',
              name: file.name || `${figureCode}.jpg`,
              mimeType: prepared.mimeType,
              dataUrl,
              textbookCode: figureCode,
              caption,
              pageNumber: 0,
            },
          });
          pageBlocks.push({
            id: createId('tbb'),
            type: 'figure',
            pageNumber: 0,
            figureId,
            figureCode,
            caption,
            align: 'center',
            widthPct: 56,
          });
        } else {
          const isStandaloneVisual = analysis.pageKind === 'visual_only';
          const effectivePageNum = isStandaloneVisual ? 0 : nextPageNumber;
          const analyzedBlocks = Array.isArray(analysis.blocks) ? analysis.blocks : [];
          let figureCounter = 0;

          for (const rawBlock of analyzedBlocks) {
            if (rawBlock.type === 'text' && rawBlock.content?.trim() && !isStandaloneVisual) {
              pageBlocks.push({
                id: createId('tbb'),
                type: 'text',
                pageNumber: effectivePageNum,
                content: rawBlock.content.trim(),
              });
            } else if (rawBlock.type === 'figure') {
              figureCounter++;
              const box = rawBlock.box_2d ?? ([0, 0, 1000, 1000] as [number, number, number, number]);
              const isFullFrame =
                box[0] <= 25 && box[1] <= 25 && box[2] >= 975 && box[3] >= 975;
              const outputMime =
                isStandaloneVisual && isFullFrame
                  ? prepared.mimeType
                  : file.type === 'image/png'
                    ? 'image/png'
                    : 'image/jpeg';
              const figureDataUrl =
                isStandaloneVisual && isFullFrame
                  ? dataUrl
                  : await cropNormalizedRegion(dataUrl, box, outputMime);
              const figureId = createId('tbfig');
              const figureCode = getNextTextbookImageCode([...runningFigures, ...newFigures]);
              const caption =
                rawBlock.caption?.trim() ||
                (isStandaloneVisual
                  ? cleanImageLabel(file.name)
                  : `Figure ${figureCounter} (Page ${effectivePageNum})`);
              const figureName = isStandaloneVisual
                ? file.name || `${figureCode}.jpg`
                : `page-${effectivePageNum}-fig-${figureCounter}.jpg`;

              const resolvedLayout = inferFigureBoxLayout(
                isStandaloneVisual ? undefined : box,
                isStandaloneVisual && rawBlock.align === 'full' ? 'center' : rawBlock.align,
                rawBlock.widthPct
              );

              newFigures.push({
                id: figureId,
                code: figureCode,
                pageNumber: effectivePageNum,
                caption,
                image: {
                  id: figureId,
                  kind: 'image',
                  name: figureName,
                  mimeType: outputMime,
                  dataUrl: figureDataUrl,
                  textbookCode: figureCode,
                  caption,
                  pageNumber: effectivePageNum,
                },
              });
              pageBlocks.push({
                id: createId('tbb'),
                type: 'figure',
                pageNumber: effectivePageNum,
                figureId,
                figureCode,
                caption,
                align: resolvedLayout.align,
                widthPct: resolvedLayout.widthPct,
              });
            }
          }

          if (isStandaloneVisual && pageBlocks.length === 0) {
            const figureId = createId('tbfig');
            const figureCode = getNextTextbookImageCode([...runningFigures, ...newFigures]);
            const caption = cleanImageLabel(file.name);
            newFigures.push({
              id: figureId,
              code: figureCode,
              pageNumber: 0,
              caption,
              image: {
                id: figureId,
                kind: 'image',
                name: file.name || `${figureCode}.jpg`,
                mimeType: prepared.mimeType,
                dataUrl,
                textbookCode: figureCode,
                caption,
                pageNumber: 0,
              },
            });
            pageBlocks.push({
              id: createId('tbb'),
              type: 'figure',
              pageNumber: 0,
              figureId,
              figureCode,
              caption,
              align: 'center',
              widthPct: 56,
            });
          }

          if (!isStandaloneVisual && effectivePageNum > 0) {
            runningPageCount = effectivePageNum;
          }
        }

        runningBlocks = mergeContinuousTextbookBlocks([...runningBlocks, ...pageBlocks]);
        runningFigures = [...runningFigures, ...newFigures];

        const nextSnapshot = {
          committedBlocks: runningBlocks,
          tailText: flushed.tailText,
          tailBlockId: flushed.tailBlockId,
          figures: runningFigures,
          sourcePageCount: runningPageCount,
        };

        setCommittedBlocks(runningBlocks);
        setFigures(runningFigures);
        setSourcePageCount(runningPageCount);
        latestRef.current = nextSnapshot;
        await persistSnapshot(nextSnapshot);
      }

      if (fallbackUsed) {
        setAnalyzeNotice(
          `Inserted image directly without page OCR (${lastFallbackReason}). You can still resize, align, caption, and add text beside or below it.`
        );
      }
    } catch (err) {
      setAnalyzeNotice((err as Error).message || 'Failed to process textbook item.');
    } finally {
      setAnalyzeProgress(null);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedImages: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) pastedImages.push(file);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      void processDroppedFiles(pastedImages);
    }
  };

  const handleTailTextChange = (nextVal: string) => {
    setTailText(nextVal);
    scheduleSave({
      ...latestRef.current,
      tailText: nextVal,
    });
  };

  const handleUpdateCommittedText = (blockId: string, nextContent: string) => {
    const nextBlocks = committedBlocks.map((b) =>
      b.id === blockId ? { ...b, content: nextContent } : b
    );
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks });
  };

  const handleRemoveCommittedTextBlock = (blockId: string) => {
    const nextBlocks = committedBlocks.filter((b) => b.id !== blockId);
    setCommittedBlocks(nextBlocks);
    setEditingBlockIds((prev) => {
      const next = new Set(prev);
      next.delete(blockId);
      return next;
    });
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  const handleUpdateFigureLayout = (
    blockId: string,
    patch: { align?: TextbookFigureAlign; widthPct?: number },
    immediate = true
  ) => {
    const nextBlocks = updateFigureBlockLayout(latestRef.current.committedBlocks, blockId, patch);
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, immediate);
  };

  const startFigureEdgeResize = (
    e: ReactPointerEvent<HTMLDivElement>,
    blockId: string,
    align: TextbookFigureAlign,
    startWidthPct: number,
    handleSide: 'left' | 'right' = 'right'
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setSelectedFigureBlockId(blockId);

    const containerWidth = flowRootRef.current?.clientWidth || 680;
    const effectiveAlign: TextbookFigureAlign = align === 'full' ? 'center' : align;
    const effectiveStartWidth = align === 'full' ? 100 : startWidthPct;
    const startX = e.clientX;
    let latestWidth = effectiveStartWidth;
    setResizingBlockId(blockId);

    const onMove = (moveEvent: PointerEvent) => {
      const deltaX = moveEvent.clientX - startX;
      latestWidth = computeResizedFigureWidthPct(
        effectiveAlign,
        effectiveStartWidth,
        deltaX,
        containerWidth,
        handleSide
      );
      const nextBlocks = updateFigureBlockLayout(latestRef.current.committedBlocks, blockId, {
        ...(align === 'full' ? { align: 'center' } : {}),
        widthPct: latestWidth,
      });
      setCommittedBlocks(nextBlocks);
      latestRef.current = { ...latestRef.current, committedBlocks: nextBlocks };
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setResizingBlockId(null);
      handleUpdateFigureLayout(
        blockId,
        {
          ...(align === 'full' ? { align: 'center' } : {}),
          widthPct: latestWidth,
        },
        true
      );
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleMoveBlock = (blockId: string, direction: 'up' | 'down') => {
    const nextBlocks = moveTextbookBlock(committedBlocks, blockId, direction);
    if (nextBlocks === committedBlocks) return;
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  const handleReorderBlocks = (sourceId: string, targetId: string) => {
    const nextBlocks = reorderTextbookBlock(latestRef.current.committedBlocks, sourceId, targetId);
    if (nextBlocks === latestRef.current.committedBlocks) return;
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  const handleMoveBlockToTail = (sourceId: string) => {
    const cur = latestRef.current;
    const moved = moveTextbookBlockToTail(
      cur.committedBlocks,
      cur.tailText,
      cur.tailBlockId,
      sourceId
    );
    if (moved.committedBlocks === cur.committedBlocks && moved.tailText === cur.tailText) {
      return;
    }
    const nextTailId = moved.committedTail ? createId('tbb') : cur.tailBlockId;
    const nextSnapshot = {
      ...cur,
      committedBlocks: moved.committedBlocks,
      tailText: moved.tailText,
      tailBlockId: nextTailId,
    };
    setCommittedBlocks(moved.committedBlocks);
    setTailText(moved.tailText);
    setTailBlockId(nextTailId);
    scheduleSave(nextSnapshot, true);
  };

  const startInternalBlockDrag = (e: DragEvent<HTMLElement>, blockId: string) => {
    internalDragRef.current = true;
    e.stopPropagation();
    e.dataTransfer.setData(BLOCK_DRAG_MIME, blockId);
    e.dataTransfer.effectAllowed = 'move';
    setIsDraggingFiles(false);
    setDraggingBlockId(blockId);
  };

  const endInternalBlockDrag = () => {
    internalDragRef.current = false;
    setDraggingBlockId(null);
    setDragOverBlockId(null);
  };

  /**
   * Line-based ghost-free exact-position pointer drag for figure boxes:
   * - Lifts a solid opaque copy of the card smoothly under the pointer
   * - Measures all visual prose lines once on drag start so the figure can land at any line boundary
   * - Shows the exact landing box footprint (Left · wrap | Center | Right · wrap) in the flow
   * - Surrounding text lines above stay full-width while remaining lines wrap smoothly beside/below
   */
  const startFigurePointerDrag = (
    e: ReactPointerEvent<HTMLElement>,
    blockId: string,
    immediateThreshold = false
  ) => {
    if (isReadMode || resizingBlockId || e.button !== 0) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const threshold = immediateThreshold ? 3 : 6;
    let dragActive = false;
    let prevPointerY = startY;
    let lastSwapPointerY = startY;
    let lastSwapDir: 'up' | 'down' | null = null;

    const onMove = (moveEvent: PointerEvent) => {
      if (!dragActive) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < threshold) {
          return;
        }
        const curSnap = latestRef.current;
        const startIdx = curSnap.committedBlocks.findIndex(
          (b) => b.id === blockId && b.type === 'figure'
        );
        if (startIdx === -1) return;
        const dragBlock = curSnap.committedBlocks[startIdx];
        const fig = curSnap.figures.find((f) => f.id === dragBlock.figureId);
        const figEl = blockRefs.current[blockId];
        if (!fig?.image.dataUrl || !figEl) return;

        const rect = figEl.getBoundingClientRect();
        const startFlowTop = flowRootRef.current?.getBoundingClientRect().top ?? 0;
        const startScrollTop = scrollContainerRef.current?.scrollTop ?? 0;
        const curFiguresBefore = curSnap.committedBlocks
          .slice(0, startIdx + 1)
          .filter((b) => b.type === 'figure').length;
        const figCode = fig.code || dragBlock.figureCode;
        const imageLabel = formatTextbookImageLabel(figCode, Math.max(1, curFiguresBefore));
        const rawAlign = getBlockFigureAlign(dragBlock);
        const initialAlign: 'left' | 'center' | 'right' = rawAlign === 'full' ? 'center' : rawAlign;

        const { baseBlocks, hadTailText } = buildDragBaseFlow(
          curSnap.committedBlocks,
          curSnap.tailText,
          curSnap.tailBlockId,
          blockId
        );
        lineTargetsRef.current = null;

        const initialDrag: ActiveFigureDragState = {
          blockId,
          figureId: fig.id,
          src: fig.image.dataUrl,
          caption: dragBlock.caption ?? fig.caption ?? '',
          imageLabel,
          pageNumber: fig.pageNumber,
          figCode,
          startRect: {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          },
          startFlowTop,
          startCardTopInFlow: rect.top - startFlowTop,
          startScrollTop,
          baseWidthPct: getBlockFigureWidthPct(dragBlock),
          baseHeightPx: Math.max(88, Math.round(rect.height)),
          baseBlocks,
          hadTailText,
          lineTargets: null,
          targetIdx: 0,
          targetAlign: initialAlign,
        };

        dragActive = true;
        suppressFigureClickRef.current = true;
        window.getSelection()?.removeAllRanges();
        activeFigureDragRef.current = initialDrag;
        setActiveFigureDrag(initialDrag);
        setSelectedFigureBlockId(blockId);
      }

      const curDrag = activeFigureDragRef.current;
      if (!curDrag) return;

      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (dragFloatingCardRef.current) {
        dragFloatingCardRef.current.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.02)`;
      }

      const cardLeft = curDrag.startRect.left + dx;
      const curFlowTop = flowRootRef.current?.getBoundingClientRect().top ?? curDrag.startFlowTop;
      const cardTop = curDrag.startRect.top + dy - curFlowTop;
      const cardWidth = curDrag.startRect.width;
      const cardHeight = curDrag.startRect.height;

      let nextAlign = curDrag.targetAlign;
      const flowRect = flowRootRef.current?.getBoundingClientRect();
      if (flowRect && flowRect.width > 0) {
        nextAlign = resolveCardHorizontalSnapAlign(
          cardLeft,
          cardWidth,
          flowRect.left,
          flowRect.width,
          curDrag.targetAlign
        );
      }

      const previewWidthPct = normalizeFigureWidthPct(nextAlign, curDrag.baseWidthPct);
      const previewHeightPx = Math.max(
        96,
        Math.round(
          curDrag.baseHeightPx *
            (previewWidthPct / Math.max(MIN_FIGURE_WIDTH_PCT, curDrag.baseWidthPct))
        )
      );

      const pointerDeltaY = moveEvent.clientY - prevPointerY;
      const movingUp =
        pointerDeltaY < 0 &&
        (lastSwapDir !== 'down' || lastSwapPointerY - moveEvent.clientY >= 12);
      const movingDown =
        pointerDeltaY > 0 &&
        (lastSwapDir !== 'up' || moveEvent.clientY - lastSwapPointerY >= 12);
      prevPointerY = moveEvent.clientY;

      const targets = lineTargetsRef.current;
      const nextTargetIdx = targets
        ? resolveLineDragTarget({
            targets,
            currentTargetIdx: curDrag.targetIdx,
            targetAlign: nextAlign,
            cardTop,
            cardHeight,
            placeholderHeight: previewHeightPx,
            movingUp,
            movingDown,
          })
        : curDrag.targetIdx;

      if (nextTargetIdx !== curDrag.targetIdx) {
        lastSwapPointerY = moveEvent.clientY;
        lastSwapDir = movingUp ? 'up' : movingDown ? 'down' : lastSwapDir;
      }

      if (nextAlign !== curDrag.targetAlign || nextTargetIdx !== curDrag.targetIdx) {
        const updatedDrag: ActiveFigureDragState = {
          ...curDrag,
          targetAlign: nextAlign,
          targetIdx: nextTargetIdx,
        };
        activeFigureDragRef.current = updatedDrag;
        setActiveFigureDrag(updatedDrag);
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (dragActive) {
        const dragState = activeFigureDragRef.current;
        const finalTargets = lineTargetsRef.current;
        activeFigureDragRef.current = null;
        lineTargetsRef.current = null;
        setActiveFigureDrag(null);
        if (dragState) {
          const cur = latestRef.current;
          const chosenTarget = finalTargets?.[dragState.targetIdx];
          const placed = applyLineDraggedFigurePlacement({
            committedBlocks: cur.committedBlocks,
            tailText: cur.tailText,
            tailBlockId: cur.tailBlockId,
            dragBlockId: dragState.blockId,
            targetBlockIndex: chosenTarget?.blockIndex ?? dragState.baseBlocks.length,
            targetSplitOffset: chosenTarget?.splitOffset ?? 0,
            targetAlign: dragState.targetAlign,
            createNewBlockId: () => createId('tbb'),
          });
          const nextTailId = placed.committedTail ? createId('tbb') : cur.tailBlockId;
          const nextSnapshot = {
            ...cur,
            committedBlocks: placed.committedBlocks,
            tailText: placed.tailText,
            tailBlockId: nextTailId,
          };
          setCommittedBlocks(placed.committedBlocks);
          setTailText(placed.tailText);
          setTailBlockId(nextTailId);
          scheduleSave(nextSnapshot, true);
        }
        requestAnimationFrame(() => {
          suppressFigureClickRef.current = false;
        });
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleSplitTextBlock = (blockId: string) => {
    const textarea = textAreaRefs.current[blockId];
    const cursorOffset = textarea ? textarea.selectionStart : undefined;
    const newId = createId('tbb');
    const nextBlocks = splitTextBlockAtOffset(committedBlocks, blockId, cursorOffset, newId);
    if (nextBlocks === committedBlocks) return;
    setCommittedBlocks(nextBlocks);
    setEditingBlockIds((prev) => {
      const next = new Set(prev);
      next.add(blockId);
      next.add(newId);
      return next;
    });
    setFocusBlockId(newId);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  const handleMergeWithNext = (blockId: string) => {
    const nextBlocks = mergeTextBlockWithNext(committedBlocks, blockId);
    if (nextBlocks === committedBlocks) return;
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  const handleUpdateFigureCaption = (figureId: string, nextCaption: string) => {
    const nextBlocks = committedBlocks.map((b) =>
      b.type === 'figure' && b.figureId === figureId ? { ...b, caption: nextCaption } : b
    );
    const nextFigures = figures.map((f) =>
      f.id === figureId
        ? { ...f, caption: nextCaption, image: { ...f.image, caption: nextCaption } }
        : f
    );
    setCommittedBlocks(nextBlocks);
    setFigures(nextFigures);
    scheduleSave({
      ...latestRef.current,
      committedBlocks: nextBlocks,
      figures: nextFigures,
    });
  };

  const handleRemoveFigure = (figureId: string) => {
    const nextBlocks = coalesceAdjacentTextBlocks(
      latestRef.current.committedBlocks.filter(
        (b) => !(b.type === 'figure' && b.figureId === figureId)
      )
    );
    const nextFigures = latestRef.current.figures.filter((f) => f.id !== figureId);
    setSelectedFigureBlockId(null);
    setCommittedBlocks(nextBlocks);
    setFigures(nextFigures);
    scheduleSave(
      {
        ...latestRef.current,
        committedBlocks: nextBlocks,
        figures: nextFigures,
      },
      true
    );
  };

  useEffect(() => {
    if (mode === 'read' || !selectedFigureBlockId || lightboxFigure) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedFigureBlockId(null);
        return;
      }
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;

      const active = document.activeElement as HTMLElement | null;
      if (active) {
        const tag = active.tagName;
        const isTextInput =
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          active.isContentEditable ||
          (tag === 'INPUT' && (active as HTMLInputElement).type !== 'range');
        if (isTextInput) return;
      }

      const selectedBlock = latestRef.current.committedBlocks.find(
        (b) => b.id === selectedFigureBlockId && b.type === 'figure'
      );
      if (selectedBlock?.figureId) {
        e.preventDefault();
        handleRemoveFigure(selectedBlock.figureId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, selectedFigureBlockId, lightboxFigure]);

  const toggleBlockEdit = (blockId: string) => {
    setEditingBlockIds((prev) => {
      const next = new Set(prev);
      if (next.has(blockId)) {
        next.delete(blockId);
      } else {
        next.add(blockId);
        setFocusBlockId(blockId);
      }
      return next;
    });
  };

  const isReadMode = mode === 'read';
  const figureMap = new Map(figures.map((f) => [f.id, f]));
  const isAnalyzing = analyzeProgress !== null;

  const figureLabelByBlockId = new Map<string, string>();
  let figureSequence = 0;
  for (const b of committedBlocks) {
    if (b.type !== 'figure' || !b.figureId) continue;
    const f = figureMap.get(b.figureId);
    if (!f || !f.image.dataUrl) continue;
    figureSequence++;
    figureLabelByBlockId.set(
      b.id,
      formatTextbookImageLabel(f.code || b.figureCode, figureSequence)
    );
  }

  const visibleBlocks = activeFigureDrag
    ? activeFigureDrag.baseBlocks
    : committedBlocks;

  const activeDragTarget: LineSnapTarget | null =
    activeFigureDrag && activeFigureDrag.lineTargets
      ? (activeFigureDrag.lineTargets[activeFigureDrag.targetIdx] ?? null)
      : null;

  const tailWrapsBesideLastFigure = (() => {
    if (activeFigureDrag) {
      if (activeFigureDrag.hadTailText) return false;
      if (
        activeDragTarget &&
        activeDragTarget.blockIndex >= visibleBlocks.length
      ) {
        return (
          activeFigureDrag.targetAlign === 'left' ||
          activeFigureDrag.targetAlign === 'right'
        );
      }
    }
    const lastVisible = visibleBlocks[visibleBlocks.length - 1];
    return (
      lastVisible?.type === 'figure' &&
      (getBlockFigureAlign(lastVisible) === 'left' ||
        getBlockFigureAlign(lastVisible) === 'right')
    );
  })();

  const renderExactDragPlaceholder = () => {
    if (!activeFigureDrag || !activeDragTarget || isReadMode) return null;
    const previewWidthPct = normalizeFigureWidthPct(
      activeFigureDrag.targetAlign,
      activeFigureDrag.baseWidthPct
    );
    const previewHeightPx = Math.max(
      96,
      Math.round(
        activeFigureDrag.baseHeightPx *
          (previewWidthPct / Math.max(MIN_FIGURE_WIDTH_PCT, activeFigureDrag.baseWidthPct))
      )
    );
    const previewPlacementClass =
      activeFigureDrag.targetAlign === 'left'
        ? 'w-full @md:w-[var(--fig-w)] @md:float-left @md:mr-5 mb-3.5'
        : activeFigureDrag.targetAlign === 'right'
          ? 'w-full @md:w-[var(--fig-w)] @md:float-right @md:ml-5 mb-3.5'
          : 'clear-both mx-auto w-full @md:w-[var(--fig-w)] mb-4';
    const slotLabel =
      activeFigureDrag.targetAlign === 'left'
        ? 'Left · wrap'
        : activeFigureDrag.targetAlign === 'right'
          ? 'Right · wrap'
          : 'Center';

    return (
      <motion.div
        key="__drag-target-slot__"
        ref={dragPlaceholderRef}
        layout
        transition={SPRING_LAYOUT}
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        aria-hidden="true"
        data-drag-placeholder="true"
        data-target-align={activeFigureDrag.targetAlign}
        data-target-block-index={activeDragTarget.blockIndex}
        data-target-split-offset={activeDragTarget.splitOffset}
        style={{ '--fig-w': `${previewWidthPct}%`, height: `${previewHeightPx}px` } as CSSProperties}
        className={`${previewPlacementClass} relative rounded-lg border-2 border-dashed border-sky-500 bg-sky-50/75 dark:bg-sky-950/35 flex items-center justify-center pointer-events-none select-none`}
      >
        <span className="inline-flex items-center rounded-md bg-white/95 dark:bg-slate-900/95 border border-sky-200 dark:border-sky-800 px-2.5 py-1 text-xs font-medium text-sky-700 dark:text-sky-300 shadow-2xs">
          {slotLabel}
        </span>
      </motion.div>
    );
  };

  const handleExternalDragOver = (e: DragEvent<HTMLElement>) => {
    if (isReadMode) return;
    if (
      draggingBlockId !== null ||
      activeFigureDrag !== null ||
      internalDragRef.current ||
      e.dataTransfer?.types?.includes(BLOCK_DRAG_MIME)
    ) {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      return;
    }
    const types = Array.from(e.dataTransfer?.types || []);
    const hasDroppable =
      types.includes('Files') || types.includes('text/plain') || types.includes('text/uri-list');
    if (!hasDroppable) return;
    e.preventDefault();
    if (!isAnalyzing) setIsDraggingFiles(true);
  };

  const handleExternalDrop = (e: DragEvent<HTMLElement>) => {
    if (isReadMode) return;
    const draggedBlock = e.dataTransfer?.getData(BLOCK_DRAG_MIME) || draggingBlockId;
    if (draggedBlock || internalDragRef.current) {
      e.preventDefault();
      e.stopPropagation();
      internalDragRef.current = false;
      setDraggingBlockId(null);
      setDragOverBlockId(null);
      setIsDraggingFiles(false);
      if (draggedBlock) {
        const tailRect = tailDropZoneRef.current?.getBoundingClientRect();
        if (tailRect && e.clientY >= tailRect.top - 12) {
          handleMoveBlockToTail(draggedBlock);
        }
      }
      return;
    }
    e.preventDefault();
    setIsDraggingFiles(false);
    if (isAnalyzing) return;

    if (e.dataTransfer?.files?.length) {
      void processDroppedFiles(e.dataTransfer.files);
      return;
    }
    const plainText = e.dataTransfer?.getData('text/plain');
    if (plainText && plainText.trim()) {
      appendPlainText(plainText);
    }
  };

  return (
    <div
      className={
        isReadMode
          ? 'doc-scroll flex-1 min-h-0 overflow-y-auto bg-white dark:bg-slate-900'
          : 'flex-1 min-h-0 flex flex-col bg-slate-50 dark:bg-slate-950 px-3 sm:px-5 pt-14 pb-4'
      }
    >
      <section
        aria-label="Textbook"
        onPaste={isReadMode ? undefined : handlePaste}
        onDragStartCapture={(e) => {
          if (isReadMode) return;
          const target = e.target as HTMLElement | null;
          if (!target) return;
          if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') return;
          internalDragRef.current = true;
          setIsDraggingFiles(false);
        }}
        onDragOver={handleExternalDragOver}
        onDragLeave={(e) => {
          if (isReadMode) return;
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setIsDraggingFiles(false);
          }
        }}
        onDrop={handleExternalDrop}
        className={
          isReadMode
            ? '@container relative w-full min-h-full bg-white dark:bg-slate-900 px-5 sm:px-7 pt-14 pb-8 space-y-4'
            : `@container relative flex-1 min-h-0 w-full max-w-4xl mx-auto flex flex-col rounded-xl border bg-white dark:bg-slate-900 shadow-xs overflow-hidden transition-colors ${
                isDraggingFiles
                  ? 'border-sky-500 ring-2 ring-sky-500/20'
                  : 'border-slate-200 dark:border-slate-800'
              }`
        }
      >
        {/* Unified Document Canvas inside the Single Frame */}
        <div
          ref={scrollContainerRef}
          onClick={(e) => {
            if (isReadMode || isAnalyzing) return;
            const target = e.target as HTMLElement | null;
            if (!target?.closest('figure')) {
              setSelectedFigureBlockId(null);
            }
            if (e.target === e.currentTarget && tailTextAreaRef.current) {
              tailTextAreaRef.current.focus();
            }
          }}
          className={
            isReadMode
              ? 'space-y-4'
              : 'doc-scroll relative flex-1 min-h-0 overflow-y-auto px-5 sm:px-7 pt-6 pb-6 space-y-4 cursor-text'
          }
        >

          {saveError ? (
            <div
              role="alert"
              className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2 flex items-center justify-between gap-2 text-xs text-red-700 dark:text-red-300"
            >
              <span>{saveError}</span>
              <button
                type="button"
                onClick={() => setSaveError(null)}
                aria-label="Dismiss save error"
                className="p-0.5 rounded hover:bg-red-100 dark:hover:bg-red-900/60"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : null}

          {analyzeNotice ? (
            <div
              role="status"
              className="rounded-lg border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 flex items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-300"
            >
              <span>{analyzeNotice}</span>
              <button
                type="button"
                onClick={() => setAnalyzeNotice(null)}
                aria-label="Dismiss message"
                className="p-0.5 rounded hover:bg-amber-100 dark:hover:bg-amber-900/60"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : null}

          {isAnalyzing && analyzeProgress ? (
            <div className="min-h-[340px] flex flex-col items-center justify-center text-center gap-4 py-10">
              <Loader2 className="w-8 h-8 animate-spin text-sky-600 dark:text-sky-400" />
              <div className="space-y-1 max-w-md">
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Processing item {analyzeProgress.current} of {analyzeProgress.total}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {analyzeProgress.fileName}
                </p>
              </div>
              <div className="w-full max-w-md h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-sky-600 dark:bg-sky-500 transition-all duration-300"
                  style={{
                    width: `${Math.round((analyzeProgress.current / analyzeProgress.total) * 100)}%`,
                  }}
                />
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Detecting standalone images, cropping diagrams, and extracting verbatim text…
              </p>
            </div>
          ) : (
            <div ref={flowRootRef} className="flow-root">
              {visibleBlocks.map((block, idx) => {
                  const isFirst = idx === 0;
                  const isLast = idx === visibleBlocks.length - 1;
                  const isDropTarget = dragOverBlockId === block.id && draggingBlockId !== block.id;
                  const showPlaceholderBefore =
                    activeDragTarget !== null && activeDragTarget.blockIndex === idx;

                  if (block.type === 'text') {
                    const isEditingThis =
                      !isReadMode && !activeFigureDrag && editingBlockIds.has(block.id);
                    const nextIsText = visibleBlocks[idx + 1]?.type === 'text';
                    const contentText = block.content || '';
                    const canSplit =
                      contentText.includes('\n\n') || contentText.trim().length > 16;

                    if (activeFigureDrag) {
                      if (activeDragTarget === null || activeDragTarget.blockIndex !== idx) {
                        return (
                          <div
                            key={block.id}
                            ref={(el) => {
                              blockRefs.current[block.id] = el;
                            }}
                            className="relative z-10 mb-4 rounded-lg px-2.5 py-1.5 -mx-2.5 text-slate-900 dark:text-slate-100"
                          >
                            <RichMessage content={contentText} variant="assistant" />
                          </div>
                        );
                      }

                      if (activeDragTarget.splitOffset <= 0) {
                        return (
                          <div key={block.id} className="contents">
                            {renderExactDragPlaceholder()}
                            <div className="relative z-10 mb-4 rounded-lg px-2.5 py-1.5 -mx-2.5 text-slate-900 dark:text-slate-100">
                              <RichMessage content={contentText} variant="assistant" />
                            </div>
                          </div>
                        );
                      }

                      if (activeDragTarget.splitOffset >= contentText.length) {
                        return (
                          <div key={block.id} className="contents">
                            <div className="relative z-10 mb-4 rounded-lg px-2.5 py-1.5 -mx-2.5 text-slate-900 dark:text-slate-100">
                              <RichMessage content={contentText} variant="assistant" />
                            </div>
                            {renderExactDragPlaceholder()}
                          </div>
                        );
                      }

                      const { before, after } = resolveSplitTextParts(
                        contentText,
                        activeDragTarget.splitOffset
                      );
                      return (
                        <div key={block.id} className="contents">
                          {before ? (
                            <div className="relative z-10 mb-2.5 rounded-lg px-2.5 pt-1.5 -mx-2.5 text-slate-900 dark:text-slate-100">
                              <RichMessage content={before} variant="assistant" />
                            </div>
                          ) : null}
                          {renderExactDragPlaceholder()}
                          {after ? (
                            <div className="relative z-10 mb-4 rounded-lg px-2.5 pb-1.5 -mx-2.5 text-slate-900 dark:text-slate-100">
                              <RichMessage content={after} variant="assistant" />
                            </div>
                          ) : null}
                        </div>
                      );
                    }

                    return (
                      <div key={block.id} className="contents">
                        {isEditingThis ? (
                          <div
                            className={`min-w-[220px] overflow-hidden mb-4 rounded-lg border bg-slate-50/70 dark:bg-slate-950/60 p-2.5 space-y-2 ${
                              isDropTarget
                                ? 'border-sky-500 ring-2 ring-sky-500/25'
                                : 'border-sky-300/80 dark:border-sky-800/70'
                            }`}
                            onDragOver={(e) => {
                              if (!draggingBlockId) return;
                              e.preventDefault();
                              if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                              setDragOverBlockId(block.id);
                            }}
                            onDrop={(e) => {
                              const srcId = e.dataTransfer?.getData(BLOCK_DRAG_MIME) || draggingBlockId;
                              if (!srcId) return;
                              e.preventDefault();
                              e.stopPropagation();
                              endInternalBlockDrag();
                              handleReorderBlocks(srcId, block.id);
                            }}
                          >
                            <textarea
                              ref={(el) => {
                                textAreaRefs.current[block.id] = el;
                              }}
                              dir="auto"
                              aria-label={`Edit text block ${idx + 1}`}
                              rows={Math.max(3, Math.min(18, contentText.split('\n').length + 1))}
                              value={contentText}
                              onChange={(e) => handleUpdateCommittedText(block.id, e.target.value)}
                              placeholder="Write text for this section…"
                              className="bidi-plaintext w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 leading-relaxed focus:outline-none focus:border-sky-500 resize-y"
                            />
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex flex-wrap items-center gap-1">
                                <button
                                  type="button"
                                  disabled={isFirst}
                                  onClick={() => handleMoveBlock(block.id, 'up')}
                                  aria-label="Move text block up"
                                  title="Move up"
                                  className="h-6 w-6 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35 inline-flex items-center justify-center"
                                >
                                  <ArrowUp className="w-3 h-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={isLast}
                                  onClick={() => handleMoveBlock(block.id, 'down')}
                                  aria-label="Move text block down"
                                  title="Move down"
                                  className="h-6 w-6 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35 inline-flex items-center justify-center"
                                >
                                  <ArrowDown className="w-3 h-3" />
                                </button>
                                {canSplit ? (
                                  <button
                                    type="button"
                                    onClick={() => handleSplitTextBlock(block.id)}
                                    title="Split into two blocks at cursor or paragraph break"
                                    className="h-6 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1"
                                  >
                                    <Scissors className="w-3 h-3" />
                                    <span>Split</span>
                                  </button>
                                ) : null}
                                {nextIsText ? (
                                  <button
                                    type="button"
                                    onClick={() => handleMergeWithNext(block.id)}
                                    title="Merge with next text block"
                                    className="h-6 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1"
                                  >
                                    <Merge className="w-3 h-3" />
                                    <span>Merge next</span>
                                  </button>
                                ) : null}
                              </div>

                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleRemoveCommittedTextBlock(block.id)}
                                  className="h-6 px-2 rounded text-[11px] font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 inline-flex items-center gap-1"
                                >
                                  <Trash2 className="w-3 h-3" />
                                  <span>Delete block</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => toggleBlockEdit(block.id)}
                                  className="h-6 px-2.5 rounded bg-sky-600 text-white text-[11px] font-medium hover:bg-sky-700 inline-flex items-center gap-1"
                                >
                                  <Check className="w-3 h-3" />
                                  <span>Done</span>
                                </button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <motion.div
                            layout={isReadMode ? false : 'position'}
                            transition={SPRING_LAYOUT}
                            ref={(el) => {
                              blockRefs.current[block.id] = el;
                            }}
                            onDoubleClick={isReadMode ? undefined : () => toggleBlockEdit(block.id)}
                            onDragOver={(e) => {
                              if (isReadMode || !draggingBlockId) return;
                              e.preventDefault();
                              if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                              setDragOverBlockId(block.id);
                            }}
                            onDrop={(e) => {
                              if (isReadMode) return;
                              const srcId = e.dataTransfer?.getData(BLOCK_DRAG_MIME) || draggingBlockId;
                              if (!srcId) return;
                              e.preventDefault();
                              e.stopPropagation();
                              endInternalBlockDrag();
                              handleReorderBlocks(srcId, block.id);
                            }}
                            className={
                              isReadMode
                                ? 'relative z-10 mb-4 text-slate-900 dark:text-slate-100'
                                : `group relative z-10 mb-4 rounded-lg px-2.5 py-1.5 -mx-2.5 hover:bg-slate-50/90 dark:hover:bg-slate-800/35 transition-colors text-slate-900 dark:text-slate-100 ${
                                    isDropTarget ? 'ring-2 ring-sky-500/40 bg-sky-50/40 dark:bg-sky-950/20' : ''
                                  }`
                            }
                          >
                            <RichMessage content={contentText} variant="assistant" />
                            {!isReadMode ? (
                              <div
                                data-no-line-scan="true"
                                className="absolute top-1 right-1 z-20 flex items-center gap-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 px-1 py-0.5 shadow-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity"
                              >
                                <span
                                  draggable
                                  onDragStart={(e) => startInternalBlockDrag(e, block.id)}
                                  onDragEnd={endInternalBlockDrag}
                                  title="Drag to reorder"
                                  className="h-5 w-5 inline-flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-grab active:cursor-grabbing"
                                >
                                  <GripVertical className="w-3 h-3" />
                                </span>
                                <button
                                  type="button"
                                  disabled={isFirst}
                                  onClick={() => handleMoveBlock(block.id, 'up')}
                                  aria-label="Move text block up"
                                  title="Move up"
                                  className="h-5 w-5 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30 inline-flex items-center justify-center"
                                >
                                  <ArrowUp className="w-3 h-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={isLast}
                                  onClick={() => handleMoveBlock(block.id, 'down')}
                                  aria-label="Move text block down"
                                  title="Move down"
                                  className="h-5 w-5 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30 inline-flex items-center justify-center"
                                >
                                  <ArrowDown className="w-3 h-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => toggleBlockEdit(block.id)}
                                  aria-label="Edit text block"
                                  title="Edit text"
                                  className="h-5 px-1.5 rounded text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1"
                                >
                                  <Pencil className="w-3 h-3" />
                                  <span>Edit</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveCommittedTextBlock(block.id)}
                                  aria-label="Delete text block"
                                  title="Delete text block"
                                  className="h-5 w-5 rounded text-slate-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-600 dark:hover:text-red-400 inline-flex items-center justify-center"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              </div>
                            ) : null}
                          </motion.div>
                        )}
                      </div>
                    );
                  }

                  const fig = block.figureId ? figureMap.get(block.figureId) : undefined;
                  if (!fig || !fig.image.dataUrl) return null;
                  const figCode = fig.code || block.figureCode;
                  const imageLabel = figureLabelByBlockId.get(block.id) || formatTextbookImageLabel(figCode, 1);
                  const captionValue = block.caption ?? fig.caption ?? '';
                  const align = getBlockFigureAlign(block);
                  const widthPct = getBlockFigureWidthPct(block);
                  const isResizingThis = resizingBlockId === block.id;
                  const isSelected = !isReadMode && selectedFigureBlockId === block.id;

                  const placementClass =
                    align === 'left'
                      ? 'w-full @md:w-[var(--fig-w)] @md:float-left @md:mr-5 mb-3.5'
                      : align === 'right'
                      ? 'w-full @md:w-[var(--fig-w)] @md:float-right @md:ml-5 mb-3.5'
                      : align === 'full'
                      ? 'clear-both w-full mb-4'
                      : 'clear-both mx-auto w-full @md:w-[var(--fig-w)] mb-4';

                  return (
                    <div key={block.id} className="contents">
                      {showPlaceholderBefore ? renderExactDragPlaceholder() : null}
                      <motion.figure
                        layout={isReadMode || isResizingThis || Boolean(activeFigureDrag) ? false : true}
                        transition={{ layout: SPRING_LAYOUT }}
                        ref={(el) => {
                          blockRefs.current[block.id] = el;
                        }}
                        tabIndex={isReadMode ? undefined : 0}
                        aria-selected={isReadMode ? undefined : isSelected}
                        aria-label={
                          isReadMode
                            ? captionValue || imageLabel
                            : `${captionValue || imageLabel}. Click to select, hold and drag to place Left Center or Right, resize from edges, double-click to zoom, or press Delete to remove.`
                        }
                        data-figure-align={align}
                        data-figure-width={widthPct}
                        data-selected={isSelected ? 'true' : 'false'}
                        style={{ '--fig-w': `${widthPct}%` } as CSSProperties}
                        onClick={
                          isReadMode
                            ? undefined
                            : (e) => {
                                e.stopPropagation();
                                setSelectedFigureBlockId(block.id);
                              }
                        }
                        onDragOver={(e) => {
                          if (isReadMode || !draggingBlockId) return;
                          e.preventDefault();
                          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                          setDragOverBlockId(block.id);
                        }}
                        onDrop={(e) => {
                          if (isReadMode) return;
                          const srcId = e.dataTransfer?.getData(BLOCK_DRAG_MIME) || draggingBlockId;
                          if (!srcId) return;
                          e.preventDefault();
                          e.stopPropagation();
                          endInternalBlockDrag();
                          handleReorderBlocks(srcId, block.id);
                        }}
                        className={`group relative ${isSelected ? 'z-20' : 'z-10'} ${placementClass} ${
                          isReadMode
                            ? 'rounded-lg border border-slate-200/80 dark:border-slate-800 bg-slate-50/40 dark:bg-slate-950/40 p-2.5'
                            : `rounded-lg border bg-white dark:bg-slate-950 overflow-visible focus:outline-none ${
                                isDropTarget || isResizingThis || isSelected
                                  ? 'border-sky-500 ring-2 ring-sky-500/25 shadow-sm'
                                  : 'border-slate-200 dark:border-slate-700/80 hover:border-slate-300 dark:hover:border-slate-600 shadow-2xs'
                              }`
                        }`}
                      >
                        {/* Tactile side resize handles */}
                        {!isReadMode ? (
                          <>
                            <div
                              role="separator"
                              aria-orientation="vertical"
                              aria-label={`Resize ${captionValue || imageLabel} from left edge`}
                              title="Drag edge to resize"
                              onPointerDown={(e) =>
                                startFigureEdgeResize(e, block.id, align, widthPct, 'left')
                              }
                              className={`hidden @md:flex items-center justify-center absolute top-3 bottom-3 -left-1.5 w-3 cursor-ew-resize z-20 transition-opacity ${
                                isSelected || isResizingThis
                                  ? 'opacity-100'
                                  : 'opacity-0 group-hover:opacity-80'
                              }`}
                            >
                              <span
                                className={`w-1 h-7 rounded-full shadow-xs transition-colors ${
                                  isSelected || isResizingThis
                                    ? 'bg-sky-500'
                                    : 'bg-slate-300 dark:bg-slate-600 hover:bg-sky-500'
                                }`}
                              />
                            </div>

                            <div
                              role="separator"
                              aria-orientation="vertical"
                              aria-label={`Resize ${captionValue || imageLabel} from right edge`}
                              title="Drag edge to resize"
                              onPointerDown={(e) =>
                                startFigureEdgeResize(e, block.id, align, widthPct, 'right')
                              }
                              className={`hidden @md:flex items-center justify-center absolute top-3 bottom-3 -right-1.5 w-3 cursor-ew-resize z-20 transition-opacity ${
                                isSelected || isResizingThis
                                  ? 'opacity-100'
                                  : 'opacity-0 group-hover:opacity-80'
                              }`}
                            >
                              <span
                                className={`w-1 h-7 rounded-full shadow-xs transition-colors ${
                                  isSelected || isResizingThis
                                    ? 'bg-sky-500'
                                    : 'bg-slate-300 dark:bg-slate-600 hover:bg-sky-500'
                                }`}
                              />
                            </div>

                            {isResizingThis ? (
                              <div className="pointer-events-none absolute top-2 right-2 z-30 rounded bg-slate-900/85 text-white px-1.5 py-0.5 text-[10px] font-mono tabular-nums shadow-xs">
                                {widthPct}%
                              </div>
                            ) : null}
                          </>
                        ) : null}

                        <div className={isReadMode ? '' : 'p-2.5'}>
                          <button
                            type="button"
                            onPointerDown={
                              isReadMode
                                ? undefined
                                : (e) => startFigurePointerDrag(e, block.id, false)
                            }
                            aria-label={
                              isReadMode
                                ? `Preview ${captionValue || imageLabel}`
                                : isSelected
                                  ? `${captionValue || imageLabel} selected. Hold and drag to move, double-click to zoom, or press Delete to remove.`
                                  : `Select or hold to move ${captionValue || imageLabel}`
                            }
                            onClick={
                              isReadMode
                                ? () =>
                                    setLightboxFigure({
                                      src: fig.image.dataUrl!,
                                      caption: captionValue,
                                      label: imageLabel,
                                    })
                                : (e) => {
                                    e.stopPropagation();
                                    if (suppressFigureClickRef.current) return;
                                    setSelectedFigureBlockId(block.id);
                                  }
                            }
                            onDoubleClick={
                              isReadMode
                                ? undefined
                                : (e) => {
                                    e.stopPropagation();
                                    setLightboxFigure({
                                      src: fig.image.dataUrl!,
                                      caption: captionValue,
                                      label: imageLabel,
                                    });
                                  }
                            }
                            className={`block w-full overflow-hidden rounded-md bg-slate-50/50 dark:bg-slate-950 focus-visible:outline-2 focus-visible:outline-sky-500 ${
                              isReadMode ? 'cursor-zoom-in' : 'cursor-grab active:cursor-grabbing'
                            }`}
                          >
                            <img
                              src={fig.image.dataUrl}
                              alt={captionValue || imageLabel}
                              draggable={false}
                              referrerPolicy="no-referrer"
                              className="w-full max-h-[26rem] object-contain select-none pointer-events-none"
                            />
                          </button>

                          {/* Simple "Image N" + editable title directly under the image inside the frame */}
                          <figcaption className="mt-2 pt-2 border-t border-slate-100 dark:border-slate-800/80 flex flex-wrap items-center justify-start gap-x-1.5 gap-y-1 text-xs">
                            <span
                              dir="ltr"
                              title={figCode ? `Tutor reference: ${figCode}` : undefined}
                              className="font-semibold text-slate-700 dark:text-slate-200 tabular-nums shrink-0"
                            >
                              {imageLabel}
                            </span>
                            {fig.pageNumber > 0 ? (
                              <span className="text-[11px] text-slate-400 dark:text-slate-500 tabular-nums shrink-0">
                                · Page {fig.pageNumber}
                              </span>
                            ) : null}
                            {isReadMode ? (
                              captionValue && captionValue !== imageLabel ? (
                                <span
                                  dir="auto"
                                  className="bidi-plaintext text-slate-600 dark:text-slate-300"
                                >
                                  · {captionValue}
                                </span>
                              ) : null
                            ) : (
                              <input
                                type="text"
                                dir="auto"
                                aria-label={`Title for ${imageLabel}`}
                                value={captionValue}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedFigureBlockId(block.id);
                                }}
                                onChange={(e) => handleUpdateFigureCaption(fig.id, e.target.value)}
                                placeholder="Add title under image…"
                                className="bidi-plaintext min-w-[120px] flex-1 bg-transparent text-xs text-slate-600 dark:text-slate-300 placeholder:text-slate-400 dark:placeholder:text-slate-500 rounded px-1.5 py-0.5 border border-transparent hover:border-slate-200 dark:hover:border-slate-700 focus:border-sky-500 focus:bg-white dark:focus:bg-slate-900 focus:outline-none"
                              />
                            )}
                          </figcaption>
                        </div>
                      </motion.figure>
                    </div>
                  );
                })}

                {activeDragTarget && activeDragTarget.blockIndex >= visibleBlocks.length
                  ? renderExactDragPlaceholder()
                  : null}

              {/* Seamless Writing Canvas inside the Single Frame (NO inner bordered box!) */}
              {isReadMode ? (
                tailText.trim() ? (
                  <div className="text-slate-900 dark:text-slate-100">
                    <RichMessage content={tailText} variant="assistant" />
                  </div>
                ) : visibleBlocks.length === 0 ? (
                  <p className="clear-both py-12 text-center text-sm text-slate-400 dark:text-slate-500">
                    No textbook content yet. Switch to Edit mode to write, paste, or drop textbook pages.
                  </p>
                ) : null
              ) : activeFigureDrag && activeFigureDrag.hadTailText ? null : (
                <div
                  ref={tailDropZoneRef}
                  onDragOver={(e) => {
                    if (!draggingBlockId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                    setDragOverBlockId('__tail__');
                  }}
                  onDrop={(e) => {
                    const srcId = e.dataTransfer?.getData(BLOCK_DRAG_MIME) || draggingBlockId;
                    if (!srcId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    endInternalBlockDrag();
                    handleMoveBlockToTail(srcId);
                  }}
                  className={
                    tailWrapsBesideLastFigure
                      ? `min-w-[220px] overflow-hidden rounded-lg px-2 py-1 -mx-2 hover:bg-slate-50/70 dark:hover:bg-slate-800/30 focus-within:bg-slate-50/70 dark:focus-within:bg-slate-800/30 transition-colors ${
                          dragOverBlockId === '__tail__' ? 'ring-2 ring-sky-500/40 bg-sky-50/40 dark:bg-sky-950/20' : ''
                        }`
                      : visibleBlocks.length > 0 || Boolean(activeFigureDrag)
                        ? `clear-both mt-3 pt-4 border-t border-slate-100 dark:border-slate-800/70 rounded-lg transition-colors ${
                            dragOverBlockId === '__tail__' ? 'ring-2 ring-sky-500/40 bg-sky-50/40 dark:bg-sky-950/20 px-2 pb-2' : ''
                          }`
                        : 'clear-both'
                  }
                >
                  <textarea
                    ref={tailTextAreaRef}
                    id="textbook-tail-input"
                    aria-label="Textbook text"
                    dir="auto"
                    value={tailText}
                    onChange={(e) => handleTailTextChange(e.target.value)}
                    placeholder={
                      visibleBlocks.length > 0 || Boolean(activeFigureDrag)
                        ? tailWrapsBesideLastFigure
                          ? 'Write text beside the image…'
                          : 'Continue writing text here, paste an image (Ctrl+V), or drop more images / book pages…'
                        : 'Write or paste textbook text here, paste an image (Ctrl+V), or drop images / book pages…'
                    }
                    className="bidi-plaintext w-full border-0 bg-transparent p-0 text-sm sm:text-[15px] text-slate-900 dark:text-slate-100 leading-relaxed placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-0 resize-none overflow-hidden"
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Unified Drag & Drop Overlay inside the Single Frame */}
        {isDraggingFiles && !isAnalyzing ? (
          <div className="absolute inset-0 z-20 bg-white/95 dark:bg-slate-900/95 backdrop-blur-xs p-4 flex">
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={handleExternalDrop}
              className="flex-1 rounded-lg border-2 border-dashed border-sky-400 dark:border-sky-600 bg-sky-50/60 dark:bg-sky-950/35 flex flex-col items-center justify-center text-center p-6 gap-2.5"
            >
              <div className="w-11 h-11 rounded-xl bg-white dark:bg-slate-900 border border-sky-200 dark:border-sky-800 flex items-center justify-center text-sky-600 dark:text-sky-400">
                <ImagePlus className="w-5 h-5" />
              </div>
              <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Drop images, textbook pages, or text
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-400 max-w-sm">
                Simple images insert directly with a frame, Image number, and title; book pages separate cropped figures from text for side-by-side or stacked layout.
              </p>
            </div>
          </div>
        ) : null}
      </section>

      {/* Solid lifted image card following the pointer (no ghost translucency) */}
      {activeFigureDrag && !isReadMode ? (
        <div
          ref={dragFloatingCardRef}
          aria-hidden="true"
          data-drag-floating-card="true"
          style={{
            left: activeFigureDrag.startRect.left,
            top: activeFigureDrag.startRect.top,
            width: activeFigureDrag.startRect.width,
            transform: 'translate3d(0px, 0px, 0) scale(1.02)',
          }}
          className="fixed z-60 pointer-events-none rounded-lg border-2 border-sky-500 bg-white dark:bg-slate-950 p-2.5 shadow-2xl ring-2 ring-sky-500/30 select-none"
        >
          <div className="w-full overflow-hidden rounded-md bg-slate-50/50 dark:bg-slate-950">
            <img
              src={activeFigureDrag.src}
              alt={activeFigureDrag.caption || activeFigureDrag.imageLabel}
              draggable={false}
              className="w-full max-h-[26rem] object-contain"
            />
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 dark:border-slate-800/80 flex items-center gap-x-1.5 text-xs">
            <span className="font-semibold text-slate-700 dark:text-slate-200 tabular-nums shrink-0">
              {activeFigureDrag.imageLabel}
            </span>
            {activeFigureDrag.pageNumber > 0 ? (
              <span className="text-[11px] text-slate-400 dark:text-slate-500 tabular-nums shrink-0">
                · Page {activeFigureDrag.pageNumber}
              </span>
            ) : null}
            {activeFigureDrag.caption ? (
              <span className="text-xs text-slate-600 dark:text-slate-300 truncate">
                {activeFigureDrag.caption}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Lightbox for figures */}
      {lightboxFigure ? (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-6"
          onClick={() => setLightboxFigure(null)}
        >
          <div
            className="relative max-w-6xl max-h-full flex flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setLightboxFigure(null)}
              aria-label="Close figure preview"
              className="self-end h-8 w-8 rounded-full bg-white/15 hover:bg-white/25 text-white inline-flex items-center justify-center"
            >
              <X className="w-4 h-4" />
            </button>
            <img
              src={lightboxFigure.src}
              alt={lightboxFigure.caption || lightboxFigure.label}
              draggable={false}
              referrerPolicy="no-referrer"
              className="max-h-[78vh] max-w-full rounded-lg bg-white shadow-2xl object-contain select-none"
            />
            {lightboxFigure.caption || lightboxFigure.label ? (
              <p
                dir="auto"
                className="bidi-plaintext text-xs text-slate-200 text-center max-w-2xl flex items-center justify-center gap-2"
              >
                <span dir="ltr" className="font-semibold text-sky-300 tabular-nums">
                  {lightboxFigure.label}
                </span>
                {lightboxFigure.caption && lightboxFigure.caption !== lightboxFigure.label ? (
                  <span>· {lightboxFigure.caption}</span>
                ) : null}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
