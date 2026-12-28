export async function loadCore(env = {}) {
  const { instance } = await WebAssembly.instantiateStreaming(fetch('core.wasm'), {env})
  instance.exports.__wasm_call_ctors?.()
  return instance.exports
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', {fatal: true})

// Chrome storage and JSON.parse both represent numbers as IEEE 754 doubles.
function checkNumber(key, value) {
  if (typeof value === 'number' && (!Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw RangeError(`Unsafe number in ${key}. Use a string for large IDs.`)
  }
  return value
}

// Blood borrows each input slice for one call. A Wasm allocation may grow memory.
function call(core, fn, ...values) {
  const buffers = values.map(value => value instanceof Uint8Array ? value : encoder.encode(value))
  const size = buffers.reduce((n, b) => n + b.length, 1)
  const base = core.blood_alloc(size, 16) >>> 0
  if (!base) throw Error('Unable to allocate input')
  try {
    let ptr = base
    const args = []
    for (const bytes of buffers) {
      new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
      args.push(ptr, bytes.length)
      ptr += bytes.length
    }
    return fn(...args)
  } finally { core.blood_free(base, size) }
}

// Messages cross Chrome as JSON strings. Bound both directions before decoding.
export function parseMessage(raw) {
  if (typeof raw !== 'string' || raw.length > 65536) throw Error('Invalid message')
  return JSON.parse(raw, checkNumber)
}

async function bounded(promise) {
  let timer
  try {
    return await Promise.race([promise, new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 5000)
    })])
  } finally { clearTimeout(timer) }
}

export async function captureTab() {
  try {
    const tabs = await bounded(chrome.tabs.query({active: true, currentWindow: true}))
    const tab = tabs?.[0]
    return tab && {tabId: tab.id, windowId: tab.windowId}
  } catch { return null }
}

async function requestReply({action, request, target}) {
  const failure = reason => ({action, reason, reply: ''})
  try {
    parseMessage(request)
    const tab = await target
    if (target && !tab) return failure('Page unavailable')
    const message = {type: target ? 'blood.page.v1' : 'blood.worker.v1', request, ...tab}
    const response = await bounded(chrome.runtime.sendMessage(message))
    if (response && Object.keys(response).length === 1) {
      if (response.error === 'Page unavailable') return failure(response.error)
      parseMessage(response.reply)
      return {action, reply: response.reply, reason: ''}
    }
  } catch {
    // A disconnected worker or invalid payload follows the same typed failure path.
  }
  return failure('Worker unavailable')
}

export async function createBridge(emit) {
  let candidate, failure
  const core = await loadCore({emit(kind, action, ptr, length) {
    // Never unwind through Wasm while Blood has the popup state checked out.
    // Defer host errors (including invalid byte slices) until the export returns.
    if (failure) return
    try {
      const payload = decoder.decode(new Uint8Array(core.memory.buffer, ptr >>> 0, length))
      if (kind === -1) candidate = payload
      else emit(kind, action, payload)
    } catch (error) { failure = {error} }
  }})
  function checked(result) {
    if (failure) {
      const {error} = failure
      failure = undefined
      throw error
    }
    return result
  }
  function invoke(name, ...values) {
    candidate = undefined
    if (checked(call(core, core[name], ...values)) === 0 || candidate === undefined) {
      throw Error(`Invalid ${name} input or result`)
    }
    return candidate
  }
  function render(state) {
    const result = core.initialize ? call(core, core.render, JSON.stringify(state)) : core.render(state)
    if (checked(result) === 0) throw Error('Invalid popup state')
  }
  return {core, invoke, render}
}

async function loadData(source) {
  if (!source) return new Uint8Array()
  const response = await fetch(source)
  if (!response.ok) throw Error('Unable to load bundled data')
  return new Uint8Array(await response.arrayBuffer())
}

export async function createModel(emit) {
  const {field, source} = document.body.dataset
  const persist = chrome.runtime.getManifest().permissions?.includes('storage')
  const key = field || 'state'
  const [{core, invoke, render}, data] = await Promise.all([createBridge(emit), loadData(source)])
  const resident = Boolean(core.open_model)
  const structured = resident || Boolean(core.initialize)
  let state = 0
  if (resident) {
    if (persist || field) throw Error('Resident state cannot use storage')
    state = call(core, core.open_model, data)
    if (!state) throw Error('Unable to initialize popup')
  } else if (structured) {
    state = JSON.parse(invoke('initialize', data), checkNumber)
    if (field && !Object.hasOwn(state, field)) throw Error('Unknown persistent field')
  }
  if (persist) {
    const stored = await chrome.storage.local.get(key)
    if (Object.hasOwn(stored, key)) {
      if (structured) JSON.stringify(stored[key], checkNumber)
      if (field) state[field] = stored[key]
      else if (structured || (stored[key] | 0) === stored[key]) state = stored[key]
    }
  }
  const durable = value => field ? value[field] : value
  return {
    structured,
    render() { render(state) },
    async dispatch(event) {
      let next
      if (structured) {
        const message = event.Worker ? await requestReply(event.Worker) : event
        const operation = event.Worker ? 'deliver' : 'dispatch'
        if (resident) {
          if (!call(core, core[operation].bind(null, state), JSON.stringify(message))) {
            throw Error('Invalid popup event')
          }
          return
        }
        next = JSON.parse(invoke(operation, JSON.stringify(state), JSON.stringify(message)), checkNumber)
      } else next = core.dispatch(state, event.Click.action)
      if (persist && JSON.stringify(durable(next)) !== JSON.stringify(durable(state))) {
        await chrome.storage.local.set({[key]: durable(next)})
      }
      state = next
    }
  }
}
