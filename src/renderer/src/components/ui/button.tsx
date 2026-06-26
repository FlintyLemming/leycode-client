import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

/**
 * Geist button system.
 * - default (40px) with primary/secondary/tertiary/error variants
 * - sizes: sm (32px) / default (40px) / lg (48px) / icon
 * Hover/active follow the Geist scale convention (100 -> 200 -> 300).
 */
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap font-medium transition-colors focus-visible:outline-none focus-visible:focus-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 select-none",
  {
    variants: {
      variant: {
        primary:
          "bg-primary text-primary-foreground hover:bg-gray-900/90 active:bg-gray-1000 rounded-sm",
        secondary:
          "bg-background text-primary border border-[#00000014] hover:bg-gray-100 active:bg-gray-200 rounded-sm",
        tertiary:
          "bg-transparent text-primary hover:bg-gray-100 active:bg-gray-200 rounded-sm",
        error:
          "bg-red-800 text-white hover:bg-red-700 active:bg-red-900 rounded-sm",
        outline:
          "border border-input bg-background hover:bg-accent hover:text-accent-foreground rounded-sm",
        ghost:
          "hover:bg-gray-100 hover:text-primary rounded-sm",
        link: "text-blue-700 underline-offset-4 hover:underline rounded-sm",
      },
      size: {
        sm: "h-8 px-2 text-sm",
        default: "h-10 px-3 text-sm",
        lg: "h-12 px-4 text-base",
        icon: "h-10 w-10",
        "icon-sm": "h-8 w-8",
      },
    },
    defaultVariants: {
      variant: "primary",
      size: "default",
    },
  },
);

// Geist gray-alpha tokens are translucent; we apply them as literal rgba values
// where the component needs a translucent border/hover.

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        ref={ref}
        className={cn(buttonVariants({ variant, size, className }))}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };
