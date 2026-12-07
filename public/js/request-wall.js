(() => {
  const localCodeKey = 'mur-wall-request-code';
  const requestForm = document.getElementById('requestForm');
  const requestStatus = document.getElementById('requestStatus');
  const newCodeBox = document.getElementById('newCodeBox');
  const newCode = document.getElementById('newCode');
  const trackingLinkBox = document.getElementById('trackingLinkBox');
  const trackingLink = document.getElementById('trackingLink');
  const followForm = document.getElementById('followForm');
  const trackingInput = document.getElementById('trackingInput');
  const occasionInput = document.getElementById('requestedOccasion');
  const occasionHint = document.getElementById('occasionHint');
  const followStatus = document.getElementById('followStatus');
  const followResult = document.getElementById('followResult');
  const resultTitle = document.getElementById('resultTitle');
  const continueLink = document.getElementById('continueLink');
  const publicWallLink = document.getElementById('publicWallLink');
  const manageWallLink = document.getElementById('manageWallLink');
  let checkingRequest = false;
  let requestPending = false;
  const occasionThemes = { birthday: 'Amitié et amour', wedding: 'Amitié et amour', family: 'Famille et solidarité', ramadan: 'Ramadan', christmas: 'Noël', association: 'Classique', school: 'Jeunesse et rentrée', other: 'Classique' };
  function updateOccasionHint() { occasionHint.textContent = `Thème proposé : ${occasionThemes[occasionInput.value] || 'Classique'}`; }

  function validCode(value) { return /^[\w-]{20,100}$/.test(String(value || '').trim()); }
  function trackingUrl(code) { const url = new URL(window.location.href); url.search = ''; url.hash = `code=${encodeURIComponent(code)}`; return url.toString(); }
  function showTrackingLink(code) { if (!validCode(code)) return; const url = trackingUrl(code); newCode.textContent = code; newCodeBox.hidden = false; trackingLink.href = url; trackingLinkBox.hidden = false; }
  function codeFromUrl() { const hashCode = new URLSearchParams(window.location.hash.slice(1)).get('code'); return hashCode || new URLSearchParams(window.location.search).get('code') || ''; }

  async function readError(response) {
    try { return (await response.json()).error || `Erreur ${response.status}`; }
    catch { return `Erreur ${response.status}`; }
  }

  async function lookUp(code) {
    const response = await fetch('/api/wall-request-status', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }), cache: 'no-store',
    });
    if (!response.ok) throw new Error(await readError(response));
    return response.json();
  }

  requestForm.addEventListener('submit', async event => {
    event.preventDefault();
    requestStatus.textContent = '';
    newCodeBox.hidden = true;
    const button = requestForm.querySelector('button[type="submit"]');
    button.disabled = true;
    button.textContent = 'Envoi…';
    try {
      const response = await fetch('/api/wall-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: requestForm.elements.title.value.trim(), occasion: requestForm.elements.occasion.value, durationDays: Number(requestForm.elements.durationDays.value), website: requestForm.elements.website.value }),
      });
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json();
      if (!data.trackingCode) {
        requestStatus.textContent = 'Merci, ta demande a été prise en compte.';
        requestForm.reset();
        return;
      }
      try { localStorage.setItem(localCodeKey, data.trackingCode); } catch { /* Le code reste visible pour être copié. */ }
      try { localStorage.setItem('mur-wall-owner-code', data.trackingCode); } catch { /* Le code reste visible pour être copié. */ }
      newCode.textContent = data.trackingCode;
      newCodeBox.hidden = false;
      showTrackingLink(data.trackingCode);
      trackingInput.value = data.trackingCode;
      requestStatus.textContent = 'Demande envoyée. Tu peux consulter son statut ci-dessous.';
      requestForm.reset();
      await checkRequest(data.trackingCode);
    } catch (error) {
      requestStatus.textContent = error.message || 'Impossible d’envoyer la demande.';
    } finally {
      button.disabled = false;
      button.textContent = 'Envoyer la demande';
    }
  });

  async function checkRequest(code) {
    if (checkingRequest) return;
    checkingRequest = true;
    followStatus.textContent = 'Recherche de la demande…';
    followResult.hidden = true;
    continueLink.hidden = true;
    publicWallLink.hidden = true;
    manageWallLink.hidden = true;
    try {
      const data = await lookUp(code.trim());
      requestPending = data.status === 'pending';
      followResult.hidden = false;
      resultTitle.textContent = `« ${data.title} » — ${data.status === 'pending' ? 'en attente de décision' : data.status === 'approved' ? 'demande approuvée' : 'demande refusée'}.`;
      followStatus.textContent = '';
      if (data.status === 'approved' && data.creationUrl) {
        continueLink.href = data.creationUrl;
        continueLink.hidden = false;
      }
      if (data.status === 'approved' && data.wallUrl) {
        publicWallLink.href = data.wallUrl;
        publicWallLink.hidden = false;
        manageWallLink.hidden = false;
      }
    } catch (error) {
      requestPending = false;
      followStatus.textContent = error.message || 'Impossible de consulter cette demande.';
    } finally {
      checkingRequest = false;
    }
  }

  followForm.addEventListener('submit', event => {
    event.preventDefault();
    const code = trackingInput.value.trim();
    if (!code) return;
    try { localStorage.setItem(localCodeKey, code); } catch { /* Le suivi manuel reste disponible. */ }
    try { localStorage.setItem('mur-wall-owner-code', code); } catch { /* La saisie manuelle reste disponible. */ }
    showTrackingLink(code);
    checkRequest(code);
  });
  occasionInput.addEventListener('change', updateOccasionHint);
  updateOccasionHint();
  document.getElementById('copyCode').addEventListener('click', async event => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(newCode.textContent);
      button.textContent = 'Copié';
      window.setTimeout(() => { button.textContent = 'Copier'; }, 1800);
    } catch {
      requestStatus.textContent = 'Sélectionne le code et copie-le pour le conserver.';
    }
  });
  document.getElementById('copyTrackingLink').addEventListener('click', async event => {
    const button = event.currentTarget;
    try { await navigator.clipboard.writeText(trackingLink.href); button.textContent = 'Copié'; window.setTimeout(() => { button.textContent = 'Copier le lien'; }, 1800); }
    catch { requestStatus.textContent = 'Utilise le lien affiché pour retrouver ta demande.'; }
  });

  try {
    const urlCode = codeFromUrl();
    const savedCode = validCode(urlCode) ? urlCode : localStorage.getItem(localCodeKey);
    if (savedCode) {
      trackingInput.value = savedCode;
      showTrackingLink(savedCode);
      try { localStorage.setItem('mur-wall-owner-code', savedCode); } catch { /* Le code reste dans le champ de suivi. */ }
      checkRequest(savedCode);
    }
  } catch { /* La saisie manuelle reste disponible sans stockage local. */ }
  window.setInterval(() => {
    if (document.visibilityState === 'visible' && requestPending && trackingInput.value.trim()) checkRequest(trackingInput.value.trim());
  }, 15000);
})();
