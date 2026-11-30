import { cva } from "class-variance-authority";

export const buttonVariants = cva(
  "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-material-base border-0 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-pending:cursor-progress [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "border-0 bg-primary text-primary-foreground hover:bg-primary/90",
        secondary:
          "border-0 bg-gray-alpha-100 text-foreground hover:bg-gray-alpha-200",
        outline:
          "border-0 bg-gray-alpha-100 text-foreground hover:bg-gray-alpha-200",
        ghost:
          "border-0 bg-transparent text-foreground hover:bg-gray-alpha-100",
        evergreen:
          "border-0 bg-evergreen text-evergreen-foreground hover:bg-evergreen/90",
        destructive:
          "border-0 bg-destructive text-destructive-foreground hover:bg-destructive/90",
      },
      size: {
        default: "h-9 px-3.5 py-2",
        sm: "h-8 rounded-material-small px-2.5 text-xs",
        lg: "h-10 px-5",
        icon: "size-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);
