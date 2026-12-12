import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class ParticipantTile extends StatelessWidget {
  const ParticipantTile({
    super.key,
    required this.name,
    this.videoSlot,
    this.avatarSlot,
    this.audioEnabled = true,
    this.handRaised = false,
    this.speaking = false,
    this.isLocal = false,
  });
  final Widget name;
  final Widget? videoSlot, avatarSlot;
  final bool audioEnabled, handRaised, speaking, isLocal;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context), styles = Theme.of(context);
    return AspectRatio(
      aspectRatio: 16 / 9,
      child: Container(
        foregroundDecoration: speaking
            ? BoxDecoration(
                border: Border.all(
                  color: styles.colorScheme.tertiary,
                  width: theme.dotOffset,
                ),
              )
            : null,
        color: styles.colorScheme.surfaceContainer,
        child: Stack(
          fit: StackFit.expand,
          children: [
            if (videoSlot != null)
              videoSlot!
            else if (avatarSlot != null)
              Center(child: avatarSlot!),
            Align(
              alignment: Alignment.bottomLeft,
              child: Material(
                color: styles.colorScheme.surface,
                child: Padding(
                  padding: EdgeInsets.all(theme.smallGap),
                  child: Wrap(
                    crossAxisAlignment: WrapCrossAlignment.center,
                    spacing: theme.smallGap,
                    children: [
                      name,
                      if (isLocal)
                        Text(t('call.label.you', defaultValue: '(you)')),
                      if (!audioEnabled)
                        Icon(
                          Icons.mic_off,
                          semanticLabel: t(
                            'call.aria.muted',
                            defaultValue: 'Muted',
                          ),
                        ),
                      if (handRaised)
                        Icon(
                          Icons.front_hand,
                          semanticLabel: t(
                            'call.aria.handRaised',
                            defaultValue: 'Hand raised',
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class VideoCallControls extends StatelessWidget {
  const VideoCallControls({
    super.key,
    required this.audioEnabled,
    required this.onToggleAudio,
    required this.videoEnabled,
    required this.onToggleVideo,
    required this.onLeave,
    this.screenSharing = false,
    this.onToggleScreenShare,
    this.extraControls,
  });
  final bool audioEnabled, videoEnabled, screenSharing;
  final VoidCallback onToggleAudio, onToggleVideo, onLeave;
  final VoidCallback? onToggleScreenShare;
  final Widget? extraControls;
  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        IconButton(
          isSelected: audioEnabled,
          tooltip: audioEnabled
              ? t('call.aria.mute', defaultValue: 'Mute microphone')
              : t('call.aria.unmute', defaultValue: 'Unmute microphone'),
          onPressed: onToggleAudio,
          icon: Icon(audioEnabled ? Icons.mic : Icons.mic_off),
        ),
        IconButton(
          isSelected: videoEnabled,
          tooltip: videoEnabled
              ? t('call.aria.stopVideo', defaultValue: 'Stop video')
              : t('call.aria.startVideo', defaultValue: 'Start video'),
          onPressed: onToggleVideo,
          icon: Icon(videoEnabled ? Icons.videocam : Icons.videocam_off),
        ),
        if (onToggleScreenShare != null)
          IconButton(
            isSelected: screenSharing,
            tooltip: screenSharing
                ? t('call.aria.stopSharing', defaultValue: 'Stop sharing')
                : t('call.aria.share', defaultValue: 'Share screen'),
            onPressed: onToggleScreenShare,
            icon: Icon(
              screenSharing ? Icons.stop_screen_share : Icons.screen_share,
            ),
          ),
        ?extraControls,
        FilledButton.icon(
          style: FilledButton.styleFrom(
            backgroundColor: colors.error,
            foregroundColor: colors.onError,
          ),
          onPressed: onLeave,
          icon: const Icon(Icons.call_end),
          label: Text(t('call.leave', defaultValue: 'Leave')),
        ),
      ],
    );
  }
}
