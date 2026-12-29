import { cn } from '@web/ui/cn.ts';
import { Spinner } from '@web/ui/spinner.tsx';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';

const NEUTRAL_WHEN_DISABLED =
  'disabled:not-aria-busy:border-transparent disabled:not-aria-busy:bg-surface-active disabled:not-aria-busy:text-ink-quiet disabled:not-aria-busy:opacity-100';

const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-1.75 whitespace-nowrap rounded-full border border-transparent font-semibold transition-colors disabled:pointer-events-none disabled:opacity-50 aria-pressed:border-accent-line aria-pressed:bg-surface-selected aria-pressed:text-ink-strong aria-pressed:disabled:opacity-100 aria-busy:[&_svg:not([data-spinner])]:hidden [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: cn(
          'bg-accent-solid text-accent-on hover:bg-accent-solid-hover active:bg-accent-solid-active',
          NEUTRAL_WHEN_DISABLED,
        ),
        destructive: cn(
          'border-danger-line bg-danger-tint text-danger-ink hover:border-danger-solid active:border-danger-solid',
          NEUTRAL_WHEN_DISABLED,
        ),
        'destructive-solid': cn(
          'bg-danger-solid text-danger-on hover:bg-danger-solid-hover active:bg-danger-solid-hover',
          NEUTRAL_WHEN_DISABLED,
        ),
        outline: 'bg-surface-active text-ink hover:bg-line active:bg-line data-[state=open]:bg-line',
        ghost: 'text-ink hover:bg-surface-active active:bg-line data-[state=open]:bg-surface-active',
        text: 'text-accent-ink decoration-accent-line underline-offset-4 hover:underline hover:decoration-current disabled:text-ink-quiet disabled:no-underline disabled:opacity-100 on-deep:text-deep-on on-deep:decoration-deep-word on-deep:disabled:text-deep-quiet [&:not([aria-expanded],:has(svg),:disabled)]:underline',
        deep: 'bg-deep-paper text-deep-ink hover:bg-deep-on active:bg-deep-on data-[state=open]:bg-deep-on',
        'deep-outline':
          'border-[1.5px] border-deep-line text-deep-on hover:bg-deep-lift active:bg-deep-lift data-[state=open]:bg-deep-lift',
      },
      size: {
        default: 'h-control px-4 text-base',
        sm: 'h-control-compact px-3 text-sm',
        icon: 'size-control text-base pointer-coarse:min-w-target',
      },
    },
    compoundVariants: [
      {
        variant: 'text',
        size: ['default', 'sm'],
        class: 'h-auto min-h-7.5 rounded-mark px-0 pointer-coarse:min-h-target',
      },
    ],
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

type ButtonProps = ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { loading?: boolean };

export function linkButtonStyle(variant: 'default' | 'outline' | 'ghost' | 'deep' | 'deep-outline'): string {
  return cn(buttonVariants({ variant, size: 'default' }), 'no-underline pointer-coarse:min-h-target');
}

export function Button({
  type = 'button',
  className,
  variant,
  size,
  loading = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(buttonVariants({ variant, size }), loading && 'disabled:cursor-wait', className)}
      data-variant={variant ?? 'default'}
      data-size={size ?? 'default'}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? <Spinner /> : null}
      {children}
    </button>
  );
}
