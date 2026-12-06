import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border-0 px-2.5 py-0.5 text-xs font-medium whitespace-nowrap",
  {
    variants: {
      variant: {
        default: "bg-gray-alpha-100 text-muted-foreground",
        primary: "bg-accent-surface text-accent",
        evergreen: "bg-evergreen-surface text-evergreen",
        highlight: "bg-highlight text-highlight-foreground",
        destructive: "bg-destructive-surface text-destructive",
        outline: "border-0 bg-gray-alpha-100 text-muted-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export function Badge({
  className,
  variant = "default",
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>) {
  return (
    <span
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  );
}

export function Card({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="card"
      className={cn(
        "rounded-material-medium border-0 bg-gray-alpha-100 text-card-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="card-header"
      className={cn("flex flex-col gap-1.5 px-5 pt-5 pb-3", className)}
      {...props}
    />
  );
}

export type CardTitleLevel = 1 | 2 | 3 | 4 | 5 | 6;

export function CardTitle({
  level = 3,
  className,
  ...props
}: React.HTMLAttributes<HTMLHeadingElement> & {
  readonly level?: CardTitleLevel;
}) {
  const shared = {
    "data-slot": "card-title",
    className: cn(
      "text-base font-semibold tracking-tight text-foreground",
      className,
    ),
    ...props,
  };

  switch (level) {
    case 1:
      return <h1 {...shared} />;
    case 2:
      return <h2 {...shared} />;
    case 3:
      return <h3 {...shared} />;
    case 4:
      return <h4 {...shared} />;
    case 5:
      return <h5 {...shared} />;
    case 6:
      return <h6 {...shared} />;
    default: {
      const exhaustive: never = level;
      return exhaustive;
    }
  }
}

export function CardDescription({
  className,
  ...props
}: React.HTMLAttributes<HTMLParagraphElement>) {
  return (
    <p
      data-slot="card-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

export function CardContent({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="card-content"
      className={cn("px-5 pb-5", className)}
      {...props}
    />
  );
}

export function EmptyState({
  title,
  description,
  action,
  className,
}: {
  readonly title: string;
  readonly description: string;
  readonly action?: React.ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      data-slot="empty-state"
      className={cn(
        "flex flex-col items-center justify-center rounded-material-medium border-0 bg-gray-alpha-100 px-6 py-12 text-center",
        className,
      )}
    >
      <p className="text-base font-medium text-foreground">{title}</p>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">
        {description}
      </p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}
