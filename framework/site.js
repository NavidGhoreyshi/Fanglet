// Package the module inline so no resource has to be exposed to a web page.
(() => {
  'use strict'
  const binary = atob('@wasm@')
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let result
  const core = new WebAssembly.Instance(new WebAssembly.Module(bytes), {env: {
    emit(ptr, length) {
      result = decoder.decode(new Uint8Array(core.memory.buffer, ptr >>> 0, length))
    }
  }}).exports
  core.__wasm_call_ctors?.()

  function destination(path) {
    if (!path || path.length > 2048) return ''
    const input = encoder.encode(path)
    const ptr = core.blood_alloc(input.length, 16) >>> 0
    if (!ptr) return ''
    try {
      result = ''
      new Uint8Array(core.memory.buffer, ptr, input.length).set(input)
      core.resolve(ptr, input.length)
      return result
    } finally { core.blood_free(ptr, input.length) }
  }

  /* @adapter@ */
})()
