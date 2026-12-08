// ===== Integración ChillBot API (búsqueda, descargas y letras) =====
(() => {
    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    async function chill(endpoint, params) {
        const qs = new URLSearchParams(params).toString();
        const r = await fetch(`/api/chill/${endpoint}?${qs}`);
        let data;
        try { data = await r.json(); } catch { throw new Error(`Error ${r.status}`); }
        if (!r.ok || data.ok === false) throw new Error(data.error || data.mensaje || `Error ${r.status}`);
        return data;
    }

    function fileLink(dlurl, name) {
        return `/api/chill-file?url=${encodeURIComponent(dlurl)}&name=${encodeURIComponent(name)}`;
    }

    function triggerDownload(dlurl, name) {
        const a = document.createElement('a');
        a.href = fileLink(dlurl, name);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
    }

    function detectSource(url) {
        if (/spotify\.com/i.test(url)) return 'spotify';
        if (/deezer\.(com|page\.link)|dzr\.page/i.test(url)) return 'deezer';
        if (/music\.apple\.com/i.test(url)) return 'applemusic';
        if (/youtu\.?be|youtube\.com/i.test(url)) return 'youtube';
        return null;
    }

    // Descarga a partir de un enlace: devuelve { info, files:[{label,dlurl,name}] }
    async function resolveDownload(url, ytFormat = 'ytmp3') {
        const src = detectSource(url);
        if (!src) throw new Error('Enlace no reconocido (Spotify, Deezer, Apple Music o YouTube)');
        const endpoint = src === 'youtube' ? `descargas/${ytFormat}` : `descargas/${src}`;
        const { resultado: r } = await chill(endpoint, { url });
        const base = `${r.artista || r.canal || ''}${(r.artista || r.canal) ? ' - ' : ''}${r.titulo || 'audio'}`;
        const files = [];
        if (r.dlurl) files.push({ label: src === 'youtube' && ytFormat === 'ytmp4' ? `MP4 ${r.calidad || ''}` : 'MP3', dlurl: r.dlurl, name: `${base}.${ytFormat === 'ytmp4' && src === 'youtube' ? 'mp4' : 'mp3'}` });
        if (r.m4a) files.push({ label: 'M4A', dlurl: r.m4a, name: `${base}.m4a` });
        if (!files.length) throw new Error('La API no devolvió enlace de descarga');
        return { info: r, files, src };
    }

    // ---------- Pestañas ----------
    document.querySelectorAll('.tab').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === btn));
            document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('hidden', p.id !== btn.dataset.tab));
        });
    });

    // ---------- Buscar ----------
    function normalize(src, it) {
        if (src === 'youtube') return { titulo: it.titulo, artista: it.canal?.nombre, img: it.miniatura, dur: it.duracion, url: it.url };
        if (src === 'applemusic') return { titulo: it.titulo, artista: it.artista, img: it.imagen, dur: it.album, url: it.appleMusic, preview: it.preview };
        return { titulo: it.titulo, artista: it.artista, img: it.portada, dur: it.duracion, url: it.url, preview: it.preview };
    }

    async function doSearch() {
        const q = $('cbQuery').value.trim();
        const src = $('cbSource').value;
        if (!q) return;
        $('cbSearchStatus').textContent = 'Buscando...';
        $('cbResults').innerHTML = '';
        try {
            const data = await chill(`buscar/${src}`, { q });
            const items = (data.resultados || []).map(it => normalize(src, it));
            $('cbSearchStatus').textContent = items.length ? `${items.length} resultados` : 'Sin resultados';
            $('cbResults').innerHTML = items.map((it, i) => `
                <li class="cb-item">
                    <img src="${esc(it.img)}" alt="" loading="lazy">
                    <div class="cb-meta">
                        <strong>${esc(it.titulo)}</strong>
                        <span>${esc(it.artista)}${it.dur ? ' · ' + esc(it.dur) : ''}</span>
                        ${it.preview ? `<audio controls preload="none" src="${esc(it.preview)}"></audio>` : ''}
                    </div>
                    <div class="cb-actions">
                        ${src === 'youtube'
                            ? `<button data-i="${i}" data-f="ytmp3">MP3</button><button data-i="${i}" data-f="ytmp4">MP4</button>`
                            : `<button data-i="${i}" data-f="ytmp3"><i class="fas fa-arrow-down"></i></button>`}
                    </div>
                </li>`).join('');
            $('cbResults').querySelectorAll('button').forEach(b => b.addEventListener('click', async () => {
                const it = items[b.dataset.i];
                const old = b.innerHTML;
                b.disabled = true; b.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
                try {
                    const { files } = await resolveDownload(it.url, b.dataset.f);
                    triggerDownload(files[0].dlurl, files[0].name);
                    b.innerHTML = '<i class="fas fa-check"></i>';
                } catch (e) {
                    alert(e.message);
                    b.innerHTML = old;
                } finally { b.disabled = false; }
            }));
        } catch (e) {
            $('cbSearchStatus').textContent = '❌ ' + e.message;
        }
    }
    $('cbSearchBtn').addEventListener('click', doSearch);
    $('cbQuery').addEventListener('keydown', e => e.key === 'Enter' && doSearch());

    // ---------- Otros enlaces ----------
    async function doUrl() {
        const url = $('cbUrl').value.trim();
        if (!url) return;
        $('cbUrlStatus').textContent = 'Procesando enlace...';
        $('cbUrlResult').innerHTML = '';
        try {
            const { info, files } = await resolveDownload(url, $('cbYtFormat').value);
            $('cbUrlStatus').textContent = '';
            $('cbUrlResult').innerHTML = `
                <div class="cb-item cb-big">
                    <img src="${esc(info.imagen || info.miniatura)}" alt="">
                    <div class="cb-meta">
                        <strong>${esc(info.titulo)}</strong>
                        <span>${esc(info.artista || info.canal || '')}${info.duracion ? ' · ' + esc(info.duracion) : ''}</span>
                        ${info.vence_en_minutos ? `<small>El enlace vence en ${esc(info.vence_en_minutos)} min</small>` : ''}
                    </div>
                    <div class="cb-actions">
                        ${files.map(f => `<a class="cb-btn" href="${fileLink(f.dlurl, f.name)}" download="${esc(f.name)}"><i class="fas fa-arrow-down"></i> ${esc(f.label)}</a>`).join('')}
                    </div>
                </div>`;
        } catch (e) {
            $('cbUrlStatus').textContent = '❌ ' + e.message;
        }
    }
    $('cbUrlBtn').addEventListener('click', doUrl);
    $('cbUrl').addEventListener('keydown', e => e.key === 'Enter' && doUrl());

    // ---------- Letras ----------
    async function doLyrics() {
        const q = $('cbLyricsQuery').value.trim();
        if (!q) return;
        $('cbLyricsStatus').textContent = 'Buscando letra...';
        $('cbLyrics').classList.add('hidden');
        try {
            const { resultado: r } = await chill('letra', { q });
            if (!r) throw new Error('No se encontró la letra');
            $('cbLyricsStatus').textContent = '';
            $('cbLyrics').innerHTML = `
                <h3>${esc(r.titulo)}</h3>
                <p class="cb-sub">${esc(r.artista)}${r.album ? ' · ' + esc(r.album) : ''}</p>
                <pre>${r.instrumental ? '🎵 Instrumental' : esc(r.letra || 'Sin letra disponible')}</pre>`;
            $('cbLyrics').classList.remove('hidden');
        } catch (e) {
            $('cbLyricsStatus').textContent = '❌ ' + e.message;
        }
    }
    $('cbLyricsBtn').addEventListener('click', doLyrics);
    $('cbLyricsQuery').addEventListener('keydown', e => e.key === 'Enter' && doLyrics());
})();
