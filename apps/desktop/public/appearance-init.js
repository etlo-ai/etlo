;(function () {
  var appearance = 'dark'
  try {
    var saved = localStorage.getItem('etlo:appearance') ?? localStorage.getItem('etlo:theme')
    if (saved === 'system' || saved === 'light' || saved === 'dark') appearance = saved
  } catch {}
  var dark =
    appearance === 'dark' ||
    (appearance === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  var root = document.documentElement
  root.classList.toggle('dark', dark)
  try {
    if (window.etlo && typeof navigator !== 'undefined' && /\bMac/.test(navigator.userAgent)) {
      root.setAttribute('data-vibrancy', '')
    }
  } catch {}

  try {
    var paint = JSON.parse(localStorage.getItem('etlo:theme-paint'))
    var variables = paint[dark ? 'dark' : 'light']
    if (typeof variables !== 'object') return
    for (var name in variables) {
      if (name.slice(0, 2) === '--' && typeof variables[name] === 'string') {
        root.style.setProperty(name, variables[name])
      }
    }
  } catch {}
})()
