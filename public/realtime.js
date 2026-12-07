(() => {
  const configUrl = '/api/realtime-config';

  function subscribe(topic, onChange, onState = () => {}) {
    if (!/^(?:daily:\d{4}-\d{2}-\d{2}|wall:[a-z0-9-]{12,64})$/.test(topic)) {
      onState(false);
      return () => {};
    }

    let active = true;
    let connected = false;
    let connecting = false;
    let socket = null;
    let heartbeatTimer = 0;
    let retryTimer = 0;
    let retryDelay = 1000;
    let reference = 0;
    let joinReference = '';

    function setConnected(value) {
      if (connected === value) return;
      connected = value;
      try { onState(value); } catch { /* L’interface reste utilisable si son rappel échoue. */ }
    }

    function scheduleReconnect() {
      setConnected(false);
      if (!active || retryTimer) return;
      const delay = retryDelay + Math.floor(Math.random() * Math.max(250, retryDelay / 4));
      retryDelay = Math.min(retryDelay * 2, 30000);
      retryTimer = window.setTimeout(() => {
        retryTimer = 0;
        connect();
      }, delay);
    }

    async function connect() {
      if (typeof window.WebSocket !== 'function') {
        connecting = false;
        setConnected(false);
        return;
      }
      if (!active || connecting || socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) return;
      connecting = true;
      try {
        const response = await fetch(configUrl, { cache: 'no-store' });
        if (!response.ok) throw new Error('Realtime configuration unavailable');
        const config = await response.json();
        if (!config.enabled || !config.url || !config.publishableKey) {
          connecting = false;
          scheduleReconnect();
          return;
        }

        const url = new URL('/realtime/v1/websocket', config.url);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.searchParams.set('apikey', config.publishableKey);
        url.searchParams.set('vsn', '2.0.0');
        const channelSocket = new WebSocket(url.href);
        channelSocket.binaryType = 'arraybuffer';
        socket = channelSocket;

        channelSocket.addEventListener('open', () => {
          if (!active || socket !== channelSocket) return channelSocket.close();
          connecting = false;
          retryDelay = 1000;
          joinReference = String(++reference);
          channelSocket.send(JSON.stringify([
            joinReference,
            joinReference,
            `realtime:${topic}`,
            'phx_join',
            { config: {
              broadcast: { ack: false, self: false },
              presence: { enabled: false, key: '' },
              postgres_changes: [],
              private: true,
            } },
          ]));
          heartbeatTimer = window.setInterval(() => {
            if (channelSocket.readyState === WebSocket.OPEN) {
              channelSocket.send(JSON.stringify([null, String(++reference), 'phoenix', 'heartbeat', {}]));
            }
          }, 25000);
        });

        channelSocket.addEventListener('message', event => {
          if (typeof event.data !== 'string') {
            const bytes = event.data instanceof ArrayBuffer
              ? new Uint8Array(event.data)
              : ArrayBuffer.isView(event.data)
                ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
                : null;
            // Supabase Realtime v2 may encode server Broadcasts as binary frames.
            // A type-4 frame is a server-to-client Broadcast on this subscribed topic.
            if (bytes?.[0] === 4) {
              try { onChange(); } catch { /* The periodic sync recovers missed updates. */ }
            }
            return;
          }
          let frame;
          try { frame = JSON.parse(event.data); } catch { return; }
          if (!Array.isArray(frame)) return;
          const eventName = frame[3];
          const payload = frame[4];
          if (eventName === 'phx_reply' && frame[1] === joinReference) {
            if (payload?.status === 'ok') {
              retryDelay = 1000;
              setConnected(true);
            } else {
              channelSocket.close(4001, 'Realtime channel rejected');
            }
          } else if (eventName === 'broadcast') {
            try { onChange(); } catch { /* Un signal raté sera récupéré par la synchronisation de secours. */ }
          } else if (eventName === 'phx_error' || eventName === 'phx_close') {
            channelSocket.close();
          }
        });

        channelSocket.addEventListener('error', () => channelSocket.close());
        channelSocket.addEventListener('close', () => {
          window.clearInterval(heartbeatTimer);
          heartbeatTimer = 0;
          if (socket === channelSocket) socket = null;
          connecting = false;
          scheduleReconnect();
        });
      } catch {
        connecting = false;
        scheduleReconnect();
      }
    }

    setConnected(false);
    connect();
    const reconnectWhenOnline = () => {
      if (!active || connected || connecting) return;
      window.clearTimeout(retryTimer);
      retryTimer = 0;
      connect();
    };
    window.addEventListener('online', reconnectWhenOnline);

    return () => {
      active = false;
      window.removeEventListener('online', reconnectWhenOnline);
      window.clearTimeout(retryTimer);
      window.clearInterval(heartbeatTimer);
      retryTimer = 0;
      heartbeatTimer = 0;
      if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, 'Page left channel');
      socket = null;
      setConnected(false);
    };
  }

  window.MurRealtime = Object.freeze({ subscribe });
})();
