import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap, type KitMouseEvent, type WebStyle } from '@molecule/app-ui'
import { Box, Pressable, RangeField, ScrollArea, Text } from '@molecule/app-ui-react/elements'

/**
 * A single send target on a channel — points at another channel/bus by
 * id and carries a 0..1 send level. The mixer renders sends as a small
 * row of compact level controls under the channel strip.
 */
export interface Send {
  /** Stable identifier for the send (used as a React key + handler arg). */
  id: string
  /**
   * Optional human-readable target label. When omitted the mixer falls
   * back to the send id for accessibility. Locale bonds typically don't
   * translate this — it's user-authored bus naming.
   */
  label?: string
  /** Send level in the closed interval `[0, 1]`. Out-of-range clamps. */
  level: number
}

/**
 * One channel strip on the mixer console. The mixer is purely
 * presentational — `level` and `pan` are projected onto a fader and
 * pan knob, and the caller is expected to wire `onChannelChange`
 * callbacks back to a real audio engine (e.g. Tone.js, the Web Audio
 * API, native `AudioContext`).
 */
export interface Channel {
  /** Stable identifier for the channel (used as a React key + handler arg). */
  id: string
  /** Channel display name (already localized by the caller, if needed). */
  name: string
  /** Fader level in the closed interval `[0, 1]`. */
  level: number
  /** Pan position in the closed interval `[-1, 1]` (left to right). */
  pan: number
  /** Whether the channel is currently muted. */
  muted: boolean
  /** Whether the channel is currently solo'd. */
  solo: boolean
  /** Optional sends row (post-fader auxiliary sends). */
  sends?: Send[]
  /**
   * Optional accent color for the channel header strip. When omitted
   * the header uses an inherited text color so it adapts to themes.
   */
  color?: string
}

/**
 * Patch describing the changed fields for a single channel-change
 * event. Always carries the channel id; the touched field is set to
 * its new value and the rest are absent. `sendId` + `sendLevel` are
 * used together when a send fader moved.
 */
export interface ChannelChangePatch {
  /** Channel that changed. */
  id: string
  /** New fader level (only set when the main fader moved). */
  level?: number
  /** New pan position (only set when the pan knob moved). */
  pan?: number
  /** New mute state (only set when the mute button toggled). */
  muted?: boolean
  /** New solo state (only set when the solo button toggled). */
  solo?: boolean
  /** Send id (only set together with `sendLevel`). */
  sendId?: string
  /** New send level (only set together with `sendId`). */
  sendLevel?: number
}

/** Props for `<AudioMixer>`. */
export interface AudioMixerProps {
  /** Channels rendered as columns from left to right. Order is preserved. */
  channels: Channel[]
  /**
   * Called for every user-initiated change with a partial patch
   * describing which field moved. Faders/knobs emit a stream of
   * patches as the user drags; mute/solo emit a single patch on
   * click.
   */
  onChannelChange?: (patch: ChannelChangePatch) => void
  /**
   * Optional master channel — rendered as a final, visually-separated
   * column. The master strip omits the sends row but otherwise
   * behaves like a regular channel.
   */
  master?: Channel
  /**
   * Called when the master channel changes (only fires when `master`
   * is supplied). Same patch shape as `onChannelChange`.
   */
  onMasterChange?: (patch: ChannelChangePatch) => void
  /** Pixel height of the fader column. Defaults to 180. */
  faderHeight?: number
  /** Extra classes merged onto the root element. */
  className?: string
  /** Optional children rendered inside the mixer console. */
  children?: ReactNode
}

/** Minimum allowed fader level. */
export const MIN_LEVEL = 0
/** Maximum allowed fader level. */
export const MAX_LEVEL = 1
/** Minimum allowed pan position (full left). */
export const MIN_PAN = -1
/** Maximum allowed pan position (full right). */
export const MAX_PAN = 1

/**
 * Clamp a fader/send level into the closed interval `[0, 1]`. Returns
 * `0` for non-finite inputs.
 *
 * @param value - Candidate level.
 * @returns The clamped level.
 */
export function clampLevel(value: number): number {
  if (!Number.isFinite(value)) return MIN_LEVEL
  if (value < MIN_LEVEL) return MIN_LEVEL
  if (value > MAX_LEVEL) return MAX_LEVEL
  return value
}

/**
 * Clamp a pan position into the closed interval `[-1, 1]`. Returns `0`
 * (center) for non-finite inputs.
 *
 * @param value - Candidate pan position.
 * @returns The clamped pan position.
 */
export function clampPan(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < MIN_PAN) return MIN_PAN
  if (value > MAX_PAN) return MAX_PAN
  return value
}

/**
 * Multi-channel mixer console. Renders one column per channel —
 * name, vertical fader, pan knob, mute/solo buttons, optional sends
 * row — plus an optional master column. Pure UI; the caller wires
 * the emitted change patches back to whatever audio engine they
 * want (Tone.js, the Web Audio API, native `AudioContext`, etc.).
 *
 * Styling routes through `getClassMap()` and all user-visible text
 * routes through `t()` via the companion locale bond
 * `@molecule/app-locales-feature-audio-mixer`.
 *
 * @param props - Component props.
 * @returns The mixer element.
 */
export function AudioMixer(props: AudioMixerProps): JSX.Element {
  const {
    channels,
    onChannelChange,
    master,
    onMasterChange,
    faderHeight = 180,
    className,
    children,
  } = props

  const cm = getClassMap()
  const { t } = useTranslation()

  const consoleLabel = t('audioMixer.aria.console', {}, { defaultValue: 'Audio mixer console' })
  const masterLabel = t('audioMixer.master', {}, { defaultValue: 'Master' })
  const muteLabel = t('audioMixer.button.mute', {}, { defaultValue: 'Mute' })
  const soloLabel = t('audioMixer.button.solo', {}, { defaultValue: 'Solo' })
  // The compact buttons show one letter; a locale's letter is its own key, not
  // the label's `charAt(0)` — which under a translated label is an arbitrary
  // slice of that string (and under the en-XA pseudo-locale a lone `⟦`).
  const muteInitial = t('audioMixer.button.muteInitial', {}, { defaultValue: 'M' })
  const soloInitial = t('audioMixer.button.soloInitial', {}, { defaultValue: 'S' })
  const faderAria = (channelName: string): string =>
    t('audioMixer.aria.fader', { name: channelName }, { defaultValue: '{{name}} fader' })
  const panAria = (channelName: string): string =>
    t('audioMixer.aria.pan', { name: channelName }, { defaultValue: '{{name}} pan' })
  const sendAria = (channelName: string, sendName: string): string =>
    t(
      'audioMixer.aria.send',
      { channel: channelName, send: sendName },
      { defaultValue: '{{channel}} send to {{send}}' },
    )
  const sendsLabel = t('audioMixer.sends', {}, { defaultValue: 'Sends' })

  const rootStyle: WebStyle = {
    display: 'flex',
    alignItems: 'stretch',
    gap: 8,
    overflowX: 'auto',
    userSelect: 'none',
  }

  return (
    <ScrollArea
      as="div"
      direction="horizontal"
      role="group"
      aria-label={consoleLabel}
      data-mol-id="audio-mixer"
      className={cm.cn(className)}
      webStyle={rootStyle}
    >
      {channels.map((channel) => (
        <ChannelStrip
          key={channel.id}
          channel={channel}
          faderHeight={faderHeight}
          muteLabel={muteLabel}
          soloLabel={soloLabel}
          muteInitial={muteInitial}
          soloInitial={soloInitial}
          sendsLabel={sendsLabel}
          faderAria={faderAria(channel.name)}
          panAria={panAria(channel.name)}
          sendAriaFor={(sendName) => sendAria(channel.name, sendName)}
          onChange={onChannelChange}
          isMaster={false}
        />
      ))}
      {master !== undefined && (
        <>
          <Box
            as="div"
            data-mol-id="audio-mixer-divider"
            aria-hidden="true"
            style={{ backgroundColor: 'gray' }}
            webStyle={{
              width: 1,
              alignSelf: 'stretch',
              background: 'currentColor',
              backgroundColor: undefined,
              opacity: 0.2,
              margin: '0 4px',
            }}
          />
          <ChannelStrip
            channel={master}
            faderHeight={faderHeight}
            muteLabel={muteLabel}
            soloLabel={soloLabel}
            muteInitial={muteInitial}
            soloInitial={soloInitial}
            sendsLabel={sendsLabel}
            faderAria={faderAria(master.name || masterLabel)}
            panAria={panAria(master.name || masterLabel)}
            sendAriaFor={(sendName) => sendAria(master.name || masterLabel, sendName)}
            onChange={onMasterChange}
            isMaster
          />
        </>
      )}
      {children}
    </ScrollArea>
  )
}

interface ChannelStripProps {
  channel: Channel
  faderHeight: number
  muteLabel: string
  soloLabel: string
  /** Translated letter the mute button shows (`audioMixer.button.muteInitial`). */
  muteInitial: string
  /** Translated letter the solo button shows (`audioMixer.button.soloInitial`). */
  soloInitial: string
  sendsLabel: string
  faderAria: string
  panAria: string
  sendAriaFor: (sendName: string) => string
  onChange?: (patch: ChannelChangePatch) => void
  isMaster: boolean
}

/**
 * Single channel column — name header, vertical fader, pan knob,
 * mute/solo buttons, optional sends row. Internal building block of
 * `<AudioMixer>`.
 *
 * @param props - Strip props.
 * @returns The channel-strip element.
 */
function ChannelStrip(props: ChannelStripProps): JSX.Element {
  const {
    channel,
    faderHeight,
    muteLabel,
    soloLabel,
    muteInitial,
    soloInitial,
    sendsLabel,
    faderAria,
    panAria,
    sendAriaFor,
    onChange,
    isMaster,
  } = props

  const cm = getClassMap()

  const stripStyle: WebStyle = {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 8,
    minWidth: 96,
    padding: 8,
    boxSizing: 'border-box',
  }

  const headerStyle: WebStyle = {
    width: '100%',
    textAlign: 'center',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    borderTop: channel.color ? `3px solid ${channel.color}` : undefined,
    paddingTop: channel.color ? 4 : 0,
  }

  // Keep the browser's existing fader geometry. The device uses aria-orientation.
  const faderTrackStyle: WebStyle = {
    width: faderHeight,
    height: 24,
    transform: 'rotate(-90deg)',
    transformOrigin: 'center',
  }
  const faderWrapStyle: WebStyle = {
    height: faderHeight,
    width: 32,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  }

  /**
   * Handle the fader's onChange — emit a patch with the new clamped level.
   *
   * @param value - The slider's level.
   */
  function handleFader(value: number): void {
    const next = clampLevel(value)
    onChange?.({ id: channel.id, level: next })
  }

  /**
   * Handle the pan knob's onChange — emit a patch with the new clamped pan.
   *
   * @param value - The slider's pan.
   */
  function handlePan(value: number): void {
    const next = clampPan(value)
    onChange?.({ id: channel.id, pan: next })
  }

  /**
   * Toggle mute and emit a patch.
   *
   * @param event - The button click event.
   */
  function handleMute(event: KitMouseEvent): void {
    event.preventDefault()
    onChange?.({ id: channel.id, muted: !channel.muted })
  }

  /**
   * Toggle solo and emit a patch.
   *
   * @param event - The button click event.
   */
  function handleSolo(event: KitMouseEvent): void {
    event.preventDefault()
    onChange?.({ id: channel.id, solo: !channel.solo })
  }

  /**
   * Handle a send-level change.
   *
   * @param sendId - Id of the send that moved.
   * @param value - The slider's send level.
   */
  function handleSend(sendId: string, value: number): void {
    const next = clampLevel(value)
    onChange?.({ id: channel.id, sendId, sendLevel: next })
  }

  /**
   * Classes for a strip toggle (mute / solo). Engaged reads as a solid
   * primary button, idle as an outline one — both from the design system,
   * so a mixer toggle matches every other labelled action in the app.
   *
   * @param engaged - Whether the toggle is currently on.
   * @returns The resolved class string.
   */
  const toggleClass = (engaged: boolean): string =>
    cm.cn(
      engaged
        ? cm.button({ variant: 'solid', color: 'primary', size: 'xs' })
        : cm.button({ variant: 'outline', size: 'xs' }),
      cm.touchTargetCompact,
    )

  const channelLevel = clampLevel(channel.level)
  const channelPan = clampPan(channel.pan)

  return (
    <Box
      as="div"
      role="group"
      aria-label={channel.name}
      data-mol-id={isMaster ? 'audio-mixer-master-strip' : 'audio-mixer-channel-strip'}
      data-channel-id={channel.id}
      data-muted={channel.muted ? 'true' : 'false'}
      data-solo={channel.solo ? 'true' : 'false'}
      className={cm.cn()}
      webStyle={stripStyle}
    >
      <Box as="div" data-mol-id="audio-mixer-channel-name" webStyle={headerStyle}>
        <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
          {channel.name}
        </Text>
      </Box>

      <Box as="div" webStyle={faderWrapStyle}>
        <RangeField
          type="range"
          min={MIN_LEVEL}
          max={MAX_LEVEL}
          step={0.01}
          value={channelLevel}
          aria-label={faderAria}
          aria-valuemin={MIN_LEVEL}
          aria-valuemax={MAX_LEVEL}
          aria-valuenow={channelLevel}
          aria-orientation="vertical"
          data-mol-id={isMaster ? 'audio-mixer-master-fader' : 'audio-mixer-fader'}
          webStyle={faderTrackStyle}
          onValueChange={handleFader}
        />
      </Box>

      <RangeField
        type="range"
        min={MIN_PAN}
        max={MAX_PAN}
        step={0.01}
        value={channelPan}
        aria-label={panAria}
        aria-valuemin={MIN_PAN}
        aria-valuemax={MAX_PAN}
        aria-valuenow={channelPan}
        data-mol-id="audio-mixer-pan"
        webStyle={{ width: 64 }}
        onValueChange={handlePan}
      />

      <Box
        as="div"
        data-mol-id="audio-mixer-buttons"
        style={{ flexDirection: 'row' }}
        webStyle={{ display: 'flex', gap: 4, flexDirection: undefined }}
      >
        <Pressable
          as="button"
          type="button"
          aria-label={muteLabel}
          aria-pressed={channel.muted ? 'true' : 'false'}
          data-mol-id="audio-mixer-mute"
          className={toggleClass(channel.muted === true)}
          onClick={handleMute}
        >
          {muteInitial}
        </Pressable>
        <Pressable
          as="button"
          type="button"
          aria-label={soloLabel}
          aria-pressed={channel.solo ? 'true' : 'false'}
          data-mol-id="audio-mixer-solo"
          className={toggleClass(channel.solo === true)}
          onClick={handleSolo}
        >
          {soloInitial}
        </Pressable>
      </Box>

      {!isMaster && channel.sends !== undefined && channel.sends.length > 0 && (
        <Box
          as="div"
          data-mol-id="audio-mixer-sends"
          webStyle={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            width: '100%',
            paddingTop: 4,
            borderTop: '1px solid currentColor',
          }}
        >
          <Text
            as="span"
            className={cm.cn(cm.textSize('xs'))}
            webStyle={{ opacity: 0.7, textAlign: 'center' }}
          >
            {sendsLabel}
          </Text>
          {channel.sends.map((send) => {
            const sendLevel = clampLevel(send.level)
            const sendName = send.label ?? send.id
            const sendNode: ReactNode = (
              <Box
                as="div"
                key={send.id}
                data-mol-id="audio-mixer-send"
                data-send-id={send.id}
                style={{ flexDirection: 'row' }}
                webStyle={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  flexDirection: undefined,
                }}
              >
                <Text
                  as="span"
                  className={cm.cn(cm.textSize('xs'))}
                  style={{ width: 32 }}
                  webStyle={{
                    flex: '0 0 32px',
                    width: undefined,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {sendName}
                </Text>
                <RangeField
                  type="range"
                  min={MIN_LEVEL}
                  max={MAX_LEVEL}
                  step={0.01}
                  value={sendLevel}
                  aria-label={sendAriaFor(sendName)}
                  aria-valuemin={MIN_LEVEL}
                  aria-valuemax={MAX_LEVEL}
                  aria-valuenow={sendLevel}
                  data-mol-id="audio-mixer-send-fader"
                  webStyle={{ flex: 1 }}
                  onValueChange={(value) => handleSend(send.id, value)}
                />
              </Box>
            )
            return sendNode
          })}
        </Box>
      )}
    </Box>
  )
}
