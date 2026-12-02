const copy = document.getElementById('copy')
const methods = document.getElementById('install-methods')
const label = document.getElementById('copy-label')
const status = document.getElementById('copy-status')

copy.hidden = false
copy.addEventListener('click', async () => {
  const selected = methods.querySelector('input:checked')
  const command = document.getElementById(selected.value + '-command')
  try {
    await navigator.clipboard.writeText(command.textContent)
    if (!selected.checked) return
    label.textContent = 'Copied'
    status.textContent = 'Installation command copied.'
  } catch {
    if (!selected.checked) return
    window.getSelection().selectAllChildren(command)
    label.textContent = 'Text selected'
    status.textContent = 'Command selected. Use your device’s copy command.'
  }
})

function resetCopy() {
  label.textContent = 'Copy'
  status.textContent = ''
}
copy.addEventListener('blur', resetCopy)
methods.addEventListener('change', resetCopy)
