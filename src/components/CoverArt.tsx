import { Disc3, Music2, Tag, Users } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { coverSrc } from "../api";

type FallbackIconKind = "disc" | "music" | "tag" | "users";

interface CoverArtProps {
  coverPath: string | null | undefined;
  alt?: string;
  className?: string;
  iconSize?: number;
  ambientShadow?: boolean;
  gloss?: boolean;
  fallbackIcon?: FallbackIconKind;
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function FallbackArtwork({
  alt,
  iconSize,
  fallbackIcon = "disc",
}: {
  alt: string;
  iconSize: number;
  fallbackIcon?: FallbackIconKind;
}) {
  const seed = useMemo(() => hashSeed(alt || "Musicolet"), [alt]);
  const angle = 125 + (seed % 90);
  const hueShift = seed % 360;

  const Icon =
    fallbackIcon === "music"
      ? Music2
      : fallbackIcon === "tag"
        ? Tag
        : fallbackIcon === "users"
          ? Users
          : Disc3;

  return (
    <div
      className="relative w-full h-full flex items-center justify-center overflow-hidden"
      style={{
        background: `
          radial-gradient(circle at 28% 22%, rgba(var(--accent-rgb), 0.28) 0%, transparent 60%),
          radial-gradient(circle at 78% 80%, rgba(var(--accent-2-rgb), 0.24) 0%, transparent 62%),
          linear-gradient(${angle}deg, hsla(${hueShift}, 42%, 26%, 0.32), rgba(128, 128, 148, 0.14))
        `,
      }}
    >
      {/* Subtle vinyl groove rings */}
      <div className="absolute inset-[18%] rounded-full border border-white/[0.07] pointer-events-none" />
      <div className="absolute inset-[31%] rounded-full border border-white/[0.06] pointer-events-none" />
      <div className="absolute inset-0 bg-gradient-to-b from-white/[0.12] via-transparent to-black/20 pointer-events-none" />
      <Icon
        size={iconSize}
        strokeWidth={1.75}
        className="relative text-[var(--text-secondary)] opacity-80 drop-shadow-sm"
      />
    </div>
  );
}

export function CoverArt({
  coverPath,
  alt = "Album art",
  className = "w-10 h-10 rounded-lg",
  iconSize = 18,
  ambientShadow = false,
  gloss = false,
  fallbackIcon = "disc",
}: CoverArtProps) {
  const rawSrc = coverSrc(coverPath);
  const src = rawSrc && rawSrc.trim().length > 0 ? rawSrc : null;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  useLayoutEffect(() => {
    setFailedSrc(null);
    if (src && imgRef.current?.complete && imgRef.current.naturalWidth > 0) {
      setLoadedSrc(src);
    }
  }, [src]);

  const showImg = Boolean(src && failedSrc !== src);
  const alreadyCached = Boolean(
    src &&
      imgRef.current?.complete &&
      imgRef.current.naturalWidth > 0 &&
      imgRef.current.getAttribute("src") === src,
  );
  const isLoaded = Boolean(src && (loadedSrc === src || alreadyCached));

  if (ambientShadow) {
    return (
      <div className={`relative shrink-0 ${className}`}>
        {showImg && src && (
          <img
            src={src}
            alt=""
            aria-hidden="true"
            className="absolute inset-0 w-full h-full object-cover rounded-[inherit] blur-2xl opacity-45 scale-[0.94] translate-y-2.5 saturate-150 pointer-events-none select-none"
          />
        )}
        <div className="relative w-full h-full rounded-[inherit] overflow-hidden flex items-center justify-center bg-[var(--bg-elevated)] ring-1 ring-inset ring-white/[0.1]">
          {showImg && src ? (
            <img
              ref={imgRef}
              src={src}
              alt={alt}
              loading="lazy"
              decoding="async"
              onLoad={() => setLoadedSrc(src)}
              onError={() => setFailedSrc(src)}
              className={`w-full h-full object-cover transition-opacity duration-300 ${
                isLoaded ? "opacity-100" : "opacity-0"
              }`}
            />
          ) : (
            <FallbackArtwork alt={alt} iconSize={iconSize} fallbackIcon={fallbackIcon} />
          )}
          {gloss && (
            <div className="absolute inset-0 rounded-[inherit] bg-gradient-to-br from-white/[0.16] via-transparent to-black/20 pointer-events-none" />
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`relative overflow-hidden shrink-0 flex items-center justify-center bg-[var(--bg-elevated)] ring-1 ring-inset ring-[var(--border-subtle)] ${className}`}
    >
      {showImg && src ? (
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          onLoad={() => setLoadedSrc(src)}
          onError={() => setFailedSrc(src)}
          className={`w-full h-full object-cover transition-opacity duration-200 ${
            isLoaded ? "opacity-100" : "opacity-0"
          }`}
        />
      ) : (
        <FallbackArtwork alt={alt} iconSize={iconSize} fallbackIcon={fallbackIcon} />
      )}
      {gloss && (
        <div className="absolute inset-0 rounded-[inherit] bg-gradient-to-br from-white/[0.14] via-transparent to-black/15 pointer-events-none" />
      )}
    </div>
  );
}

interface CollageCoverProps {
  coverPaths: (string | null | undefined)[];
  alt?: string;
  className?: string;
  iconSize?: number;
  ambientShadow?: boolean;
  gloss?: boolean;
  fallbackIcon?: FallbackIconKind;
}

export function CollageCover({
  coverPaths,
  alt = "Collection cover",
  className = "w-16 h-16 rounded-2xl",
  iconSize = 24,
  ambientShadow = false,
  gloss = true,
  fallbackIcon = "music",
}: CollageCoverProps) {
  const [failedUrls, setFailedUrls] = useState<string[]>([]);

  const candidatePaths = useMemo(() => {
    const seenSrc = new Set<string>();
    const out: { raw: string; src: string }[] = [];
    for (const raw of coverPaths) {
      if (!raw) continue;
      const src = coverSrc(raw);
      if (!src || !src.trim() || seenSrc.has(src)) continue;
      seenSrc.add(src);
      out.push({ raw, src });
      if (out.length >= 6) break;
    }
    return out;
  }, [coverPaths]);
  const candidateKey = useMemo(
    () => candidatePaths.map((c) => c.src).join("|"),
    [candidatePaths],
  );

  useEffect(() => {
    setFailedUrls([]);
  }, [candidateKey]);

  const activeTiles = useMemo(
    () => candidatePaths.filter((c) => !failedUrls.includes(c.src)).slice(0, 4),
    [candidatePaths, failedUrls],
  );

  const handleTileError = (src: string) => {
    setFailedUrls((prev) => (prev.includes(src) ? prev : [...prev, src]));
  };

  if (activeTiles.length === 0) {
    return (
      <CoverArt
        coverPath={null}
        alt={alt}
        className={className}
        iconSize={iconSize}
        ambientShadow={ambientShadow}
        gloss={gloss}
        fallbackIcon={fallbackIcon}
      />
    );
  }

  if (activeTiles.length === 1) {
    return (
      <CoverArt
        coverPath={activeTiles[0].raw}
        alt={alt}
        className={className}
        iconSize={iconSize}
        ambientShadow={ambientShadow}
        gloss={gloss}
        fallbackIcon={fallbackIcon}
      />
    );
  }

  const gridClass =
    activeTiles.length === 2
      ? "grid-cols-2 grid-rows-1"
      : "grid-cols-2 grid-rows-2";

  return (
    <div className={`relative shrink-0 ${className}`}>
      {ambientShadow && (
        <img
          src={activeTiles[0].src}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 w-full h-full object-cover rounded-[inherit] blur-2xl opacity-45 scale-[0.94] translate-y-2.5 saturate-150 pointer-events-none select-none"
        />
      )}
      <div
        className={`relative w-full h-full rounded-[inherit] overflow-hidden grid ${gridClass} gap-[1px] bg-black/25 ring-1 ring-inset ring-white/[0.12]`}
      >
        {activeTiles.map((tile, idx) => (
          <div
            key={tile.src}
            className={`relative w-full h-full overflow-hidden bg-[var(--bg-elevated)] ${
              activeTiles.length === 3 && idx === 0 ? "row-span-2" : ""
            }`}
          >
            <img
              src={tile.src}
              alt={`${alt} ${idx + 1}`}
              loading="lazy"
              decoding="async"
              onError={() => handleTileError(tile.src)}
              className="w-full h-full object-cover"
            />
          </div>
        ))}
        {gloss && (
          <div className="absolute inset-0 rounded-[inherit] bg-gradient-to-br from-white/[0.14] via-transparent to-black/20 pointer-events-none" />
        )}
      </div>
    </div>
  );
}
