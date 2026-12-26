// Scripts preprocessing/store
// TODO: ScriptHub - shared script storage
// (sharing prefabs b/w nvjs instances)

import Parser from '../core/navy/parser'
import WebWork from '../core/se/webWork'

const Overlays = (import.meta as any).glob('../scripts/*.navy', { eager: true })
const Tools = (import.meta as any).glob('../scripts/tools/*.navy', { eager: true })
const Indicators = (import.meta as any).glob('../scripts/indicators/*.navy', { eager: true })

// Bundled sources never change, so all charts share their parsers.
// Everything a chart can modify is copied in Scripts.parse()
const builtIn: string[] = [Overlays, Tools, Indicators]
    .flatMap(x => Object.values(x).map(m => (m as any).default))
const parsers = new Map<string, Parser | null>(builtIn.map(s => [s, null]))

function parseScript(src: string): Parser {
    // Custom scripts are compiled here, so their errors reject init()
    if (!parsers.has(src)) return new Parser(src)
    let parser = parsers.get(src)
    if (!parser) {
        parser = new Parser(src, undefined, true)
        parsers.set(src, parser)
    }
    return parser
}

// Define a regular property with a value computed on the first access
function lazyProp(obj: any, key: string, get: () => unknown): void {
    const set = (value: unknown) => Object.defineProperty(obj, key, {
        value, writable: true, enumerable: true, configurable: true
    })
    Object.defineProperty(obj, key, {
        get: () => {
            const value = get()
            set(value)
            return value
        },
        set, enumerable: true, configurable: true
    })
}

interface Prefab {
    name: string
    author: string
    version: string
    ctx: string
    redrawOnCursor: boolean
    make: Function
    static: any
}

interface IScript {
    name: string
    author: string
    version: string
    code: {
        init: string
        update?: string
        post?: string
    }
    propsMeta?: { name: string; type: string; def: any }[]
}

class Scripts {
    ww: any
    srcLib: string[]
    prefabs: { [key: string]: Prefab }
    iScripts: { [key: string]: IScript }

    constructor(id: string) {
        this.ww = WebWork.instance(id, null)
        this.srcLib = []
        this.prefabs = {}
        this.iScripts = {}
    }

    async init(srcs: string[] = []): Promise<void> {
        this.srcLib = [...builtIn, ...srcs]
        this.parse()

        await this.ww.exec('upload-scripts', {
            prefabs: Object.keys(this.prefabs).reduce((a: any, k) => {
                a[k] = {
                    name: this.prefabs[k].name,
                    author: this.prefabs[k].author,
                    version: this.prefabs[k].version
                }
                return a
            }, {}),
            iScripts: this.iScripts
        })
    }

    parse(): void {
        this.prefabs = {}
        this.iScripts = {}
        // Built-in overlays compile on first use. A page that forbids
        // eval (CSP) must still fail here and not in the middle of a render
        new Function('')
        for (const s of this.srcLib) {
            let parser = parseScript(s)
            for (const ov of parser.overlays) {
                const prefab = {
                    name: ov.tagProps.name,
                    author: ov.tagProps.author,
                    version: ov.tagProps.version,
                    ctx: ov.tagProps.ctx || 'Canvas',
                    redrawOnCursor: ov.tagProps.redrawOnCursor !== 'false'
                } as Prefab
                lazyProp(prefab, 'make', () => ov.compile().prefab)
                // Static functions of a custom script may keep state in this object
                lazyProp(prefab, 'static', () => {
                    const obj = ov.compile().static
                    return parsers.has(s) ? { ...obj } : obj
                })
                this.prefabs[prefab.name] = prefab
            }
            for (const ind of parser.indicators) {
                this.iScripts[ind.tagProps.name] = {
                    name: ind.tagProps.name,
                    author: ind.tagProps.author,
                    version: ind.tagProps.version,
                    code: {
                        init: ind.init,
                        update: ind.update,
                        post: ind.post
                    },
                    propsMeta: ind.propsMeta.map(x => ({ ...x }))
                }
            }
        }
    }
}

let instances: { [id: string]: Scripts } = Object.create(null)

function instance(id: string): Scripts {
    if (!instances[id]) {
        instances[id] = new Scripts(id)
    }
    return instances[id]
}

function release(id: string): void {
    delete instances[id]
}

export { Scripts, instance, release }
export default { instance, release }
