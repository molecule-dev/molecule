import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'mini_charts.dart';
import 'grids.dart';

class _Panel extends StatelessWidget {
  const _Panel(this.children, {this.onTap, this.color});
  final List<Widget> children;
  final VoidCallback? onTap;
  final Color? color;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final content = Padding(
      padding: EdgeInsets.all(theme.gap),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: theme.smallGap,
        children: children,
      ),
    );
    return Card(
      color: color,
      child: onTap == null
          ? content
          : Semantics(
              button: true,
              child: InkWell(onTap: onTap, child: content),
            ),
    );
  }
}

enum SocialChannel { twitter, github, linkedin, mastodon, website }

String resolveSocialHref(SocialChannel channel, String value) {
  final raw = value.trim();
  if (RegExp('^https?://', caseSensitive: false).hasMatch(raw)) return raw;
  final handle = raw.replaceFirst(RegExp('^@'), '');
  final parts = handle.split('@');
  return switch (channel) {
    SocialChannel.twitter => 'https://twitter.com/$handle',
    SocialChannel.github => 'https://github.com/$handle',
    SocialChannel.linkedin => 'https://www.linkedin.com/in/$handle',
    SocialChannel.mastodon =>
      parts.length == 2
          ? 'https://${parts.last}/@${parts.first}'
          : 'https://mastodon.social/@$handle',
    SocialChannel.website => 'https://${raw.replaceFirst(RegExp('^/+'), '')}',
  };
}

class AuthorBioCard extends StatelessWidget {
  const AuthorBioCard({
    super.key,
    required this.name,
    required this.onNavigate,
    this.avatar,
    this.bio,
    this.href,
    this.socials = const {},
    this.full = false,
    this.following = false,
    this.onFollow,
  });
  final String name;
  final String? bio, href;
  final ImageProvider? avatar;
  final Map<SocialChannel, String> socials;
  final bool full, following;
  final ValueChanged<bool>? onFollow;
  final ValueChanged<String> onNavigate;
  @override
  Widget build(BuildContext context) {
    final heading = Text(name, style: Theme.of(context).textTheme.titleMedium);
    final avatarView = CircleAvatar(
      foregroundImage: avatar,
      child: Text(name.characters.take(1).toString()),
    );
    final info = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: full
          ? CrossAxisAlignment.center
          : CrossAxisAlignment.start,
      children: [
        if (href == null)
          heading
        else
          TextButton(onPressed: () => onNavigate(href!), child: heading),
        if (bio != null) Text(bio!),
        Wrap(
          children: [
            for (final entry in socials.entries)
              if (entry.value.trim().isNotEmpty) _link(entry.key, entry.value),
            if (onFollow != null)
              Semantics(
                toggled: following,
                child: FilledButton(
                  onPressed: () => onFollow!(!following),
                  child: Text(
                    following
                        ? t(
                            'authorBioCard.following',
                            defaultValue: 'Following',
                          )
                        : t('authorBioCard.follow', defaultValue: 'Follow'),
                  ),
                ),
              ),
          ],
        ),
      ],
    );
    return _Panel([
      if (full) ...[
        Center(child: avatarView),
        Center(child: info),
      ] else
        Row(
          spacing: MoleculeTheme.of(context).gap,
          children: [
            avatarView,
            Expanded(child: info),
          ],
        ),
    ]);
  }

  Widget _link(SocialChannel channel, String value) {
    final key = 'authorBioCard.social.${channel.name}';
    final label = t(
      '$key.label',
      defaultValue: switch (channel) {
        SocialChannel.twitter => 'Twitter',
        SocialChannel.github => 'GitHub',
        SocialChannel.linkedin => 'LinkedIn',
        SocialChannel.mastodon => 'Mastodon',
        SocialChannel.website => 'Website',
      },
    );
    return Semantics(
      link: true,
      label: t(
        key,
        values: {'name': name},
        defaultValue: channel == SocialChannel.website
            ? "$name's website"
            : '$name on $label',
      ),
      child: TextButton(
        onPressed: () => onNavigate(resolveSocialHref(channel, value)),
        child: ExcludeSemantics(child: Text(label)),
      ),
    );
  }
}

class RelatedItemsCard<T> extends StatelessWidget {
  const RelatedItemsCard({
    super.key,
    required this.title,
    required this.items,
    required this.renderItem,
    this.onItemClick,
    this.emptyState,
    this.icon,
    this.headerActions,
    this.onViewAll,
  });
  final Widget title;
  final Widget? icon, headerActions, emptyState;
  final List<T> items;
  final Widget Function(T, int) renderItem;
  final void Function(T, int)? onItemClick;
  final VoidCallback? onViewAll;
  @override
  Widget build(BuildContext context) => _Panel([
    Row(
      children: [
        ?icon,
        Expanded(child: Semantics(header: true, child: title)),
        ?headerActions,
        if (onViewAll != null)
          TextButton(
            onPressed: onViewAll,
            child: Text(
              t('relatedItemsCard.viewAll', defaultValue: 'View all'),
            ),
          ),
      ],
    ),
    if (items.isEmpty && emptyState != null) emptyState!,
    for (final (index, item) in items.indexed)
      if (onItemClick == null)
        renderItem(item, index)
      else
        Semantics(
          button: true,
          child: InkWell(
            onTap: () => onItemClick!(item, index),
            child: renderItem(item, index),
          ),
        ),
  ]);
}

enum IntegrationStatus { connected, disconnected, pending, error }

class IntegrationCard extends StatelessWidget {
  const IntegrationCard({
    super.key,
    required this.title,
    this.description,
    this.icon,
    this.action,
    this.status = IntegrationStatus.disconnected,
    this.cta = false,
  });
  final Widget title;
  final Widget? description, icon, action;
  final IntegrationStatus status;
  final bool cta;
  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final label = t(
      'integrationCard.status.${status.name}',
      defaultValue: switch (status) {
        IntegrationStatus.connected => 'Connected',
        IntegrationStatus.disconnected => 'Not connected',
        IntegrationStatus.pending => 'Connecting…',
        IntegrationStatus.error => 'Error',
      },
    );
    return _Panel([
      Row(
        children: [
          ?icon,
          Expanded(child: Semantics(header: true, child: title)),
        ],
      ),
      ?description,
      Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: MoleculeTheme.of(context).gap,
        children: [
          Semantics(
            liveRegion: true,
            child: Text(
              label,
              style: Theme.of(context).textTheme.labelMedium?.copyWith(
                color: status == IntegrationStatus.error ? scheme.error : null,
              ),
            ),
          ),
          ?action,
        ],
      ),
    ], color: cta ? scheme.primaryContainer : null);
  }
}

class NoteCard extends StatelessWidget {
  const NoteCard({
    super.key,
    required this.body,
    this.title,
    this.color,
    this.pinned = false,
    this.modifiedAt,
    this.actions,
    this.onTap,
  });
  final Widget body;
  final Widget? title, modifiedAt, actions;
  final Color? color;
  final bool pinned;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) => _Panel(
    [
      if (pinned || title != null)
        Row(
          children: [
            if (pinned)
              Icon(
                Icons.push_pin,
                semanticLabel: t('noteCard.pinned', defaultValue: 'Pinned'),
              ),
            if (title != null)
              Expanded(child: Semantics(header: true, child: title)),
          ],
        ),
      body,
      if (modifiedAt != null || actions != null)
        Wrap(children: [?modifiedAt, ?actions]),
    ],
    color: color,
    onTap: onTap,
  );
}

class VendorCard extends StatelessWidget {
  const VendorCard({
    super.key,
    required this.name,
    this.logo,
    this.description,
    this.rating,
    this.reviewCount,
    this.memberSince,
    this.badges,
    this.actions,
    this.onTap,
  });
  final Widget name;
  final ImageProvider? logo;
  final Widget? description, memberSince, badges, actions;
  final num? rating;
  final int? reviewCount;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) => _Panel([
    ListTile(
      contentPadding: EdgeInsets.zero,
      leading: CircleAvatar(
        foregroundImage: logo,
        child: const Icon(Icons.store),
      ),
      title: name,
      subtitle: description,
    ),
    Wrap(
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        if (rating != null) ...[
          Icon(
            Icons.star,
            semanticLabel: t('vendorCard.rating', defaultValue: 'Rating'),
          ),
          Text(rating!.toStringAsFixed(1)),
          if (reviewCount != null) Text('($reviewCount)'),
        ],
        ?memberSince,
        ?badges,
      ],
    ),
    ?actions,
  ], onTap: onTap);
}

enum WeatherAlertLevel { watch, warning, emergency }

typedef WeatherTracePoint = ({String hour, num temperature});

class WeatherCard extends StatelessWidget {
  const WeatherCard({
    super.key,
    required this.locationName,
    required this.temperature,
    this.region,
    this.feelsLike,
    this.high,
    this.low,
    this.condition,
    this.conditionIcon = Icons.cloud,
    this.alertLevel,
    this.alertLabel,
    this.updatedLabel,
    this.unit = '°F',
    this.eyebrow,
    this.trace = const [],
    this.feelsLikeLabel,
    this.highLowLabel,
  });
  final String locationName, unit;
  final String? region, condition;
  final num temperature;
  final num? feelsLike, high, low;
  final IconData conditionIcon;
  final WeatherAlertLevel? alertLevel;
  final Widget? alertLabel, updatedLabel, eyebrow, feelsLikeLabel, highLowLabel;
  final List<WeatherTracePoint> trace;
  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    String degrees(num n) => '${(n + .5).floor()}$unit';
    return _Panel([
      ?eyebrow,
      Semantics(header: true, child: Text([locationName, ?region].join(', '))),
      if (alertLevel != null)
        Semantics(
          liveRegion: true,
          child: Chip(
            backgroundColor: switch (alertLevel!) {
              WeatherAlertLevel.watch => scheme.secondaryContainer,
              WeatherAlertLevel.warning => scheme.tertiaryContainer,
              WeatherAlertLevel.emergency => scheme.errorContainer,
            },
            label:
                alertLabel ??
                Text(
                  t(
                    'weatherCard.${alertLevel!.name}',
                    defaultValue: alertLevel!.name,
                  ),
                ),
          ),
        ),
      Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: MoleculeTheme.of(context).gap,
        children: [
          Text(
            degrees(temperature),
            style: Theme.of(context).textTheme.displayMedium,
          ),
          Icon(conditionIcon),
          if (condition != null) Text(condition!),
        ],
      ),
      Wrap(
        spacing: MoleculeTheme.of(context).smallGap,
        children: [
          if (feelsLikeLabel != null)
            feelsLikeLabel!
          else if (feelsLike != null)
            Text(
              t(
                'weatherCard.feelsLike',
                values: {'temperature': degrees(feelsLike!)},
                defaultValue: 'Feels like ${degrees(feelsLike!)}',
              ),
            ),
          if (highLowLabel != null)
            highLowLabel!
          else ...[
            if (high != null) Text('↑ ${degrees(high!)}'),
            if (low != null) Text('↓ ${degrees(low!)}'),
          ],
          ?updatedLabel,
        ],
      ),
      if (trace.isNotEmpty)
        Sparkline(
          [for (final p in trace) p.temperature],
          semanticLabel: trace
              .map((p) => '${p.hour} ${degrees(p.temperature)}')
              .join(', '),
        ),
    ]);
  }
}

typedef ListingValue = ({bool pressed, int count});

class ListingToggle extends StatefulWidget {
  const ListingToggle({
    super.key,
    required this.value,
    required this.commit,
    required this.activeLabel,
    required this.inactiveLabel,
    this.onError,
  });
  final ListingValue value;
  final Future<ListingValue> Function(bool) commit;
  final String activeLabel, inactiveLabel;
  final ValueChanged<Object>? onError;
  @override
  State<ListingToggle> createState() => _ListingToggleState();
}

class _ListingToggleState extends State<ListingToggle> {
  late ListingValue shown = widget.value;
  bool pending = false;
  int generation = 0;
  @override
  void didUpdateWidget(ListingToggle oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.value != widget.value) {
      generation++;
      pending = false;
      shown = widget.value;
    }
  }

  Future<void> toggle() async {
    final before = shown;
    final ticket = ++generation;
    final next = !shown.pressed;
    setState(() {
      pending = true;
      final count = before.count + (next ? 1 : -1);
      shown = (pressed: next, count: count < 0 ? 0 : count);
    });
    try {
      final saved = await widget.commit(next);
      if (mounted && ticket == generation)
        setState(() {
          shown = saved;
          pending = false;
        });
    } catch (error) {
      if (!mounted || ticket != generation) return;
      setState(() {
        shown = before;
        pending = false;
      });
      widget.onError?.call(error);
    }
  }

  @override
  Widget build(BuildContext context) => Semantics(
    toggled: shown.pressed,
    liveRegion: true,
    child: FilledButton(
      onPressed: pending ? null : toggle,
      child: Text(
        '${shown.pressed ? widget.activeLabel : widget.inactiveLabel} ${shown.count}',
      ),
    ),
  );
}

class ListingCard extends StatelessWidget {
  const ListingCard({
    super.key,
    required this.children,
    this.toggle,
    this.onTap,
  });
  final List<Widget> children;
  final ListingToggle? toggle;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) =>
      _Panel([...children, ?toggle], onTap: onTap);
}

class ListingCardMedia extends StatelessWidget {
  const ListingCardMedia({
    super.key,
    this.image,
    this.alt,
    this.child,
    this.aspect = 4 / 3,
    this.overlay,
  }) : assert(aspect > 0);
  final ImageProvider? image;
  final String? alt;
  final Widget? child, overlay;
  final double aspect;
  @override
  Widget build(BuildContext context) => AspectRatio(
    aspectRatio: aspect,
    child: Stack(
      fit: StackFit.expand,
      children: [
        if (image != null)
          Image(image: image!, semanticLabel: alt, fit: BoxFit.cover),
        ?child,
        ?overlay,
      ],
    ),
  );
}

class ListingCardBody extends StatelessWidget {
  const ListingCardBody({
    super.key,
    required this.title,
    this.subtitle,
    this.price,
    this.meta,
  });
  final Widget title;
  final Widget? subtitle, price, meta;
  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Semantics(header: true, child: title),
      ?subtitle,
      ?price,
      ?meta,
    ],
  );
}

class ListingCardActions extends StatelessWidget {
  const ListingCardActions({
    super.key,
    required this.children,
    this.stacked = false,
  });
  final List<Widget> children;
  final bool stacked;
  @override
  Widget build(BuildContext context) => stacked
      ? Column(
          mainAxisSize: MainAxisSize.min,
          spacing: MoleculeTheme.of(context).smallGap,
          children: children,
        )
      : Wrap(spacing: MoleculeTheme.of(context).smallGap, children: children);
}

typedef ListingGrid = CardGrid;
