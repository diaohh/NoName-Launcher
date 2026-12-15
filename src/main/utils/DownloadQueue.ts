import fs from 'fs/promises'
import { downloadFile, type Asset } from 'helios-core/dl'
import { ERROR_CODE } from '../../shared/errorCodes'
import { LauncherError } from '../../shared/LauncherError'
import Logger from './Logger'

const logger = Logger.getLogger('DownloadQueue')

/** What helios' own `downloadQueue` ran with, and what Mojang's CDN has always taken. */
export const DEFAULT_CONCURRENCY = 15

/** One try and five retries: 1 + 2 + 4 + 8 + 16 s of backoff, about half a minute. */
export const MAX_ATTEMPTS = 6
const BASE_DELAY_MS = 1000
const MAX_DELAY_MS = 30 * 1000
/** A `Retry-After` longer than this is not waited out: the player would think it hung. */
const MAX_RETRY_AFTER_MS = 60 * 1000

export interface DownloadOptions {
    /** Files in flight at once. */
    concurrency?: number
    /** How a retry waits. Only tests replace it. */
    wait?: (ms: number) => Promise<void>
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * The response got attached to the error, if any. helios lets got's `HTTPError` through
 * untouched, and got is deliberately not a dependency of ours, so it is read by shape.
 */
function responseOf(err: unknown): object | null {
    if (typeof err !== 'object' || err === null || !('response' in err)) return null
    const response = err.response
    return typeof response === 'object' && response !== null ? response : null
}

/** The HTTP status a download failed with, or null when it failed without an answer. */
export function httpStatusOf(err: unknown): number | null {
    const response = responseOf(err)
    if (!response || !('statusCode' in response)) return null
    return typeof response.statusCode === 'number' ? response.statusCode : null
}

/** `Retry-After` in milliseconds, as seconds or as an HTTP date. */
function retryAfterMs(err: unknown): number | null {
    const response = responseOf(err)
    if (!response || !('headers' in response)) return null
    const headers = response.headers
    if (typeof headers !== 'object' || headers === null || !('retry-after' in headers)) return null

    const value = headers['retry-after']
    if (typeof value !== 'string' || value.trim() === '') return null

    const seconds = Number(value)
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()
    return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS) : null
}

/**
 * The answers that mean "not now" rather than "not this": too many requests, a timeout, a
 * server error. A 404 or a 403 is the same on every retry.
 */
export function isRetryableStatus(status: number): boolean {
    return status === 429 || status === 408 || status >= 500
}

function retryDelayMs(attempt: number, retryAfter: number | null): number {
    if (retryAfter != null) return retryAfter
    const backoff = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS)
    // Every worker hits a rate limit at the same moment; without jitter they would all come
    // back at the same moment too.
    return Math.round(backoff * (0.75 + Math.random() * 0.5))
}

/** A failure as the player reads it. The original stays as the cause, and in the log. */
function toLauncherError(err: unknown, asset: Asset): LauncherError {
    if (err instanceof LauncherError) return err

    const status = httpStatusOf(err)
    if (status === 429) {
        return new LauncherError(
            ERROR_CODE.DOWNLOAD_RATE_LIMITED,
            'El servidor de descargas esta recibiendo demasiadas peticiones. Espera unos minutos y vuelve a ' +
            'intentarlo: lo que ya se descargo se conserva.',
            err
        )
    }
    if (status != null) {
        return new LauncherError(
            ERROR_CODE.DOWNLOAD_FAILED,
            `El servidor respondio con un error (HTTP ${status}) al descargar ${asset.id}. Intentalo de nuevo mas tarde.`,
            err
        )
    }
    // Node's own filesystem errors carry the call that failed.
    if (typeof err === 'object' && err !== null && 'syscall' in err && !('response' in err)) {
        const network = 'code' in err && typeof err.code === 'string' && /^E(CONN|AI_|NOTFOUND|TIMEDOUT|HOSTUNREACH|NETUNREACH|PIPE)/.test(err.code)
        if (!network) {
            return new LauncherError(
                ERROR_CODE.DOWNLOAD_FAILED,
                `No se ha podido guardar ${asset.id} en el disco. Comprueba que hay espacio libre y que ningun ` +
                'programa lo tiene abierto.',
                err
            )
        }
    }
    return new LauncherError(
        ERROR_CODE.DOWNLOAD_FAILED,
        `No se ha podido descargar ${asset.id}. Comprueba tu conexion e intentalo de nuevo.`,
        err
    )
}

/**
 * Downloads one file, retrying the answers that mean "not now".
 *
 * helios' `downloadFile` only retries a request that got no answer at all: a 429 or a 503
 * failed the whole launch at once, which is what a large modpack on a rate-limited bucket ran
 * into. `stopped` lets a retry give up once another file has failed for good.
 */
async function downloadWithRetry(
    asset: Asset,
    onTransferred: (transferred: number) => void,
    wait: (ms: number) => Promise<void>,
    stopped: () => boolean
): Promise<void> {
    for (let attempt = 1; ; attempt++) {
        // A file being replaced is removed first. helios opens it for writing, and Windows
        // refuses that (EPERM) for a hidden or read-only file — a mod that hides its own state
        // file under config/ broke every launch after the first. Deleting works whatever the
        // attributes, and the file was going to be overwritten anyway.
        await fs.rm(asset.path, { force: true })

        try {
            await downloadFile(asset.url, asset.path, ({ transferred }) => onTransferred(transferred))
            return
        } catch (err) {
            const status = httpStatusOf(err)
            if (status == null || !isRetryableStatus(status) || attempt >= MAX_ATTEMPTS || stopped()) throw err

            const delay = retryDelayMs(attempt, retryAfterMs(err))
            logger.warn(`HTTP ${status} for ${asset.id}, retry ${attempt}/${MAX_ATTEMPTS - 1} in ${delay} ms`)
            onTransferred(0)
            await wait(delay)
            if (stopped()) throw err
        }
    }
}

/**
 * Downloads every asset, `concurrency` at a time, through helios' `downloadFile`.
 *
 * Replaces helios' `downloadQueue`, which retries nothing that got an answer and, once one file
 * failed, kept the rest of the queue downloading in the background after the launch had
 * already reported the error. Here a failure stops new files from starting, the ones in flight
 * are let finish, and the first failure is thrown as a `LauncherError`.
 *
 * @param onProgress bytes received so far, across every asset
 * @throws {LauncherError} DOWNLOAD_RATE_LIMITED or DOWNLOAD_FAILED
 */
export async function downloadAll(
    assets: Asset[],
    onProgress: (received: number) => void,
    { concurrency = DEFAULT_CONCURRENCY, wait = sleep }: DownloadOptions = {}
): Promise<void> {
    const transferredById = new Map<string, number>()
    let received = 0
    let next = 0
    // A holder, not a `let`: TypeScript would narrow a local to null for good after the loop,
    // since it cannot see the workers assign it.
    const outcome: { failure: { err: unknown, asset: Asset } | null } = { failure: null }

    const worker = async () => {
        while (outcome.failure == null) {
            const asset = assets[next++]
            if (!asset) return

            const onTransferred = (transferred: number) => {
                received += transferred - (transferredById.get(asset.id) ?? 0)
                transferredById.set(asset.id, transferred)
                onProgress(received)
            }

            try {
                await downloadWithRetry(asset, onTransferred, wait, () => outcome.failure != null)
            } catch (err) {
                outcome.failure ??= { err, asset }
            }
        }
    }

    const workers = Math.max(1, Math.min(concurrency, assets.length))
    await Promise.all(Array.from({ length: workers }, worker))

    const failed = outcome.failure
    if (failed) {
        logger.error(`Download of ${failed.asset.id} failed (${failed.asset.url})`, failed.err)
        throw toLauncherError(failed.err, failed.asset)
    }
}
