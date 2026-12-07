(() => {
  const defaults = { background: '#c8a06a', frame: '#6b4a31', note: '#f5d982', text: '#2b2118', pin: '#d64550', font: 'handwriting', decoration: 'none' };
  const ownerCodeKey = 'mur-wall-owner-code';
  const requestCodeKey = 'mur-wall-request-code';
  const inputs = {
    background: document.getElementById('wallBackground'),
    frame: document.getElementById('frameColor'),
    note: document.getElementById('noteColor'),
    text: document.getElementById('textColor'),
    pin: document.getElementById('pinColor'),
    font: document.getElementById('noteFont'),
    decoration: document.getElementById('wallDecoration'),
  };
  const preview = document.getElementById('wallPreview');
  const notes = preview.querySelectorAll('.preview-note');
  const title = document.getElementById('wallTitle');
  const previewTitle = document.getElementById('previewWallTitle');
  const accessStatus = document.getElementById('createAccessStatus');
  const wallForm = document.getElementById('wallForm');
  const warning = document.getElementById('contrastWarning');
  const status = document.getElementById('saveStatus');
  const saveButton = document.getElementById('saveWall');
  const createdBox = document.getElementById('wallCreated');
  const publicLink = document.getElementById('publicWallLink');
  let ownerCode = '';
  let requestId = '';
  let savedWall = false;
  let draftTimer = 0;

  function validColor(value) { return /^#[0-9a-f]{6}$/i.test(value) ? value : null; }
  function readAppearance() {
    return Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, ['decoration', 'font'].includes(name) ? input.value : (validColor(input.value) || defaults[name])]));
  }
  function luminance(hex) {
    const rgb = hex.slice(1).match(/.{2}/g).map(part => parseInt(part, 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
  }
  function contrast(a, b) {
    const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (values[0] + .05) / (values[1] + .05);
  }
  function applyAppearance() {
    const appearance = readAppearance();
    preview.style.backgroundColor = appearance.background;
    preview.style.borderColor = appearance.frame;
    notes.forEach(note => {
      note.style.backgroundColor = appearance.note;
      note.style.color = appearance.text;
      note.style.setProperty('--preview-pin', appearance.pin);
    });
    preview.style.setProperty('--preview-pin', appearance.pin);
    preview.dataset.font = appearance.font;
    preview.dataset.decoration = appearance.decoration;
    warning.hidden = contrast(appearance.text, appearance.note) >= 4.5;
  }
  function restoreDraft() {
    try {
      const draft = JSON.parse(localStorage.getItem(`mur-wall-draft-v1:${requestId}`) || 'null');
      if (!draft || typeof draft !== 'object') return;
      if (typeof draft.title === 'string') title.value = draft.title.slice(0, 60);
      if (draft.appearance && typeof draft.appearance === 'object') {
        for (const [name, input] of Object.entries(inputs)) {
          const value = draft.appearance[name];
          if (name === 'decoration' && ['none', 'winter', 'spring', 'pink', 'blue', 'autumn', 'new-year', 'love', 'ramadan', 'earth', 'family', 'pride', 'summer', 'school', 'peace', 'halloween', 'movember', 'winter-holidays', 'christmas', 'lunar-new-year', 'diwali', 'hanukkah'].includes(value)) input.value = value;
          else if (name === 'font' && ['handwriting', 'serif', 'sans'].includes(value)) input.value = value;
          else if (!['decoration', 'font'].includes(name) && validColor(value)) input.value = value;
        }
      }
    } catch { /* Un brouillon corrompu ne bloque pas la création. */ }
  }
  function applySavedWall(wall, clearDraft = false) {
    title.value = wall.title;
    previewTitle.textContent = wall.title;
    for (const [name, input] of Object.entries(inputs)) {
      if (name === 'decoration' && ['none', 'winter', 'spring', 'pink', 'blue', 'autumn', 'new-year', 'love', 'ramadan', 'earth', 'family', 'pride', 'summer', 'school', 'peace', 'halloween', 'movember', 'winter-holidays', 'christmas', 'lunar-new-year', 'diwali', 'hanukkah'].includes(wall.appearance[name])) input.value = wall.appearance[name];
      else if (name === 'font' && ['handwriting', 'serif', 'sans'].includes(wall.appearance[name])) input.value = wall.appearance[name];
      else if (!['decoration', 'font'].includes(name) && validColor(wall.appearance[name])) input.value = wall.appearance[name];
    }
    showCreatedWall(wall);
    if (clearDraft && requestId) {
      try { localStorage.removeItem(`mur-wall-draft-v1:${requestId}`); } catch { /* Le mur est déjà enregistré. */ }
    }
  }
  function saveDraft() {
    if (!requestId) return;
    try {
      localStorage.setItem(`mur-wall-draft-v1:${requestId}`, JSON.stringify({ title: title.value, appearance: readAppearance() }));
    } catch { /* Le brouillon n’est qu’une aide locale. */ }
  }
  function scheduleDraftSave() {
    window.clearTimeout(draftTimer);
    draftTimer = window.setTimeout(saveDraft, 450);
  }
  function showCreatedWall(wall) {
    savedWall = true;
    const url = new URL(wall.publicUrl, window.location.origin).href;
    publicLink.href = wall.publicUrl;
    publicLink.textContent = url;
    createdBox.hidden = false;
    saveButton.textContent = 'Enregistrer les changements';
  }
  async function readError(response) {
    try { return (await response.json()).error || `Erreur ${response.status}`; }
    catch { return `Erreur ${response.status}`; }
  }
  async function getMyWall(code) {
    const response = await fetch('/api/my-wall', { headers: { 'X-Wall-Owner-Code': code }, cache: 'no-store' });
    if (!response.ok) throw new Error(await readError(response));
    return response.json();
  }
  async function saveWall(event) {
    event.preventDefault();
    status.textContent = '';
    if (contrast(readAppearance().text, readAppearance().note) < 4.5) {
      status.textContent = 'Améliore le contraste du texte avant d’enregistrer.';
      warning.hidden = false;
      return;
    }
    saveButton.disabled = true;
    const initialLabel = savedWall ? 'Enregistrement…' : 'Création…';
    saveButton.textContent = initialLabel;
    try {
      const response = await fetch(savedWall ? '/api/my-wall' : '/api/personal-walls', {
        method: savedWall ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Wall-Owner-Code': ownerCode },
        body: JSON.stringify({ title: title.value.trim(), appearance: readAppearance() }),
      });
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json();
      try { localStorage.setItem(ownerCodeKey, ownerCode); } catch { /* Le mur est tout de même créé. */ }
      applySavedWall(data.wall, true);
      status.textContent = response.status === 201 ? 'Mur créé et enregistré. Tu peux envoyer son lien.' : 'Personnalisation enregistrée.';
    } catch (error) {
      status.textContent = error.message || 'Impossible d’enregistrer ce mur.';
      saveButton.textContent = savedWall ? 'Enregistrer les changements' : 'Créer mon mur';
    } finally {
      saveButton.disabled = false;
    }
  }

  title.addEventListener('input', () => {
    previewTitle.textContent = title.value.trim() || 'Ton mur';
    status.textContent = savedWall ? 'Modifications non enregistrées.' : '';
    scheduleDraftSave();
  });
  Object.values(inputs).forEach(input => {
    input.addEventListener('input', () => { applyAppearance(); status.textContent = 'Modifications non enregistrées.'; scheduleDraftSave(); });
    input.addEventListener('change', () => { applyAppearance(); status.textContent = 'Modifications non enregistrées.'; scheduleDraftSave(); });
  });
  wallForm.addEventListener('submit', saveWall);
  document.getElementById('resetAppearance').addEventListener('click', () => {
    for (const [name, input] of Object.entries(inputs)) input.value = defaults[name];
    applyAppearance();
    scheduleDraftSave();
    status.textContent = 'Style classique rétabli. Enregistre les changements pour le conserver.';
  });
  document.getElementById('autoContrast').addEventListener('click', () => {
    inputs.text.value = contrast('#000000', inputs.note.value) >= contrast('#ffffff', inputs.note.value) ? '#000000' : '#ffffff';
    applyAppearance();
    scheduleDraftSave();
    status.textContent = 'Couleur de texte ajustée pour améliorer la lisibilité.';
  });
  document.getElementById('copyWallLink').addEventListener('click', async event => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(publicLink.href);
      button.textContent = 'Lien copié';
      window.setTimeout(() => { button.textContent = 'Copier le lien public'; }, 1800);
    } catch { status.textContent = 'Sélectionne et copie le lien public affiché.'; }
  });

  async function initialize() {
    let queryCode = new URLSearchParams(window.location.hash.slice(1)).get('request') || '';
    try {
      ownerCode = queryCode || localStorage.getItem(ownerCodeKey) || localStorage.getItem(requestCodeKey) || '';
    } catch { ownerCode = queryCode; }
    if (!/^[\w-]{20,100}$/.test(ownerCode)) {
      accessStatus.textContent = 'Ouvre le lien reçu après l’approbation de ta demande pour continuer.';
      return;
    }
    try {
      const response = await fetch('/api/wall-request-status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: ownerCode }), cache: 'no-store',
      });
      if (!response.ok) throw new Error(await readError(response));
      const request = await response.json();
      if (request.status !== 'approved') {
        accessStatus.textContent = request.status === 'pending' ? 'La demande doit être approuvée avant la création du mur.' : 'Cette demande n’a pas été approuvée.';
        return;
      }
      requestId = request.id;
      try {
        localStorage.setItem(ownerCodeKey, ownerCode);
        localStorage.setItem(requestCodeKey, ownerCode);
      } catch { /* Le code reste actif dans cette page. */ }
      if (queryCode) window.history.replaceState(null, '', '/create-wall.html');
      wallForm.hidden = false;
      const existing = await fetch('/api/my-wall', { headers: { 'X-Wall-Owner-Code': ownerCode }, cache: 'no-store' });
      if (existing.ok) {
        const data = await existing.json();
        applySavedWall(data.wall);
        restoreDraft();
        accessStatus.textContent = 'Ton mur est déjà créé. Tu peux modifier son apparence et enregistrer les changements.';
      } else {
        title.value = request.title;
        restoreDraft();
        accessStatus.textContent = `Demande approuvée pour « ${request.title} ». Choisis son apparence puis crée-le.`;
      }
      previewTitle.textContent = title.value.trim() || 'Ton mur';
      applyAppearance();
    } catch (error) {
      try {
        const existing = await getMyWall(ownerCode);
        try {
          localStorage.setItem(ownerCodeKey, ownerCode);
          localStorage.setItem(requestCodeKey, ownerCode);
        } catch { /* Le code reste disponible pendant cette page. */ }
        if (queryCode) window.history.replaceState(null, '', '/create-wall.html');
        wallForm.hidden = false;
        applySavedWall(existing.wall);
        accessStatus.textContent = 'Ton mur est prêt. Enregistre les changements ici pour mettre son apparence à jour.';
      } catch {
        accessStatus.textContent = error.message || 'Impossible de vérifier la demande. Réessaie depuis la page de suivi.';
      }
    }
  }
  initialize();
})();
