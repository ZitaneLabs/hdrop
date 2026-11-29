const copy = document.getElementById('copy')
const commands = document.getElementById('commands')
const label = document.getElementById('copy-label')
const status = document.getElementById('copy-status')

copy.hidden = false
copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(commands.textContent)
    label.textContent = 'Copied'
    status.textContent = 'Installation commands copied.'
  } catch {
    window.getSelection().selectAllChildren(commands)
    label.textContent = 'Text selected'
    status.textContent = 'Commands selected. Use your device’s copy command.'
  }
})

copy.addEventListener('blur', () => {
  label.textContent = 'Copy'
  status.textContent = ''
})
