async function stopWorker(popup, worker) {
  // Playwright can retain the same Worker wrapper across restarts. Observe Chromium itself.
  const cdp = await popup.context().newCDPSession(popup)
  function waitForState(status) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(`Worker did not reach ${status}`)), 5000)
      function update({versions}) {
        const found = versions.find(v => v.scriptURL === worker.url() && v.runningStatus === status)
        if (!found) return
        clearTimeout(timer)
        cdp.off('ServiceWorker.workerVersionUpdated', update)
        resolve(found.versionId)
      }
      cdp.on('ServiceWorker.workerVersionUpdated', update)
    })
  }
  await worker.evaluate(() => { self.priorInstance = true })
  const running = waitForState('running')
  await cdp.send('ServiceWorker.enable')
  const versionId = await running
  const stopped = waitForState('stopped')
  await cdp.send('ServiceWorker.stopWorker', {versionId})
  await stopped
  await cdp.detach()
}

module.exports = stopWorker
