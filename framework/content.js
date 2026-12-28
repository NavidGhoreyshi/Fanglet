// MV3 loads this in the isolated world of matched top frames only.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('worker.js') ||
      message !== 'blood.snapshot.v1') return false
  const clip = (value, length) => value.slice(0, length).toWellFormed()
  reply({
    title: clip(document.title, 512),
    language: clip(document.documentElement.lang || '', 64),
    headings: document.querySelectorAll('h1,h2,h3,h4,h5,h6').length
  })
})
