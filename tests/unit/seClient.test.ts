import { describe, expect, it, vi } from 'vitest'
import { matchesRows } from '../../src/core/se/rowTransfer'
import SeClients, { SeClient, onFullUpload } from '../../src/core/se/seClient'
import DataHub, { Overlay } from '../../src/core/dataHub'
import Events from '../../src/core/events'

describe('indicator update responses', () => {
    it('refreshes visible subsets when indicator rows change without an append', async () => {
        const id = 'revision-subset'
        const hub = DataHub.instance(id)
        const range: [number, number] = [300000, 420000]
        const indicator: Overlay = { uuid: 'indicator', data: [[300000, 1], [360000, 2], [420000, 3]] }
        const authored: Overlay = { uuid: 'authored', data: [[300000, 10], [420000, 20]] }
        hub.init({ panes: [{ overlays: [
            { main: true, data: [[300000, 1], [360000, 2], [420000, 3]] }, indicator, authored
        ] }] })
        hub.calcSubset(range)
        hub.detectMain()
        const chart = {
            ww: { onevent: vi.fn(), exec: vi.fn().mockResolvedValue({
                indicator: { start: 2, data: [[420000, 99]] }
            }) },
            update: vi.fn((type?: string, options?: { changes?: Map<Overlay, number> }) => {
                if (type === 'data') hub.updateRange(range, options?.changes)
            })
        }
        const client = new SeClient(id, chart)
        client.setRefs(hub, {})

        try {
            const authoredView = authored.dataView
            const visible = indicator.dataSubset
            hub.mainOv!.data![2] = [420000, 50]
            expect(indicator.dataSubset).toEqual([[300000, 1], [360000, 2], [420000, 3]])
            await client.updateData()

            expect(indicator.dataSubset).toEqual([[300000, 1], [360000, 2], [420000, 99]])
            expect(indicator.dataSubset!.at(-1)).toBe(indicator.data!.at(-1))
            expect(hub.mainOv!.dataSubset!.at(-1)).toEqual([420000, 50])
            expect(indicator.dataSubset).toBe(visible)
            expect(authored.dataView).toBe(authoredView)
        } finally {
            DataHub.release(id)
            SeClients.release(id)
            Events.release(id)
        }
    })
})

describe('indicator history uploads', () => {
    it('only prepares a full upload and paints after dispatch', async () => {
        const commands: string[] = []
        const exec = vi.fn(async (type: string) => {
            commands.push(type)
            return {}
        })
        const client = new SeClient('full-only', { config: { CANDLES_FIRST: true }, ww: { onevent: vi.fn(), exec }, update: vi.fn() })
        const mainOv = { data: [[0, 1]] }
        client.setRefs({ mainOv, panes: () => [{ scripts: [{}] }], allOverlays: () => [mainOv] }, { tf: 60000 })
        onFullUpload.set(client, () => {
            commands.push('prepare')
            return { replace: true, paint: () => { commands.push('paint'); throw new Error('draw') } }
        })
        await client.updateData()
        expect(commands).toEqual(['update-data'])
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            await client.uploadAndExec()
            expect(warn).toHaveBeenCalledWith('[NightVision] Early candle draw failed', new Error('draw'))
        } finally {
            warn.mockRestore()
        }
        expect(commands).toEqual(['update-data', 'prepare', 'upload-data', 'exec-all-scripts', 'paint'])
    })

    it('ignores a previous symbol response until the new upload is acknowledged', async () => {
        const exec = vi.fn().mockResolvedValue({})
        const client = new SeClient('switch', { config: { CANDLES_FIRST: true }, ww: { onevent: vi.fn(), exec }, update: vi.fn() })
        client.setRefs({ mainOv: { data: [[0, 1]] }, panes: () => [{ scripts: [{}] }] }, { tf: 60000 })
        const apply = vi.spyOn(client, 'onOverlayData').mockImplementation(() => {})
        onFullUpload.set(client, () => ({ replace: true, paint: vi.fn() }))
        const upload = client.uploadAndExec()
        const response = { data: { type: 'overlay-data', data: [] } }
        client.onEvent(response)
        expect(apply).not.toHaveBeenCalled()
        await upload
        client.onEvent(response)
        expect(apply).toHaveBeenCalledOnce()
    })

    it.each([false, true])('limits failed replacement retries, remove scripts=%s', async remove => {
        const exec = vi.fn(async (type: string) => {
            if (type === 'exec-all-scripts' && !removed) throw new Error('failed')
            return {}
        })
        let removed = false
        const client = new SeClient('retry', {
            config: { CANDLES_FIRST: true }, ww: { onevent: vi.fn(), exec }, update: vi.fn()
        })
        const main = { data: [[0, 1], [60000, 2]] }
        const pane = { scripts: [{}], overlays: [main] }
        client.setRefs({ mainOv: main, panes: () => [pane], allOverlays: () => [main] }, { tf: 60000 })
        onFullUpload.set(client, () => ({ replace: true, paint: vi.fn() }))
        await expect(client.uploadAndExec()).rejects.toThrow('failed')
        onFullUpload.delete(client)
        if (remove) {
            removed = true
            pane.scripts = []
            await client.uploadAndExec()
        } else {
            await expect(client.updateData()).rejects.toThrow('failed')
        }
        exec.mockClear()
        await client.updateData()
        expect(exec.mock.calls.map(call => call[0])).toEqual(remove ? [] : ['update-data'])
    })

    it('keeps candle updates local until an indicator needs the latest history', async () => {
        const exec = vi.fn().mockResolvedValue({})
        const update = vi.fn()
        const client = new SeClient('deferred-history', {
            ww: { onevent: vi.fn(), exec }, range: [0, 120000], update
        })
        const main = { data: [[0, 1], [60000, 2]] }
        const scripts: { type: string }[] = []
        const pane = { id: 0, uuid: 'main', scripts, overlays: [main] }
        client.setRefs({ mainOv: main, panes: () => [pane], allOverlays: () => [main] }, { tf: 60000 })

        await client.uploadAndExec()
        expect(exec.mock.calls[0][1].dss.ohlcv).toEqual([])
        exec.mockClear()
        client.onEngineState({ scripts: 0 })
        await client.uploadAndExec()
        expect(exec).not.toHaveBeenCalled()
        expect(update).toHaveBeenCalledWith('data', { updateHash: true })
        main.data.push([120000, 3])
        await client.updateData()
        expect(exec).not.toHaveBeenCalled()
        expect(update).toHaveBeenCalledWith('data', { changes: new Map([[main, 1]]) })

        scripts.push({ type: 'SMA' })
        await client.execScripts()
        expect(exec.mock.calls).toEqual([
            ['upload-data', { meta: { range: [0, 120000], tf: 60000 }, dss: { ohlcv: main.data } }],
            ['exec-all-scripts', [{ id: 0, uuid: 'main', scripts }]]
        ])
        await client.updateData()
        expect(exec).toHaveBeenLastCalledWith('update-data', { ohlcv: main.data.slice(-2) })
    })

    it('clears worker OHLCV before executing the remaining scripts without a main overlay', async () => {
        const exec = vi.fn().mockResolvedValue(undefined)
        const client = new SeClient('empty-source', {
            ww: { onevent: vi.fn(), exec }, range: [0, 120000], update: vi.fn()
        })
        client.setRefs({ mainOv: null, panes: () => [{ uuid: 'pane', id: 0, scripts: [] }] }, { tf: 0 })
        await client.uploadAndExec()
        expect(exec.mock.calls).toEqual([
            ['upload-data', { meta: { range: [0, 120000], tf: 0 }, dss: { ohlcv: [] } }],
            ['exec-all-scripts', [{ uuid: 'pane', id: 0, scripts: [] }]]
        ])
    })
})

describe('script overlay reconciliation', () => {
    function setup(panes: any[]) {
        const update = vi.fn()
        const calcSubset = vi.fn()
        const emit = vi.fn()
        const client = new SeClient('overlay-reconciliation', { ww: null, range: [0, 1], update })
        client.setRefs({ panes: () => panes, calcSubset, events: { emit } }, { calcIndexOffsets: vi.fn() })
        return { client, update, calcSubset, emit }
    }

    it('keeps incremental updates for the same producer and replaces a same-type new producer', () => {
        const authored = { uuid: 'authored', type: 'Line', data: [[0, 1]] }
        const original = { uuid: 'a-output', prod: 'a', type: 'Line', data: [[0, 2]] }
        const pane = { uuid: 'main', overlays: [authored, original] }
        const { client, update, calcSubset } = setup([pane])

        client.onOverlayData([{ uuid: 'main', overlays: [
            { uuid: 'a-next', prod: 'a', type: 'Line', data: [[0, 3]] }
        ] }])
        expect(pane.overlays[1]).toBe(original)
        expect(original.data).toEqual([[0, 3]])
        expect(update).toHaveBeenLastCalledWith('data', { updateHash: true })
        expect(calcSubset).not.toHaveBeenCalled()

        client.onOverlayData([{ uuid: 'main', overlays: [
            { uuid: 'b-output', prod: 'b', type: 'Line', data: [[0, 4]] }
        ] }])
        expect(pane.overlays).toEqual([authored, {
            uuid: 'b-output', prod: 'b', type: 'Line', data: [[0, 4]]
        }])
        expect(pane.overlays[1]).not.toBe(original)
        expect(calcSubset).toHaveBeenCalledOnce()
        expect(update).toHaveBeenLastCalledWith()
    })

    it('removes one producer from every pane while retaining other outputs and authored overlays', () => {
        const authoredMain = { uuid: 'main-authored', type: 'Line', data: [] }
        const authoredSecond = { uuid: 'second-authored', type: 'Line', data: [] }
        const panes = [
            { uuid: 'main', overlays: [
                authoredMain,
                { uuid: 'a-main', prod: 'a', type: 'Line', data: [] },
                { uuid: 'b-main', prod: 'b', type: 'Line', data: [] }
            ] },
            { uuid: 'second', overlays: [
                authoredSecond,
                { uuid: 'a-second', prod: 'a', type: 'Histogram', data: [] },
                { uuid: 'b-second', prod: 'b', type: 'Line', data: [] }
            ] }
        ]
        const { client, calcSubset, emit } = setup(panes)

        client.onOverlayData([
            { uuid: 'main', overlays: [{ uuid: 'b-main', prod: 'b', type: 'Line', data: [[0, 5]] }] },
            { uuid: 'second', overlays: [{ uuid: 'b-second', prod: 'b', type: 'Line', data: [[0, 6]] }] }
        ])

        expect(panes[0].overlays.map(ov => ov.uuid)).toEqual(['main-authored', 'b-main'])
        expect(panes[1].overlays.map(ov => ov.uuid)).toEqual(['second-authored', 'b-second'])
        expect(panes[0].overlays[0]).toBe(authoredMain)
        expect(panes[1].overlays[0]).toBe(authoredSecond)
        expect(calcSubset).toHaveBeenCalledOnce()
        expect(emit).toHaveBeenCalledWith('remake-grid')
    })

    it('replaces reordered outputs from two producers of the same type', () => {
        const first = { uuid: 'a-output', prod: 'a', type: 'Line', data: [[0, 1]] }
        const second = { uuid: 'b-output', prod: 'b', type: 'Line', data: [[0, 2]] }
        const pane = { uuid: 'main', overlays: [first, second] }
        const { client, calcSubset } = setup([pane])

        client.onOverlayData([{ uuid: 'main', overlays: [
            { uuid: 'b-output', prod: 'b', type: 'Line', data: [[0, 3]] },
            { uuid: 'a-output', prod: 'a', type: 'Line', data: [[0, 4]] }
        ] }])

        expect(pane.overlays.map(ov => ov.prod)).toEqual(['b', 'a'])
        expect(pane.overlays.map(ov => ov.data)).toEqual([[[0, 3]], [[0, 4]]])
        expect(calcSubset).toHaveBeenCalledOnce()
    })
})

describe('selective indicator edits', () => {
    function setup() {
        const main = { uuid: 'candles', data: [[0, 1], [60, 2], [120, 3]] }
        const scripts = ['a', 'b'].map(uuid => ({ uuid, type: 'SMA', props: { length: 2 }, settings: {} }))
        const panes = [{ uuid: 'pane', scripts }, { uuid: 'second', scripts: [] as typeof scripts }]
        let rows: number[][] = []
        const ww = {
            revision: 0, onevent: vi.fn(),
            exec: vi.fn(async (type: string, data: any) => {
                ww.revision++
                if (type === 'update-data' && data.history) return null
                if (type === 'upload-data' || type === 'update-data') {
                    rows = structuredClone(main.data)
                    return { editable: true }
                }
                if (type === 'edit-scripts') return { applied: matchesRows(rows, data.history) }
                return {}
            })
        }
        const scriptHub = { iScripts: { SMA: { propsMeta: [{ name: 'length', type: 'integer', def: 10 }] } } }
        const client = new SeClient('edits', { ww, scriptHub, update: vi.fn() })
        client.setRefs({ mainOv: main, panes: () => panes, allOverlays: () => [] }, { tf: 60 })
        return { client, ww, panes, main, scripts }
    }

    it.each(['pane ID', 'index mode', 'overlay type', 'first candle'])(
        'does not reuse a mismatched %s after an upload',
        async field => {
            const { client, ww, panes, main } = setup()
            client.hub.mainOv.type = 'Candles'
            client.hub.indexBased = false
            const pending = client.uploadAndExec()
            if (field === 'pane ID') panes[1].uuid = 'replacement'
            if (field === 'index mode') client.hub.indexBased = true
            if (field === 'overlay type') client.hub.mainOv.type = 'CandlesPlus'
            if (field === 'first candle') main.data[0][1]++
            await pending

            // Restore the original layout but keep any candle correction.
            panes[1].uuid = 'second'
            client.hub.indexBased = false
            client.hub.mainOv.type = 'Candles'
            ww.exec.mockClear()
            await client.uploadAndExec()
            expect(ww.exec.mock.calls.map(([type]) => type)).toEqual(['upload-data', 'exec-all-scripts'])
        }
    )

    it('allows only one level of plain saved indicator options with lossless JSON values', async () => {
        const { client, ww, scripts } = setup()
        const saved = { length: 2, colors: ['red', 'blue'] }
        scripts[0].settings = { indicatorProps: saved }
        await client.uploadAndExec()
        await client.uploadAndExec(true)
        expect(ww.exec).toHaveBeenLastCalledWith('edit-scripts', expect.objectContaining({ keep: ['a', 'b'] }))

        const custom = Object.defineProperty({}, 'toJSON', { value: () => saved })
        for (const settings of [
            { other: saved }, { indicatorProps: { nested: saved } }, { indicatorProps: [saved] },
            { indicatorProps: { colors: [saved] } }, { indicatorProps: custom },
            ...[-0, NaN, Infinity, -Infinity].map(length => ({ indicatorProps: { length } }))
        ]) {
            scripts[0].settings = settings
            await client.uploadAndExec()
            await client.uploadAndExec(true)
            expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())
        }
    })

    it('requires a fresh run both entering and leaving an unsafe lookback', async () => {
        const { client, ww, scripts } = setup()
        await client.uploadAndExec()
        for (const length of ['9', '12.5', 1.5, 0, -1, null, false, true, 4, Number.MAX_SAFE_INTEGER]) {
            Object.assign(scripts[0].props, { length })
            await client.uploadAndExec(true)
            expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())
            scripts[0].props.length = 2
            await client.uploadAndExec(true)
            expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())
        }
    })

    it('matches duplicate types by UUID, pane and definition and checks every historical value', async () => {
        const { client, ww, scripts, panes, main } = setup()
        await client.uploadAndExec()
        scripts.reverse()
        await client.uploadAndExec(true)
        expect(ww.exec).toHaveBeenLastCalledWith('edit-scripts', expect.objectContaining({ keep: ['b', 'a'] }))
        panes[1].scripts.push(scripts.pop()!)
        await client.uploadAndExec(true)
        expect(ww.exec).toHaveBeenLastCalledWith('edit-scripts', expect.objectContaining({ keep: ['b'] }))
        main.data[1][1]++
        await client.uploadAndExec(true)
        expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())
        await client.uploadAndExec()
        expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())
    })

    it('advances the base only after successful ticks and checks initialization precision on edits', async () => {
        const { client, ww, main } = setup()
        await client.uploadAndExec()
        main.data[2][1] = 4
        await client.updateData()
        main.data.push([300, 5])
        await client.updateData()
        await client.uploadAndExec(true)
        expect(ww.exec).toHaveBeenLastCalledWith('edit-scripts', expect.objectContaining({ keep: ['a', 'b'] }))

        main.data.at(-1)![1] = 5.25
        await client.updateData()
        await client.uploadAndExec(true)
        expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())

        ww.exec.mockRejectedValueOnce(new Error('tick failed'))
        await expect(client.updateData()).rejects.toThrow('tick failed')
        await client.uploadAndExec(true)
        expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())
    })

    it('discards the refresh base before dispatching a live tick', async () => {
        const { client, ww } = setup()
        client.hub.mainOv.type = 'Candles'
        await client.uploadAndExec()
        // Hold the tick before the transport advances its revision.
        let release!: () => void
        ww.exec.mockImplementationOnce(() => new Promise(resolve => {
            release = () => resolve({})
        }))
        const tick = client.updateData()
        ww.exec.mockClear()
        await client.uploadAndExec()
        release()
        await tick
        expect(ww.exec.mock.calls.map(([type]) => type)).toEqual(['upload-data', 'exec-all-scripts'])
    })

    it('requires a new upload after failure, intervening commands or ambiguous scripts', async () => {
        const { client, ww, scripts } = setup()
        await client.uploadAndExec()
        ww.exec.mockRejectedValueOnce(new Error('failed script'))
        await expect(client.uploadAndExec(true)).rejects.toThrow('failed script')
        await client.uploadAndExec(true)
        expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())
        const pending = client.uploadAndExec(true)
        await client.updateData()
        await pending
        await client.uploadAndExec(true)
        expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())
        for (const patch of [{ uuid: 'a' }, { uuid: '' }, { uuid: 'b', type: 'Custom' }]) {
            Object.assign(scripts[1], patch)
            await client.uploadAndExec(true)
            expect(ww.exec).toHaveBeenLastCalledWith('exec-all-scripts', expect.anything())
        }
    })
})
