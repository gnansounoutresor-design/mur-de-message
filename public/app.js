(function(){
  const board = document.getElementById('board');
  const input = document.getElementById('composeInput');
  const pinBtn = document.getElementById('pinBtn');
  const charCount = document.getElementById('charCount');
  const errorMsg = document.getElementById('errorMsg');
  const wallDate = document.getElementById('wallDate');
  const currentPseudo = document.getElementById('currentPseudo');
  const composePseudo = document.getElementById('composePseudo');
  const archiveNotice = document.getElementById('archiveNotice');
  const wallRoot = document.querySelector('.wall-root');
  const themeLabel = document.getElementById('themeLabel');
  const siteNotice = document.getElementById('siteNotice');
  const seasonIcons = document.getElementById('seasonIcons');
  const loadOlderButton = document.getElementById('loadOlder');
  const shareButton = document.getElementById('shareWall');
  const photoInput = document.getElementById('photoInput');
  const photoPreview = document.getElementById('photoPreview');
  const removePhotoButton = document.getElementById('removePhoto');
  const messagesById = new Map();
  const palette = ['note-yellow','note-mint','note-coral','note-sky','note-lav'];
  const reactionEmojis = ['❤️','😂','😮','😢','😡','👍','🎉'];
  const seasonalDecorations = {
    'winter-holidays':'🎄 ✨ 🎁 🔔', christmas:'🎄 🎅 🦌 ❄️', 'new-year':'🎆 🎉 🥂 ✨', winter:'❄️ ☕ 🧣',
    spring:'🌸 🐣 🌿', earth:'🌍 🌱', family:'🤝 💛', pride:'🌈 ✨', summer:'☀️ 🌴 🌊', school:'📚 ✏️',
    peace:'🕊️ 🤍', pink:'🎀 🌸', halloween:'🎃 👻 🍂', movember:'🧔 💙', 'lunar-new-year':'🏮 🐉 🧧',
    diwali:'🪔 ✨', hanukkah:'🕎 ✨', love:'💗 🌹', ramadan:'🌙 ✨'
  };
  let visitorToken = null;
  let nextCursor = null;
  let today = null;
  let loading = false;
  let changeCursor = null;
  let syncing = false;
  let syncQueued = false;
  let syncTimer = 0;
  let realtimeChannel = '';
  let unsubscribeRealtime = null;
  let photoData = null;

  document.addEventListener('contextmenu', event => {
    if (event.target instanceof Element && event.target.closest('.note-photo, .photo-preview img')) event.preventDefault();
  });
  document.addEventListener('dragstart', event => {
    if (event.target instanceof Element && event.target.closest('.note-photo, .photo-preview img')) event.preventDefault();
  });

  function getVisitorToken(){
    try{
      let token = localStorage.getItem('mur-visitor-token');
      if(!token){ token = crypto.randomUUID(); localStorage.setItem('mur-visitor-token', token); }
      return token;
    }catch{ return crypto.randomUUID(); }
  }

  function requestHeaders(extra={}){ return { ...extra, 'X-Visitor-Token': visitorToken }; }
  function showPseudonym(pseudonym){
    if(typeof pseudonym !== 'string' || !pseudonym) return;
    currentPseudo.textContent = pseudonym;
    composePseudo.textContent = pseudonym;
  }
  async function responseError(res){
    try{ return (await res.json()).error || `Erreur ${res.status}`; }
    catch{ return `Erreur ${res.status}`; }
  }

  function applyTheme(theme){
    if(!theme || !wallRoot) return;
    const vars = { background:'--cork', corkDot:'--cork-dot', frame:'--wood', frameDark:'--wood-dark', frameLight:'--wood-light', note:'--note-yellow', text:'--ink', pin:'--pin-red', accent:'--paper-cream' };
    Object.entries(vars).forEach(([key, variable]) => { if(theme[key]) wallRoot.style.setProperty(variable, theme[key]); });
    ['--note-mint','--note-coral','--note-sky','--note-lav'].forEach(variable => wallRoot.style.setProperty(variable, theme.note || '#f5d982'));
    wallRoot.dataset.theme = theme.id || 'classic';
    if(seasonIcons) seasonIcons.textContent = seasonalDecorations[theme.id] || '';
    if(themeLabel) themeLabel.textContent = `${theme.icon || '📌'} ${theme.label || 'Classique'} · ${theme.period || ''}`;
  }

  function applySiteNotice(notice){
    if(!siteNotice) return;
    const message = notice && notice.enabled && typeof notice.message === 'string' ? notice.message.trim() : '';
    siteNotice.textContent = message;
    siteNotice.hidden = !message;
  }

  async function loadGlobalTheme(date){
    const query = date ? `?date=${encodeURIComponent(date)}` : '';
    const res = await fetch(`/api/walls${query}`, { cache:'no-store' });
    if(!res.ok) throw new Error(await responseError(res));
    const data = await res.json();
    applyTheme(data.theme);
    applySiteNotice(data.notice);
    return data;
  }

  async function ensureSession(){
    visitorToken = getVisitorToken();
    const res = await fetch('/api/session', { method:'POST', headers:requestHeaders() });
    if(!res.ok) throw new Error(await responseError(res));
    const session = await res.json();
    showPseudonym(session.pseudonym);
  }

  async function updateToday(){
    const res = await fetch('/api/walls');
    if(!res.ok) throw new Error(await responseError(res));
    const info = await res.json();
    applyTheme(info.theme);
    applySiteNotice(info.notice);
    const wasShowingToday = !today || wallDate.value === today;
    const hadSelectedDate = Boolean(wallDate.value);
    today = info.today;
    wallDate.max = today;
    if(wasShowingToday && wallDate.value !== today){
      wallDate.value = today;
      if(hadSelectedDate) await resetAndLoad();
    }
    updateArchiveMode();
  }

  function updateArchiveMode(){
    const isToday = wallDate.value === today;
    archiveNotice.hidden = isToday;
    input.disabled = !isToday;
    pinBtn.disabled = !isToday;
    pinBtn.title = isToday ? '' : 'Les archives sont en lecture seule';
  }

  function formatTime(ts){ return new Date(ts).toLocaleTimeString('fr-FR', {hour:'2-digit', minute:'2-digit'}); }
  function formatWallDate(value){
    const [year, month, day] = value.split('-').map(Number);
    return new Intl.DateTimeFormat('fr-FR', {weekday:'long', day:'numeric', month:'long', year:'numeric', timeZone:'UTC'})
      .format(new Date(Date.UTC(year, month - 1, day, 12)));
  }
  function hashStr(str){
    let h=0;
    for(let i=0;i<str.length;i++) h=(h*31+str.charCodeAt(i))|0;
    return Math.abs(h);
  }
  function colorFor(id){ return palette[hashStr(id)%palette.length]; }
  function rotationFor(id){ return (hashStr(id+'r')%13)-6; }
  function escapeHtml(str){ const d=document.createElement('div'); d.textContent=str; return d.innerHTML; }
  async function shareCurrentWall(){
    try{
      if(navigator.share) await navigator.share({title:'Mur de Messages',text:'Découvre le mur de messages du jour',url:window.location.href});
      else { await navigator.clipboard.writeText(window.location.href); shareButton.textContent='Lien copié'; window.setTimeout(()=>{shareButton.textContent='Partager le mur';},1800); }
    }catch(error){ if(error?.name !== 'AbortError') errorMsg.textContent='Copie le lien affiché dans la barre d’adresse.'; }
  }

  async function fetchMessages(cursor, after){
    const params = new URLSearchParams({ date:wallDate.value, limit:'30' });
    if(cursor) params.set('cursor', cursor);
    if(after) params.set('after', after);
    const res = await fetch(`/api/messages?${params}`, { headers:requestHeaders() });
    if(!res.ok) throw new Error(await responseError(res));
    return res.json();
  }

  async function postMessage(text, photo){
    const res = await fetch('/api/messages', {
      method:'POST',
      headers:requestHeaders({ 'Content-Type':'application/json' }),
      body:JSON.stringify({ text, photoData: photo || null }),
    });
    if(!res.ok) throw new Error(await responseError(res));
    return res.json();
  }

  async function likeMessage(id){
    const res = await fetch(`/api/messages/${id}/like`, { method:'POST', headers:requestHeaders() });
    if(!res.ok) throw new Error(await responseError(res));
    return res.json();
  }
  async function reactToMessage(id, emoji){
    const res = await fetch(`/api/messages/${encodeURIComponent(id)}/reaction`, { method:'POST', headers:requestHeaders({ 'Content-Type':'application/json' }), body:JSON.stringify({ emoji }) });
    if(!res.ok) throw new Error(await responseError(res));
    return res.json();
  }
  async function reportMessage(id, button){
    if(button.disabled) return;
    button.disabled = true;
    try{
      const res = await fetch(`/api/messages/${encodeURIComponent(id)}/report`, { method:'POST', headers:requestHeaders({ 'Content-Type':'application/json' }), body:JSON.stringify({ reason:'other' }) });
      if(!res.ok) throw new Error(await responseError(res));
      button.textContent = 'Signalé';
      button.setAttribute('aria-label', 'Message déjà signalé');
    }catch(error){ errorMsg.textContent = error.message; button.disabled = false; }
  }

  function renderNote(msg){
    const el = document.createElement('div');
    el.className = `note ${colorFor(msg.id)}`;
    el.style.setProperty('--rot', `${rotationFor(msg.id)}deg`);
    el.innerHTML = `
      <div class="pin-dot"></div>
      <div class="note-text">${escapeHtml(msg.text)}</div>
      <div class="note-author">&mdash; ${escapeHtml(msg.author)}</div>
      <div class="note-footer">
        <button class="note-like${msg.likedByYou ? ' liked' : ''}" title="Aimer ce message" aria-label="Aimer ce message" ${msg.likedByYou ? 'disabled' : ''}>
          ${msg.likedByYou ? '&#10084;' : '&#9825;'} <span class="like-count">${msg.likes}</span>
        </button>
        <div class="note-actions">
          <span class="note-time">${formatTime(msg.ts)}</span>
          <button class="note-report" type="button" aria-label="Signaler le message de ${escapeHtml(msg.author)}">Signaler</button>
        </div>
      </div>
      <div class="note-reactions" aria-label="Réactions emoji"><span class="reaction-summary"></span><button class="reaction-add" type="button" aria-label="Ajouter une réaction" aria-expanded="false" aria-haspopup="true">+</button><div class="reaction-menu" hidden></div></div>
    `;

    if(msg.photoData){
      const image = document.createElement('img');
      image.className = 'note-photo';
      image.src = msg.photoData;
      image.alt = `Photo publiée par ${msg.author}`;
      el.querySelector('.note-text').insertAdjacentElement('afterend', image);
    }

    el.querySelector('.note-like').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      if(msg.likedByYou || button.disabled) return;
      button.disabled = true;
      try{
        const updated = await likeMessage(msg.id);
        msg.likedByYou = true;
        msg.likes = updated.likes;
        renderBoard();
      }catch(error){ errorMsg.textContent = error.message; button.disabled = false; }
    });
    el.querySelector('.note-report').addEventListener('click', (event) => reportMessage(msg.id, event.currentTarget));
    const reactionSummary = el.querySelector('.reaction-summary');
    reactionSummary.textContent = Object.entries(msg.reactionCounts || {})
      .filter(([, count]) => Number(count) > 0)
      .map(([emoji, count]) => `${emoji} ${count}`)
      .join(' ');
    const reactionMenu = el.querySelector('.reaction-menu');
    const reactionAdd = el.querySelector('.reaction-add');
    reactionAdd.addEventListener('click', () => {
      const open = reactionMenu.hidden;
      reactionMenu.hidden = !open;
      reactionAdd.setAttribute('aria-expanded', String(open));
    });
    reactionEmojis.forEach(emoji => {
      const count = Number(msg.reactionCounts?.[emoji] || 0);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `reaction-chip${msg.myReaction === emoji ? ' selected' : ''}`;
      button.textContent = `${emoji}${count ? ` ${count}` : ''}`;
      button.setAttribute('aria-label', `${emoji}, ${count} réactions`);
      button.setAttribute('aria-pressed', String(msg.myReaction === emoji));
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const result = await reactToMessage(msg.id, msg.myReaction === emoji ? null : emoji);
          msg.reactionCounts = result.reactionCounts;
          msg.myReaction = result.myReaction;
          renderBoard();
        } catch(error) { errorMsg.textContent = error.message; button.disabled = false; }
      });
      reactionMenu.append(button);
    });

    return el;
  }

  function renderBoard(){
    board.innerHTML = '';
    if(messagesById.size === 0){
      board.innerHTML = '<div class="empty-invite">Ce mur est encore vide. Épingle le premier mot du jour !</div>';
      return;
    }
    const messages = [...messagesById.values()].sort((a,b) => score(b)-score(a) || b.ts-a.ts || b.id.localeCompare(a.id));
    messages.forEach((message) => board.appendChild(renderNote(message)));
  }
  function score(message){ return Number(message.likes || 0) + Object.values(message.reactionCounts || {}).reduce((sum, count) => sum + Number(count || 0), 0); }

  async function loadAndRender({append=false, quiet=false, incremental=false}={}){
    if(loading || !wallDate.value) return;
    loading = true;
    loadOlderButton.disabled = true;
    try{
      let after = null;
      if(incremental && messagesById.size){
        const newest = [...messagesById.values()].reduce((latest, message) =>
          !latest || message.ts > latest.ts || (message.ts === latest.ts && message.id.localeCompare(latest.id) > 0) ? message : latest, null);
        after = btoa(unescape(encodeURIComponent(JSON.stringify([newest.ts, newest.id])))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
      }
      const page = await fetchMessages(append ? nextCursor : null, after);
      for(const message of page.messages) messagesById.set(message.id, message);
      if(append || messagesById.size <= page.messages.length) nextCursor = page.nextCursor;
      if(!changeCursor && page.changeCursor) changeCursor = page.changeCursor;
      if(!incremental || append || page.messages.length) renderBoard();
      board.setAttribute('aria-busy', 'false');
      loadOlderButton.hidden = !nextCursor;
      if(incremental && page.hasMore) window.setTimeout(() => loadAndRender({quiet:true, incremental:true}), 0);
    }catch(error){
      board.setAttribute('aria-busy', 'false');
      if(!messagesById.size){
        board.innerHTML = `<div class="status-msg" role="status">${escapeHtml(error.message)} <button class="pin-btn" type="button" id="retryBtn">Réessayer</button></div>`;
        document.getElementById('retryBtn').addEventListener('click', () => loadAndRender());
      }
      if(!quiet) errorMsg.textContent = error.message;
    }finally{
      loading = false;
      loadOlderButton.disabled = false;
    }
  }

  async function syncChanges(){
    if(syncing){ syncQueued = true; return; }
    if(!changeCursor || document.visibilityState !== 'visible' || !wallDate.value) return;
    syncing = true;
    try{
      let hasMore = true;
      let changed = false;
      while(hasMore){
        const params = new URLSearchParams({date:wallDate.value, changes:changeCursor});
        const res = await fetch(`/api/messages?${params}`, {headers:requestHeaders(), cache:'no-store'});
        if(!res.ok) throw new Error(await responseError(res));
        const data = await res.json();
        for(const update of data.changes){
          if(update.deleted) changed = messagesById.delete(update.id) || changed;
          else { messagesById.set(update.id, update); changed = true; }
        }
        changeCursor = data.nextChanges || changeCursor;
        hasMore = data.hasMore;
      }
      if(changed) renderBoard();
    }catch(error){ errorMsg.textContent = error.message; }
    finally{
      syncing = false;
      if(syncQueued){ syncQueued = false; window.queueMicrotask(syncChanges); }
    }
  }

  function setSyncInterval(milliseconds){
    window.clearInterval(syncTimer);
    syncTimer = window.setInterval(syncChanges, milliseconds);
  }

  function subscribeToDate(date){
    if(!date || realtimeChannel === `daily:${date}`) return;
    if(unsubscribeRealtime) unsubscribeRealtime();
    realtimeChannel = `daily:${date}`;
    if(!window.MurRealtime){ setSyncInterval(2000); return; }
    unsubscribeRealtime = window.MurRealtime.subscribe(realtimeChannel, () => {
      syncChanges();
      loadGlobalTheme(wallDate.value).catch(() => {});
    }, connected => {
      setSyncInterval(connected ? 10000 : 2000);
      if(connected) syncChanges();
    });
  }

  async function resetAndLoad(){
    messagesById.clear();
    nextCursor = null;
    changeCursor = null;
    board.setAttribute('aria-busy', 'true');
    board.innerHTML = '<div class="status-msg" role="status">Chargement du mur…</div>';
    loadOlderButton.hidden = true;
    document.querySelector('.wall-archive').firstChild.textContent = `Mur du ${formatWallDate(wallDate.value)} `;
    updateArchiveMode();
    await loadGlobalTheme(wallDate.value);
    await loadAndRender();
    subscribeToDate(wallDate.value);
    syncChanges();
  }

  function preparePhoto(file){
    return new Promise((resolve, reject) => {
      if(!file || !file.type.startsWith('image/')) return reject(new Error('Choisis une image valide.'));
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

  function clearPhoto(){
    photoData = null;
    if(photoInput) photoInput.value = '';
    if(photoPreview) photoPreview.hidden = true;
  }

  if(photoInput) photoInput.addEventListener('change', async () => {
    errorMsg.textContent = '';
    try{
      photoData = await preparePhoto(photoInput.files?.[0]);
      photoPreview.querySelector('img').src = photoData;
      photoPreview.hidden = false;
    }catch(error){ clearPhoto(); errorMsg.textContent = error.message; }
  });
  if(removePhotoButton) removePhotoButton.addEventListener('click', clearPhoto);

  input.addEventListener('input', () => { charCount.textContent = `${input.value.length} / 220`; });
  input.addEventListener('keydown', (event) => { if(event.key === 'Enter' && (event.metaKey || event.ctrlKey)) pinBtn.click(); });
  wallDate.addEventListener('change', resetAndLoad);
  loadOlderButton.addEventListener('click', () => loadAndRender({append:true}));
  if(shareButton) shareButton.addEventListener('click', shareCurrentWall);

  pinBtn.addEventListener('click', async () => {
    const text = input.value.trim();
    errorMsg.textContent = '';
    if((!text && !photoData) || pinBtn.disabled) return;
    pinBtn.disabled = true;
    pinBtn.textContent = 'Épinglage…';
    try{
      const message = await postMessage(text, photoData);
      showPseudonym(message.nextPseudonym);
      input.value = '';
      charCount.textContent = '0 / 220';
      clearPhoto();
      messagesById.set(message.id, message);
      renderBoard();
      await updateToday();
      if(wallDate.value !== today){
        wallDate.value = today;
        await resetAndLoad();
      }
    }catch(error){ errorMsg.textContent = error.message || 'Une erreur est survenue.'; }
    finally{ pinBtn.textContent = 'Épingler au mur'; updateArchiveMode(); }
  });

  async function initialize(){
    try{
      await ensureSession();
      await updateToday();
      if(!wallDate.value) wallDate.value = today;
      await resetAndLoad();
    }catch(error){
      errorMsg.textContent = error.message;
      board.innerHTML = `<div class="status-msg" role="status">${escapeHtml(error.message)} <button class="pin-btn" type="button" id="startRetry">Réessayer</button></div>`;
      document.getElementById('startRetry').addEventListener('click', initialize);
    }
  }
  initialize();
  setSyncInterval(2000);
  document.addEventListener('visibilitychange', syncChanges);
  window.setInterval(() => updateToday().catch(() => {}), 60000);
})();
