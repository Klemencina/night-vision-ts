// Scripts preprocessing/store
// TODO: ScriptHub - shared script storage
// (sharing prefabs b/w nvjs instances)

import Parser from '../core/navy/parser'
import WebWork from '../core/se/webWork'

const Overlays = (import.meta as any).glob('../scripts/*.navy', { eager: true })
const Tools = (import.meta as any).glob('../scripts/tools/*.navy', { eager: true })
const Indicators = (import.meta as any).glob('../scripts/indicators/*.navy', { eager: true })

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
    private shipped = 0
    // Custom scripts are limited to overlays, which only draw on the main
    // thread, and their names cannot change how shipped indicators compile.
    private drawingOnly = true

    constructor(id: string) {
        this.ww = WebWork.instance(id, null)
        this.srcLib = []
        this.prefabs = {}
        this.iScripts = {}
    }

    async init(srcs: string[] = []): Promise<void> {
        this.srcLib = Object.values(Overlays).map(x => (x as any).default)
        this.srcLib.push(...Object.values(Tools).map(x => (x as any).default))
        this.srcLib.push(...Object.values(Indicators).map(x => (x as any).default))
        this.shipped = this.srcLib.length
        this.srcLib.push(...srcs)
        this.parse()

        await this.ww.exec('upload-scripts', {
            // Custom sources can replace a built-in under the same name.
            builtinsOnly: srcs.length === 0,
            drawingOnly: this.drawingOnly,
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
        this.drawingOnly = true
        const shipped = this.srcLib.slice(0, this.shipped)
        for (const [i, s] of this.srcLib.entries()) {
            const custom = i >= this.shipped
            let parser = new Parser(s)
            // Even an unused indicator can become active during a refresh.
            if (custom && parser.indicators.length) this.drawingOnly = false
            for (var ov of parser.overlays) {
                const name = ov.tagProps.name
                // Indicators call overlays by name. Any mention in a shipped
                // source counts, so an unrelated match only costs speed.
                if (custom && (!/^[A-Z]\w*$/.test(name) || name in this.prefabs ||
                    shipped.some(src => src.includes(name)))) this.drawingOnly = false
                this.prefabs[ov.tagProps.name] = {
                    name: ov.tagProps.name,
                    author: ov.tagProps.author,
                    version: ov.tagProps.version,
                    ctx: ov.tagProps.ctx || 'Canvas',
                    redrawOnCursor: ov.tagProps.redrawOnCursor !== 'false',
                    make: ov.prefab,
                    static: ov.static
                }
            }
            for (var ind of parser.indicators) {
                this.iScripts[ind.tagProps.name] = {
                    name: ind.tagProps.name,
                    author: ind.tagProps.author,
                    version: ind.tagProps.version,
                    code: {
                        init: ind.init,
                        update: ind.update,
                        post: ind.post
                    },
                    propsMeta: ind.propsMeta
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
