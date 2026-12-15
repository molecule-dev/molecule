/**
 * `@molecule/app-chatbot-tester-solid` — Solid sandbox UI shell for
 * live-testing conversational AI: optional bot picker, message transcript,
 * input row, error display.
 *
 * Stateless about transport. The consumer owns the message array, send
 * handler, and bot list; the package handles the layout and composition.
 *
 * Extracted from the ai-chatbot-builder TestChat page; usable for any
 * "preview your bot live" UI. This is the Solid counterpart of
 * `@molecule/app-chatbot-tester-react`: the same props (React names) and the
 * same DOM for the same input, so an app swaps framework by changing only the
 * package name in its imports.
 *
 * @example
 * ```tsx
 * import { createSignal } from 'solid-js'
 * import { ChatbotTester, type TesterMessage } from '@molecule/app-chatbot-tester-solid'
 *
 * const [messages, setMessages] = createSignal<TesterMessage[]>([])
 * const [sending, setSending] = createSignal(false)
 * const handleSend = async (text: string) => {
 *   setMessages((prev) => [...prev, { id: Date.now(), role: 'user', content: text }])
 *   const reply = await http.post(`/api/conversations/${conversationId}/messages`, { content: text })
 *   setMessages((prev) => [...prev, { id: reply.id, role: 'assistant', content: reply.content }])
 * }
 *
 * <ChatbotTester
 *   messages={messages()}
 *   onSend={handleSend}
 *   loading={sending()}
 *   bots={bots}
 *   botId={botId()}
 *   onBotChange={setBotId}
 *   error={error()}
 * />
 * ```
 *
 * @remarks
 * Built-in labels (`botPickerLabel` "Test bot", `inputPlaceholder`
 * "Type a message…", `sendLabel` "Send") go through `t()` with the
 * `chatbotTester.*` keys of the companion locale bond
 * `@molecule/app-locales-chatbot-tester`; an explicit prop still overrides
 * them.
 * Enter sends; Shift+Enter inserts a newline. The bot picker renders only
 * when `bots` has 2+ entries. Styling includes Tailwind classes with
 * Material-3 tokens (`bg-surface-container-high`, `border-outline-variant`,
 * `text-on-primary`, …) — the app's Tailwind theme must define those tokens
 * (the default molecule Tailwind ClassMap bond does); with a non-Tailwind
 * ClassMap the bubbles/borders lose their styling.
 *
 * @module
 */

export * from './ChatbotTester.jsx'
export * from './ChatbotTesterInput.jsx'
export * from './ChatbotTesterMessages.jsx'
export * from './ChatbotTesterParts.jsx'
export * from './types.js'
