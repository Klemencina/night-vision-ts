import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Parser from '../../src/core/navy/parser'
import se from '../../src/core/se/script_engine'
import { displayProps, onlyDisplay } from '../../src/core/se/displayProps'
import '../../src/core/se/worker'

const sources = Object.values(import.meta.glob('../../src/scripts/indicators/*.navy', { eager: true }))
    .map((x: any) => x.default)
const shipped = Object.fromEntries(sources.flatMap(src => new Parser(src).indicators)
    .map(x => [x.tagProps.name, { code: { init: x.init, update: x.update, post: x.post } }]))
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
        i % 2 === n ? [{ uuid: type, type, props: {}, settings: {}, ...script }] : [])
}))]

// Runs commands through the worker and counts historical candles for each.
// Random IDs become producer names after checking that every reply renews them.
async function run(commands: Command[], calculate = false) {
    reset()
    const replies: any[] = []
    const ids = new Map<string, string>()
    let waiting: (() => void) | undefined
    vi.spyOn(self, 'postMessage').mockImplementation((message: any) => {
        const { type, id, data } = structuredClone(message)
        if (type === 'overlay-data') {
            for (const pane of data) {
                pane.overlays.forEach((ov: any, i: number) => {
                    ids.set(ov.uuid, `${pane.uuid}-${i}-${ov.prod}`)
                    ov.uuid = ids.get(ov.uuid)
                })
            }
        }
        if (type === 'engine-state') delete data.last_perf
        const known = type === 'overlay-update'
            ? Object.fromEntries(Object.entries(data).map(([key, x]) => [ids.get(key), x])) : data
        replies.push({ type, data: known })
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
                    : display?.has(name) || /^(prec|zIndex)$/.test(name) ? [3, -7.5, 'x', null] : [calculated[name]]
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
        // A tick requires a new run of the edited script. Other edits do not.
        expect(work.slice(3)).toEqual([0, 1, 120, 0, 120, 120, 0, 1, 1, 121, 0, 121, 1])
    })

    it.each<[string, Command[], any]>([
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
    it('recalculates once a custom source was loaded', async () => {
        const red: Command = ['exec-sel', { SMA: { color: 'red' } }]
        const work = await matches([
            upload({ builtinsOnly: false }), history(), layout(['SMA']), red,
            upload(), history(), layout(['SMA']), red
        ])
        expect([work[3], work[7]]).toEqual([120, 120])
    })
})
