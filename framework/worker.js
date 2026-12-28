import { createBridge, parseMessage } from './host.js'

let bridge

async function snapshot({tabId, windowId}, sender) {
  if (!chrome.runtime.getManifest().content_scripts || !Number.isInteger(tabId) || tabId < 0) return null
  // Toolbar senders have no tab. A popup opened as a page has a specific window.
  const sourceWindow = sender.tab?.windowId ?? (await chrome.windows.getLastFocused()).id
  if (windowId !== sourceWindow) return null
  const tab = await chrome.tabs.get(tabId)
  if (!tab.active || tab.windowId !== windowId) return null
  const page = await chrome.tabs.sendMessage(tabId, 'blood.snapshot.v1', {frameId: 0})
  if (typeof page?.title !== 'string' || page.title.length > 512 ||
      typeof page.language !== 'string' || page.language.length > 64 ||
      !Number.isInteger(page.headings) || page.headings < 0 || page.headings > 2147483647) return null
  return {title: page.title, language: page.language, headings: page.headings}
}

async function respond(message, sender) {
  const {type, request} = message
  parseMessage(request)
  let page = null
  if (type === 'blood.page.v1') {
    page = await snapshot(message, sender).catch(() => null)
    if (!page) return {error: 'Page unavailable'}
  }
  // Only cache the module instance. Each request provides all of its own inputs.
  bridge ??= createBridge().catch(error => { bridge = undefined; throw error })
  const {invoke} = await bridge
  const reply = invoke('respond', request, JSON.stringify(page))
  parseMessage(reply)
  return {reply}
}

// Register before any async work so the first event after suspension can wake us.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html') ||
      (message?.type !== 'blood.worker.v1' && message?.type !== 'blood.page.v1')) return false
  respond(message, sender).then(reply, () => reply({error: 'Worker unavailable'}))
  return true
})
