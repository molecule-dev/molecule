import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

const galleryBond = Bond<GalleryProvider>('gallery');

class GalleryItem {
  const GalleryItem({
    required this.src,
    required this.width,
    required this.height,
    this.thumbnail,
    this.alt,
    this.caption,
  }) : assert(width > 0 && height > 0);
  final ImageProvider src;
  final ImageProvider? thumbnail;
  final double width, height;
  final String? alt;
  final Widget? caption;
}

class GalleryOptions {
  const GalleryOptions({
    required this.items,
    this.startIndex = 0,
    this.showThumbnails = false,
    bool? showCounter,
    bool? zoomable,
    this.onClose,
    this.onIndexChange,
  }) : counterOverride = showCounter,
       zoomOverride = zoomable;
  final List<GalleryItem> items;
  final int startIndex;
  final bool showThumbnails;
  final bool? counterOverride, zoomOverride;
  bool get showCounter => counterOverride ?? true;
  bool get zoomable => zoomOverride ?? true;
  final VoidCallback? onClose;
  final ValueChanged<int>? onIndexChange;
}

abstract interface class GalleryProvider {
  GalleryInstance createGallery(BuildContext context, GalleryOptions options);
}

class FlutterGallery implements GalleryProvider {
  const FlutterGallery();
  @override
  GalleryInstance createGallery(BuildContext context, GalleryOptions options) =>
      GalleryInstance._(context, options);
}

class GalleryInstance {
  GalleryInstance._(this._context, this.options)
    : _index = ValueNotifier(
        options.items.isEmpty
            ? 0
            : options.startIndex.clamp(0, options.items.length - 1),
      );
  final BuildContext _context;
  final GalleryOptions options;
  final ValueNotifier<int> _index;
  DialogRoute<void>? _route;
  int getCurrentIndex() => _index.value;
  void goTo(int index) {
    if (index < 0 || index >= options.items.length || index == _index.value)
      return;
    _index.value = index;
    options.onIndexChange?.call(index);
  }

  void next() => goTo(
    _route == null
        ? _index.value + 1
        : (_index.value + 1) % options.items.length,
  );
  void previous() => goTo(
    _route == null
        ? _index.value - 1
        : (_index.value - 1) % options.items.length,
  );
  void close() {
    final route = _route;
    if (route == null) {
      options.onClose?.call();
      return;
    }
    if (route.isActive) route.navigator!.removeRoute(route);
  }

  void open([int? index]) {
    if (options.items.isEmpty || !_context.mounted) return;
    if (index != null) goTo(index);
    if (_route != null) return;
    final route = DialogRoute<void>(
      context: _context,
      builder: (context) => ValueListenableBuilder(
        valueListenable: _index,
        builder: (context, i, _) => PhotoLightbox(
          options: options,
          index: i,
          onIndexChange: goTo,
          onClose: close,
        ),
      ),
    );
    _route = route;
    Navigator.of(_context).push(route).whenComplete(() {
      _route = null;
      options.onClose?.call();
    });
  }
}

class PhotoLightbox extends StatelessWidget {
  const PhotoLightbox({
    super.key,
    required this.options,
    required this.index,
    required this.onIndexChange,
    required this.onClose,
  });
  final GalleryOptions options;
  final int index;
  final ValueChanged<int> onIndexChange;
  final VoidCallback onClose;
  @override
  Widget build(BuildContext context) {
    final total = options.items.length;
    if (total == 0) return const SizedBox.shrink();
    final active = index % total, item = options.items[active];
    void previous() => onIndexChange((active - 1) % total);
    void next() => onIndexChange((active + 1) % total);
    final image = Image(
      image: item.src,
      fit: BoxFit.contain,
      width: item.width,
      height: item.height,
      semanticLabel:
          item.alt ??
          t(
            'lightbox.image',
            values: {'index': active + 1},
            defaultValue: 'Image {{index}}',
          ),
    );
    return Dialog.fullscreen(
      child: SafeArea(
        child: CallbackShortcuts(
          bindings: {
            const SingleActivator(LogicalKeyboardKey.arrowLeft): previous,
            const SingleActivator(LogicalKeyboardKey.arrowRight): next,
            const SingleActivator(LogicalKeyboardKey.escape): onClose,
          },
          child: Focus(
            autofocus: true,
            child: Column(
              children: [
                Row(
                  children: [
                    if (options.showCounter)
                      Expanded(
                        child: Semantics(
                          liveRegion: true,
                          label: t(
                            'lightbox.counter',
                            values: {'index': active + 1, 'total': total},
                            defaultValue: 'Image {{index}} of {{total}}',
                          ),
                          child: Center(child: Text('${active + 1} / $total')),
                        ),
                      )
                    else
                      const Spacer(),
                    IconButton(
                      tooltip: t('lightbox.close', defaultValue: 'Close'),
                      onPressed: onClose,
                      icon: const Icon(Icons.close),
                    ),
                  ],
                ),
                Expanded(
                  child: Row(
                    children: [
                      if (total > 1)
                        IconButton(
                          tooltip: t(
                            'lightbox.previous',
                            defaultValue: 'Previous',
                          ),
                          onPressed: previous,
                          icon: const Icon(Icons.chevron_left),
                        ),
                      Expanded(
                        child: Center(
                          child: options.zoomable
                              ? InteractiveViewer(
                                  key: ValueKey(active),
                                  child: image,
                                )
                              : image,
                        ),
                      ),
                      if (total > 1)
                        IconButton(
                          tooltip: t('lightbox.next', defaultValue: 'Next'),
                          onPressed: next,
                          icon: const Icon(Icons.chevron_right),
                        ),
                    ],
                  ),
                ),
                ?item.caption,
                if (options.showThumbnails)
                  _Thumbnails(
                    items: options.items,
                    active: active,
                    onSelect: onIndexChange,
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Thumbnails extends StatelessWidget {
  const _Thumbnails({
    required this.items,
    required this.active,
    required this.onSelect,
    this.overflow = 0,
  });
  final List<GalleryItem> items;
  final int active, overflow;
  final ValueChanged<int> onSelect;
  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    scrollDirection: Axis.horizontal,
    child: Row(
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        for (final (index, item) in items.indexed)
          Semantics(
            selected: index == active,
            button: true,
            child: InkWell(
              onTap: () => onSelect(index),
              child: Container(
                width: kMinInteractiveDimension,
                height: kMinInteractiveDimension,
                foregroundDecoration: index == active
                    ? BoxDecoration(
                        border: Border.all(
                          color: Theme.of(context).colorScheme.primary,
                        ),
                      )
                    : null,
                child: Image(
                  image: item.thumbnail ?? item.src,
                  fit: BoxFit.cover,
                  semanticLabel:
                      item.alt ??
                      t(
                        'imageGallery.image',
                        values: {'number': index + 1},
                        defaultValue: 'Image {{number}}',
                      ),
                ),
              ),
            ),
          ),
        if (overflow > 0)
          Text(
            t(
              'imageGallery.overflow.more',
              count: overflow,
              values: {'count': overflow},
              defaultValue: '+{{count}}',
            ),
          ),
      ],
    ),
  );
}

class ImageGallery extends StatefulWidget {
  const ImageGallery({
    super.key,
    required this.images,
    this.selectedIndex,
    this.onSelect,
    this.maxThumbnails = 4,
  }) : assert(maxThumbnails >= 0);
  final List<GalleryItem> images;
  final int? selectedIndex;
  final ValueChanged<int>? onSelect;
  final int maxThumbnails;
  @override
  State<ImageGallery> createState() => _ImageGalleryState();
}

class _ImageGalleryState extends State<ImageGallery> {
  int selection = 0;
  @override
  Widget build(BuildContext context) {
    final images = widget.images;
    if (images.isEmpty) return const SizedBox.shrink();
    final index = (widget.selectedIndex ?? selection).clamp(
      0,
      images.length - 1,
    );
    final visible = images.take(widget.maxThumbnails).toList();
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        Flexible(
          child: Image(
            image: images[index].src,
            fit: BoxFit.contain,
            semanticLabel:
                images[index].alt ??
                t(
                  'imageGallery.image',
                  values: {'number': index + 1},
                  defaultValue: 'Image {{number}}',
                ),
          ),
        ),
        if (images.length > 1)
          _Thumbnails(
            items: visible,
            active: index,
            overflow: images.length - visible.length,
            onSelect: (i) {
              if (widget.selectedIndex == null) setState(() => selection = i);
              widget.onSelect?.call(i);
            },
          ),
      ],
    );
  }
}

class Carousel extends StatefulWidget {
  const Carousel({
    super.key,
    required this.children,
    this.index,
    this.onChange,
    this.showArrows = true,
    this.showDots = true,
    this.autoplay = Duration.zero,
    this.pauseOnHover = true,
    this.loop = true,
  });
  final List<Widget> children;
  final int? index;
  final ValueChanged<int>? onChange;
  final bool showArrows, showDots, pauseOnHover, loop;
  final Duration autoplay;
  @override
  State<Carousel> createState() => _CarouselState();
}

class _CarouselState extends State<Carousel> {
  Timer? timer;
  int internal = 0;
  bool hover = false;
  int get count => widget.children.length;
  int get active =>
      count == 0 ? 0 : (widget.index ?? internal).clamp(0, count - 1);
  void move(int i) {
    if (count == 0) return;
    final next = widget.loop ? i % count : i.clamp(0, count - 1);
    if (active == next) return;
    if (widget.index == null) setState(() => internal = next);
    schedule();
    widget.onChange?.call(next);
  }

  void schedule() {
    timer?.cancel();
    if (count > 1 &&
        widget.autoplay > Duration.zero &&
        !(hover && widget.pauseOnHover) &&
        (widget.loop || active < count - 1)) {
      timer = Timer(widget.autoplay, () => move(active + 1));
    }
  }

  @override
  void initState() {
    super.initState();
    schedule();
  }

  @override
  void didUpdateWidget(Carousel oldWidget) {
    super.didUpdateWidget(oldWidget);
    schedule();
  }

  @override
  void dispose() {
    timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (count == 0) return const SizedBox.shrink();
    return MouseRegion(
      onEnter: (_) {
        hover = true;
        schedule();
      },
      onExit: (_) {
        hover = false;
        schedule();
      },
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Flexible(
            child: Row(
              children: [
                if (widget.showArrows && count > 1)
                  IconButton(
                    tooltip: t('carousel.previous', defaultValue: 'Previous'),
                    onPressed: widget.loop || active > 0
                        ? () => move(active - 1)
                        : null,
                    icon: const Icon(Icons.chevron_left),
                  ),
                Expanded(
                  child: GestureDetector(
                    onHorizontalDragEnd: (details) {
                      final velocity = details.primaryVelocity ?? 0;
                      if (velocity != 0) move(active + (velocity < 0 ? 1 : -1));
                    },
                    child: widget.children[active],
                  ),
                ),
                if (widget.showArrows && count > 1)
                  IconButton(
                    tooltip: t('carousel.next', defaultValue: 'Next'),
                    onPressed: widget.loop || active < count - 1
                        ? () => move(active + 1)
                        : null,
                    icon: const Icon(Icons.chevron_right),
                  ),
              ],
            ),
          ),
          if (widget.showDots && count > 1)
            Wrap(
              children: [
                for (int i = 0; i < count; i++)
                  IconButton(
                    isSelected: active == i,
                    tooltip: t(
                      'carousel.goToSlide',
                      values: {'index': i + 1},
                      defaultValue: 'Go to slide {{index}}',
                    ),
                    onPressed: () => move(i),
                    icon: Icon(
                      active == i ? Icons.circle : Icons.circle_outlined,
                    ),
                  ),
              ],
            ),
        ],
      ),
    );
  }
}
