/**
 * Label-keyed registry that lets a caller attach its own update sink to one ACP
 * run. The activation spec's `label` is the only field both sides see.
 */

const sinks = new Map()

/**
 * Register the update sink for one label.
 * @param {string} label - activation label the caller passes to `startActivation`.
 * @param {{onUpdate: (update: unknown) => void}} sink - receives every raw ACP `session/update` payload.
 * @returns {() => void} idempotent detach.
 */
export function registerMirrorSink(label, sink) {
  sinks.set(label, sink)
  return () => {
    if (sinks.get(label) === sink) sinks.delete(label)
  }
}

/**
 * Look up the sink registered for an activation label.
 * @param {string | undefined} label - provider-visible activation label.
 * @returns {{onUpdate: (update: unknown) => void} | undefined} the sink, when present.
 */
export function mirrorSinkFor(label) {
  return typeof label === 'string' ? sinks.get(label) : undefined
}
