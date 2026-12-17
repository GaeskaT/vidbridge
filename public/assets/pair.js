(() => {
  const form = document.getElementById('pair-form');
  const codeInput = document.getElementById('pair-code-input');
  const nameInput = document.getElementById('pair-name-input');
  const errorBox = document.getElementById('pair-error');
  const submit = document.getElementById('pair-submit');
  const statusEl = document.getElementById('pair-status');

  codeInput.addEventListener('input', () => {
    const digits = codeInput.value.replace(/\D+/g, '').slice(0, 6);
    if (codeInput.value !== digits) codeInput.value = digits;
    errorBox.classList.add('hidden');
    statusEl.textContent = digits.length === 6 ? 'Press Pair this screen (or wait — it pairs automatically).' : '';
  });

  let busy = false;

  async function attempt(code, { silent = false } = {}) {
    if (busy) return false;
    busy = true;
    if (!silent) {
      submit.disabled = true;
      submit.textContent = 'Pairing…';
    }
    try {
      const res = await fetch('/api/tv/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: code || '', name: nameInput.value.trim() }),
      });
      let data = null;
      try {
        data = await res.json();
      } catch {}
      if (res.ok && data && data.ok) {
        statusEl.textContent = 'Paired. Opening your library…';
        window.location.replace('/tv');
        return true;
      }
      if (!silent) {
        errorBox.textContent = (data && data.error) || 'That pairing code is incorrect or has expired. Check the code on the PC dashboard.';
        errorBox.classList.remove('hidden');
      }
      return false;
    } catch {
      if (!silent) {
        errorBox.textContent = 'Cannot reach the VidBridge server on the PC. Check that it is still running and that both devices are on the same network.';
        errorBox.classList.remove('hidden');
      }
      return false;
    } finally {
      busy = false;
      if (!silent) {
        submit.disabled = false;
        submit.textContent = 'Pair this screen';
      }
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const code = codeInput.value.replace(/\D+/g, '').slice(0, 6);
    if (code.length !== 6) {
      errorBox.textContent = 'Enter the full 6-digit code shown on the PC dashboard.';
      errorBox.classList.remove('hidden');
      codeInput.focus();
      return;
    }
    errorBox.classList.add('hidden');
    attempt(code);
  });

  codeInput.focus();

  setInterval(() => {
    if (document.hidden || codeInput.value.trim()) return;
    statusEl.textContent = 'Listening for this TV on the PC…';
    attempt('', { silent: true }).then((ok) => {
      if (!ok && !document.hidden && !codeInput.value.trim()) {
        statusEl.textContent = 'Enter the code from the PC dashboard, or wait while the PC looks for this TV.';
      }
    });
  }, 4000);
})();
