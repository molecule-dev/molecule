import { Component } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

import type {
  ImageGalleryEditorCounterProps,
  ImageGalleryEditorDropZoneHintProps,
  ImageGalleryEditorDropZoneTitleProps,
  ImageGalleryEditorHeaderProps,
  ImageGalleryEditorStatusProps,
} from './types.js'

/** Heading and photo counter row in a composed gallery. */
@Component({
  selector: 'div[mol-image-gallery-editor-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class ImageGalleryEditorHeader implements ImageGalleryEditorHeaderProps {
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string

  /** Classes for the heading and photo counter row. */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'end', justify: 'between' }), cm.sp('mb', 6), this.className)
  }
}

/** Photo count in a composed gallery. */
@Component({
  selector: 'span[mol-image-gallery-editor-counter]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class ImageGalleryEditorCounter implements ImageGalleryEditorCounterProps {
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string

  /** Classes for the photo count. */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(
      cm.textSize('xs'),
      cm.fontWeight('bold'),
      cm.textMuted,
      cm.uppercase,
      cm.trackingWide,
      this.className,
    )
  }
}

/** Drop zone heading in a composed gallery. */
@Component({
  selector: 'p[mol-image-gallery-editor-drop-zone-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class ImageGalleryEditorDropZoneTitle implements ImageGalleryEditorDropZoneTitleProps {
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string

  /** Classes for the drop zone heading. */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.fontWeight('bold'), this.className)
  }
}

/** Drop zone instructions in a composed gallery. */
@Component({
  selector: 'p[mol-image-gallery-editor-drop-zone-hint]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class ImageGalleryEditorDropZoneHint implements ImageGalleryEditorDropZoneHintProps {
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string

  /** Classes for the drop zone instructions. */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mt', 1), this.className)
  }
}

/** Gallery status message in a composed gallery. */
@Component({
  selector: 'p[mol-image-gallery-editor-status]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class ImageGalleryEditorStatus implements ImageGalleryEditorStatusProps {
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string

  /** Classes for the gallery status message. */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.sp('mt', 3), cm.textSize('xs'), cm.textMuted, this.className)
  }
}
