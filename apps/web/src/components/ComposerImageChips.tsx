import { useLayoutEffect, useRef, type RefObject } from "react";
import { X } from "lucide-react";
import { useT } from "../lib/i18n.ts";
import { COMPOSER_CHIPS_CLS } from "./composerClasses.ts";
import { ImageChipThumb } from "./Markdown.tsx";

/** opaque, so the box's own label text under the chip never shows through (the tint alone is translucent) */
const CHIP_PAINT = { backgroundColor: "var(--bg)", backgroundImage: "linear-gradient(var(--accent-tint), var(--accent-tint))" } as const;

/** An image of the draft, drawn over its `[Image #n]` label: `start`..`end` in the box's field text. */
export interface ComposerChip { start: number; end: number; n: number; src: string | undefined }

/**
 * The draft's images as small thumbnail chips with an x, drawn over the box's `[Image #n]` labels: the box keeps the
 * label text (the caret, undo and the saved draft all follow it), and this layer paints each label over with
 * the chip, in the box's own font and wrapping, so the raw marker is never seen. The layer takes no pointer,
 * but the x of each chip. Without `onRemove` (a read-only box) the chips have no x.
 */
export function ComposerImageChips({ field, chips, boxRef, onRemove }: {
  field: string; chips: readonly ComposerChip[]; boxRef: RefObject<HTMLTextAreaElement | null>; onRemove?: ((chip: ComposerChip) => void) | undefined;
}) {
  const t = useT();
  const layer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box === null) return;
    const follow = (): void => {
      const own = layer.current, text = inner.current;
      if (own === null || text === null) return;
      own.style.height = `${box.clientHeight}px`;
      own.style.overflow = "hidden";
      text.style.transform = `translateY(${-box.scrollTop}px)`;
    };
    follow();
    box.addEventListener("scroll", follow);
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(follow) : null;
    resize?.observe(box);
    return () => { box.removeEventListener("scroll", follow); resize?.disconnect(); };
  }, [boxRef]);
  const pieces: React.ReactNode[] = [];
  let at = 0;
  for (const chip of chips) {
    if (chip.start < at || chip.end > field.length) continue;
    pieces.push(<span key={`t${at}`} aria-hidden="true">{field.slice(at, chip.start)}</span>);
    const label = t("[Image #{n}]", { n: chip.n });
    pieces.push(
      <span key={chip.start} className="composer-chip relative py-[0.22em] rounded-pill [box-shadow:0_0_0_1px_var(--border)] [box-decoration-break:clone]" data-image-chip={chip.n} style={CHIP_PAINT}>
        <span aria-hidden="true">{field.slice(chip.start, chip.end)}</span>
        <span className="absolute inset-y-0 left-0 right-0 flex items-center gap-[var(--space-1)] pl-[var(--space-1)] text-text-strong font-mono text-[0.85em] whitespace-nowrap">
          <ImageChipThumb src={chip.src} />
          <span aria-hidden="true">#{chip.n}</span>
          {onRemove && <button type="button" aria-label={t("Remove {file}", { file: label })} title={t("Remove {file}", { file: label })}
            className="composer-chip-remove pointer-events-auto absolute right-0 top-0 bottom-0 flex items-center justify-center w-[1.5em] p-0 border-0 rounded-pill bg-transparent text-text-dim cursor-pointer touch-manipulation hover:text-text-strong [@media(pointer:coarse)]:w-[2.4em]"
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onRemove(chip)}><X aria-hidden="true" className="w-[0.9em] h-[0.9em]" /></button>}
        </span>
      </span>,
    );
    at = chip.end;
  }
  pieces.push(<span key="end" aria-hidden="true">{field.slice(at)}</span>);
  return <div ref={layer} className={COMPOSER_CHIPS_CLS} data-composer-chips><div ref={inner}>{pieces}</div></div>;
}
