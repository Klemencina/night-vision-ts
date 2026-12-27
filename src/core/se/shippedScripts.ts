// Tells whether all indicators of the worker are the ones shipped with the library.
// Kept here because scripts can reach & change everything in the script engine

let builtIns = new Set<string>()
let onlyBuiltIns = true

/** Set names of the uploaded indicators that are shipped with the library */
export function setBuiltIns(names: string[] = []): void {
    builtIns = new Set(names)
}

/**
 * Check indicators of the chart before running any of their code. A custom one can
 * change prices, functions of the worker or other scripts, so the first one turns
 * columns off for the lifetime of the worker
 */
export function checkScripts(scripts: { type: string }[]): void {
    onlyBuiltIns &&= scripts.every(x => builtIns.has(x.type))
}

/** No custom indicator has been on the chart so far */
export function onlyShippedScripts(): boolean {
    return onlyBuiltIns
}
