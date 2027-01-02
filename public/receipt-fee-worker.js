// The wallet page's own connection policy stays restricted to known hosts. Only this
// dedicated worker can ask an outside app for a receipt fee. The page terminates it
// on completion or timeout. Never forward a caller's headers or an arbitrary body.
self.onmessage = async ({ data: { url, host, state, address, need_wei } }) => {
    try {
        const target = new URL(url);
        if (target.protocol !== 'https:' || target.host !== host || target.username || target.password || target.hash) throw Error();
        const response = await fetch(url, {
            method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ v: 1, state, address, need_wei }),
        });
        if (response.redirected || !response.body) throw Error();
        const bytes = new Uint8Array(1024);
        const reader = response.body.getReader();
        let size = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes.set(value, size); // throws before copying a chunk that exceeds the limit
            size += value.length;
        }
        self.postMessage({ ok: response.ok, bytes: bytes.subarray(0, size) });
    } catch {
        self.postMessage(null);
    }
};
