import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Parser from '../../src/core/navy/parser'
import se from '../../src/core/se/script_engine'
import { independent } from '../../src/core/se/independent'
import { displayProps, onlyDisplay } from '../../src/core/se/displayProps'
import '../../src/core/se/worker'

const sources = Object.values(import.meta.glob('../../src/scripts/indicators/*.navy', { eager: true }))
    .map((x: any) => x.default)
const shipped = Object.fromEntries(sources.flatMap(src => new Parser(src).indicators)
    .map(x => [x.tagProps.name, {
        code: { init: x.init, update: x.update, post: x.post }, propsMeta: x.propsMeta
    }]))
const types = Object.keys(shipped)
const calculated: Record<string, any> = {
    length: 7, offset: 0.5, sigma: 3, stddev: 1, smooth: 4, mult: 2, trueRange: false,
    start: 0.05, inc: 0.05, max: 0.4, number: 3, step: 4, fast: 5, slow: 9,
    long: 11, short: 6, signal: 5, paramK: 6, paramD: 2,
    convLength: 5, baseLength: 9, laggingLength: 12, displacement: 6
}
const minute = 60000
const candles = (n: number) => Array.from({ length: n }, (_, i) => {
    const close = 100 + Math.sin(i / 7) * 12 + (i * 37 % 11)
    return [minute * 5000 + i * minute, close - 1.25, close + 2.5, close - 3.75, close, 50 + i * 13 % 29]
})
const last = minute * 5000 + 119 * minute
const tick = (time: number, close: number) => ({ ohlcv: [[time, close, close + 1, close - 1, close, 77]] })

type Command = [string, any]
let sequence = 0

function reset() {
    Object.assign(se, {
        data: {}, map: {}, queue: [], delta_queue: [], update_queue: [], shared: undefined,
        iter: 0, t: 0, tf: minute, running: false, _restart: false, mods: {}, sett: {}
    })
}
beforeEach(reset)
afterEach(() => { vi.restoreAllMocks() })

const upload = (extra = {}): Command =>
    ['upload-scripts', { builtinsOnly: true, prefabs: Object.fromEntries(
        ['Spline', 'Splines', 'Band', 'Range', 'Cloud', 'Histogram', 'Sparse', 'Stoch'].map(x => [x, {}])
    ), iScripts: shipped, ...extra }]
const history = (rows = candles(120)): Command =>
    ['upload-data', { meta: { tf: minute, range: [0, 1] }, dss: { ohlcv: rows } }]
const layout = (names: string[], script: any = {}): Command => ['exec-all-scripts', [0, 1].map(n => ({
    id: n, uuid: `pane-${n}`, scripts: names.flatMap((type, i) =>
        i % 2 === n ? [{ uuid: type, type, props: {}, settings: {}, ...structuredClone(script) }] : [])
}))]

// Runs commands through the worker and counts historical candles for each.
// Random IDs become producer names after checking that every reply renews them.
async function run(commands: Command[], calculate = false) {
    reset()
    const replies: any[] = []
    const ids = new Map<string, string>()
    let waiting: (() => void) | undefined
    vi.spyOn(self, 'postMessage').mockImplementation((message: any) => {
        const { type, id, data, error } = structuredClone(message)
        if (type === 'overlay-data') {
            for (const pane of data) {
                pane.overlays.forEach((ov: any, i: number) => {
                    ids.set(ov.uuid, `${pane.uuid}-${i}-${ov.prod}`)
                    ov.uuid = ids.get(ov.uuid)
                })
            }
        }
        if (type === 'engine-state') delete data.last_perf
        // Both runs share the worker, which stays locked after a custom source
        if (type === 'data-uploaded') delete data.editable
        const known = type === 'overlay-update'
            ? Object.fromEntries(Object.entries(data).map(([key, x]) => [ids.get(key), x])) : data
        replies.push({ type, data: known, error: error?.message })
        if (id === `recolor-${sequence}`) waiting?.()
    })
    const step = vi.spyOn(se, 'step')
    if (calculate) vi.spyOn(se, 'restyle').mockResolvedValue(false)
    const work: number[] = []
    for (const [type, data] of commands) {
        step.mockClear()
        const id = `recolor-${++sequence}`
        const done = new Promise<void>(resolve => { waiting = resolve })
        self.onmessage!({ data: { type, id, data: structuredClone(data) } } as MessageEvent)
        await done
        work.push(step.mock.calls.length)
    }
    vi.restoreAllMocks()
    return { replies, work }
}

async function matches(commands: Command[]): Promise<number[]> {
    const actual = await run(commands)
    const expected = await run(commands, true)
    expect(actual.replies).toEqual(expected.replies)
    return actual.work
}

describe('display-only indicator edits', () => {
    it('finds display props in the source of every shipped indicator', () => {
        const found = Object.fromEntries(types.map(type => [type, displayProps(shipped[type].code)]))
        // Ichimoku builds its options during updates and always recalculates.
        expect(types.filter(type => !found[type])).toEqual(['Ichimoku'])
        for (const type of types) {
            for (const name of found[type] || []) {
                expect(name).toMatch(/color|^(upper|lower)Band$|^fixed(Min|Max)$|^prec$|^zIndex$/i)
            }
        }
    })

    for (const type of types) {
        it(`matches a full run for every prop of ${type}`, async () => {
            const { init, update } = shipped[type].code
            const names = [...init.matchAll(/prop\('(\w+)'/g)].map(m => m[1])
            const display = displayProps(shipped[type].code)
            const edits: Command[] = []
            const expected: number[] = []
            const edit = (delta: any, fast: boolean) => {
                edits.push(['exec-sel', { [type]: delta }])
                expected.push(fast ? 0 : 120)
            }
            for (const name of names) {
                const list = name === 'colors'
                const values = /color/i.test(name) ? ['#010203', 'rgba(1,2,3,.5)', '', null]
                    : display?.has(name) || /^(prec|zIndex)$/.test(name) ? [3, -7.5, 'x', null] : [type === 'Ribbon' && name === 'start' ? 4 : calculated[name]]
                for (const value of values) {
                    expect(value).not.toBeUndefined()
                    edit({ [name]: list ? [value, '#fff'] : value }, !!display?.has(name) && !list)
                }
            }
            // Renderer defaults which the settings window sends along
            edit({ lineWidth: 2, dataIndex: 1, showMid: true }, !!display)
            expect(`${init}${update}`).not.toMatch(/lineWidth|dataIndex|showMid/)
            const work = await matches([
                upload(), history(), layout([type]), ...edits,
                ['update-data', tick(last, 88)], ['update-data', tick(last + minute, 131)]
            ])
            expect(work.slice(3, -2)).toEqual(expected)
        })
    }

    it('keeps order, live state and later calculations identical with all indicators', async () => {
        const recolor: Command = ['exec-sel', {
            RSI: { color: '#111111' }, EMA: { color: '#222222' }, BB: { backColor: '#333333', color: '#444444' }
        }]
        const work = await matches([
            upload(), history(), layout(types), recolor,
            ['update-data', tick(last, 90)], recolor, recolor,
            ['exec-sel', { RSI: { length: 30 } }], ['exec-sel', { SMA: { color: '#555555' } }], recolor,
            ['update-data', tick(last + minute, 140)], ['update-data', tick(last + minute, 141)],
            ['exec-sel', { EMA: { color: '#666666', length: 40 } }], ['exec-sel', { EMA: { color: '#777777' } }],
            ['exec-sel', { SMA: { color: '#888888' } }],
            ['update-data', tick(last + 2 * minute, 70)]
        ])
        // Only edits which change a length process the history again.
        expect(work.slice(3)).toEqual([0, 1, 0, 0, 120, 0, 0, 1, 1, 121, 0, 0, 1])
    })

    it('settles only calculated scripts, and only supported ones survive a tick', async () => {
        const mfi: Command = ['exec-sel', { MFI: { color: 'red' } }]
        const sma: Command = ['exec-sel', { SMA: { color: 'red' } }]
        const work = await matches([
            upload(), history(), layout(['MFI', 'SMA', 'EMA']), mfi,
            ['update-data', tick(last, 90)], sma, mfi, mfi,
            ['send-meta-info', { tf: minute, range: [0, 1] }], ['update-data', tick(last, 91)],
            sma, ['update-data', tick(last, 92)], sma, ['exec-sel', { EMA: { color: 'red' } }]
        ])
        expect(work.slice(3)).toEqual([0, 1, 0, 120, 0, 0, 1, 120, 1, 0, 120])
    })

    it('does not retain ids which have no script', async () => {
        const stale = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`stale-${i}`, {}]))
        const restyle = se.restyle
        const sizes: number[] = []
        se.restyle = (delta, settled) => {
            sizes.push(settled.size)
            return restyle.call(se, delta, settled)
        }
        try {
            await run([upload(), history(), layout(['SMA']), ['exec-sel', stale], ['exec-sel', { SMA: { color: 'red' } }]])
        } finally {
            se.restyle = restyle
        }
        expect(sizes).toEqual([1, 1])
    })

    it('removes an overlay which another script assigned to the edited producer', async () => {
        const work = await matches([upload(), history(), ['exec-all-scripts', [{
            id: 0, uuid: 'pane-0', scripts: [
                { uuid: 'a', type: 'EMA', props: {}, settings: {}, overlay: { prod: 'b' } },
                { uuid: 'b', type: 'SMA', props: {}, settings: {} }
            ]
        }]], ['exec-sel', { b: { color: 'red' } }], ['update-data', tick(last, 90)]])
        expect(work[3]).toBe(0)
    })

    // Text and fractional lengths leave odd sizes on the shared price buffers.
    // exec-sel keeps those buffers, so a later full run can return other rows.
    it.each<[string, any[]]>([
        ['text lengths', [{ MOM: { length: '100' } }, { MOM: { color: 'red' } }, { ROC: { length: '9' } }, { MOM: { color: 'blue' } }]],
        ['numbers after text', [{ ROC: { length: '9' } }, { ROC: { length: 9 } }, { MOM: { length: '100' } },
            { MOM: { color: 'red' } }, { MOM: { length: 100 } }, { MOM: { color: 'blue' } }]],
        ['a fraction', [{ MOM: { length: 12.5 } }, { MOM: { color: 'red' } }, { MOM: { length: 12 } }, { ROC: { color: 'red' } }]],
        ['Stoch text periods', [{ Stoch: { paramK: '9' } }, { Stoch: { kColor: 'red' } }, { Stoch: { paramK: '100' } }, { Stoch: { kColor: 'blue' } }]]
    ])('follows the retained buffers after %s', async (_name, deltas) => {
        const commands: Command[] = [upload(), history(), layout(['MOM', 'ROC', 'Stoch'])]
        deltas.forEach((delta, i) => commands.push(['exec-sel', delta], ['update-data', tick(last + (i >> 1) * minute, 90 + i)]))
        const recolor: Command = ['exec-sel', { MOM: { color: 'red' }, ROC: { color: 'red' } }]
        const work = await matches([...commands, recolor, layout(['MOM', 'ROC', 'Stoch']), recolor])
        expect(work.at(-3)).toBeGreaterThan(0)
        // A new full run creates new buffers.
        expect(work.at(-1)).toBe(0)
    })

    // Deterministic sequences, so a failure names the seed which found it.
    for (let seed = 1; seed <= 12; seed++) {
        it(`matches full runs after random live updates, seed ${seed}`, async () => {
            let state = seed * 7919
            const random = () => {
                state = Math.imul(state, 1664525) + 1013904223 >>> 0
                return state / 2 ** 32
            }
            const size = [3, 55, 80, 120][seed % 4]
            const row = (time: number) => {
                const x = random() < 0.12 && seed % 3 === 0 ? (random() < 0.7 ? NaN : 0) : 20 + random() * 100
                return [time, x, x + random() * 5, x - random() * 6, x + random() - 0.5, random() * 100]
            }
            const names = [...independent]
            const odd = seed > 8
            const rows = Array.from({ length: size }, (_, i) => row(minute * (100 + i)))
            const props = seed % 2 ? {} : { length: 3, number: 4, step: 3, smooth: 2, fast: 3, slow: 7,
                short: 2, long: 4, paramK: 3, paramD: 4, convLength: 3, baseLength: 4, laggingLength: 6 }
            const commands: Command[] = [upload(), history(structuredClone(rows)), layout(names, { props })]
            const fast: number[] = []
            let shown = 0
            for (let i = 0; i < 25; i++) {
                const changes: number[][] = []
                for (let n = 1 + Math.floor(random() * 4); n--;) {
                    const end = rows[rows.length - 1][0]
                    const kind = random()
                    if (kind < 0.35) rows.push(row(end + minute))
                    else if (kind < 0.45) rows.push(row(end + minute * (2 + Math.floor(random() * 9))))
                    else if (kind < 0.75) rows[rows.length - 1] = row(end)
                    // Late rows are ignored. Duplicates revise the last candle.
                    else if (kind < 0.85) { changes.push(row(end - minute * (1 + Math.floor(random() * 5)))); continue }
                    changes.push(rows[rows.length - 1])
                    if (kind > 0.93) changes.push(changes[changes.length - 1])
                }
                commands.push(['update-data', { ohlcv: structuredClone(changes) }])
                // A correction to an older candle arrives as a new history.
                const corrected = random() < 0.08
                if (corrected) {
                    const at = Math.floor(random() * (rows.length - 1))
                    rows[at] = row(rows[at][0])
                    commands.push(history(structuredClone(rows)))
                    if (random() < 0.5) commands.push(layout(names, { props }))
                }
                const some = names.filter(x => x !== 'Ichimoku' && random() < 0.4)
                if (!some.length) some.push('SMA')
                commands.push(['exec-sel', Object.fromEntries(some.map(x => [x, { zIndex: ++shown }]))])
                if (!corrected) fast.push(commands.length - 1)
                if (random() < 0.2) commands.push(['exec-sel', { RSI: { length: 2 + Math.floor(random() * 30) } }])
                if (odd && random() < 0.3) {
                    const lengths = ['9', '12', '100', 12.5, 0, -3, 200, 9]
                    const type = names[Math.floor(random() * names.length)]
                    const name = type === 'Stoch' ? 'paramK' : type === 'MACD' ? 'fast' : 'length'
                    const length = lengths[Math.floor(random() * lengths.length)]
                    commands.push(['exec-sel', { [type]: { [name]: length } }])
                    // A fraction makes every run fail until the buffers are new.
                    if (random() < (length === 12.5 ? 0.8 : 0.1)) commands.push(layout(names, { props }))
                }
            }
            const work = await matches(commands)
            // Make sure that the comparison covers edits which skip the history.
            if (size > 50 && !odd) expect(fast.filter(i => work[i] === 0).length).toBeGreaterThan(3)
        })
    }

    it('recalculates after a tick corrects a last candle which had no valid time', async () => {
        const rows = candles(120)
        rows[119][0] = NaN
        const work = await matches([
            upload(), history(rows), layout(['SMA']), ['update-data', tick(last, 90)],
            ['update-data', tick(last + minute, 91)], ['exec-sel', { SMA: { color: 'red' } }],
            ['update-data', tick(last + 2 * minute, 92)]
        ])
        expect(work[5]).toBe(121)
    })

    it.each<[string, Command[], any]>([
        ['a tick without a valid time', [['update-data', { ohlcv: [[NaN, 1, 2, 0, 1, 1]] }],
            ['update-data', tick(last + minute, 90)]], { color: 'red' }],
        ['a tick with other data', [['update-data', { ...tick(last, 90), extra: [] }]], { color: 'red' }],
        ['another command', [['send-meta-info', { tf: minute, range: [0, 1] }]], { color: 'red' }],
        ['a new upload', [history()], { color: 'red' }],
        ['an object value', [], { color: { val: 'red' } }],
        ['a changed calculation input', [], { color: 'red', length: 3 }],
        ['an unset calculation input', [], { length: undefined }],
        ['a name which the source mentions elsewhere', [], { close: 1 }]
    ])('recalculates after %s', async (_name, between, delta) => {
        const work = await matches([
            upload(), history(), layout(['SMA']), ...between, ['exec-sel', { SMA: delta }]
        ])
        expect(work.at(-1)).toBe(120)
    })

    it('recalculates overridden overlays and unknown scripts', async () => {
        const red: Command = ['exec-sel', { SMA: { color: 'red' } }]
        expect((await matches([upload(), history(), layout(['SMA'], { overlay: { name: 'Mine' } }), red])).at(-1)).toBe(120)
        expect((await matches([upload(), history(), layout(['SMA']), ['exec-sel', { gone: { color: 'red' } }]])).at(-1)).toBe(0)
        expect((await matches([upload(), history(), layout(['SMA']),
            ['exec-sel', { SMA: { color: 'red' }, RSI: { color: 'red' } }]])).at(-1)).toBe(120)
    })

    it('merges edits which arrive during a calculation or a recolor', async () => {
        const replies: any[] = []
        vi.spyOn(self, 'postMessage').mockImplementation((x: any) => { replies.push(structuredClone(x)) })
        const send = (id: string, [type, data]: Command) =>
            self.onmessage!({ data: { type, id, data: structuredClone(data) } } as MessageEvent)
        const finished = (id: string) => vi.waitFor(() => expect(replies.some(x => x.id === id)).toBe(true))
        const outputs = () => replies.filter(x => x.type === 'overlay-data').map(x => x.data[0].overlays[0])
        send('m1', upload())
        send('m2', history())
        send('m3', layout(['SMA']))
        send('m4', ['exec-sel', { SMA: { color: 'red' } }])
        send('m5', ['exec-sel', { SMA: { color: 'blue' } }])
        await finished('m5')
        expect(outputs().map(x => x.props.color)).toEqual(['#d1385c', 'blue'])
        expect(outputs()[1].data).toEqual(outputs()[0].data)
        for (let i = 0; i < 20; i++) send(`m6-${i}`, ['exec-sel', { SMA: { color: `color-${i}` } }])
        await finished('m6-19')
        expect(outputs().slice(2).map(x => x.props.color)).toEqual(['color-0', 'color-19'])
    })

    it('refuses sources which could use a display prop or have other effects', () => {
        const init = "prop('color', { type: 'color', def: 'red' })\nthis.specs = { props: { color: $props.color } }"
        const update = 'Spline(sma(close, $props.length), this.specs)'
        const props = { color: 'red', length: 2 }
        expect(onlyDisplay({ init, update }, props, { color: 'blue', extra: 1 })).toBe(true)
        for (const code of [
            { init, update: `let x = $props.color\n${update}` },
            { init, update: `let x = $props['color']\n${update}` },
            { init, update: `let { color } = $props\n${update}` },
            { init, update: `let p = $props\n${update}` },
            { init, update: `let x = self.src.props\n${update}` },
            { init, update: `signal('x', 1)\n${update}` },
            { init, update: `let x = Math.random()\n${update}` },
            { init: init.replace("'red'", 'self.src.props.length = 1'), update },
            { init, update: `Splines([1], this.specs)\n${update}` },
            { init, update: `let s = this.specs\n${update}` },
            { init, update: `${update}\nlet z = 1` },
            { init, update, post: 'close' },
            { init: `${init}\nthis.x = $props.color`, update },
            { init: init.replace("'red'", 'signal(1)'), update },
            { init: init.replace('$props.color', '$props.color ? 1 : 2'), update },
            { init: init.replace('$props.color', 'close'), update }
        ]) expect(onlyDisplay(code, props, { color: 'blue' })).toBe(false)
    })

    // Last, since a custom source rules out reuse for the life of the worker.
    it('recalculates once a custom source was loaded, even before the next execution', async () => {
        const red: Command = ['exec-sel', { SMA: { color: 'red' } }]
        const work = await matches([
            upload(), history(), layout(['SMA']), upload({ builtinsOnly: false }), red, red,
            ['update-data', tick(last, 90)], red, history(), layout(['SMA']), red,
            upload(), history(), layout(['SMA']), red, red
        ])
        expect([4, 5, 7, 10, 14, 15].map(i => work[i])).toEqual([120, 120, 120, 120, 120, 120])
    })
})
