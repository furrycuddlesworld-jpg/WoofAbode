import fcwLogo from "@/assets/furry-cuddles-world-logo.png";
import { cn } from "@/lib/utils";

/** The parent business, Furry Cuddles World, which runs WoofAbode. */
export const PARENT_BRAND = "Furry Cuddles World";

export function ParentBrandLogo({ className }: { className?: string }) {
  return (
    <img src={fcwLogo} alt={`${PARENT_BRAND} logo`} className={cn("object-contain", className)} />
  );
}

/**
 * A faint Furry Cuddles World logo behind content. `fixed` pins it to the middle of the
 * screen (app pages); otherwise it centres in the nearest positioned parent (bills), which
 * also keeps it on printed bills; that parent needs `isolate` so the logo sits between its
 * background and its text. It is decorative, so screen readers skip it.
 */
export function Watermark({ fixed = false, className }: { fixed?: boolean; className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none flex select-none items-center justify-center overflow-hidden",
        fixed ? "fixed inset-0 z-0" : "absolute inset-0 -z-10",
        className,
      )}
    >
      <img
        src={fcwLogo}
        alt=""
        className="aspect-square h-auto max-h-[90%] w-[min(70%,28rem)] object-contain opacity-[0.07] print:opacity-[0.09]"
      />
    </div>
  );
}
