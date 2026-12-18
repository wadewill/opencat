import type { ButtonHTMLAttributes, ReactNode } from "react";

import { cn } from "../../lib/utils";

type Variant = "primary" | "secondary" | "ghost" | "danger" | "subtle";
type Size = "xs" | "sm" | "md";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  icon?: ReactNode;
}

const variants: Record<Variant, string> = {
  primary:
    "bg-accent text-accent-fg border border-transparent hover:brightness-110 active:brightness-95 shadow-sm",
  secondary:
    "bg-surface text-ink border border-line hover:bg-raised active:bg-raised/80 shadow-sm",
  ghost: "bg-transparent text-ink border border-transparent hover:bg-raised",
  subtle: "bg-raised text-ink border border-line hover:bg-raised/70",
  danger: "bg-danger text-white border border-transparent hover:brightness-110 shadow-sm",
};

const sizes: Record<Size, string> = {
  xs: "h-7 px-2 text-[11px] gap-1 rounded-md",
  sm: "h-8 px-2.5 text-xs gap-1.5 rounded-md",
  md: "h-9 px-3.5 text-sm gap-2 rounded-lg",
};

export function Button({
  variant = "secondary",
  size = "sm",
  icon,
  className,
  children,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "inline-flex shrink-0 items-center justify-center whitespace-nowrap font-medium transition-[background-color,color,opacity,filter] disabled:pointer-events-none disabled:opacity-45",
        variants[variant],
        sizes[size],
        className,
      )}
      {...props}
    >
      {icon}
      {children}
    </button>
  );
}
