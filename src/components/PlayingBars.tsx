interface PlayingBarsProps {
  className?: string;
  paused?: boolean;
}

export function PlayingBars({ className = "h-3.5", paused = false }: PlayingBarsProps) {
  if (paused) {
    return (
      <span className={`inline-flex items-end gap-[2px] ${className}`} aria-hidden="true">
        <span className="w-[2.5px] h-[40%] rounded-full bg-current opacity-85" />
        <span className="w-[2.5px] h-[72%] rounded-full bg-current opacity-85" />
        <span className="w-[2.5px] h-[50%] rounded-full bg-current opacity-85" />
        <span className="w-[2.5px] h-[62%] rounded-full bg-current opacity-85" />
      </span>
    );
  }

  return (
    <span className={`inline-flex items-end gap-[2px] ${className}`} aria-hidden="true">
      <span className="w-[2.5px] h-full rounded-full bg-current eq-bar-1" />
      <span className="w-[2.5px] h-full rounded-full bg-current eq-bar-2" />
      <span className="w-[2.5px] h-full rounded-full bg-current eq-bar-3" />
      <span className="w-[2.5px] h-full rounded-full bg-current eq-bar-4" />
    </span>
  );
}
