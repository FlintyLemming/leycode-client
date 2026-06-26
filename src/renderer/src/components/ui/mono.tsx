import * as React from "react";
import { cn } from "@/lib/utils";

/** Inline mono text for ids, checksums, env vars, paths. */
const Mono = React.forwardRef<
  HTMLSpanElement,
  React.HTMLAttributes<HTMLSpanElement>
>(({ className, ...props }, ref) => (
  <span
    ref={ref}
    className={cn(
      "rounded-sm bg-gray-100 px-1.5 py-0.5 font-mono text-[13px] text-gray-900",
      className,
    )}
    {...props}
  />
));
Mono.displayName = "Mono";

export { Mono };
