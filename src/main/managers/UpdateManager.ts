import { app } from 'electron'
import { autoUpdater } from 'electron-updater'
import LaunchManager from './LaunchManager'
import Logger from '../utils/Logger'
import { ERROR_CODE } from '../../shared/errorCodes'
import { LauncherError } from '../../shared/LauncherError'
import type { UpdateStatus } from '../../shared/ipcContract'

const logger = Logger.getLogger('UpdateManager')

/** A launcher left open for days still finds a release, without asking GitHub every minute. */
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000

/**
 * The launcher's own updates (ADR-0017): electron-updater reads `latest.yml` from the latest
 * GitHub release, downloads the installer in the background and installs it on quit, or at
 * once when the player asks for it from the title bar.
 *
 * The installer is not signed, so electron-updater checks only the sha512 that `latest.yml`
 * lists: it proves the download is the file that was published, not who published it.
 */
class UpdateManager {
    private static status: UpdateStatus = { state: 'idle' }
    private static listener: ((status: UpdateStatus) => void) | null = null
    private static timer: NodeJS.Timeout | null = null

    static getStatus(): UpdateStatus {
        return this.status
    }

    /** One listener, replaced on every call: the window's IPC registers it again on macOS' `activate`. */
    static onStatusChange(listener: (status: UpdateStatus) => void): void {
        this.listener = listener
    }

    private static setStatus(status: UpdateStatus): void {
        this.status = status
        this.listener?.(status)
    }

    /**
     * Checks now and every few hours. Idempotent. A development build has no `app-update.yml`
     * and nothing to update, so it never checks.
     */
    static start(): void {
        if (this.timer) return
        if (!app.isPackaged) {
            logger.info('Auto-update disabled: not a packaged build')
            return
        }

        autoUpdater.logger = logger
        autoUpdater.autoDownload = true
        autoUpdater.autoInstallOnAppQuit = true

        autoUpdater.on('update-available', (info) => {
            this.setStatus({ state: 'downloading', version: info.version, percent: 0 })
        })
        autoUpdater.on('download-progress', (progress) => {
            const version = this.status.state === 'idle' ? '' : this.status.version
            this.setStatus({ state: 'downloading', version, percent: Math.floor(progress.percent) })
        })
        autoUpdater.on('update-downloaded', (info) => {
            logger.info(`Update ${info.version} downloaded, installs on quit`)
            this.setStatus({ state: 'ready', version: info.version })
        })
        // A failed check or download is retried at the next interval. A finished download is
        // kept: it is on disk, and still installs.
        autoUpdater.on('error', (err) => {
            logger.warn('Update check or download failed', err)
            if (this.status.state === 'downloading') this.setStatus({ state: 'idle' })
        })

        void this.check()
        this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS)
    }

    private static async check(): Promise<void> {
        // One release at a time: a newer one is picked up after this one is installed.
        if (this.status.state !== 'idle') return
        try {
            await autoUpdater.checkForUpdates()
        } catch {
            // Already logged by the 'error' listener, which electron-updater calls as well.
        }
    }

    /**
     * Quits and runs the downloaded installer silently, which starts the launcher again. A game
     * already running is not touched: it was spawned detached (ADR-0013). A launch still being
     * prepared would be cut halfway, so it is refused instead.
     *
     * @throws {LauncherError} UPDATE_NOT_READY or UPDATE_BLOCKED_BY_LAUNCH
     */
    static install(): void {
        if (this.status.state !== 'ready') {
            throw new LauncherError(ERROR_CODE.UPDATE_NOT_READY, 'No hay ninguna actualizacion lista para instalar.')
        }
        if (LaunchManager.launchInProgress) {
            throw new LauncherError(
                ERROR_CODE.UPDATE_BLOCKED_BY_LAUNCH,
                'Espera a que el juego termine de prepararse para actualizar el launcher.'
            )
        }

        logger.info(`Installing update ${this.status.version}`)
        autoUpdater.quitAndInstall(true, true)
    }
}

export default UpdateManager
