import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Asset } from 'helios-core/dl'
import { ERROR_CODE } from '../../shared/errorCodes'
import { LauncherError } from '../../shared/LauncherError'

/**
 * helios' `downloadFile` is the network: each test scripts what it answers per URL. A failure
 * is shaped like got's `HTTPError`, which is all `DownloadQueue` reads of it.
 */
const answers = new Map<string, Array<number | 'ok'>>()
const calls: string[] = []

vi.mock('helios-core/dl', () => ({
    downloadFile: async (url: string, target: string, onProgress?: (p: { transferred: number }) => void) => {
        calls.push(url)
        const next = answers.get(url)?.shift() ?? 'ok'
        if (next !== 'ok') {
            throw Object.assign(new Error(`Response code ${next}`), { response: { statusCode: next, headers: {} } })
        }
        fs.writeFileSync(target, url)
        onProgress?.({ transferred: 10 })
    }
}))

const { downloadAll, MAX_ATTEMPTS } = await import('./DownloadQueue')

let dir: string
const noWait = async () => {}

function asset(name: string): Asset {
    return { id: name, hash: '', algo: 'sha256', size: 10, url: `https://cdn.test/${name}`, path: path.join(dir, name) }
}

async function failureOf(promise: Promise<unknown>): Promise<LauncherError> {
    const err = await promise.then(() => null, (e: unknown) => e)
    if (!(err instanceof LauncherError)) throw new Error(`Expected a LauncherError, got ${String(err)}`)
    return err
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nnl-dl-'))
    answers.clear()
    calls.length = 0
})

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

describe('downloadAll', () => {
    it('retries a 429 and a 503 until the file arrives', async () => {
        const file = asset('a.jar')
        answers.set(file.url, [429, 503, 'ok'])

        await downloadAll([file], () => {}, { wait: noWait })

        expect(calls).toHaveLength(3)
        expect(fs.readFileSync(file.path, 'utf-8')).toBe(file.url)
    })

    it('gives up on a rate limit after the last attempt, with its own code', async () => {
        const file = asset('a.jar')
        answers.set(file.url, Array(MAX_ATTEMPTS).fill(429))

        const err = await failureOf(downloadAll([file], () => {}, { wait: noWait }))

        expect(err.code).toBe(ERROR_CODE.DOWNLOAD_RATE_LIMITED)
        expect(calls).toHaveLength(MAX_ATTEMPTS)
    })

    it('does not retry an answer that will not change', async () => {
        const file = asset('a.jar')
        answers.set(file.url, [404])

        const err = await failureOf(downloadAll([file], () => {}, { wait: noWait }))

        expect(err.code).toBe(ERROR_CODE.DOWNLOAD_FAILED)
        expect(calls).toHaveLength(1)
    })

    it('starts no new file once one has failed for good', async () => {
        const first = asset('a')
        answers.set(first.url, [404])

        await failureOf(downloadAll([first, ...['b', 'c', 'd'].map(asset)], () => {}, { concurrency: 1, wait: noWait }))

        expect(calls).toEqual([first.url])
    })

    it('replaces a read-only file instead of failing to open it', async () => {
        // A mod hid its state file under config/ and every launch after the first failed with
        // EPERM: Windows will not open a hidden or read-only file for writing. Read-only is
        // the attribute node can set on every platform.
        const file = asset('state.json')
        fs.writeFileSync(file.path, 'left by the game')
        fs.chmodSync(file.path, 0o444)

        await downloadAll([file], () => {}, { wait: noWait })

        expect(fs.readFileSync(file.path, 'utf-8')).toBe(file.url)
    })

    it('reports the bytes received across every file', async () => {
        const seen: number[] = []

        await downloadAll(['a', 'b', 'c'].map(asset), (received) => seen.push(received), { wait: noWait })

        expect(seen.at(-1)).toBe(30)
    })
})
