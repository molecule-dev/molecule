<!--
  Test host for Svelte video-call media-lifecycle tests: wires ParticipantTile
  and VideoCallControls to fake WebRTC tracks and a fake room, verifying
  mount/swap/unmount attachment, remote-only audio, autoplay recovery, and
  pending-connect teardown.
-->
<script module lang="ts">
  /** Minimal WebRTC media track double used in lifecycle tests. */
  export interface FakeTrack {
    id: string
    attach: (el: HTMLMediaElement) => HTMLMediaElement
    detach: (el: HTMLMediaElement) => HTMLMediaElement[]
  }

  /** Minimal LiveKit/WebRTC room double used in lifecycle tests. */
  export interface FakeRoom {
    canPlaybackAudio: boolean
    connect: (url: string, token: string) => Promise<void>
    disconnect: () => void
    startAudio: () => Promise<void>
    on: (event: string, listener: () => void) => FakeRoom
    removeAllListeners: () => FakeRoom
    emit: (event: string) => void
    listenerCount: () => number
  }

  /** Call participant record bound into ParticipantTile and remote audio. */
  export interface CallParticipant {
    id: string
    name: string
    isLocal: boolean
    videoTrack: FakeTrack
    audioTrack: FakeTrack
  }
</script>

<script lang="ts">
  import { untrack } from 'svelte'

  import { ParticipantTile, VideoCallControls } from '../components.js'

  let { room, initialParticipants }: { room: FakeRoom; initialParticipants: CallParticipant[] } =
    $props()

  let participants = $state.raw<CallParticipant[]>(untrack(() => initialParticipants))
  let canPlaybackAudio = $state(untrack(() => room.canPlaybackAudio))

  /** Replaces the rendered participant list to test track swaps. */
  export function setParticipants(next: CallParticipant[]): void {
    participants = next
  }

  /**
   * Attaches a track to a media element and detaches on track swap or unmount.
   *
   * @param node - The mounted video or audio element.
   * @param track - The initial media track to attach.
   * @returns Svelte action hooks for track updates and teardown.
   */
  function attachTrack(
    node: HTMLMediaElement,
    track: FakeTrack,
  ): { update: (next: FakeTrack) => void; destroy: () => void } {
    let current = track
    current.attach(node)
    return {
      update(next: FakeTrack) {
        if (next === current) return
        current.detach(node)
        current = next
        current.attach(node)
      },
      destroy() {
        current.detach(node)
      },
    }
  }

  $effect(() => {
    const activeRoom = room
    let active = true
    const onPlaybackChange = (): void => {
      canPlaybackAudio = activeRoom.canPlaybackAudio
    }
    activeRoom.on('audioPlaybackStatusChanged', onPlaybackChange)
    void activeRoom.connect('wss://livekit.example.com', 'tok-user-1').then(() => {
      if (!active) {
        activeRoom.removeAllListeners()
        activeRoom.disconnect()
      }
    })
    return () => {
      active = false
      activeRoom.removeAllListeners()
      activeRoom.disconnect()
    }
  })
</script>

<div>
  {#each participants as p (p.id)}
    <div data-participant={p.id}>
      {#snippet videoSlot()}
        <video autoplay playsinline muted use:attachTrack={p.videoTrack}></video>
      {/snippet}
      <ParticipantTile name={p.name} isLocal={p.isLocal} audioEnabled={true} {videoSlot} />
      {#if !p.isLocal}
        <audio autoplay use:attachTrack={p.audioTrack}></audio>
      {/if}
    </div>
  {/each}
  {#snippet enableAudioControl()}
    {#if !canPlaybackAudio}
      <button
        type="button"
        data-testid="enable-audio"
        onclick={() => {
          void room.startAudio()
        }}
      >
        Enable audio
      </button>
    {/if}
  {/snippet}
  <VideoCallControls
    audioEnabled={true}
    onToggleAudio={() => {}}
    videoEnabled={true}
    onToggleVideo={() => {}}
    onLeave={() => {
      room.removeAllListeners()
      room.disconnect()
    }}
    extraControls={enableAudioControl}
  />
</div>
