(() => {
  const ownerCodeKey = 'mur-wall-owner-code';
  const requestCodeKey = 'mur-wall-request-code';
  const defaults = { background: '#c8a06a', frame: '#6b4a31', note: '#f5d982', text: '#2b2118', pin: '#d64550', font: 'handwriting', decoration: 'none' };
  const codeForm = document.getElementById('ownerCodeForm');
  const codeInput = document.getElementById('ownerCode');
  const manageForm = document.getElementById('manageForm');
  const status = document.getElementById('manageStatus');
  const wallState = document.getElementById('wallState');
  const saveStatus = document.getElementById('saveStatus');
  const title = document.getElementById('wallTitle');
  const preview = document.getElementById('wallPreview');
  const previewTitle = document.getElementById('previewWallTitle');
  const warning = document.getElementById('contrastWarning');
  const createdBox = document.getElementById('wallCreated');
  const publicLink = document.getElementById('publicWallLink');
  const saveButton = document.getElementById('saveChanges');
  const inputs = {
    background: document.getElementById('wallBackground'), frame: document.getElementById('frameColor'),
    note: document.getElementById('noteColor'), text: document.getElementById('textColor'),
    pin: document.getElementById('pinColor'), font: document.getElementById('noteFont'), decoration: document.getElementById('wallDecoration'),
  };
  let ownerCode = '';
  let wallId = '';
  let draftTimer = 0;

  function validColor(value) { return /^#[0-9a-f]{6}$/i.test(value) ? value : null; }
  function readAppearance() {
    return Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, ['font', 'decoration'].includes(name) ? input.value : validColor(input.value) || defaults[name]]));
  }
  function luminance(hex) {
    const rgb = hex.slice(1).match(/.{2}/g).map(part => parseInt(part, 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
  }
  function contrast(a, b) { const values = [luminance(a), luminance(b)].sort((x, y) => y - x); return (values[0] + .05) / (values[1] + .05); }
  function applyAppearance() {
    const appearance = readAppearance();
    preview.style.backgroundColor = appearance.background;
    preview.style.borderColor = appearance.frame;
    preview.style.setProperty('--preview-pin', appearance.pin);
    preview.dataset.font = appearance.font;
    preview.dataset.decoration = appearance.decoration;
    preview.querySelectorAll('.preview-note').forEach(note => {
      note.style.backgroundColor = appearance.note;
      note.style.color = appearance.text;
      note.style.setProperty('--preview-pin', appearance.pin);
    });
    warning.hidden = contrast(appearance.text, appearance.note) >= 4.5;
  }
  function setWall(wall, restoreDraft = false, clearDraft = false) {
    wallId = wall.id;
    title.value = wall.title;
    for (const [name, input] of Object.entries(inputs)) {
      const value = wall.appearance[name];
      if (name === 'font' && ['handwriting', 'serif', 'sans'].includes(value)) input.value = value;
      else if (name === 'decoration' && ['none', 'winter', 'spring', 'pink', 'blue', 'autumn', 'new-year', 'love', 'ramadan', 'earth', 'family', 'pride', 'summer', 'school', 'peace', 'halloween', 'movember', 'winter-holidays', 'christmas', 'lunar-new-year', 'diwali', 'hanukkah'].includes(value)) input.value = value;
      else if (!['font', 'decoration'].includes(name) && validColor(value)) input.value = value;
    }
    const key = `mur-wall-manage-draft:${wall.id}`;
    if (restoreDraft) {
      try {
        const draft = JSON.parse(localStorage.getItem(key) || 'null');
        if (draft && typeof draft.title === 'string') title.value = draft.title.slice(0, 60);
        if (draft?.appearance && typeof draft.appearance === 'object') {
          for (const [name, input] of Object.entries(inputs)) {
            const value = draft.appearance[name];
            if (name === 'font' && ['handwriting', 'serif', 'sans'].includes(value)) input.value = value;
            else if (name === 'decoration' && ['none', 'winter', 'spring', 'pink', 'blue', 'autumn', 'new-year', 'love', 'ramadan', 'earth', 'family', 'pride', 'summer', 'school', 'peace', 'halloween', 'movember', 'winter-holidays', 'christmas', 'lunar-new-year', 'diwali', 'hanukkah'].includes(value)) input.value = value;
            else if (!['font', 'decoration'].includes(name) && validColor(value)) input.value = value;
          }
        }
      } catch { /* Un brouillon invalide laisse les réglages enregistrés. */ }
    }
    if (clearDraft) { try { localStorage.removeItem(key); } catch { /* Le mur est déjà enregistré. */ } }
    previewTitle.textContent = title.value.trim() || 'Ton mur';
    const url = new URL(wall.publicUrl, location.origin).href;
    publicLink.href = wall.publicUrl;
    publicLink.textContent = url;
    createdBox.hidden = false;
    wallState.textContent = wall.status === 'active' ? 'Mur en ligne.' : 'Ce mur est suspendu par l’administration. Les visiteurs ne peuvent pas publier pour le moment.';
    applyAppearance();
  }
  function saveDraft() {
    if (!wallId) return;
    try { localStorage.setItem(`mur-wall-manage-draft:${wallId}`, JSON.stringify({ title: title.value, appearance: readAppearance() })); }
    catch { /* Le brouillon n’est qu’une aide locale. */ }
  }
  function scheduleDraftSave() { window.clearTimeout(draftTimer); draftTimer = window.setTimeout(saveDraft, 450); }
  async function readError(response) {
    try { return (await response.json()).error || `Erreur ${response.status}`; }
    catch { return `Erreur ${response.status}`; }
  }
  async function loadWall(code) {
    const response = await fetch('/api/my-wall', { headers: { 'X-Wall-Owner-Code': code }, cache: 'no-store' });
    if (!response.ok) throw new Error(await readError(response));
    return response.json();
  }
  async function connect(code) {
    ownerCode = code.trim();
    status.textContent = 'Vérification du code…';
    try {
      const data = await loadWall(ownerCode);
      try { localStorage.setItem(ownerCodeKey, ownerCode); } catch { /* Saisie disponible pendant cette page. */ }
      codeInput.value = ownerCode;
      manageForm.hidden = false;
      setWall(data.wall, true);
      status.textContent = '';
    } catch (error) {
      manageForm.hidden = true;
      status.textContent = error.message || 'Impossible d’ouvrir ce mur.';
    }
  }
  codeForm.addEventListener('submit', event => { event.preventDefault(); connect(codeInput.value); });
  title.addEventListener('input', () => {
    previewTitle.textContent = title.value.trim() || 'Ton mur';
    saveStatus.textContent = 'Modifications non enregistrées.';
    scheduleDraftSave();
  });
  Object.values(inputs).forEach(input => input.addEventListener('input', () => { applyAppearance(); saveStatus.textContent = 'Modifications non enregistrées.'; scheduleDraftSave(); }));
  document.getElementById('resetAppearance').addEventListener('click', () => {
    for (const [name, input] of Object.entries(inputs)) input.value = defaults[name];
    applyAppearance();
    scheduleDraftSave();
    saveStatus.textContent = 'Style classique rétabli. Enregistre les changements pour le conserver.';
  });
  document.getElementById('autoContrast').addEventListener('click', () => {
    inputs.text.value = contrast('#000000', inputs.note.value) >= contrast('#ffffff', inputs.note.value) ? '#000000' : '#ffffff';
    applyAppearance();
    scheduleDraftSave();
  });
  manageForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (contrast(readAppearance().text, readAppearance().note) < 4.5) {
      warning.hidden = false;
      saveStatus.textContent = 'Améliore le contraste du texte avant d’enregistrer.';
      return;
    }
    saveButton.disabled = true;
    saveStatus.textContent = 'Enregistrement…';
    try {
      const response = await fetch('/api/my-wall', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Wall-Owner-Code': ownerCode },
        body: JSON.stringify({ title: title.value.trim(), appearance: readAppearance() }),
      });
      if (!response.ok) throw new Error(await readError(response));
      setWall((await response.json()).wall, false, true);
      saveStatus.textContent = 'Personnalisation enregistrée sur le mur.';
    } catch (error) { saveStatus.textContent = error.message || 'Impossible d’enregistrer les changements.'; }
    finally { saveButton.disabled = false; }
  });
  document.getElementById('copyWallLink').addEventListener('click', async event => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(publicLink.href);
      button.textContent = 'Lien copié';
      window.setTimeout(() => { button.textContent = 'Copier le lien public'; }, 1800);
    } catch { saveStatus.textContent = 'Sélectionne et copie le lien public affiché.'; }
  });

  try { codeInput.value = localStorage.getItem(ownerCodeKey) || localStorage.getItem(requestCodeKey) || ''; } catch { /* Saisie manuelle disponible. */ }
  if (codeInput.value) connect(codeInput.value);
})();
