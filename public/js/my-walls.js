(() => {
  const form = document.getElementById('wallForm');
  const urlInput = document.getElementById('wallUrl');
  const nameInput = document.getElementById('wallName');
  const list = document.getElementById('wallList');
  const status = document.getElementById('status');
  const count = document.getElementById('count');

  function escapeHtml(value) { const node = document.createElement('div'); node.textContent = value; return node.innerHTML; }
  function titleFor(url) {
    try { return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || 'Mur invité').replaceAll('-', ' '); }
    catch { return 'Mur invité'; }
  }
  function render() {
    const walls = window.MurWallLibrary.read();
    count.textContent = `${walls.length} enregistré${walls.length > 1 ? 's' : ''}`;
    if (!walls.length) {
      list.innerHTML = '<p class="empty">Aucun mur pour le moment. Colle le lien reçu par invitation ci-dessus.</p>';
      return;
    }
    list.innerHTML = walls.map(wall => `<article class="wall-card" data-url="${escapeHtml(wall.url)}"><div><h3>${escapeHtml(wall.title || titleFor(wall.url))}</h3><p>${escapeHtml(wall.url)}</p></div><div class="actions"><a class="primary" href="${escapeHtml(wall.url)}">Ouvrir</a><a class="secondary open-app" href="${escapeHtml(window.MurWallLibrary.appLink(wall.url))}">Ouvrir dans l’app</a><button class="secondary remove" type="button">Retirer</button></div></article>`).join('');
    list.querySelectorAll('.remove').forEach(button => button.addEventListener('click', () => { window.MurWallLibrary.remove(button.closest('.wall-card').dataset.url); render(); }));
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const url = urlInput.value.trim();
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
      window.MurWallLibrary.save(url, nameInput.value.trim() || titleFor(url));
      status.textContent = 'Mur enregistré. Tu peux maintenant le retrouver ici ou dans l’application.';
      form.reset();
      render();
    } catch { status.textContent = 'Entre un lien de mur valide.'; }
  });
  render();
})();
