import { Activity } from "lucide-react";
import { cn } from "@/lib/utils";

/** The pulse mark in the brand tile. Decorative: pair it with the Wordmark or a label. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-md border border-brand/50 bg-brand/10 text-brand",
        className,
      )}
    >
      <Activity className="size-[60%]" strokeWidth={2.25} />
    </span>
  );
}

/** "UptimeFlow", with Flow in the brand colour. Reads as one word to a screen reader. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "font-[family-name:var(--font-display)] font-semibold tracking-tight text-text",
        className,
      )}
    >
      Uptime<span className="text-brand">Flow</span>
    </span>
  );
}
