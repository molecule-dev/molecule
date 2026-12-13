/**
 * Pull-to-refresh gesture controller and Angular component for molecule.dev.
 *
 * @example
 * ```ts
 * import { Component } from '@angular/core'
 * import { PullToRefresh } from '@molecule/app-pull-to-refresh-angular'
 *
 * @Component({
 *   selector: 'app-inbox',
 *   standalone: true,
 *   imports: [PullToRefresh],
 *   template: `<div mol-pull-to-refresh [onRefresh]="reload"><div>Inbox</div></div>`,
 * })
 * export class InboxComponent {
 *   readonly reload = async (): Promise<void> => {}
 * }
 * ```
 *
 * @module
 */

export * from './app-pull-to-refresh.component.js'
export * from './controller.js'
export * from './types.js'
