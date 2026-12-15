import type { BrowserWindow } from 'electron'
import { Channels } from '../../shared/channels'
import { emit, type InvokeHandlers } from './result'
import UpdateManager from '../managers/UpdateManager'

export function updateHandlers() {
  return {
    // The status lives in main; a renderer that reloads asks for it instead of waiting for the
    // next change.
    [Channels.UPDATE_GET_STATUS]: async () => UpdateManager.getStatus(),
    [Channels.UPDATE_INSTALL]: async () => UpdateManager.install()
  } satisfies Partial<InvokeHandlers>
}

/** Forwards every status change to the window, and starts checking (a no-op the second time). */
export function watchUpdates(mainWindow: BrowserWindow): void {
  UpdateManager.onStatusChange((status) => emit(mainWindow, Channels.UPDATE_STATUS_CHANGED, status))
  UpdateManager.start()
}
