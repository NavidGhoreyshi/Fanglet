async function checkTab() {
  const status = document.getElementById('status')
  try {
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true})
    const result = await chrome.tabs.sendMessage(tab.id, {type: 'isolated-site-status'}, {frameId: 0})
    document.getElementById('counts').textContent = `${result.links} links`
    status.textContent = result.ready ? 'Adapter ready' : 'Adapter waiting'
    status.dataset.state = 'ready'
  } catch {
    status.textContent = 'Site unavailable'
    status.dataset.state = 'unreachable'
  }
}
checkTab()
