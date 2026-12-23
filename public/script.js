const API_BASE = ''; // Relative path for same-origin

let currentData = null;

async function fetchInfo() {
    const url = document.getElementById('urlInput').value.trim();
    if (!url) return alert('Por favor ingresa un enlace.');

    const loader = document.getElementById('loader');
    const card = document.getElementById('resultCard');
    const btn = document.getElementById('searchBtn');

    loader.classList.remove('hidden');
    card.classList.add('hidden');
    card.classList.remove('show');
    btn.disabled = true;

    // Ocultar la barra de progreso al hacer nueva búsqueda
    const visualColumn = document.getElementById('visualStatusColumn');
    if (visualColumn) {
        visualColumn.classList.add('hidden');
        visualColumn.style.display = 'none';
    }
    const visualDownloading = document.getElementById('visualDownloading');
    if (visualDownloading) visualDownloading.style.display = 'none';
    const visualFinished = document.getElementById('visualFinished');
    if (visualFinished) visualFinished.style.display = 'none';

    try {
        const response = await fetch(`${API_BASE}/api/info?url=${encodeURIComponent(url)}`);

        if (!response.ok) {
            throw new Error(`Server Error: ${response.status} ${response.statusText}`);
        }

        const data = await response.json();
        if (data.error) throw new Error(data.error);

        currentData = data;
        renderData(data);
    } catch (e) {
        console.error(e);
        alert('Error: ' + e.message);
    } finally {
        loader.classList.add('hidden');
        btn.disabled = false;
    }
}

function renderData(data) {
    const card = document.getElementById('resultCard');

    document.getElementById('albumArt').src = data.image || '';
    document.getElementById('trackTitle').innerText = data.name;
    document.getElementById('artistName').innerText = data.artist;
    document.getElementById('typeBadge').innerText = data.type.toUpperCase();

    const trackListContainer = document.getElementById('trackListContainer');
    const downloadBtn = document.getElementById('downloadBtn');

    if (data.type === 'album' || data.type === 'playlist') {
        trackListContainer.classList.remove('hidden');
        document.getElementById('trackCount').innerText = data.tracks.length;

        const ul = document.getElementById('trackList');
        ul.innerHTML = '';
        data.tracks.forEach((t, index) => {
            const li = document.createElement('li');
            li.id = `track-${index}`;
            li.innerHTML = `
                <span>${index + 1}. ${t.name} <span style="opacity:0.5; font-size:0.8em">${t.artist}</span></span>
                <span class="track-status pending" id="status-${index}">⏳</span>
            `;
            ul.appendChild(li);
        });

        downloadBtn.innerHTML = `📦 Descargar Álbum Completo (ZIP)`;
    } else {
        trackListContainer.classList.add('hidden');
        downloadBtn.innerHTML = `⬇️ Descargar Canción`;
    }

    card.classList.remove('hidden');
    setTimeout(() => card.classList.add('show'), 100);
}

async function startDownload() {
    if (!currentData) return;

    const statusMsg = document.getElementById('statusMsg');
    const downloadBtn = document.getElementById('downloadBtn');

    downloadBtn.disabled = true;
    statusMsg.className = 'status';
    statusMsg.innerText = "Conectando al servidor...";

    try {
        if (currentData.type === 'track') {
            await downloadTrack();
        } else {
            await downloadAlbum();
        }
    } catch (e) {
        console.error(e);
        statusMsg.innerText = "Error: " + e.message;
        statusMsg.className = 'status error';
    } finally {
        downloadBtn.disabled = false;
    }
}

function getSelectedSpotifyBitrate() {
    const sel = document.getElementById('spotifyAudioQuality');
    const val = parseInt(sel ? sel.value : '320', 10);
    return [128, 192, 320].includes(val) ? val : 320;
}

async function downloadTrack() {
    const statusMsg = document.getElementById('statusMsg');
    const bitrate = getSelectedSpotifyBitrate();
    statusMsg.innerText = `⏳ Iniciando descarga (${bitrate} kbps)...`;
    statusMsg.className = 'status';

    const visualColumn = document.getElementById('visualStatusColumn');
    const visualDownloading = document.getElementById('visualDownloading');
    const visualFinished = document.getElementById('visualFinished');
    const visualPercent = document.getElementById('visualPercent');
    const walkingImage = document.getElementById('walkingImage');
    const walkingFill = document.getElementById('walkingFill');

    visualColumn.classList.remove('hidden');
    visualColumn.style.display = 'block';
    visualDownloading.style.display = 'flex';
    visualFinished.style.display = 'none';

    let progress = 0;
    const setBarProgress = (pct) => {
        pct = Math.min(100, Math.max(0, pct));
        progress = pct;
        visualPercent.innerText = `${Math.round(pct)}%`;
        if (walkingFill) walkingFill.style.width = `${pct}%`;
        if (walkingImage) walkingImage.style.right = `${pct}%`;
    };
    setBarProgress(0); // inicia en 0, imagen a la derecha

    // Interval suave: avanza 1.5% cada segundo hasta 85%
    // (evita que se quede trabada si el servidor no envía eventos)
    const progressInterval = setInterval(() => {
        if (progress < 85) setBarProgress(progress + 4);
    }, 300);

    // ===== RUTA TURBO: enlace directo con calidad exacta (128 / 192 / 320 kbps) =====
    try {
        statusMsg.innerText = `⚡ Preparando descarga (${bitrate} kbps)...`;
        const spUrl = `https://open.spotify.com/track/${currentData.id}`;
        const r = await fetch(`${API_BASE}/api/xs/descargas/spotify?url=${encodeURIComponent(spUrl)}&bitrate=${bitrate}`);
        const data = await r.json();
        const dlurl = data?.resultado?.dlurl;
        const actualBitrate = data?.resultado?.bitrate || bitrate;
        if (!r.ok || !dlurl) throw new Error('turbo no disponible');

        const name = `${currentData.artist} - ${currentData.name} [${actualBitrate}kbps].mp3`;
        const a = document.createElement('a');
        a.href = String(dlurl).startsWith('/api/xs-file?')
            ? `${dlurl}&name=${encodeURIComponent(name)}`
            : `${API_BASE}/api/xs-file?url=${encodeURIComponent(dlurl)}&name=${encodeURIComponent(name)}`;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();

        clearInterval(progressInterval);
        setBarProgress(100);
        visualDownloading.style.display = 'none';
        visualFinished.style.display = 'flex';
        statusMsg.innerText = `✅ ¡Descarga iniciada (${actualBitrate} kbps)! Revísala en tu navegador`;
        statusMsg.className = 'status success';
        return;
    } catch (e) {
        console.warn('Turbo falló, usando motor de respaldo:', e.message);
        statusMsg.innerText = `🔄 Usando motor de respaldo (${bitrate} kbps)...`;
    }

    try {
        const startResponse = await fetch(`${API_BASE}/api/start-track-download`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                id: currentData.id,
                name: currentData.name,
                artist: currentData.artist,
                image: currentData.image || '',
                bitrate
            })
        });

        if (!startResponse.ok) {
            const errText = await startResponse.text();
            throw new Error(`Error al iniciar descarga: ${errText}`);
        }

        const { sessionId } = await startResponse.json();
        statusMsg.innerText = "🎶 Descargando...";

        // Escuchar fin de descarga via SSE
        await new Promise((resolve, reject) => {
            const eventSource = new EventSource(`${API_BASE}/api/track-progress/${sessionId}`);

            eventSource.onmessage = (event) => {
                const data = JSON.parse(event.data);
                if (data.status === 'done') {
                    eventSource.close();
                    resolve();
                } else if (data.status === 'error') {
                    eventSource.close();
                    reject(new Error(data.error || 'Error procesando pista'));
                } else if (data.message) {
                    statusMsg.innerText = `🎶 ${data.message}`;
                }
            };

            eventSource.onerror = () => {
                eventSource.close();
                reject(new Error('Conexión perdida con el servidor'));
            };
        });

        clearInterval(progressInterval);
        setBarProgress(95);
        statusMsg.innerText = "✅ Empaquetando MP3...";

        const fileResponse = await fetch(`${API_BASE}/api/download-track-file/${sessionId}`);
        if (!fileResponse.ok) throw new Error('El archivo MP3 no está listo');

        const blob = await fileResponse.blob();
        triggerDownload(blob, `${currentData.name} [${bitrate}kbps].mp3`);

        setBarProgress(100);
        visualDownloading.style.display = 'none';
        visualFinished.style.display = 'flex';

        statusMsg.innerText = `✅ ¡Canción descargada (${bitrate} kbps)!`;
        statusMsg.className = 'status success';
    } catch (e) {
        clearInterval(progressInterval);
        console.error(e);
        statusMsg.innerText = "Error: " + e.message;
        statusMsg.className = 'status error';
    }
}

async function downloadAlbum() {
    const statusMsg = document.getElementById('statusMsg');
    const visualColumn = document.getElementById('visualStatusColumn');
    const visualDownloading = document.getElementById('visualDownloading');
    const visualFinished = document.getElementById('visualFinished');
    const visualPercent = document.getElementById('visualPercent');
    const walkingImage = document.getElementById('walkingImage');
    const walkingFill = document.getElementById('walkingFill');

    visualColumn.classList.remove('hidden');
    visualColumn.style.display = 'block';
    visualDownloading.style.display = 'flex';
    visualFinished.style.display = 'none';

    let progress = 0;
    const setBarProgress = (pct) => {
        pct = Math.min(100, Math.max(0, pct));
        progress = pct;
        visualPercent.innerText = `${Math.round(pct)}%`;
        if (walkingFill) walkingFill.style.width = `${pct}%`;
        if (walkingImage) walkingImage.style.right = `${pct}%`;
    };
    setBarProgress(0); // Iniciamos en 0% siempre

    // Intervalo suave: para álbumes avanza más lento (0.3% por segundo) 
    // para que siempre haya movimiento mientras terminan los tracks
    const progressInterval = setInterval(() => {
        if (progress < 90) setBarProgress(progress + 0.3);
    }, 1000);

    try {
        const bitrate = getSelectedSpotifyBitrate();
        statusMsg.innerText = `⏳ Preparando álbum (${bitrate} kbps)...`;
        
        // Step 1: Start album download
        const startResponse = await fetch(`${API_BASE}/api/start-album-download`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ...currentData,
                bitrate
            })
        });

        if (!startResponse.ok) throw new Error('Error al iniciar descarga del álbum');
        const { sessionId, total } = await startResponse.json();
        statusMsg.innerText = "🎶 Descargando tracks...";

        // Step 2: Listen for progress via SSE with automatic polling fallback
        const applyTrackEvent = (data) => {
            const li = document.getElementById(`track-${data.index}`);
            const statusIcon = document.getElementById(`status-${data.index}`);
            if (li && statusIcon) {
                if (data.success) {
                    li.classList.add('downloaded');
                    statusIcon.className = 'track-status success';
                    statusIcon.innerText = '✅';
                } else {
                    li.classList.add('failed');
                    statusIcon.className = 'track-status error';
                    statusIcon.innerText = '❌';
                }
                li.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
            const realPct = (data.completed / total) * 90;
            if (realPct > progress) setBarProgress(realPct);
        };

        await new Promise((resolve, reject) => {
            const eventSource = new EventSource(`${API_BASE}/api/album-progress/${sessionId}`);
            let settled = false;
            let errCount = 0;

            const startPollingFallback = () => {
                const poll = setInterval(async () => {
                    if (settled) { clearInterval(poll); return; }
                    try {
                        const r = await fetch(`${API_BASE}/api/album-status/${sessionId}`);
                        if (!r.ok) return;
                        const st = await r.json();
                        if (Array.isArray(st.progress)) {
                            st.progress.forEach((p, idx) => {
                                applyTrackEvent({ ...p, completed: idx + 1 });
                            });
                        }
                        if (st.status === 'done' && st.zipReady) {
                            settled = true;
                            clearInterval(poll);
                            resolve();
                        } else if (st.status === 'error') {
                            settled = true;
                            clearInterval(poll);
                            reject(new Error('Error procesando álbum'));
                        }
                    } catch (_) {}
                }, 2500);
            };

            eventSource.onmessage = (event) => {
                errCount = 0;
                const data = JSON.parse(event.data);
                if (data.type === 'track') {
                    applyTrackEvent(data);
                }
                if (data.type === 'done') {
                    settled = true;
                    eventSource.close();
                    if (data.status === 'done') resolve();
                    else reject(new Error('Error procesando álbum'));
                }
            };

            eventSource.onerror = () => {
                errCount++;
                if (errCount >= 2 && !settled) {
                    eventSource.close();
                    startPollingFallback();
                }
            };
        });

        clearInterval(progressInterval);
        setBarProgress(95);
        statusMsg.innerText = "📦 Descargando archivo ZIP...";

        // Descarga nativa por streaming (evita cargar ZIPs grandes en la RAM del navegador)
        const zipName = `${currentData.name || 'Album'} [${bitrate}kbps].zip`;
        const a = document.createElement('a');
        a.href = `${API_BASE}/api/download-album-zip/${sessionId}`;
        a.download = zipName;
        document.body.appendChild(a);
        a.click();
        a.remove();

        setBarProgress(100);
        visualDownloading.style.display = 'none';
        visualFinished.style.display = 'flex';

        statusMsg.innerText = `✅ ¡Álbum completado (${bitrate} kbps)! Revisa tus descargas`;
        statusMsg.className = 'status success';
    } catch (e) {
        clearInterval(progressInterval);
        console.error(e);
        statusMsg.innerText = "Error: " + e.message;
        statusMsg.className = 'status error';
    }
}

function triggerDownload(blob, filename) {
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
}
