const DEFAULT_ORIGIN = 'https://mur-message.vercel.app';

function getOrigin(env) {
  const value = String(env.ORIGIN_URL || DEFAULT_ORIGIN).replace(/\/+$/, '');
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error('ORIGIN_URL doit utiliser HTTPS.');
  return url;
}

export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    const origin = getOrigin(env);
    const upstream = new URL(`${origin.origin}${incoming.pathname}${incoming.search}`);
    const headers = new Headers(request.headers);

    // Le serveur amont reçoit l’hôte public utilisé par le visiteur.
    headers.set('x-forwarded-host', incoming.host);
    headers.set('x-forwarded-proto', incoming.protocol.replace(':', ''));

    const init = {
      method: request.method,
      headers,
      redirect: 'manual',
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;

    const response = await fetch(new Request(upstream, init));
    const location = response.headers.get('Location');
    if (!location) return response;

    // Évite qu’une redirection renvoie le visiteur vers le sous-domaine Vercel.
    try {
      const redirected = new URL(location, upstream);
      if (redirected.origin === origin.origin) {
        redirected.protocol = incoming.protocol;
        redirected.host = incoming.host;
        const outputHeaders = new Headers(response.headers);
        outputHeaders.set('Location', redirected.toString());
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: outputHeaders,
        });
      }
    } catch {
      // Une valeur Location non-URL est laissée inchangée.
    }
    return response;
  },
};
