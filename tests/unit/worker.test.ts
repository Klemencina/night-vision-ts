import { expect, it, vi } from 'vitest'

import se from '../../src/core/se/script_engine'

import Utils from '../../src/stuff/utils'

import { SeClient } from '../../src/core/se/seClient'

import '../../src/core/se/worker'

it('delivers the finalized candle revision and new row through the worker client', async () => {
    const replies: any[] = []
    const tasks = new Map<string, (data: any) => void>()
    let sequence = 0
    const post = vi.spyOn(self, 'postMessage').mockImplementation((message: any) => {
        const reply = structuredClone(message)
        replies.push(reply)
        tasks.get(reply.id)?.(reply.data)
        tasks.delete(reply.id)
    })
    const exec = (type: string, data: any) => new Promise<any>(resolve => {
        const id = `transport-${++sequence}`
        tasks.set(id, resolve)
        self.onmessage!({ data: { type, id, data: structuredClone(data) } } as MessageEvent)
    })
    Object.assign(se, {
        data: {}, map: {}, queue: [], delta_queue: [], update_queue: [],
        tf: 60000, running: false, _restart: false, mods: {}, sett: {}
    })
    try {
        await exec('upload-scripts', { prefabs: { Spline: {} }, iScripts: {
            Close: { code: { update: 'Spline(close[0])' } }
        } })
        const main = [[300000, 1, 1, 1, 1, 1]]
        await exec('upload-data', { meta: { tf: 60000, range: [300000, 360000] }, dss: { ohlcv: main } })
        await exec('exec-all-scripts', [{ uuid: 'pane', overlays: [], scripts: [{
            uuid: 'a', type: 'Close', props: {}
        }] }])
        const overlay = replies.find(x => x.type === 'overlay-data').data[0].overlays[0]
        const chart = { ww: { exec, onevent: vi.fn() }, update: vi.fn() }
        const client = new SeClient('transport-client', chart)
        client.setRefs({ mainOv: { data: main }, allOverlays: () => [overlay] }, {})
        main[0][4] = 99
        main.push([360000, 2, 2, 2, 2, 1])

        await client.updateData()

        expect(overlay.data).toEqual([[300000, 99], [360000, 2]])
        expect(replies.find(x => x.type === 'overlay-update')).toMatchObject({
            id: 'transport-4', data: {
                [overlay.uuid]: { start: 0, data: [[300000, 99], [360000, 2]] }
            }
        })
        expect(chart.update).toHaveBeenCalledWith('data', {
            changes: new Map([[client.hub.mainOv, 0], [overlay, 0]])
        })
    } finally {
        post.mockRestore()
    }
})

it('serializes worker commands and retains changes received during execution', async () => {
    let release!: () => void
    const pause = vi.spyOn(Utils, 'pause').mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve()
    }))
    const replies: any[] = []
    const post = vi.spyOn(self, 'postMessage').mockImplementation((message: any) => {
        replies.push(message)
    })
    Object.assign(se, {
        data: { ohlcv: { id: 'ohlcv', data: [[300000, 1, 1, 1, 1, 1]] } },
        tf: 60000, running: false, _restart: false
    })
    const send = (type: string, id: string, data: any) => self.onmessage!({
        data: { type, id, data }
    } as MessageEvent)
    send('upload-scripts', 'scripts', {
        prefabs: { Spline: {} }, iScripts: { Close: { code: { update: 'Spline(close[0])' } } }
    })
    const pane = (ids: string[]) => [{ uuid: 'pane', overlays: [], scripts: ids.map(uuid => ({
        uuid, type: 'Close', props: {}
    })) }]
    send('exec-all-scripts', 'first', pane(['a']))
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    send('exec-all-scripts', 'add', pane(['a', 'b', 'c']))
    send('exec-all-scripts', 'remove', pane(['a', 'b']))
    send('exec-sel', 'props-a', { a: { length: 3, color: 'red' } })
    send('exec-sel', 'props-b', { b: { length: 8 }, a: { length: 5 } })
    release()

    await vi.waitFor(() => expect(replies.some(x => x.id === 'props-b')).toBe(true))
    expect(Object.keys(se.map)).toEqual(['a', 'b'])
    expect(se.map.a.props).toEqual({ length: 5, color: 'red' })
    expect(se.map.b.props).toEqual({ length: 8 })
    expect(replies.filter(x => x.type.endsWith('-done')).map(x => x.id))
        .toEqual(['scripts', 'first', 'add', 'remove', 'props-a', 'props-b'])
    post.mockRestore()
    pause.mockRestore()
})

it('replies to every failed command and continues after indicator errors', async () => {
    let release!: () => void
    const pause = vi.spyOn(Utils, 'pause').mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve()
    }))
    const replies: any[] = []
    const post = vi.spyOn(self, 'postMessage').mockImplementation((message: any) => {
        replies.push(message)
    })
    Object.assign(se, {
        data: { ohlcv: { id: 'ohlcv', data: [[300000, 1, 1, 1, 1, 1]] } },
        tf: 60000, running: false, _restart: false, mods: {}
    })
    const send = (type: string, id: string, data: any) => self.onmessage!({
        data: { type, id, data }
    } as MessageEvent)
    const pane = (type: string) => [{ uuid: 'pane', overlays: [], scripts: [{
        uuid: 'a', type, props: {}
    }] }]
    try {
        send('upload-scripts', 'scripts', {
            prefabs: { Spline: {} }, iScripts: {
                Close: { code: { update: 'Spline(close[0])' } },
                Broken: { code: { update: 'throw new RangeError("Indicator failed")' } },
                Malformed: { code: { update: 'const invalid = ;' } }
            }
        })
        send('exec-all-scripts', 'first', pane('Close'))
        await vi.waitFor(() => expect(release).toBeTypeOf('function'))
        send('exec-all-scripts', 'bad-first', pane('Broken'))
        send('exec-all-scripts', 'bad-second', pane('Broken'))
        release()
        await vi.waitFor(() => expect(replies.some(x => x.id === 'bad-second')).toBe(true))
        expect(replies.filter(x => x.type === 'command-error').map(x => ({ id: x.id, error: x.error.message })))
            .toEqual([
                { id: 'bad-first', error: 'Indicator failed' },
                { id: 'bad-second', error: 'Indicator failed' }
            ])
        expect(se.running).toBe(false)
        expect(replies.filter(x => x.type === 'engine-state').at(-1).data.running).toBe(false)

        send('exec-all-scripts', 'compile-error', pane('Malformed'))
        await vi.waitFor(() => expect(replies.find(x => x.id === 'compile-error')).toMatchObject({
            type: 'command-error', error: { message: expect.stringContaining('Cannot compile indicator "Malformed"') }
        }))
        send('exec-all-scripts', 'recovered', pane('Close'))
        await vi.waitFor(() => expect(replies.some(x => x.id === 'recovered')).toBe(true))
        se.map.a.env.output.update = () => { throw new Error('Live update failed') }
        send('update-data', 'live-error', { ohlcv: [[300000, 2, 2, 2, 2, 2]] })
        await vi.waitFor(() => expect(replies.find(x => x.id === 'live-error')).toMatchObject({
            type: 'command-error', error: { message: 'Live update failed' }
        }))
        send('upload-scripts', 'still-alive', { prefabs: {}, iScripts: {} })
        await vi.waitFor(() => expect(replies.find(x => x.id === 'still-alive')).toMatchObject({
            type: 'upload-scripts-done'
        }))
    } finally {
        post.mockRestore()
        pause.mockRestore()
    }
})

it('refuses a failed batch edit so the client can run the original calculation', async () => {
    // Other tests upload arbitrary libraries, so start a separate worker.
    vi.resetModules()
    await import('../../src/core/se/worker')
    const replies: any[] = []
    const post = vi.spyOn(self, 'postMessage').mockImplementation((message: any) => { replies.push(message) })
    Object.assign(se, {
        data: {}, map: {}, queue: [], delta_queue: [], update_queue: [],
        tf: 60000, running: false, _restart: false, mods: {}, sett: {}
    })
    const rows = [[300000, 1, 1, 1, 1, 1], [360000, 2, 2, 2, 2, 1]]
    const pane = (...types: string[]) => [{ uuid: 'pane', overlays: [], scripts: types.map((type, i) => ({
        uuid: `s${i}`, type, props: {}
    })) }]
    let revision = 0
    const send = async (type: string, data: any) => {
        const id = `edit-${++revision}`
        self.onmessage!({ data: { type, id, revision, data } } as MessageEvent)
        await vi.waitFor(() => expect(replies.some(x => x.id === id)).toBe(true))
        return replies.find(x => x.id === id)
    }
    const outputs = () => replies.filter(x => x.type === 'overlay-data').at(-1).data[0].overlays
    const edit = (fresh: boolean) => send('edit-scripts', {
        panes: pane('Close', 'Broken'), keep: ['s0'], fresh, outputs: outputs().map((ov: any) => ov.uuid),
        history: { width: 6, values: new Float64Array(rows.flat()) }
    })
    const run = async () => {
        await send('upload-data', { meta: { tf: 60000, range: [] }, dss: { ohlcv: structuredClone(rows) } })
        return send('exec-all-scripts', pane('Close'))
    }
    try {
        await send('upload-scripts', { builtinsOnly: true, drawingOnly: true, prefabs: { Spline: {} }, iScripts: {
            Close: { code: { update: 'Spline(close[0])' } },
            Broken: { code: { update: 'throw new RangeError("Indicator failed")' } }
        } })
        await run()
        expect(await edit(true)).toMatchObject({ type: 'edit-scripts-done', data: { applied: false } })
        // The next command starts over instead of trusting a partial edit.
        expect(await edit(true)).toMatchObject({ data: { applied: false } })
        await run()
        expect(outputs()[0].data).toEqual([[300000, 1], [360000, 2]])
        expect(await edit(false)).toMatchObject({ type: 'command-error', error: { message: 'Indicator failed' } })
    } finally {
        post.mockRestore()
    }
})

it('refuses reuse for as long as the worker lives once it received a custom indicator', async () => {
    // Other tests upload arbitrary libraries, so start a separate worker.
    vi.resetModules()
    await import('../../src/core/se/worker')
    const replies: any[] = []
    const post = vi.spyOn(self, 'postMessage').mockImplementation((message: any) => { replies.push(message) })
    let revision = 0
    const send = async (type: string, data: any) => {
        const id = `trust-${++revision}`
        self.onmessage!({ data: { type, id, revision, data } } as MessageEvent)
        await vi.waitFor(() => expect(replies.some(x => x.id === id)).toBe(true))
        return replies.find(x => x.id === id).data
    }
    const library = (drawingOnly: boolean) => send('upload-scripts', {
        builtinsOnly: false, drawingOnly, prefabs: { Spline: {} },
        iScripts: { EMA: { code: { update: 'Spline(close[0])' } } }
    })
    const panes = () => [{ uuid: 'pane', overlays: [], scripts: [{ uuid: 'a', type: 'EMA', props: {} }] }]
    // Bypass the client, which would not send these requests.
    const reuse = async () => {
        const ohlcv = [[300000, 1, 1, 1, 1, 1]]
        const history = () => ({ width: 6, values: new Float64Array(ohlcv[0]) })
        const outputs = () => (self as any).paneStruct[0].overlays.map((ov: any) => ov.uuid)
        const { editable } = await send('upload-data', { meta: { tf: 60000, range: [] }, dss: { ohlcv } })
        await send('exec-all-scripts', panes())
        const edit = await send('edit-scripts', { panes: panes(), keep: [], outputs: outputs(), history: history() })
        if (!edit.applied) await send('exec-all-scripts', panes())
        const refresh = await send('update-data', { keep: ['a'], outputs: outputs(), history: history() })
        return [editable, edit.applied, !!refresh?.applied]
    }
    try {
        await library(true)
        expect(await reuse()).toEqual([true, true, true])
        await library(false)
        expect(await reuse()).toEqual([false, false, false])
        await library(true)
        expect(await reuse()).toEqual([false, false, false])
    } finally {
        post.mockRestore()
    }
})
