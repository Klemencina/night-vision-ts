// Wait until a canvas outside the document is attached and laid out.
// Returns null when there is nothing to wait for

export default function whenAttached(
    canvas: HTMLCanvasElement,
    ready: () => void
): ResizeObserver | null {
    if (canvas.isConnected || typeof ResizeObserver === 'undefined') return null
    // The callback runs before the first paint that includes the canvas
    const observer = new ResizeObserver(() => {
        if (!canvas.isConnected) return
        observer.disconnect()
        ready()
    })
    observer.observe(canvas)
    // User styles can keep the canvas itself at zero size
    const chart = canvas.closest('.night-vision')
    if (chart) observer.observe(chart)
    return observer
}
