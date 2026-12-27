import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Scripts } from '../../src/core/scripts'
import { WebWork, release } from '../../src/core/se/webWork'

interface WorkerStub {
    onmessage: ((event: MessageEvent) => void) | null
    onerror: ((event: ErrorEvent) => void) | null
    onmessageerror: ((event: MessageEvent) => void) | null
    postMessage: ReturnType<typeof vi.fn>
    terminate: ReturnType<typeof vi.fn>
}

const workers = vi.hoisted(() => [] as WorkerStub[])

vi.mock('../../src/core/se/worker?worker&inline', () => ({
    default: class {
        onmessage = null
        onerror = null
        onmessageerror = null
        postMessage = vi.fn()
        terminate = vi.fn()

        constructor() {
            workers.push(this)
        }
    }
}))

beforeEach(() => workers.splice(0))

describe('worker requests', () => {
    it('rejects command errors and accepts subsequent responses', async () => {
        const transport = new WebWork('chart', null)
        const worker = workers[0]
        const failed = transport.exec('exec-all-scripts', {})
        const rejection = expect(failed).rejects.toMatchObject({
            name: 'RangeError', message: 'Invalid indicator length'
        })
        const request = worker.postMessage.mock.calls[0][0]
        worker.onmessage!({ data: {
            id: request.id, type: 'command-error',
            error: { name: 'RangeError', message: 'Invalid indicator length' }
        } } as MessageEvent)
        await rejection
        expect(Object.keys(transport.tasks)).toEqual([])

        const success = transport.exec('upload-data', {})
        const next = worker.postMessage.mock.calls[1][0]
        worker.onmessage!({ data: { id: next.id, type: 'data-uploaded', data: { ok: true } } } as MessageEvent)
        await expect(success).resolves.toEqual({ ok: true })
        transport.stop()
    })

    it.each(['error', 'messageerror'] as const)('rejects all requests on worker %s', async kind => {
        const transport = new WebWork('chart', null)
        const worker = workers[0]
        const first = expect(transport.exec('first', {})).rejects.toThrow()
        const second = expect(transport.exec('second', {})).rejects.toThrow()
        if (kind === 'error') worker.onerror!(new ErrorEvent('error', { message: 'Load failed' }))
        else worker.onmessageerror!(new MessageEvent('messageerror'))
        await Promise.all([first, second])
        expect(worker.terminate).toHaveBeenCalledOnce()
        expect(transport.worker).toBeNull()
        expect(Object.keys(transport.tasks)).toEqual([])
        await expect(transport.exec('later', {})).rejects.toThrow('Worker is not running')
    })

    it.each(['stop', 'start'] as const)('rejects pending requests on %s', async action => {
        const transport = new WebWork('chart', null)
        const worker = workers[0]
        const rejected = expect(transport.exec('pending', {})).rejects.toMatchObject({ name: 'AbortError' })
        transport[action]()
        await rejected
        expect(worker.terminate).toHaveBeenCalledOnce()
        expect(Object.keys(transport.tasks)).toEqual([])
        if (action === 'start') {
            expect(workers).toHaveLength(2)
            expect(transport.worker).toBe(workers[1])
            transport.stop()
        }
    })

    it('cleans up failed sends and settles fire-and-forget relay calls', async () => {
        const transport = new WebWork('chart', null)
        workers[0].postMessage.mockImplementationOnce(() => {
            throw new DOMException('Cannot clone request', 'DataCloneError')
        })
        await expect(transport.exec('upload-data', {})).rejects.toMatchObject({ name: 'DataCloneError' })
        expect(Object.keys(transport.tasks)).toEqual([])
        await expect(transport.relay({ id: 'relay', type: 'send-meta-info', data: {} }, true))
            .resolves.toBeUndefined()
        expect(Object.keys(transport.tasks)).toEqual([])
        transport.stop()
        await expect(transport.relay({ id: 'stopped', type: 'upload-data', data: {} }))
            .rejects.toThrow('Worker is not running')
        expect(Object.keys(transport.tasks)).toEqual([])
    })

})

describe('bundled script library', () => {
    const custom = ['// Navy ~ 0.2-lite\n[INDICATOR name=Test]\n[UPDATE]\nSpline(close[0])']

    function reply(index: number, failed = false) {
        const worker = workers.at(-1)!
        const { id } = worker.postMessage.mock.calls[index][0]
        worker.onmessage!({ data: { id, type: failed ? 'command-error' : 'done' } } as MessageEvent)
    }

    function commands() {
        return workers.at(-1)!.postMessage.mock.calls.map(([msg]) => msg.type)
    }

    it('reparses local scripts and waits in order even when the upload is redundant', async () => {
        const hub = new Scripts('ordered')
        const first = hub.init()
        const second = hub.init([])
        expect(commands()).toEqual(['upload-scripts', 'upload-scripts'])
        // A delayed first acknowledgement must leave the newer one intact.
        reply(1)
        await second
        reply(0)
        await first

        const original = hub.iScripts.SMA.code.init
        hub.iScripts.SMA.code.init = 'changed'
        delete hub.prefabs.Candles
        hub.srcLib.push(...custom)
        const order: string[] = []
        const earlier = hub.ww.exec('upload-data', {}).then(() => order.push('data'))
        const revision = hub.ww.revision
        const ready = hub.init().then(() => order.push('ready'))
        expect(hub.iScripts.SMA.code.init).toBe(original)
        expect(hub.prefabs.Candles).toBeDefined()
        expect(hub.srcLib).not.toContain(custom[0])
        expect(commands().slice(2)).toEqual(['upload-data', 'scripts-ready'])
        expect(hub.ww.revision).toBe(revision)
        reply(2)
        await earlier
        expect(order).toEqual(['data'])
        reply(3)
        await ready
        expect(order).toEqual(['data', 'ready'])
        release('ordered')
    })

    it('ignores stale acknowledgements and retries after a failed replacement', async () => {
        const hub = new Scripts('replaced')
        const first = hub.init()
        const replacement = hub.init(custom)
        reply(0)
        await first
        const reset = hub.init()
        reply(1)
        await replacement
        reply(2, true)
        await expect(reset).rejects.toThrow('Worker command failed')
        const retry = hub.init()
        reply(3)
        await retry
        hub.ww.just('upload-scripts', {})
        const restore = hub.init()
        reply(5)
        await restore
        expect(commands()).toEqual(Array(6).fill('upload-scripts'))
        release('replaced')
    })

    it('invalidates pending and acknowledged libraries on restart and stop', async () => {
        const hub = new Scripts('restarted')
        const first = hub.init()
        reply(0)
        await first
        const pending = hub.init()
        hub.ww.start()
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        const restore = hub.init()
        expect(commands()).toEqual(['upload-scripts'])
        reply(0)
        await restore
        const last = hub.init()
        release('restarted')
        await expect(last).rejects.toMatchObject({ name: 'AbortError' })
        await expect(hub.init()).rejects.toThrow('Worker is not running')
    })
})
