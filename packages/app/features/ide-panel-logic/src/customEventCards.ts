/**
 * Registry for app-specific custom chat-stream events.
 *
 * The shared chat UI (ChatPanel) only understands generic events. To surface an
 * app-specific event — emitted by a backend as `{ type: 'custom', name, data }`
 * (see `@molecule/app-ai-chat`) — without coupling this package to that app, the
 * consuming app registers a factory that turns the event's `data` into a chat system
 * card. ChatPanel consults this registry when a `custom` event arrives. This is the
 * sanctioned extension point: app-specific events/cards (e.g. a host app's build or
 * billing notices) live in the app, never in this shared package's union or ChatPanel.
 *
 * @module
 */

import type { IconName } from '@molecule/app-icons'

/**
 * A single call-to-action on a chat card: a labelled link (`href`) and/or click
 * handler. The app supplies any route/copy — the shared package never hardcodes one.
 */
export interface ChatEventCardAction {
  /** Button label (already localized by the app). */
  label: string
  /** Link target. App-owned — e.g. the host's own pricing/auth route. */
  href?: string
  /** Click handler (alternative to, or alongside, `href`). */
  onClick?: () => void
  /**
   * Render the action's label as inline monospace code — a command/identifier like
   * `/report` or a skill name — so it stands out from prose while staying clickable.
   */
  code?: boolean
  /**
   * Semantic design-system button color. When set, the card renders this action
   * as a real `cm.button` (the ClassMap's standard tinted button, same as every
   * other button in the app) in this color, so a CTA looks identical wherever it
   * appears — e.g. an app can keep "Sign up" `primary` and "Log in" `success`
   * across its auth page, banners, and chat cards. When omitted, the card's
   * legacy accent-outline treatment applies. The app owns the semantics; the
   * shared package just passes the color through to the ClassMap.
   */
  color?: 'primary' | 'secondary' | 'success' | 'warning' | 'error' | 'info'
}

/**
 * A non-interactive inline monospace code span in a card body — a command or identifier
 * the prose refers to (`/report`, a skill name) that should read as code but isn't
 * clickable. For a *clickable* command, use {@link ChatEventCardAction} with `code: true`.
 */
export interface ChatEventCardCode {
  /** The code text, rendered monospaced/tinted. */
  code: string
}

/**
 * One inline segment of a card's composable body: literal text, an inline monospace
 * {@link ChatEventCardCode} span, or a labelled link/action ({@link ChatEventCardAction}).
 * See {@link ChatEventCard.content}.
 */
export type ChatEventCardSegment = string | ChatEventCardCode | ChatEventCardAction

/**
 * A chat system card: a short message with an optional action (or actions). Mirrors
 * the system-card shape ChatPanel renders for upgrade prompts, guest reminders, etc.
 */
export interface ChatEventCard {
  /** The card's text. */
  text: string
  /** An optional action button (or buttons): a link (`href`) and/or a click handler. */
  action?: ChatEventCardAction | ChatEventCardAction[]
  /**
   * Composable inline body for a `tone` (tip) card: an ordered list of segments rendered
   * in sequence — plain strings as text, {@link ChatEventCardAction}s as inline underlined
   * links — so prose and links interleave freely (e.g. text → an inline link → a trailing
   * period). When set, the renderer uses this INSTEAD of `text` + appended `action`s, so a
   * link can sit mid-sentence rather than only at the end. Segments carry their own spacing
   * (no auto-space is inserted between them). Keep `text` populated with a plain-text
   * equivalent for accessibility / non-toned consumers. Only honored when `tone` is set.
   */
  content?: ChatEventCardSegment[]
  /**
   * When true, ChatPanel renders the card as a stand-out tip box rather than muted inline
   * text. Prefer setting {@link ChatEventCard.tone} (which implies emphasis AND picks the
   * accent colour + icon); `emphasized` without a `tone` falls back to the neutral `info`
   * tone. The app opts in; the shared package never infers emphasis from a card's copy.
   */
  emphasized?: boolean
  /**
   * The card's tip TONE — picks its accent colour + default icon so every notice card
   * shares ONE consistent box (icon + tinted body + a uniform 1px border + actions),
   * differing only by colour/icon per kind:
   * - `info` — blue, info glyph (neutral notice)
   * - `gold` — amber, lightbulb (an honest tip / onboarding note)
   * - `upgrade` — amber, clock (a plan/limit/budget nudge)
   * - `success` — green, check (a completed action, e.g. a saved script)
   * - `signup` — primary, sign-in (an auth nudge)
   *
   * Setting `tone` implies emphasis. Cards that supply composable {@link ChatEventCard.content}
   * render their inline links in the box; cards that supply `action`(s) render them as a
   * consistent row of accent buttons. Omit `tone` (and `emphasized`) for a plain muted line.
   */
  tone?: 'info' | 'gold' | 'upgrade' | 'success' | 'signup'
  /**
   * Optional icon-name override (a `@molecule/app-icons` glyph) — defaults to the tone's
   * icon. Use only a name that exists in the bonded set (`getIcon` throws otherwise);
   * sets with extra glyphs register them via `CustomIconNames` augmentation.
   */
  icon?: IconName
  /**
   * The limit this card already explains, named by the same `limitType` the backend puts
   * on its limit errors (e.g. `'ai_cost'`). A limit is hit ONCE but can surface twice —
   * as this persisted card (recorded when the turn was interrupted) and again as the live
   * limit banner when the NEXT send is refused — which reads as two cards saying the same
   * thing. When a live error carries the same `limitType`, ChatPanel hides this card for
   * as long as that banner is up, so exactly one surface states the limit; the card
   * returns as soon as the error clears. The banner is never the one suppressed: it is
   * the only feedback the refused send gets, and its message can be more specific than
   * the card's (a platform-capacity refusal shares `limitType` with a personal-budget
   * one). The app owns the identifier; the shared package only matches it.
   */
  coversLimitType?: string
  /**
   * Marks the card as a critical event — something failed, was blocked, or stopped
   * the work (a refused deploy, a blocked outbound connection). A critical card
   * keeps its timestamp even while the viewer has timestamps turned off. The app
   * decides; the shared package never infers criticality from a card's tone or copy.
   */
  critical?: boolean
  /**
   * Optional framework-specific interactive element (e.g. a ReactNode) rendered
   * directly inside the chat timeline in place of the standard notice box.
   * Non-interactive renderers fall back to `text` / `content` / `action`.
   */
  customNode?: unknown
}

/**
 * Turns a custom event's `data` payload into a chat card, or returns null to render
 * nothing for that event.
 */
export type ChatEventCardFactory = (
  data: Record<string, unknown> | undefined,
) => ChatEventCard | null

const registry = new Map<string, ChatEventCardFactory>()

/**
 * Register a renderer for a custom chat-stream event. Consuming apps call this at
 * startup so their own `{ type: 'custom', name }` events surface as chat cards —
 * keeping app-specific events out of the core ai-chat union and this package's
 * ChatPanel. Re-registering the same name overwrites the previous factory.
 *
 * @param name - The custom event `name` to handle (matches the emitted event's `name`).
 * @param factory - Builds the card from the event's `data` (or returns null to skip).
 */
export function registerCustomEventCard(name: string, factory: ChatEventCardFactory): void {
  registry.set(name, factory)
}

/**
 * Resolve the registered card factory for a custom event name, if any.
 *
 * @param name - The custom event `name`.
 * @returns The registered factory, or undefined if none is registered.
 */
export function getCustomEventCardFactory(name: string): ChatEventCardFactory | undefined {
  return registry.get(name)
}
