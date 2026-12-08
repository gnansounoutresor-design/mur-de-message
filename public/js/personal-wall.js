(() => {
  const board = document.getElementById('board');
  const pageShell = document.getElementById('wallPage');
  const wallTitle = document.getElementById('wallTitle');
  const wallStatus = document.getElementById('wallStatus');
  const compose = document.getElementById('compose');
  const composePseudo = document.getElementById('composePseudo');
  const input = document.getElementById('messageInput');
  const pinButton = document.getElementById('pinMessage');
  const charCount = document.getElementById('charCount');
  const composeError = document.getElementById('composeError');
  const loadOlderButton = document.getElementById('loadOlder');
  const shareButton = document.getElementById('shareWall');
  const saveWallAppButton = document.getElementById('saveWallApp');
  const wallPhotoInput = document.getElementById('wallPhotoInput');
  const wallPhotoPreview = document.getElementById('wallPhotoPreview');
  const removeWallPhotoButton = document.getElementById('removeWallPhoto');
  const messages = new Map();
  const reactionEmojis = ['❤️','😂','😮','😢','😡','👍','🎉'];
  let visitorToken = '';
  let slug = '';
  let nextCursor = null;
  let changeCursor = null;
  let loading = false;
  let syncing = false;
  let syncQueued = false;
  let syncingAppearance = false;
  let syncTimer = 0;
  let appearanceTimer = 0;
  let unsubscribeRealtime = null;
  let photoData = null;

  document.addEventListener('contextmenu', event => {
    if (event.target instanceof Element && event.target.closest('.note-photo, .photo-preview img')) event.preventDefault();
  });
  document.addEventListener('dragstart', event => {
    if (event.target instanceof Element && event.target.closest('.note-photo, .photo-preview img')) event.preventDefault();
  });

  function visitorKey() {
    try {
      let token = localStorage.getItem('mur-visitor-token');
      if (!token) { token = crypto.randomUUID(); localStorage.setItem('mur-visitor-token', token); }
      return token;
    } catch { return crypto.randomUUID(); }
  }
  function headers(extra = {}) { return { ...extra, 'X-Visitor-Token': visitorToken }; }
  async function responseError(response) {
    try { return (await response.json()).error || `Erreur ${response.status}`; }
    catch { return `Erreur ${response.status}`; }
  }
  async function ensureSession() {
    visitorToken = visitorKey();
    const response = await fetch('/api/session', { method: 'POST', headers: headers() });
    if (!response.ok) throw new Error(await responseError(response));
    return response.json();
  }
  function showPseudonym(pseudonym) {
    if (typeof pseudonym !== 'string' || !pseudonym) return;
    window.wallPseudonym = pseudonym;
    composePseudo.textContent = pseudonym;
  }
  async function loadWall() {
    const response = await fetch(`/api/public-walls/${encodeURIComponent(slug)}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(await responseError(response));
    return response.json();
  }
  async function syncAppearance() {
    if (syncingAppearance || document.visibilityState !== 'visible') return;
    syncingAppearance = true;
    try {
      const wasUnavailable = compose.hidden;
      const wall = await loadWall();
      applyWall(wall);
      if (wasUnavailable) await loadAndRender({ quiet: true });
    } catch (error) {
      if (error.message.includes('suspendu') || error.message.includes('introuvable')) {
        compose.hidden = true;
        shareButton.hidden = true;
        if (saveWallAppButton) saveWallAppButton.hidden = true;
        wallStatus.textContent = error.message;
      }
    } finally { syncingAppearance = false; }
  }
  function applyWall(wall) {
    document.title = `${wall.title} — Mur de Messages`;
    wallTitle.textContent = wall.title;
    pageShell.style.setProperty('--wall-frame', wall.appearance.frame);
    pageShell.style.backgroundColor = wall.appearance.background;
    board.style.setProperty('--wall-note', wall.appearance.note);
    board.style.setProperty('--wall-text', wall.appearance.text);
    board.style.setProperty('--wall-pin', wall.appearance.pin);
    board.dataset.font = wall.appearance.font;
    pageShell.dataset.decoration = wall.appearance.decoration;
    const icons = { winter: ' ✦', spring: ' ❀', pink: ' ♡', blue: ' ✦', autumn: ' ✿', 'new-year': ' 🎉', love: ' 💗', ramadan: ' 🌙', earth: ' 🌍', family: ' 🤝', pride: ' 🌈', summer: ' ☀️', school: ' 📚', peace: ' 🕊️', halloween: ' 🎃', movember: ' 🧔', 'winter-holidays': ' ✨', christmas: ' 🎄', 'lunar-new-year': ' 🏮', diwali: ' 🪔', hanukkah: ' 🕎', none: '' };
    wallTitle.dataset.decorationIcon = icons[wall.appearance.decoration] || '';
    wallStatus.textContent = '';
    compose.hidden = false;
    shareButton.hidden = false;
    if (saveWallAppButton) saveWallAppButton.hidden = false;
    composePseudo.textContent = window.wallPseudonym || '…';
  }
  function encodeCursor(tuple) {
    return btoa(unescape(encodeURIComponent(JSON.stringify(tuple)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }
  async function fetchMessages(cursor, after) {
    const params = new URLSearchParams({ limit: '30' });
    if (cursor) params.set('cursor', cursor);
    if (after) params.set('after', after);
    const response = await fetch(`/api/public-walls/${encodeURIComponent(slug)}/messages?${params}`, { headers: headers(), cache: 'no-store' });
    if (!response.ok) throw new Error(await responseError(response));
    return response.json();
  }
  async function likeMessage(id) {
    const response = await fetch(`/api/public-walls/${encodeURIComponent(slug)}/messages/${encodeURIComponent(id)}/like`, { method: 'POST', headers: headers() });
    if (!response.ok) throw new Error(await responseError(response));
    return response.json();
  }
  async function reactToMessage(id, emoji) {
    const response = await fetch(`/api/public-walls/${encodeURIComponent(slug)}/messages/${encodeURIComponent(id)}/reaction`, {
      method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ emoji }),
    });
    if (!response.ok) throw new Error(await responseError(response));
    return response.json();
  }
  async function reportMessage(id, button) {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const response = await fetch(`/api/public-walls/${encodeURIComponent(slug)}/messages/${encodeURIComponent(id)}/report`, {
        method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ reason: 'other' }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      button.textContent = 'Signalé';
      button.setAttribute('aria-label', 'Message déjà signalé');
    } catch (error) { composeError.textContent = error.message; button.disabled = false; }
  }
  function formatTime(ts) { return new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }); }
  function hash(value) { let output = 0; for (let i = 0; i < value.length; i += 1) output = (output * 31 + value.charCodeAt(i)) | 0; return Math.abs(output); }
  function renderNote(message) {
    const note = document.createElement('article');
    note.className = 'note';
    note.style.setProperty('--rotation', `${(hash(message.id + 'wall') % 9) - 4}deg`);
    note.innerHTML = `<i class="pin-dot" aria-hidden="true"></i><div class="note-text"></div><div class="note-author"></div><div class="note-footer"><button class="like-button" type="button" aria-label="Aimer le message">♡ <span></span></button><span class="note-actions"><time></time><button class="note-report" type="button" aria-label="Signaler le message">Signaler</button></span></div><div class="note-reactions" aria-label="Réactions emoji"><span class="reaction-summary"></span><button class="reaction-add" type="button" aria-label="Ajouter une réaction" aria-expanded="false" aria-haspopup="true">+</button><div class="reaction-menu" hidden></div></div>`;
    note.querySelector('.note-text').textContent = message.text;
    if (message.photoData) {
      const image = document.createElement('img');
      image.className = 'note-photo';
      image.src = message.photoData;
      image.alt = `Photo publiée par ${message.author}`;
      note.querySelector('.note-text').insertAdjacentElement('afterend', image);
    }
    note.querySelector('.note-author').textContent = `— ${message.author}`;
    note.querySelector('time').textContent = formatTime(message.ts);
    note.querySelector('time').dateTime = new Date(message.ts).toISOString();
    const like = note.querySelector('.like-button');
    like.querySelector('span').textContent = String(message.likes);
    if (message.likedByYou) { like.classList.add('liked'); like.disabled = true; like.firstChild.textContent = '♥ '; }
    like.addEventListener('click', async () => {
      if (like.disabled) return;
      like.disabled = true;
      try {
        const updated = await likeMessage(message.id);
        message.likes = updated.likes;
        message.likedByYou = true;
        renderBoard();
      } catch (error) { composeError.textContent = error.message; like.disabled = false; }
    });
    note.querySelector('.note-report').addEventListener('click', (event) => reportMessage(message.id, event.currentTarget));
    const reactionSummary = note.querySelector('.reaction-summary');
    reactionSummary.textContent = Object.entries(message.reactionCounts || {})
      .filter(([, count]) => Number(count) > 0)
      .map(([emoji, count]) => `${emoji} ${count}`)
      .join(' ');
    const reactionMenu = note.querySelector('.reaction-menu');
    const reactionAdd = note.querySelector('.reaction-add');
    reactionAdd.addEventListener('click', () => {
      const open = reactionMenu.hidden;
      reactionMenu.hidden = !open;
      reactionAdd.setAttribute('aria-expanded', String(open));
    });
    reactionEmojis.forEach(emoji => {
      const count = Number(message.reactionCounts?.[emoji] || 0);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `reaction-chip${message.myReaction === emoji ? ' selected' : ''}`;
      button.textContent = `${emoji}${count ? ` ${count}` : ''}`;
      button.setAttribute('aria-label', `${emoji}, ${count} réactions`);
      button.setAttribute('aria-pressed', String(message.myReaction === emoji));
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const result = await reactToMessage(message.id, message.myReaction === emoji ? null : emoji);
          message.reactionCounts = result.reactionCounts;
          message.myReaction = result.myReaction;
          renderBoard();
        } catch (error) { composeError.textContent = error.message; button.disabled = false; }
      });
      reactionMenu.append(button);
    });
    return note;
  }
  function renderBoard() {
    board.replaceChildren();
    if (!messages.size) {
      const empty = document.createElement('p');
      empty.className = 'empty-board';
      empty.textContent = 'Ce mur est encore vide. Épingle le premier message !';
      board.append(empty);
      return;
    }
    const notes = document.createElement('div');
    notes.className = 'notes';
    [...messages.values()].sort((a, b) => score(b) - score(a) || b.ts - a.ts || b.id.localeCompare(a.id)).forEach(message => notes.append(renderNote(message)));
    board.append(notes);
  }
  function score(message) { return Number(message.likes || 0) + Object.values(message.reactionCounts || {}).reduce((sum, count) => sum + Number(count || 0), 0); }
  async function loadAndRender({ append = false, quiet = false, incremental = false } = {}) {
    if (loading) return;
    loading = true;
    loadOlderButton.disabled = true;
    try {
      let after = null;
      if (incremental && messages.size) {
        const newest = [...messages.values()].reduce((latest, item) => !latest || item.ts > latest.ts || (item.ts === latest.ts && item.id.localeCompare(latest.id) > 0) ? item : latest, null);
        after = encodeCursor([newest.ts, newest.id]);
      }
      const page = await fetchMessages(append ? nextCursor : null, after);
      page.messages.forEach(message => messages.set(message.id, message));
      if (append || !messages.size || messages.size <= page.messages.length) nextCursor = page.nextCursor;
      if (!changeCursor && page.changeCursor) changeCursor = page.changeCursor;
      if (!incremental || append || page.messages.length) renderBoard();
      board.setAttribute('aria-busy', 'false');
      loadOlderButton.hidden = !nextCursor;
      if (incremental && page.hasMore) window.setTimeout(() => loadAndRender({ quiet: true, incremental: true }), 0);
    } catch (error) {
      board.setAttribute('aria-busy', 'false');
      if (!messages.size) {
        const notice = document.createElement('p');
        notice.className = 'empty-board';
        notice.textContent = error.message;
        board.replaceChildren(notice);
      }
      if (!quiet) wallStatus.textContent = error.message;
    } finally {
      loading = false;
      loadOlderButton.disabled = false;
    }
  }
  async function syncChanges() {
    if (syncing) { syncQueued = true; return; }
    if (!changeCursor || document.visibilityState !== 'visible' || compose.hidden) return;
    syncing = true;
    try {
      let hasMore = true;
      let changed = false;
      while (hasMore) {
        const params = new URLSearchParams({ changes: changeCursor });
        const response = await fetch(`/api/public-walls/${encodeURIComponent(slug)}/messages?${params}`, { headers: headers(), cache: 'no-store' });
        if (!response.ok) {
          const message = await responseError(response);
          if (response.status === 410) { compose.hidden = true; shareButton.hidden = true; if (saveWallAppButton) saveWallAppButton.hidden = true; wallStatus.textContent = message; }
          throw new Error(message);
        }
        const data = await response.json();
        for (const update of data.changes) {
          if (update.deleted) changed = messages.delete(update.id) || changed;
          else { messages.set(update.id, update); changed = true; }
        }
        changeCursor = data.nextChanges || changeCursor;
        hasMore = data.hasMore;
      }
      if (changed) renderBoard();
    } catch (error) { if (!compose.hidden) wallStatus.textContent = error.message; }
    finally {
      syncing = false;
      if (syncQueued) { syncQueued = false; window.queueMicrotask(syncChanges); }
    }
  }

  function setRealtimePolling(connected) {
    window.clearInterval(syncTimer);
    window.clearInterval(appearanceTimer);
    syncTimer = window.setInterval(syncChanges, connected ? 10000 : 2000);
    appearanceTimer = window.setInterval(syncAppearance, connected ? 30000 : 15000);
    if (connected) { syncChanges(); syncAppearance(); }
  }

  function preparePhoto(file) {
    return new Promise((resolve, reject) => {
      if (!file || !file.type.startsWith('image/')) return reject(new Error('Choisis une image valide.'));
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Impossible de lire cette photo.'));
      reader.onload = () => {
        const image = new Image();
        image.onerror = () => reject(new Error('Cette photo ne peut pas être utilisée.'));
        image.onload = () => {
          const maxSide = 1100;
          const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
          canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', .78));
        };
        image.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function clearPhoto() {
    photoData = null;
    if (wallPhotoInput) wallPhotoInput.value = '';
    if (wallPhotoPreview) wallPhotoPreview.hidden = true;
  }

  if (wallPhotoInput) wallPhotoInput.addEventListener('change', async () => {
    composeError.textContent = '';
    try {
      photoData = await preparePhoto(wallPhotoInput.files?.[0]);
      wallPhotoPreview.querySelector('img').src = photoData;
      wallPhotoPreview.hidden = false;
    } catch (error) { clearPhoto(); composeError.textContent = error.message; }
  });
  if (removeWallPhotoButton) removeWallPhotoButton.addEventListener('click', clearPhoto);

  function subscribeRealtime() {
    if (!window.MurRealtime) { setRealtimePolling(false); return; }
    unsubscribeRealtime = window.MurRealtime.subscribe(`wall:${slug}`, () => {
      syncChanges();
      syncAppearance();
    }, setRealtimePolling);
  }
  document.getElementById('messageInput').addEventListener('input', () => { charCount.textContent = `${input.value.length} / 220`; });
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) pinButton.click(); });
  pinButton.addEventListener('click', async () => {
    const text = input.value.trim();
    composeError.textContent = '';
    if ((!text && !photoData) || pinButton.disabled) return;
    pinButton.disabled = true;
    pinButton.textContent = 'Épinglage…';
    try {
      const response = await fetch(`/api/public-walls/${encodeURIComponent(slug)}/messages`, {
        method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ text, photoData }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const message = await response.json();
      showPseudonym(message.nextPseudonym);
      messages.set(message.id, message);
      input.value = '';
      charCount.textContent = '0 / 220';
      clearPhoto();
      renderBoard();
    } catch (error) { composeError.textContent = error.message; }
    finally { pinButton.disabled = false; pinButton.textContent = 'Épingler au mur'; }
  });
  loadOlderButton.addEventListener('click', () => loadAndRender({ append: true }));
  shareButton.addEventListener('click', async () => {
    const url = window.location.href;
    try { await navigator.clipboard.writeText(url); shareButton.textContent = 'Lien copié'; window.setTimeout(() => { shareButton.textContent = 'Partager ce mur'; }, 1800); }
    catch { wallStatus.textContent = 'Copie le lien affiché dans la barre d’adresse.'; }
  });
  if (saveWallAppButton) saveWallAppButton.addEventListener('click', () => {
    const url = window.location.href;
    if (window.MurWallLibrary) window.MurWallLibrary.save(url, wallTitle.textContent || 'Mur invité');
    saveWallAppButton.textContent = 'Mur enregistré ✓';
    saveWallAppButton.setAttribute('aria-label', 'Mur enregistré dans Mes murs');
    window.setTimeout(() => { window.location.href = window.MurWallLibrary?.appLink(url) || url; }, 250);
  });

  async function initialize() {
    slug = window.location.pathname.split('/').filter(Boolean).at(-1) || '';
    subscribeRealtime();
    board.setAttribute('aria-busy', 'true');
    try {
      const [wall, session] = await Promise.all([loadWall(), ensureSession()]);
      window.wallPseudonym = session.pseudonym;
      applyWall(wall);
      composePseudo.textContent = session.pseudonym;
      await loadAndRender();
    } catch (error) {
      wallTitle.textContent = 'Mur indisponible';
      wallStatus.textContent = error.message || 'Impossible de charger ce mur.';
      board.setAttribute('aria-busy', 'false');
      board.replaceChildren();
    }
  }
  initialize();
  setRealtimePolling(false);
  document.addEventListener('visibilitychange', () => { syncChanges(); syncAppearance(); });
})();
