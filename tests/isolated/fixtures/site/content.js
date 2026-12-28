// Synthetic generic site adapter: only this file touches the page DOM.
(() => {
  const marker = 'data-isolated-adapter'
  const label = 'Open in tools'
  const selector = '[data-item-path]'
  let queued = false

  function linkFor(item) {
    const href = destination(item.getAttribute('data-item-path') || '')
    let link = item.querySelector(`[${marker}]`)
    if (!href) {
      if (link) link.remove()
      return
    }
    if (!link) {
      link = document.createElement('a')
      link.setAttribute(marker, '')
      link.setAttribute('aria-label', label)
      link.setAttribute('title', label)
      link.setAttribute('target', '_blank')
      link.setAttribute('rel', 'noopener noreferrer')
      link.textContent = label
      link.addEventListener('click', event => event.stopPropagation())
      item.append(link)
    }
    if (link.getAttribute('href') !== href) link.setAttribute('href', href)
  }

  function render() {
    queued = false
    for (const item of document.querySelectorAll(selector)) linkFor(item)
    for (const link of document.querySelectorAll(`[${marker}]`)) {
      if (!link.closest(selector)) link.remove()
    }
  }

  function schedule() {
    if (queued) return
    queued = true
    queueMicrotask(render)
  }

  new MutationObserver(schedule).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-item-path'],
  })
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !sender.url?.endsWith('/status.html') ||
        message?.type !== 'isolated-site-status') return false
    render()
    reply({ready: true, links: document.querySelectorAll(`[${marker}][href]`).length})
    return false
  })
  schedule()
})()
