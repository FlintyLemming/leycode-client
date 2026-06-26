import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

/**
 * Geist badge: subtle tinted surface + label.
 * Uses the accent scales (100 fill / 700 text) per the Geist step convention.
 */
const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors whitespace-nowrap [&_svg]:size-3",
  {
    variants: {
      variant: {
        neutral: "bg-gray-100 text-gray-900",
        blue: "bg-blue-100 text-blue-700",
        green: "bg-green-100 text-green-700",
        amber: "bg-amber-100 text-amber-800",
        red: "bg-red-100 text-red-700",
        purple: "bg-purple-100 text-purple-700",
        teal: "bg-teal-100 text-teal-700",
        outline: "border border-border text-muted-foreground",
      },
    },
    defaultVariants: {
      variant: "neutral",
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {
  dot?: boolean;
}

function Badge({ className, variant, dot, children, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props}>
      {dot && (
        <span
          className={cn("h-1.5 w-1.5 rounded-full", {
            "bg-gray-500": variant === "neutral" || !variant,
            "bg-blue-700": variant === "blue",
            "bg-green-700": variant === "green",
            "bg-amber-600": variant === "amber",
            "bg-red-700": variant === "red",
            "bg-purple-700": variant === "purple",
            "bg-teal-700": variant === "teal",
          })}
        />
      )}
      {children}
    </span>
  );
}

export { Badge, badgeVariants };
