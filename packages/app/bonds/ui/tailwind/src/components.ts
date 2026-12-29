/**
 * Tailwind CSS UI component class definitions.
 *
 * Provides pre-built, accessible UI components using Tailwind CSS classes.
 * These are framework-agnostic class strings that can be used with any
 * rendering library (React, Vue, Svelte, etc.).
 *
 * @module
 */

import { cva } from './utilities.js'

/**
 * Button component classes.
 */
export const button = cva(
  'inline-flex items-center justify-center gap-1 rounded-[3px] text-[15px] leading-normal font-normal cursor-pointer transition-all duration-250 ease-in-out focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        default:
          'bg-primary/25 text-primary-text border border-primary/50 hover:bg-primary/40 hover:border-primary/65 active:bg-primary/55',
        secondary:
          'bg-secondary/25 text-secondary-text border border-secondary/50 hover:bg-secondary/40 hover:border-secondary/65 active:bg-secondary/55',
        success:
          'bg-success/25 text-success-text border border-success/50 hover:bg-success/40 hover:border-success/65 active:bg-success/55',
        outline:
          'bg-transparent text-primary-text border border-border/60 hover:bg-surface-secondary hover:border-primary/40',
        ghost: 'bg-transparent text-foreground hover:bg-surface-secondary',
        link: 'bg-transparent text-primary-text underline-offset-4 hover:underline',
        warning:
          'bg-warning/25 text-warning-text border border-warning/50 hover:bg-warning/40 hover:border-warning/65 active:bg-warning/55',
        danger:
          'bg-error/25 text-error-text border border-error/50 hover:bg-error/40 hover:border-error/65 active:bg-error/55',
      },
      size: {
        sm: 'h-[26px] px-2.5 text-[13px]',
        md: 'h-[30px] px-2.5 text-[15px]',
        lg: 'h-10 px-2.5 text-[18px]',
        icon: 'h-[30px] w-[30px]',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'md',
    },
  },
)

/**
 * Input component classes.
 *
 * Shares the exact size, typography, alignment, and underline hover/focus scale
 * with {@link select} and {@link textarea} so text, date/time, select, and
 * multiline fields align cleanly in any form layout.
 */
export const input = cva(
  'peer block w-full border border-transparent border-b-[rgba(170,170,170,0.33)] bg-input-background rounded-[1px] px-[6px] font-inherit text-foreground transition-all duration-250 ease-in-out file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-foreground-secondary/70 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      variant: {
        default:
          'hover:border-b-[#909CB8] hover:bg-input-background hover:shadow-[0_0_1.5px_1.5px_rgba(0,0,0,0.025)] focus:border-b-primary focus:bg-input-background focus:shadow-[0_0_1.5px_1.5px_rgba(0,0,0,0.025)]',
        error:
          'border-b-error hover:bg-input-background focus:border-b-error focus:bg-input-background',
      },
      size: {
        sm: 'h-[40px] text-[14px] leading-[19px]',
        md: 'h-[45px] text-[16px] leading-[22px]',
        lg: 'h-[55px] text-[18px] leading-[26px]',
      },
      padding: {
        sm: 'pt-[10px] pb-[9px]',
        md: 'pt-[11px] pb-[10px]',
        lg: 'pt-[14px] pb-[13px]',
        'sm-labeled': 'pt-[16px] pb-[3px]',
        'md-labeled': 'pt-[18px] pb-[3px]',
        'lg-labeled': 'pt-[22px] pb-[5px]',
      },
      align: {
        left: 'text-left',
        center: 'text-center',
        right: 'text-right',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'md',
      padding: 'md',
      align: 'left',
    },
  },
)

/**
 * Textarea component classes.
 *
 * Matches {@link input} and {@link select} font sizes, line heights, alignment,
 * top padding when paired with an inside label, and underline hover/focus treatment.
 */
export const textarea = cva(
  'peer block min-h-[150px] w-full border border-transparent border-b-[rgba(170,170,170,0.33)] bg-input-background rounded-[1px] px-[6px] font-inherit text-foreground transition-all duration-250 ease-in-out placeholder:text-foreground-secondary/70 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      variant: {
        default:
          'hover:border-b-[#909CB8] hover:bg-input-background hover:shadow-[0_0_1.5px_1.5px_rgba(0,0,0,0.025)] focus:border-b-primary focus:bg-input-background focus:shadow-[0_0_1.5px_1.5px_rgba(0,0,0,0.025)]',
        error:
          'border-b-error hover:bg-input-background focus:border-b-error focus:bg-input-background',
      },
      size: {
        sm: 'text-[14px] leading-[19px]',
        md: 'text-[16px] leading-[22px]',
        lg: 'text-[18px] leading-[26px]',
      },
      padding: {
        sm: 'py-[6px]',
        md: 'py-[6px]',
        lg: 'py-[8px]',
        'sm-labeled': 'pt-[16px] pb-[6px]',
        'md-labeled': 'pt-[18px] pb-[6px]',
        'lg-labeled': 'pt-[22px] pb-[8px]',
      },
      align: {
        left: 'text-left',
        center: 'text-center',
        right: 'text-right',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'md',
      padding: 'md',
      align: 'left',
    },
  },
)

/**
 * Select component classes.
 *
 * Shares the exact height, padding, font size, line height, alignment, and
 * hover/focus treatment of {@link input} so neighboring text inputs, selects,
 * and date inputs sit on the same baseline with zero descender clipping.
 */
export const select = cva(
  'peer block w-full cursor-pointer border border-transparent border-b-[rgba(170,170,170,0.33)] bg-input-background rounded-[1px] px-[6px] font-inherit text-foreground transition-all duration-250 ease-in-out focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      variant: {
        default:
          'hover:border-b-[#909CB8] hover:bg-input-background hover:shadow-[0_0_1.5px_1.5px_rgba(0,0,0,0.025)] focus:border-b-primary focus:bg-input-background focus:shadow-[0_0_1.5px_1.5px_rgba(0,0,0,0.025)]',
        error:
          'border-b-error hover:bg-input-background focus:border-b-error focus:bg-input-background',
      },
      size: {
        sm: 'h-[40px] text-[14px] leading-[19px]',
        md: 'h-[45px] text-[16px] leading-[22px]',
        lg: 'h-[55px] text-[18px] leading-[26px]',
        'sm-multiple': 'h-auto text-[14px] leading-[19px]',
        'md-multiple': 'h-auto text-[16px] leading-[22px]',
        'lg-multiple': 'h-auto text-[18px] leading-[26px]',
      },
      padding: {
        sm: 'pt-[10px] pb-[9px]',
        md: 'pt-[11px] pb-[10px]',
        lg: 'pt-[14px] pb-[13px]',
        'sm-labeled': 'pt-[16px] pb-[3px]',
        'md-labeled': 'pt-[18px] pb-[3px]',
        'lg-labeled': 'pt-[22px] pb-[5px]',
        multiple: 'py-[6px]',
      },
      align: {
        left: 'text-left [text-align-last:left]',
        center: 'text-center [text-align-last:center]',
        right: 'text-right [text-align-last:right]',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'md',
      padding: 'md',
      align: 'left',
    },
  },
)

/**
 * Checkbox component classes.
 */
export const checkbox = cva(
  'peer h-4 w-4 shrink-0 cursor-pointer rounded border shadow transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      variant: {
        default:
          'border-border data-[state=checked]:bg-primary data-[state=checked]:border-primary data-[state=checked]:text-white focus-visible:ring-primary',
        error:
          'border-error data-[state=checked]:bg-error data-[state=checked]:border-error focus-visible:ring-error',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

/**
 * Radio component classes.
 */
export const radio = cva(
  'aspect-square h-4 w-4 cursor-pointer rounded-full border shadow transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'border-border data-[state=checked]:border-primary focus-visible:ring-primary',
        error: 'border-error focus-visible:ring-error',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

/**
 * Switch interactive hit-area button classes (`<button role="switch">`).
 *
 * Owns the >=44x44px accessible hit target (`min-h-11 min-w-11`) with a
 * transparent background so the inner painted pill (`switchTrack`) never
 * stretches into a 44x44 circle and callers never need pseudo-element or
 * `!important` overrides to satisfy touch-target floors.
 */
export const switchBase = cva(
  'group peer relative inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-full bg-transparent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      color: {
        primary: '',
        secondary: '',
        success: '',
        warning: '',
        error: '',
        info: '',
      },
      size: {
        sm: '',
        md: '',
        lg: '',
      },
    },
    defaultVariants: {
      color: 'primary',
      size: 'md',
    },
  },
)

/**
 * Switch painted pill track classes (`<span data-state="...">` inside `<button role="switch">`).
 *
 * The `color` axis maps 1:1 to the semantic `ColorVariant` scale (same
 * `primary`/`secondary`/`success`/`warning`/`error`/`info` tokens
 * `progressColor` already uses). Unchecked track uses `foreground/45` to meet
 * WCAG 3:1 non-text contrast against both panel surfaces and the white thumb
 * in light and dark themes.
 */
export const switchTrack = cva(
  'pointer-events-none inline-flex shrink-0 items-center rounded-full border-2 border-transparent shadow-sm transition-colors group-focus-visible:ring-2 group-focus-visible:ring-offset-2',
  {
    variants: {
      color: {
        primary:
          'data-[state=checked]:bg-primary data-[state=unchecked]:bg-foreground/45 group-focus-visible:ring-primary',
        secondary:
          'data-[state=checked]:bg-secondary data-[state=unchecked]:bg-foreground/45 group-focus-visible:ring-secondary',
        success:
          'data-[state=checked]:bg-success data-[state=unchecked]:bg-foreground/45 group-focus-visible:ring-success',
        warning:
          'data-[state=checked]:bg-warning data-[state=unchecked]:bg-foreground/45 group-focus-visible:ring-warning',
        error:
          'data-[state=checked]:bg-error data-[state=unchecked]:bg-foreground/45 group-focus-visible:ring-error',
        info: 'data-[state=checked]:bg-info data-[state=unchecked]:bg-foreground/45 group-focus-visible:ring-info',
      },
      size: {
        sm: 'h-5 w-9',
        md: 'h-6 w-11',
        lg: 'h-7 w-14',
      },
    },
    defaultVariants: {
      color: 'primary',
      size: 'md',
    },
  },
)

/** Switch thumb (the sliding circle) classes. */
export const switchThumb = cva(
  // Always-white knob (the classic switch look): `bg-background` made the
  // thumb white-on-pale in light theme and near-black in dark — low contrast
  // against both track states. White + shadow reads on every track color.
  'pointer-events-none block rounded-full bg-white shadow-lg ring-0 transition-transform',
  {
    variants: {
      size: {
        sm: 'h-4 w-4 data-[state=checked]:translate-x-4 data-[state=unchecked]:translate-x-0',
        md: 'h-5 w-5 data-[state=checked]:translate-x-5 data-[state=unchecked]:translate-x-0',
        lg: 'h-6 w-6 data-[state=checked]:translate-x-7 data-[state=unchecked]:translate-x-0',
      },
    },
    defaultVariants: {
      size: 'md',
    },
  },
)

/**
 * Inside field label classes (anchored at top-left inside an Input, Select, or Textarea).
 *
 * `pointer-events-none` keeps the entire control area — including the label strip —
 * clickable so clicking anywhere focuses an input/textarea or opens a select.
 */
export const fieldLabelInside = cva(
  'absolute top-[1px] left-[1px] right-[1px] bg-input-background font-medium leading-none tracking-[0.04em] uppercase whitespace-nowrap truncate pointer-events-none transition-colors duration-250 ease-in-out peer-hover:bg-input-background peer-focus:bg-input-background peer-disabled:opacity-50',
  {
    variants: {
      size: {
        sm: 'pt-[3px] px-[6px] pb-[1px] text-[10px]',
        md: 'pt-[4px] px-[6px] pb-[1px] text-[11px]',
        lg: 'pt-[5px] px-[6px] pb-[1px] text-[11px]',
      },
      variant: {
        default: 'text-foreground-secondary peer-hover:text-foreground peer-focus:text-primary',
        error: 'text-error peer-hover:text-error peer-focus:text-error',
      },
      required: {
        true: "after:content-['*'_/_''] after:ml-0.5 after:text-error",
        false: '',
      },
    },
    defaultVariants: {
      size: 'md',
      variant: 'default',
      required: 'false',
    },
  },
)

/**
 * Label component classes.
 */
export const label = cva(
  'text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70',
  {
    variants: {
      required: {
        true: "after:content-['*'_/_''] after:ml-0.5 after:text-error",
        false: '',
      },
    },
    defaultVariants: {
      required: 'false',
    },
  },
)

/**
 * Form error message classes.
 */
export const formError = 'text-sm text-error mt-1'

/**
 * Form hint message classes.
 */
export const formHint = 'text-sm text-foreground-secondary mt-1'

/**
 * Card component classes.
 */
export const card = cva('rounded-lg border bg-surface text-foreground', {
  variants: {
    variant: {
      default: 'border-border shadow-sm',
      elevated: 'border-transparent shadow-lg',
      outline: 'border-border shadow-none',
      ghost: 'border-transparent shadow-none bg-transparent',
    },
  },
  defaultVariants: {
    variant: 'default',
  },
})

/**
 * The card header.
 */
export const cardHeader = 'flex flex-col space-y-1.5 p-6'
/**
 * The card title.
 */
export const cardTitle = 'text-lg font-semibold leading-none tracking-tight'
/**
 * The card description.
 */
export const cardDescription = 'text-sm text-foreground-secondary'
/**
 * The card content.
 */
export const cardContent = 'p-6 pt-0'
/**
 * The card footer.
 */
export const cardFooter = 'flex items-center p-6 pt-0'

/** Badge component classes with variant support. */
export const badge = cva(
  'inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-offset-2',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-white',
        secondary: 'border-transparent bg-secondary text-white',
        outline: 'text-foreground border-border',
        success: 'border-transparent bg-success text-white',
        warning: 'border-transparent bg-warning text-white',
        error: 'border-transparent bg-error text-white',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

/** Alert component classes with variant support (default, info, success, warning, error). */
export const alert = cva(
  'relative w-full rounded-lg border p-4 [&>svg~*]:pl-7 [&>svg+div]:translate-y-[-3px] [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg]:text-foreground',
  {
    variants: {
      variant: {
        default: 'bg-background text-foreground border-border',
        info: 'bg-info-light text-info border-info/20',
        success: 'bg-success-light text-success border-success/20',
        warning: 'bg-warning-light text-warning border-warning/20',
        error: 'bg-error-light text-error border-error/20',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

/**
 * The accent-bar recipe every "colored leading edge" block shares: a 4px bar
 * with rounded ends, inset 12px from the leading edge and 14px from the top
 * and bottom so it stays clear of a card's rounded corners, with the content
 * pushed right of it. A hard `border-left` on the edge reads as a table rule;
 * this reads as a label for the block.
 */
const ACCENT_BAR =
  "relative pl-[30px] before:pointer-events-none before:absolute before:bottom-3.5 before:left-3 before:top-3.5 before:w-1 before:rounded-sm before:content-['']"

/**
 * Left-accent strip for Alert's `variant="left-accent"` — a 4px colored bar
 * on the leading edge, colored by the alert's STATUS (the base `alert` cva
 * keys its variants off status too, so the two compose 1:1). Previously the
 * variant was typed in the core contract but silently dropped by every
 * Alert implementation, so left-accent call sites rendered as plain alerts.
 */
export const alertLeftAccent = cva(ACCENT_BAR, {
  variants: {
    variant: {
      default: 'before:bg-foreground',
      info: 'before:bg-info',
      success: 'before:bg-success',
      warning: 'before:bg-warning',
      error: 'before:bg-error',
    },
  },
  defaultVariants: {
    variant: 'default',
  },
})

/**
 * A block with the accent bar down its leading edge (see {@link ACCENT_BAR}).
 * `custom` reads `--mol-accent`, set inline by the caller for data-driven colors.
 */
export const accentCard = cva(ACCENT_BAR, {
  variants: {
    tone: {
      default: 'before:bg-foreground',
      primary: 'before:bg-primary',
      info: 'before:bg-info',
      success: 'before:bg-success',
      warning: 'before:bg-warning',
      error: 'before:bg-error',
      custom: 'before:bg-[var(--mol-accent)]',
    },
  },
  defaultVariants: {
    tone: 'primary',
  },
})

/** The small uppercase heading of an accent block, in the bar's color. */
export const accentCardLabel = cva('text-[11px] font-semibold uppercase tracking-[0.14em]', {
  variants: {
    tone: {
      default: 'text-foreground',
      primary: 'text-primary',
      info: 'text-info',
      success: 'text-success',
      warning: 'text-warning',
      error: 'text-error',
      custom: 'text-[var(--mol-accent)]',
    },
  },
  defaultVariants: {
    tone: 'primary',
  },
})

/**
 * The alert title.
 */
export const alertTitle = 'mb-1 font-medium leading-none tracking-tight'
/**
 * The alert description.
 */
export const alertDescription = 'text-sm [&_p]:leading-relaxed'

/**
 * Avatar component classes.
 */
export const avatar = cva('relative flex shrink-0 overflow-hidden rounded-full', {
  variants: {
    size: {
      sm: 'h-8 w-8',
      md: 'h-10 w-10',
      lg: 'h-12 w-12',
      xl: 'h-16 w-16',
    },
  },
  defaultVariants: {
    size: 'md',
  },
})

/**
 * The avatar image.
 */
export const avatarImage = 'aspect-square h-full w-full object-cover'
/** Avatar fallback container classes (centered, rounded, secondary background). */
export const avatarFallback =
  'flex h-full w-full items-center justify-center rounded-full bg-surface-secondary text-foreground-secondary'

/**
 * Modal/Dialog overlay classes — the TINT only. The backdrop blur lives on
 * {@link dialogWrapper} (the dialog's PARENT), never here: a backdrop-filter
 * on a same-z sibling relies on DOM paint order, and browser-extension DOM
 * injection (e.g. Bitwarden's autofill overlay) can trigger a Chromium
 * recomposite that momentarily sorts the filter layer above the dialog —
 * blurring the dialog itself. A parent's backdrop-filter can never affect its
 * children, by spec.
 */
export const dialogOverlay = 'fixed inset-0 z-[9998] bg-overlay pointer-events-none'

/**
 * The dialog content.
 */
export const dialogContent = cva(
  'relative w-full flex flex-col bg-surface shadow-[0_0_3px_3px_rgba(0,0,0,0.05)] overflow-hidden rounded-lg p-2 max-h-full backface-hidden',
  {
    variants: {
      size: {
        sm: 'max-w-sm',
        md: 'max-w-lg',
        lg: 'max-w-2xl',
        xl: 'max-w-4xl',
        full: 'max-w-[calc(100%-2rem)]',
      },
    },
    defaultVariants: {
      size: 'md',
    },
  },
)

/**
 * The dialog header.
 */
export const dialogHeader = 'flex-shrink-0 flex items-center justify-between px-6 pt-4 pb-2'
/** Dialog footer classes. */
export const dialogFooter =
  'flex-shrink-0 flex flex-col-reverse px-6 py-4 border-t border-border sm:flex-row sm:justify-end sm:space-x-2'
/**
 * The dialog title.
 */
export const dialogTitle = 'text-xl font-semibold leading-tight tracking-tight'
/**
 * The dialog description.
 */
export const dialogDescription = 'text-sm text-foreground-secondary'
/** Dialog close button classes. */
export const dialogClose =
  'flex-shrink-0 ml-4 -mr-2 p-1.5 cursor-pointer text-foreground-secondary hover:text-foreground transition-colors focus:outline-none'
/**
 * Floating close for title-less dialogs — overlays the top-right corner of
 * the dialog box (`dialogContent` is `relative`) instead of rendering a
 * header row that pushes the body down.
 */
export const dialogCloseFloating =
  'absolute right-3 top-3 z-10 p-1.5 cursor-pointer text-foreground-secondary hover:text-foreground transition-colors focus:outline-none'
/**
 * The dialog wrapper. Carries the backdrop blur (see {@link dialogOverlay} for
 * why it must be on the dialog's parent, not a sibling) and sits one z above
 * the tint overlay so the dialog's stacking never depends on DOM order.
 */
export const dialogWrapper =
  'fixed inset-0 z-[9999] flex items-center justify-center px-4 py-10 backdrop-blur-[2px]'
/**
 * The dialog body.
 */
export const dialogBody = 'flex-1 min-h-0 overflow-y-auto px-6 py-6'

/** Action sheet: bottom-anchored panel for pickers and action menus. */
export const actionSheet =
  'fixed bottom-0 left-0 right-0 z-[9998] bg-surface rounded-t-2xl max-h-[50vh] overflow-hidden'
/** Action sheet header with bottom border. */
export const actionSheetHeader = 'flex-shrink-0 px-4 py-3 border-b border-border'

/** Dropdown menu content container classes. */
export const dropdownContent =
  'z-[1000] min-w-[8rem] overflow-hidden rounded-md border bg-surface p-1 text-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95'

/** Dropdown menu item classes. */
export const dropdownItem =
  'relative flex cursor-pointer select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none transition-colors focus:bg-surface-secondary focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50'

/**
 * The dropdown separator.
 */
export const dropdownSeparator = '-mx-1 my-1 h-px bg-border'
/**
 * The dropdown label.
 */
export const dropdownLabel = 'px-2 py-1.5 text-sm font-semibold'

/** Table root classes. */
export const table = 'w-full caption-bottom text-sm'
/**
 * The table header.
 */
export const tableHeader = '[&_tr]:border-b'
/**
 * The table body.
 */
export const tableBody = '[&_tr:last-child]:border-0'
/**
 * The table footer.
 */
export const tableFooter = 'border-t bg-surface-secondary font-medium [&>tr]:last:border-b-0'
/** Table row classes. */
export const tableRow =
  'border-b transition-colors hover:bg-surface-secondary data-[state=selected]:bg-surface-secondary'
/** Table header cell classes. */
export const tableHead =
  'h-12 px-4 text-left align-middle font-medium text-foreground-secondary [&:has([role=checkbox])]:pr-0'
/**
 * The table cell.
 */
export const tableCell = 'p-4 align-middle [&:has([role=checkbox])]:pr-0'
/**
 * The table caption.
 */
export const tableCaption = 'mt-4 text-sm text-foreground-secondary'

/**
 * Tabs list (tablist container) classes.
 *
 * `variant` controls shape/background (a full-width underline rail for
 * `line`; a filled/bordered box for `enclosed`; a soft or solid pill track
 * for `*-rounded`); `size` controls only the container height, so it never
 * conflicts with `tabsTrigger`'s own `size`-driven padding.
 *
 * `enclosed`+`md` (the defaults) reproduce the single style this used to be
 * hardcoded to, token-for-token.
 */
export const tabsList = cva('inline-flex items-center text-foreground-secondary', {
  variants: {
    variant: {
      line: 'w-full items-stretch gap-6 border-b border-border',
      enclosed: 'justify-center rounded-md bg-surface-secondary p-1',
      'soft-rounded': 'gap-1 rounded-full bg-surface-secondary p-1',
      'solid-rounded': 'gap-1 rounded-full bg-surface-secondary p-1',
    },
    size: {
      sm: 'h-8',
      md: 'h-10',
      lg: 'h-12',
    },
  },
  defaultVariants: {
    variant: 'enclosed',
    size: 'md',
  },
})

/**
 * Tabs trigger (individual tab button) classes.
 *
 * `variant` controls the shape/color of the ACTIVE state via
 * `data-[state=active]:*` attribute selectors — the caller (see
 * `@molecule/app-ui-react`'s `Tabs`) sets `data-state="active"|"inactive"` on
 * the element; nothing here reads a JS `active` flag. `size` controls
 * padding/font-size only, shared across every variant so it can never
 * conflict with a variant's own classes.
 *
 * `enclosed`+`md` (the defaults) reproduce the single style this used to be
 * hardcoded to, token-for-token.
 */
export const tabsTrigger = cva(
  'inline-flex items-center justify-center whitespace-nowrap font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        line: '-mb-px border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:text-primary',
        enclosed:
          'rounded-sm data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm',
        'soft-rounded':
          'rounded-full data-[state=active]:bg-primary/10 data-[state=active]:text-primary',
        'solid-rounded':
          'rounded-full data-[state=active]:bg-primary data-[state=active]:text-on-primary',
      },
      size: {
        sm: 'px-2.5 py-1 text-xs',
        md: 'px-3 py-1.5 text-sm',
        lg: 'px-4 py-2 text-base',
      },
    },
    defaultVariants: {
      variant: 'enclosed',
      size: 'md',
    },
  },
)

/**
 * Tabs content (panel) classes.
 *
 * `variant` only adjusts the top spacing beneath the tablist — `enclosed`
 * (the default) reproduces the single style this used to be hardcoded to,
 * token-for-token.
 */
export const tabsContent = cva(
  'ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2',
  {
    variants: {
      variant: {
        line: 'mt-4',
        enclosed: 'mt-2',
        'soft-rounded': 'mt-3',
        'solid-rounded': 'mt-3',
      },
    },
    defaultVariants: {
      variant: 'enclosed',
    },
  },
)

/** Tooltip content container classes. */
export const tooltipContent =
  'z-[1500] max-w-[90vw] overflow-hidden whitespace-nowrap rounded-md border bg-surface px-3 py-1.5 text-sm text-foreground shadow-md animate-in fade-in-0 zoom-in-95'

/**
 * Progress component classes.
 */
export const progress = 'relative h-2 w-full overflow-hidden rounded-full bg-surface-secondary'
/**
 * The progress indicator.
 */
export const progressIndicator = 'h-full w-full flex-1 bg-primary transition-all'

/**
 * Skeleton component classes.
 */
export const skeleton = 'animate-pulse rounded-md bg-surface-secondary'

/** Separator component classes with horizontal/vertical orientation. */
export const separator = cva('shrink-0 bg-border', {
  variants: {
    orientation: {
      horizontal: 'h-[1px] w-full',
      vertical: 'h-full w-[1px]',
    },
  },
  defaultVariants: {
    orientation: 'horizontal',
  },
})

/** Spinner component classes with size variants. */
export const spinner = cva(
  'animate-spin rounded-full border-2 border-current border-t-transparent',
  {
    variants: {
      size: {
        sm: 'h-4 w-4',
        md: 'h-6 w-6',
        lg: 'h-8 w-8',
        xl: 'h-12 w-12',
      },
    },
    defaultVariants: {
      size: 'md',
    },
  },
)

/** Toast viewport container classes (positioned fixed, stacked). */
export const toastViewport =
  'fixed top-0 z-[1600] flex max-h-screen w-full flex-col-reverse p-4 sm:bottom-0 sm:right-0 sm:top-auto sm:flex-col md:max-w-[420px]'

/**
 * Tailwind toast notification variant classes (default, success, error, warning).
 */
export const toast = cva(
  'group pointer-events-auto relative flex w-full items-center justify-between space-x-4 overflow-hidden rounded-md border p-4 pr-8 shadow-lg transition-all data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-80 data-[state=closed]:slide-out-to-right-full data-[state=open]:slide-in-from-top-full data-[state=open]:sm:slide-in-from-bottom-full',
  {
    variants: {
      variant: {
        default: 'border bg-surface text-foreground',
        success: 'border-success/50 bg-success-light text-success',
        warning: 'border-warning/50 bg-warning-light text-warning',
        error: 'border-error/50 bg-error-light text-error',
        info: 'border-info/50 bg-info-light text-info',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

/**
 * The toast title.
 */
export const toastTitle = 'text-sm font-semibold'
/**
 * The toast description.
 */
export const toastDescription = 'text-sm opacity-90'
/** Toast close button classes. */
export const toastClose =
  'absolute right-2 top-2 rounded-md p-1 text-foreground/50 opacity-0 transition-opacity hover:text-foreground focus:opacity-100 focus:outline-none focus:ring-2 group-hover:opacity-100'
/** Toast action button classes. */
export const toastAction =
  'inline-flex h-8 shrink-0 items-center justify-center rounded-md border bg-transparent px-3 text-sm font-medium transition-colors hover:bg-surface-secondary focus:outline-none focus:ring-2 disabled:pointer-events-none disabled:opacity-50'

/**
 * Accordion component classes.
 */
export const accordion = 'w-full'
/**
 * The accordion item.
 */
export const accordionItem = 'border-b border-border'

/**
 * The accordion trigger.
 */
export const accordionTrigger = cva(
  'flex flex-1 cursor-pointer items-center justify-between py-4 font-medium transition-all hover:underline [&[data-state=open]>svg]:rotate-180',
  {
    variants: {
      variant: {
        default: '',
        bordered:
          'px-4 first:rounded-t-lg last:rounded-b-lg border-x border-t last:border-b border-border',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

/** Accordion content wrapper classes with collapse animation. */
export const accordionContent =
  'overflow-hidden text-sm transition-all data-[state=closed]:animate-accordion-up data-[state=open]:animate-accordion-down'
/**
 * The accordion content inner.
 */
export const accordionContentInner = 'pb-4 pt-0'

/**
 * Pagination component classes.
 */
export const pagination = 'mx-auto flex w-full justify-center'
/**
 * The pagination content.
 */
export const paginationContent = 'flex flex-row items-center gap-1'

/**
 * The pagination item.
 */
export const paginationItem = cva(
  'inline-flex cursor-pointer items-center justify-center whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'hover:bg-surface-secondary',
        active: 'border border-border bg-surface-secondary',
      },
      size: {
        sm: 'h-8 w-8',
        md: 'h-9 w-9',
        lg: 'h-10 w-10',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'md',
    },
  },
)

/**
 * The pagination link.
 */
export const paginationLink = 'cursor-pointer'
/**
 * The pagination previous.
 */
export const paginationPrevious = 'gap-1 pl-2.5'
/**
 * The pagination next.
 */
export const paginationNext = 'gap-1 pr-2.5'
/**
 * The pagination ellipsis.
 */
export const paginationEllipsis = 'flex h-9 w-9 items-center justify-center'

/** Footer bar classes (full-width). Position is determined by the consuming layout, not forced here. */
export const footerBar =
  'w-full flex flex-wrap items-center justify-around p-[5px] bg-background text-[12px] text-foreground-secondary'
/** Footer link classes. */
export const footerLink =
  'p-[5px] text-[12px] text-foreground-secondary hover:text-foreground no-underline'
/** Footer button classes. */
export const footerButton =
  'inline-flex items-center gap-1 border-0 m-0 p-[5px] text-[12px] text-foreground-secondary hover:text-foreground bg-transparent cursor-pointer'

/** Language selector grid container classes. */
export const languageGrid =
  'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 max-h-96 overflow-y-auto p-2'
/**
 * Language option (inactive) classes. On coarse pointers (touch) the row grows
 * to the 44px touch floor and centers its label with flex (`text-center` alone
 * cannot center flex items, hence `justify-center`); fine-pointer rendering is
 * unchanged.
 */
export const languageOption =
  'px-3 py-2 rounded-md text-sm cursor-pointer text-center transition-colors hover:bg-surface-secondary pointer-coarse:min-h-[44px] pointer-coarse:flex pointer-coarse:items-center pointer-coarse:justify-center'
/** Language option (active/selected) classes. Same coarse-pointer touch floor as {@link languageOption}. */
export const languageActive =
  'px-3 py-2 rounded-md text-sm cursor-pointer text-center transition-colors bg-primary/15 text-primary font-medium pointer-coarse:min-h-[44px] pointer-coarse:flex pointer-coarse:items-center pointer-coarse:justify-center'
/**
 * Language picker trigger button classes (globe icon + native locale name).
 * Inherits surface/foreground tokens so it sits cleanly inside Settings
 * cards, header chrome, or footers without forcing a specific background.
 */
export const languagePickerTrigger =
  'inline-flex items-center gap-2 px-3 py-2 rounded-md text-sm font-medium bg-transparent text-foreground-secondary hover:text-foreground hover:bg-surface-secondary border border-border-secondary cursor-pointer transition-colors'

/** Theme toggle button classes. */
export const themeToggleButton =
  // 40x40 trigger (WCAG 2.5.8 target floor with margin); the 20px icon is
  // centered inside, so the VISUAL size is unchanged - only the hit area grew.
  'h-10 w-10 p-0 border-0 bg-transparent text-foreground-secondary hover:text-foreground cursor-pointer flex items-center justify-center'

/** OAuth divider classes (horizontal line with text). */
export const oauthDivider =
  'relative mt-[45px] mb-[15px] text-[15px] text-center uppercase text-foreground-secondary'
/** OAuth divider horizontal line classes. */
export const oauthDividerLine =
  'absolute top-1/2 left-0 right-0 w-full h-[1px] border-t border-[rgba(170,170,170,0.33)]'
/**
 * The oauth divider text.
 */
export const oauthDividerText = 'relative px-[15px] bg-background'
/** OAuth provider button group container classes. */
export const oauthButtonGroup =
  'flex flex-wrap gap-[15px] w-full max-w-[330px] mx-auto justify-center items-center'
/** OAuth provider button classes. */
export const oauthButton =
  'group grow basis-[40px] flex flex-col justify-center items-center min-h-[60px] bg-surface border-0 rounded-[3px] cursor-pointer p-0 transition-all duration-250 hover:bg-surface-hover'
/** OAuth provider button icon classes. */
export const oauthButtonIcon =
  'opacity-75 group-hover:opacity-100 text-foreground transition-opacity'

/** Auth form error message classes. */
export const authFormError = 'text-error mt-[15px]'
/** Forgot password link classes. */
export const forgotPasswordLink =
  'border-0 p-0 m-0 bg-transparent text-foreground-secondary text-[12px] cursor-pointer hover:text-primary'

// ============================================================================
// SUB-COMPONENT TOKENS
// ============================================================================

/** Icon extra-small size classes (12×12). */
export const iconXs = 'h-3 w-3'
/**
 * Tailwind classes for small icons (16x16).
 */
export const iconSm = 'h-4 w-4'
/**
 * Tailwind classes for medium icons (20x20).
 */
export const iconMd = 'h-5 w-5'

/** Button left icon spacing classes. */
export const buttonIconLeft = 'shrink-0'
/**
 * The button icon right.
 */
export const buttonIconRight = 'shrink-0'
/**
 * The button spinner.
 */
export const buttonSpinner = 'shrink-0'

/** Interactive card classes (hover shadow effect). */
export const cardInteractive = 'cursor-pointer hover:shadow-md transition-shadow'

/** Alert icon wrapper classes. */
export const alertIconWrapper = 'flex-shrink-0'
/**
 * The alert content.
 */
export const alertContent = 'flex-1'
/**
 * The alert dismiss.
 */
export const alertDismiss = 'flex-shrink-0 ml-2 p-1 rounded hover:bg-black/5 transition-colors'

/** Floating input wrapper classes (relative container). */
export const floatingInputWrapper = 'relative inline-block align-middle w-full'
/**
 * The floating input.
 */
export const floatingInput = 'peer placeholder:opacity-0'
/** Floating label classes (absolute positioned, animated on focus). */
export const floatingLabel =
  'absolute top-[1px] left-[1px] right-[1px] pt-[4px] px-[6px] pb-[1px] bg-input-background text-[11px] font-medium leading-none tracking-[0.04em] uppercase whitespace-nowrap truncate text-foreground-secondary pointer-events-none transition-colors duration-250 ease-in-out peer-hover:text-foreground peer-hover:bg-input-background peer-focus:text-primary peer-focus:bg-input-background peer-disabled:opacity-50'

/** Input wrapper classes. */
export const inputWrapper = 'w-full'
/**
 * The input inner.
 */
export const inputInner = 'relative'
/** Input left addon/icon container classes. */
export const inputLeftElement =
  'absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none text-foreground-secondary'
/**
 * The input right element.
 */
export const inputRightElement = 'absolute inset-y-0 right-0 flex items-center pr-3'
/**
 * The input clear button.
 */
export const inputClearButton = 'text-foreground-secondary hover:text-foreground'
/**
 * The input pad left.
 */
export const inputPadLeft = 'pl-10'
/**
 * The input pad right.
 */
export const inputPadRight = 'pr-10'
/**
 * Vertical offset applied to input/select adornments when an inside label is rendered,
 * aligning icons, clear buttons, and chevrons with the value row below the label.
 */
export const inputAdornmentLabeled = 'pt-[14px]'

/** Native select appearance reset classes. */
export const selectNative = 'appearance-none'

/** Block-level label classes. */
export const labelBlock = 'mb-1.5 block'
/**
 * The form fieldset.
 */
export const formFieldset = 'space-y-4'
/**
 * The form fieldset contents.
 */
export const formFieldsetContents = 'contents'
/**
 * The form field.
 */
export const formField = 'space-y-1.5'
/**
 * The form field wrapper.
 */
export const formFieldWrapper = 'flex flex-col'

/** Control (checkbox/switch/radio) label wrapper classes. */
export const controlLabel = 'flex items-center gap-2 cursor-pointer'
/**
 * The control container.
 */
export const controlContainer = 'flex items-center'
/**
 * The control text.
 */
export const controlText = 'text-sm'
/**
 * The control disabled.
 */
export const controlDisabled = 'opacity-50 cursor-not-allowed'

/** Radio group label classes. */
export const radioGroupLabel = 'text-sm font-medium mb-2 block'

/** Accordion chevron icon classes (rotates on open). */
export const accordionChevron = 'h-4 w-4 shrink-0 transition-transform duration-200'
/**
 * The accordion trigger base.
 */
export const accordionTriggerBase = 'w-full text-left'

/** Fitted (full-width) tabs container classes. */
export const tabsFitted = 'w-full'
/**
 * The tab trigger fitted.
 */
export const tabTriggerFitted = 'flex-1'
/**
 * The tab trigger icon.
 */
export const tabTriggerIcon = 'mr-2'

/** Pagination interactive item (cursor pointer). */
export const paginationInteractive = 'cursor-pointer'

/** Progress bar wrapper classes. */
export const progressWrapper = 'w-full'
/**
 * The progress label container.
 */
export const progressLabelContainer = 'flex justify-between mb-1 text-sm'
/**
 * The progress label text.
 */
export const progressLabelText = 'text-foreground-secondary'
/**
 * The progress indeterminate.
 */
export const progressIndeterminate = 'animate-indeterminate-progress'

/** Table wrapper classes (scrollable container). */
export const tableWrapper = 'relative w-full overflow-auto'
/** Table loading overlay classes (semi-transparent centered spinner container). */
export const tableLoadingOverlay =
  'absolute inset-0 bg-background/50 flex items-center justify-center z-10'
/**
 * The table empty cell.
 */
export const tableEmptyCell = 'py-10 text-center text-foreground-secondary'
/**
 * The table sort wrapper.
 */
export const tableSortWrapper = 'flex items-center gap-1'
/**
 * The table sort icon.
 */
export const tableSortIcon = 'ml-1'
/**
 * The table row striped.
 */
export const tableRowStriped = 'bg-surface-secondary/50'
/**
 * The table row hoverable.
 */
export const tableRowHoverable = 'hover:bg-surface-secondary'
/**
 * The table row clickable.
 */
export const tableRowClickable = 'cursor-pointer'
/**
 * The table head sortable.
 */
export const tableHeadSortable = 'cursor-pointer select-none hover:bg-surface-secondary'
/**
 * The table bordered.
 */
export const tableBordered = 'border'

/** Toast icon wrapper classes. */
export const toastIconWrapper = 'flex-shrink-0'
/**
 * The toast content wrapper.
 */
export const toastContentWrapper = 'flex-1 gap-1'

/** Dropdown trigger wrapper classes. */
export const dropdownTrigger = 'inline-block'
/**
 * The dropdown item icon.
 */
export const dropdownItemIcon = 'mr-2 flex-shrink-0'
/**
 * The dropdown item label.
 */
export const dropdownItemLabel = 'flex-1'
/**
 * The dropdown item shortcut.
 */
export const dropdownItemShortcut = 'ml-auto text-xs text-foreground-tertiary'
/**
 * The dropdown item disabled.
 */
export const dropdownItemDisabled = 'opacity-50 cursor-not-allowed'

/** Tooltip trigger wrapper classes. */
export const tooltipTrigger = 'inline-block'

/** Avatar initials text classes. */
export const avatarInitials = 'text-sm font-medium'
/**
 * The avatar fallback icon.
 */
export const avatarFallbackIcon = 'h-1/2 w-1/2'
/**
 * The avatar square.
 */
export const avatarSquare = 'rounded-md'

/** Badge with square (rounded-md) corners. */
export const badgeSquare = 'rounded-md'

/** Skeleton text placeholder container (vertical spacing). */
export const skeletonTextContainer = 'space-y-2'
/**
 * The skeleton circle.
 */
export const skeletonCircle = 'rounded-full'
/** Skeleton wave animation classes (shimmer gradient effect). */
export const skeletonWave =
  'animate-shimmer bg-gradient-to-r from-surface-secondary via-surface to-surface-secondary bg-[length:200%_100%]'
/**
 * The skeleton none.
 */
export const skeletonNone = 'animate-none'

/** Display block utility class. */
export const displayBlock = 'block'
/**
 * The display inline block.
 */
export const displayInlineBlock = 'inline-block'
/**
 * The display contents.
 */
export const displayContents = 'contents'

/** Horizontal auto-margin centering utility class. */
export const mxAuto = 'mx-auto'
/**
 * The cursor pointer.
 */
export const cursorPointer = 'cursor-pointer'
/**
 * The rounded full.
 */
export const roundedFull = 'rounded-full'

/** Text right-alignment utility class. */
export const textRight = 'text-right'

/** Logo text classes (tracked, 26px). */
export const logoText = 'text-[26px] leading-[26px] tracking-[-1px]'
/**
 * Tailwind class for the logo icon color.
 */
export const logoIcon = 'text-primary'

/** Header container classes (full-width). Position is determined by the consuming layout, not forced here. */
export const headerFixed = 'top-0 left-0 right-0 w-full'
/**
 * The header inner.
 */
export const headerInner = 'w-full max-w-[1280px] mx-auto h-10 p-[5px]'

/** Auth page header inner container classes. */
export const authHeaderInner = 'w-full h-10 p-[5px]'
/**
 * The auth page body.
 */
export const authPageBody = 'flex flex-col flex-1 items-center justify-center px-4 pb-[30px]'
/**
 * The auth form wrapper.
 */
export const authFormWrapper =
  'w-max min-w-[min(330px,100%)] max-w-[90vw] py-[30px] mx-auto text-center'
/**
 * The auth field.
 */
export const authField = 'mb-[15px]'
/**
 * The auth after submit.
 */
export const authAfterSubmit = 'mt-[15px]'

/** Auth button row (flex container). */
export const authButtonRow = 'flex'
/**
 * The auth back button.
 */
export const authBackButton = 'w-[45px] mr-[10px]'
/**
 * The auth submit button.
 */
export const authSubmitButton = 'grow whitespace-nowrap'
/**
 * The auth login signup.
 */
export const authLoginSignup = 'grow whitespace-nowrap mr-[10px]'
/**
 * The auth login submit.
 */
export const authLoginSubmit = 'grow whitespace-nowrap'
/**
 * The auth login submit full.
 */
export const authLoginSubmitFull = 'w-full whitespace-nowrap'
/**
 * The auth hidden.
 */
export const authHidden = 'hidden'
/**
 * The auth arrow icon.
 */
export const authArrowIcon = 'ml-[2.5px]'

/**
 * Main app layout classes (min-height, horizontal/bottom padding). No top
 * padding: the shell renders the header IN FLOW (AppHeader's `fixed` default
 * contributes no `position` utility — `headerFixed` is offsets only), so a
 * top pad cleared a header that never overlapped the content and every page
 * opened with a phantom 55px gap. Apps with a genuinely fixed/sticky header
 * add their own top padding.
 */
export const appLayout = 'min-h-screen px-[15px] pb-[55px]'

/** Flex grow utility class (flex-1). */
export const flex1 = 'flex-1'

/** OAuth provider label (fallback when no icon). */
export const oauthProviderLabel = 'text-sm font-medium'

// ============================================================================
// GENERAL-PURPOSE TOKENS
// ============================================================================

/** Secondary surface background utility class. */
export const surfaceSecondary = 'bg-surface-secondary'

/** Primary text color utility class. */
export const textPrimary = 'text-primary'
/** Primary-tinted container surface; pair with {@link textOnPrimaryContainer}. */
export const bgPrimaryContainer = 'bg-primary-container'
/** Readable text on {@link bgPrimaryContainer}. */
export const textOnPrimaryContainer = 'text-on-primary-container'
/**
 * The text success.
 */
export const textSuccess = 'text-success'
/**
 * The text warning.
 */
export const textWarning = 'text-warning'

/** Bottom border with theme border color. */
export const borderB = 'border-b border-border'
/**
 * Tailwind classes for a top border with the theme border color.
 */
export const borderT = 'border-t border-border'
/**
 * Tailwind classes for a right border with the theme border color.
 */
export const borderR = 'border-r border-border'
/**
 * Tailwind classes for a left border with the theme border color.
 */
export const borderL = 'border-l border-border'
/**
 * The border all.
 */
export const borderAll = 'border border-border'
/**
 * The border b primary.
 */
export const borderBPrimary = 'border-b-2 border-b-primary'

/** Subtle error background utility class. */
export const bgErrorSubtle = 'bg-error-light'
/**
 * Tailwind class for a background matching the theme border color.
 */
export const bgBorder = 'bg-border'

// ============================================================================
// LAYOUT PATTERN TOKENS
// ============================================================================

/**
 * PageShell root — flex row filling the screen.
 *
 * Use this pattern (or an equivalent `flex` row on the page root) whenever a
 * persistent sidebar and `<main>` are siblings. A full-height `sticky` sidebar
 * in **block** flow (no flex row on the parent) still occupies vertical space,
 * so `<main>` with only `ml-[…]` starts below the viewport — content appears
 * under fixed headers / near the bottom. Prefer `pageShell` + `pageShellSidebar`,
 * or a `fixed inset-y-0` sidebar plus horizontal offset on main.
 */
export const pageShell = 'flex h-screen overflow-hidden'
/** PageShell sidebar — fixed-width left panel. */
export const pageShellSidebar =
  'w-60 flex-shrink-0 border-r border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 overflow-y-auto transition-all duration-300'
/** PageShell sidebar collapsed modifier — narrow width. */
export const pageShellSidebarCollapsed = 'w-16'
/** PageShell top bar — horizontal strip above content. */
export const pageShellTopbar =
  'h-14 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 flex items-center px-4 gap-3'
/** PageShell main content area. */
export const pageShellContent = 'flex-1 overflow-y-auto'
/** PageShell sidebar collapse/expand toggle button. */
export const pageShellSidebarToggle =
  'p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors'
/** EmptyState root — centered column layout. */
export const emptyState = 'flex flex-col items-center justify-center py-16 px-4 text-center'
/** EmptyState icon wrapper. */
export const emptyStateIcon = 'mb-4 text-gray-400 dark:text-gray-500'
/** EmptyState heading. */
export const emptyStateTitle = 'text-lg font-semibold text-gray-900 dark:text-gray-100 mb-2'
/** EmptyState description. */
export const emptyStateDescription = 'text-sm text-gray-500 dark:text-gray-400 mb-6 max-w-md'
/** EmptyState action slot. */
export const emptyStateAction = ''
/** PageHeader root container. */
export const pageHeader = 'mb-6'
/** PageHeader title. */
export const pageHeaderTitle = 'text-2xl font-bold text-gray-900 dark:text-gray-100'
/** PageHeader description. */
export const pageHeaderDescription = 'mt-1 text-sm text-gray-500 dark:text-gray-400'
/** PageHeader action buttons container. */
export const pageHeaderActions = 'flex gap-2 mt-4 sm:mt-0'
/** PageHeader breadcrumb trail. */
export const pageHeaderBreadcrumbs =
  'flex items-center gap-1 text-sm text-gray-500 dark:text-gray-400 mb-2'
/** PageHeader breadcrumb item. */
export const pageHeaderBreadcrumbItem = 'hover:text-gray-700 dark:hover:text-gray-200'
/** PageHeader breadcrumb separator. */
export const pageHeaderBreadcrumbSeparator = 'mx-1'

// ---- Search UI tokens (SearchBox, SearchResults, QuickSearch) ----

/** SearchBox field: a bordered bar; the ring appears while anything inside has focus. */
export const searchField =
  'relative flex h-11 w-full items-center gap-2 rounded-xl border border-border bg-input-background px-3 text-foreground transition-colors focus-within:border-primary focus-within:shadow-[0_0_0_3px_rgba(64,112,224,0.18)]'
/** SearchBox leading icon slot. */
export const searchFieldIcon = 'flex flex-none items-center text-foreground-secondary'
/** SearchBox input: borderless, fills the bar, left-aligned, visible placeholder. */
export const searchFieldInput =
  'h-full min-w-0 flex-1 border-0 bg-transparent p-0 text-left text-[15px] leading-none text-foreground placeholder:text-foreground-secondary placeholder:opacity-100 focus:outline-none focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden'
/** SearchBox trailing slot. */
export const searchFieldActions = 'flex flex-none items-center gap-1.5'
/** SearchBox icon-only clear button. */
export const searchFieldClear =
  'flex h-7 w-7 items-center justify-center rounded-md text-foreground-secondary hover:bg-surface-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
/** SearchBox status row: chips left, count and tips right. */
export const searchStatusRow =
  'mt-2 flex min-h-6 flex-wrap items-center gap-1.5 text-[13px] text-foreground-secondary'
/** SearchBox syntax tips line. */
export const searchTips = 'mt-1 text-[13px] leading-relaxed text-foreground-secondary'
/** A key cap. */
export const kbd =
  'inline-flex h-5 min-w-5 items-center justify-center rounded-md border border-border px-1.5 font-mono text-[11px] leading-none text-foreground-secondary'
/** A removable filter chip. */
export const filterChip =
  'inline-flex cursor-pointer items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
/** Added to a filter chip that excludes its value. */
export const filterChipNegated = 'border-warning/50 bg-warning/10'
/** The × inside a filter chip. */
export const filterChipRemove = 'text-foreground-secondary'
/** SearchResults list container. */
export const resultList =
  'm-0 mt-4 list-none divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface p-0'
/** One result row. */
export const resultItem =
  'relative flex cursor-pointer items-start gap-3 px-4 py-3 transition-colors hover:bg-surface-secondary'
/** The active result row. */
export const resultItemActive =
  'bg-surface-secondary before:absolute before:bottom-2 before:left-0 before:top-2 before:w-0.5 before:rounded-full before:bg-primary'
/** A result row's body: the link that fills the row. */
export const resultBody = 'block min-w-0 flex-1 no-underline'
/** A result row's title. */
export const resultTitle = 'font-semibold text-foreground'
/** Added to a result title that is code. */
export const resultTitleMono = 'font-mono text-[0.95em]'
/** A result row's meta line. */
export const resultMeta = 'text-xs text-foreground-secondary'
/** A result row's description. */
export const resultDescription =
  'mt-0.5 line-clamp-2 text-[13.5px] leading-snug text-foreground-secondary'
/** A matched term inside a result. */
export const resultMark = 'rounded-[3px] bg-primary/20 px-0.5 text-inherit'
/** A result row's trailing action slot. */
export const resultAction = 'flex-none self-center'
/** A results empty state. */
export const resultEmpty = 'py-10 text-center text-[13.5px] text-foreground-secondary'
