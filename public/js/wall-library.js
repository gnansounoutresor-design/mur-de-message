(() => {
  const STORAGE_KEY = 'mur-saved-walls';

  function read() {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      return Array.isArray(value) ? value.filter(item => item && typeof item.url === 'string') : [];
    } catch { return []; }
  }

  function write(walls) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(walls.slice(0, 50))); } catch {}
  }

  function save(url, title) {
    if (!url) return false;
    const walls = read().filter(item => item.url !== url);
    walls.unshift({ url, title: title || 'Mur invité', addedAt: Date.now() });
    write(walls);
    return true;
  }

  function remove(url) { write(read().filter(item => item.url !== url)); }
  function appLink(url) { return `murmessages://save?url=${encodeURIComponent(url)}`; }
  function downloadLink() { return 'https://github.com/gnansounoutresor-design/mur-de-message-mobile'; }

  window.MurWallLibrary = { read, save, remove, appLink, downloadLink };
})();
