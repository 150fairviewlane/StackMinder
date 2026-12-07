// Public playbook page: "Copy as text for AGENTS.md".
const btn = document.getElementById('copy-text');
const text = document.getElementById('pb-text');
if (btn && text) {
  btn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text.value);
      btn.textContent = 'Copied. Paste it into AGENTS.md, replit.md or CLAUDE.md';
    } catch {
      text.hidden = false;
      text.rows = 16;
      text.select();
      btn.textContent = 'Select the text below and copy it';
    }
  });
}
