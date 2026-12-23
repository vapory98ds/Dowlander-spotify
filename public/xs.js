// ===== Integración X's Studio (Música, TikTok, Instagram, Búsqueda y Letras) =====
(() => {
    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    // ---------- Sistema de Toasts elegantes ----------
    function showToast(msg, type = 'info') {
        const box = $('xsToastContainer');
        if (!box) return;
        const el = document.createElement('div');
        el.className = `xs-toast xs-toast-${type}`;
        const icon = type === 'error' ? 'fa-circle-exclamation' : (type === 'success' ? 'fa-circle-check' : 'fa-bolt');
        el.innerHTML = `<i class="fas ${icon}"></i><span>${esc(msg)}</span>`;
        box.appendChild(el);
        requestAnimationFrame(() => el.classList.add('visible'));
        setTimeout(() => {
            el.classList.remove('visible');
            setTimeout(() => el.remove(), 300);
        }, 3600);
    }
    window.xsToast = showToast;

    // ---------- Opciones de calidad de Audio y Video ----------
    const AUDIO_QUALITIES = [
        { value: '320', label: '320 kbps', short: '320 kbps' },
        { value: '192', label: '192 kbps', short: '192 kbps' },
        { value: '128', label: '128 kbps', short: '128 kbps' }
    ];
    const VIDEO_QUALITIES = [
        { value: '2160p', label: '2160p 4K', short: '4K' },
        { value: '1440p', label: '1440p 2K', short: '2K' },
        { value: '1080p', label: '1080p FHD', short: 'FHD' },
        { value: '720p', label: '720p HD', short: 'HD' },
        { value: '480p', label: '480p SD', short: 'SD' },
        { value: '360p', label: '360p', short: '360p' },
        { value: '240p', label: '240p', short: '240p' },
        { value: '144p', label: '144p', short: '144p' }
    ];
    const VIDEO_BADGE = {
        '2160p': '4K', '1440p': '2K', '1080p': 'FHD', '720p': 'HD', '480p': 'SD'
    };

    function syncUrlQualitySelect() {
        const fmt = $('cbYtFormat')?.value || 'ytmp3';
        const qSel = $('cbYtQuality');
        if (!qSel) return;
        const list = fmt === 'ytmp4' ? VIDEO_QUALITIES : AUDIO_QUALITIES;
        const defVal = fmt === 'ytmp4' ? '720p' : '320';
        qSel.innerHTML = list.map(q =>
            `<option value="${q.value}"${q.value === defVal ? ' selected' : ''}>${esc(q.label)}</option>`
        ).join('');
    }
    $('cbYtFormat')?.addEventListener('change', syncUrlQualitySelect);
    syncUrlQualitySelect();

    function syncSearchQualityVisibility() {
        const src = $('cbSource')?.value || 'spotify';
        const vg = $('cbSearchVideoQualityGroup');
        if (vg) vg.classList.toggle('hidden', src !== 'youtube');
    }
    $('cbSource')?.addEventListener('change', syncSearchQualityVisibility);
    syncSearchQualityVisibility();

    // ---------- Loader visual reutilizable ----------
    function renderWaveLoader(label) {
        return `
            <div class="xs-inline-loader">
                <div class="sound-wave mini-wave">
                    <div class="bar"></div><div class="bar"></div><div class="bar"></div><div class="bar"></div><div class="bar"></div>
                </div>
                <span>${esc(label)}</span>
            </div>`;
    }

    // ---------- Cliente API con control de timeout ----------
    async function xsApi(endpoint, params) {
        const qs = new URLSearchParams(params).toString();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 75000);
        try {
            const r = await fetch(`/api/xs/${endpoint}?${qs}`, { signal: controller.signal });
            let data;
            try { data = await r.json(); } catch { throw new Error(`Error HTTP ${r.status}`); }
            if (!r.ok || data.ok === false) {
                throw new Error(data.error || data.mensaje || `No disponible (${r.status})`);
            }
            return data;
        } catch (err) {
            if (err.name === 'AbortError') throw new Error('La petición tardó demasiado. Intenta de nuevo.');
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    function fileLink(dlurl, name) {
        if (!dlurl) return '#';
        const s = String(dlurl);
        if (s.startsWith('/api/xs-file?')) {
            return `${s}&name=${encodeURIComponent(name)}`;
        }
        return `/api/xs-file?url=${encodeURIComponent(s)}&name=${encodeURIComponent(name)}`;
    }

    function thumbLink(imgUrl) {
        if (!imgUrl) return '';
        if (/cdninstagram\.com|fbcdn\.net|tikcdn\.io|tiktokcdn|tikwm\.com/i.test(imgUrl)) {
            return `/api/xs-thumb?url=${encodeURIComponent(imgUrl)}`;
        }
        return imgUrl;
    }

    function triggerDownload(dlurl, name) {
        const a = document.createElement('a');
        a.href = fileLink(dlurl, name);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
    }

    function cleanName(str, fallback = 'archivo') {
        const cleaned = String(str || fallback).replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
        return Array.from(cleaned).slice(0, 95).join('').trim() || fallback;
    }

    // Extrae la primera URL válida si el usuario pega texto compartido desde la app de TikTok/IG
    function extractUrl(raw) {
        const text = String(raw || '').trim();
        const m = text.match(/https?:\/\/[^\s"'<>]+/i);
        return m ? m[0] : text;
    }

    function detectSource(url) {
        if (/tiktok\.com/i.test(url)) return 'tiktok';
        if (/instagram\.com|instagr\.am/i.test(url)) return 'instagram';
        if (/spotify\.com/i.test(url)) return 'spotify';
        if (/deezer\.(com|page\.link)|dzr\.page|link\.deezer\.com/i.test(url)) return 'deezer';
        if (/(music|itunes)\.apple\.com/i.test(url)) return 'applemusic';
        if (/youtu\.?be|youtube\.com/i.test(url)) return 'youtube';
        return null;
    }

    // ---------- Temas vivos por pestaña ----------
    const TAB_META = {
        'tab-spotify': {
            theme: 'spotify',
            icon: 'fab fa-spotify',
            main: 'Spotify',
            accent: 'Downloader',
            sub: 'Descarga canciones, álbumes completos y playlists en máxima calidad al instante.'
        },
        'tab-social': {
            theme: 'social',
            icon: 'fab fa-tiktok',
            main: 'TikTok & IG',
            accent: 'Studio',
            sub: 'Videos HD sin marca de agua, Reels, carruseles de fotos y audios originales.'
        },
        'tab-buscar': {
            theme: 'search',
            icon: 'fas fa-compass',
            main: "X's Music",
            accent: 'Explorer',
            sub: 'Busca y escucha vistas previas en Spotify, YouTube, Deezer y Apple Music.'
        },
        'tab-enlace': {
            theme: 'links',
            icon: 'fab fa-youtube',
            main: 'Multi-Link',
            accent: 'Converter',
            sub: 'Convierte enlaces directos de YouTube (MP3/MP4), Deezer y Apple Music.'
        },
        'tab-letras': {
            theme: 'lyrics',
            icon: 'fas fa-microphone-lines',
            main: 'Lyrics',
            accent: 'Finder',
            sub: 'Encuentra y copia la letra completa de tus canciones favoritas en segundos.'
        }
    };

    function activateTab(tabId) {
        const meta = TAB_META[tabId];
        if (!meta) return;
        document.body.setAttribute('data-theme', meta.theme);
        document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tabId));
        document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('hidden', p.id !== tabId));

        const heroIcon = $('heroIcon');
        const heroMain = $('heroTitleMain');
        const heroAccent = $('heroTitleAccent');
        const heroSub = $('heroSubtitle');
        if (heroIcon) heroIcon.className = `${meta.icon} spotify-icon`;
        if (heroMain) heroMain.textContent = meta.main;
        if (heroAccent) heroAccent.textContent = meta.accent;
        if (heroSub) heroSub.textContent = meta.sub;
    }

    document.querySelectorAll('.tab').forEach(btn => {
        btn.addEventListener('click', () => activateTab(btn.dataset.tab));
    });

    // ---------- Botones "Pegar enlace" ----------
    document.querySelectorAll('[data-paste-target]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const input = $(btn.dataset.pasteTarget);
            if (!input) return;
            try {
                const text = await navigator.clipboard.readText();
                if (text && text.trim()) {
                    input.value = text.trim();
                    input.focus();
                    showToast('Enlace pegado del portapapeles', 'success');
                } else {
                    showToast('El portapapeles está vacío', 'info');
                }
            } catch (_) {
                input.focus();
                showToast('Pega el enlace manteniendo presionado el campo', 'info');
            }
        });
    });

    // ---------- Resolución de música / YouTube con selector de calidad ----------
    async function resolveMusicDownload(url, ytFormat = 'ytmp3', quality = null) {
        const src = detectSource(url);
        if (!src || src === 'tiktok' || src === 'instagram') {
            throw new Error('Enlace no reconocido para música (usa Spotify, YouTube, Deezer o Apple Music)');
        }
        const endpoint = src === 'youtube' ? `descargas/${ytFormat}` : `descargas/${src}`;
        const params = { url };
        const isMp4 = src === 'youtube' && ytFormat === 'ytmp4';

        if (isMp4) {
            params.calidad = quality || '720p';
        } else if (src === 'youtube' || src === 'spotify' || src === 'deezer' || src === 'applemusic') {
            if (quality) params.bitrate = quality;
        }

        const { resultado: r } = await xsApi(endpoint, params);
        const base = cleanName(`${r.artista || r.canal || ''}${(r.artista || r.canal) ? ' - ' : ''}${r.titulo || 'audio'}`);
        const files = [];
        const selectedQuality = isMp4
            ? (r.calidad || params.calidad || '720p')
            : (r.bitrate ? `${r.bitrate} kbps` : (params.bitrate ? `${params.bitrate} kbps` : ''));

        if (r.dlurl) {
            const sizePart = r.tamano ? ` · ${r.tamano}` : '';
            const qSuffix = isMp4
                ? ` [${selectedQuality}]`
                : (r.bitrate ? ` [${r.bitrate}kbps]` : '');
            files.push({
                label: isMp4
                    ? `Video MP4 · ${selectedQuality}${sizePart}`
                    : `Audio MP3${selectedQuality ? ` · ${selectedQuality}` : ''}${sizePart}`,
                icon: isMp4 ? 'fa-video' : 'fa-music',
                dlurl: r.dlurl,
                name: `${base}${qSuffix}.${isMp4 ? 'mp4' : 'mp3'}`,
                quality: selectedQuality
            });
        }
        if (r.m4a) {
            files.push({ label: 'Original M4A', icon: 'fa-compact-disc', dlurl: r.m4a, name: `${base}.m4a` });
        }
        if (!files.length) throw new Error('No se recibió archivo descargable para este enlace');
        return { info: r, files, src, format: isMp4 ? 'ytmp4' : 'ytmp3', selectedQuality };
    }

    // ---------- Resolución de TikTok e Instagram (con doble motor en TikTok) ----------
    async function resolveSocialDownload(url) {
        const src = detectSource(url);
        if (src !== 'tiktok' && src !== 'instagram') {
            throw new Error('Pega un enlace válido de TikTok o Instagram (Reel, Post o Carrusel)');
        }

        let resData = null;
        if (src === 'tiktok') {
            try {
                resData = await xsApi('descargas/tiktok', { url });
                if (!resData?.resultado?.medios?.length) throw new Error('Sin medios en motor 1');
            } catch (err1) {
                // Fallback automático al motor 2 de TikTok
                resData = await xsApi('descargas/tiktok2', { url });
            }
        } else {
            resData = await xsApi('descargas/instagram', { url });
        }

        const r = resData?.resultado;
        if (!r || !Array.isArray(r.medios) || r.medios.length === 0) {
            throw new Error('No se encontraron videos ni imágenes públicas en este enlace');
        }

        const author = cleanName(r.autor || src, src);
        const shortTitle = Array.from(cleanName(r.titulo || 'post', 'post')).slice(0, 60).join('').trim() || 'post';
        const base = `${author} - ${shortTitle}`;

        const files = r.medios.map((m, idx) => {
            const tipo = String(m.tipo || 'video').toLowerCase();
            const isAudio = tipo.includes('audio');
            const isImage = tipo.includes('imagen') || tipo.includes('image') || tipo.includes('foto') || tipo.includes('photo');
            const ext = isAudio ? 'mp3' : (isImage ? 'jpg' : 'mp4');
            const suffix = r.medios.length > 1 ? ` (${idx + 1})` : '';

            let label = 'Descargar Video';
            let icon = 'fa-film';
            if (isAudio) {
                label = 'Audio MP3';
                icon = 'fa-headphones';
            } else if (isImage) {
                label = `Foto ${idx + 1}`;
                icon = 'fa-image';
            } else if (m.calidad) {
                const cal = String(m.calidad);
                if (/hd/i.test(cal)) label = 'Video HD · Sin Marca';
                else if (/marca/i.test(cal)) label = 'Video · Sin Marca';
                else label = `Video (${cal})`;
            }

            return {
                label,
                icon,
                tipo,
                dlurl: m.url,
                thumb: m.miniatura || r.miniatura || '',
                name: `${base}${suffix}.${ext}`
            };
        }).filter(f => Boolean(f.dlurl));

        if (!files.length) throw new Error('El contenido es privado o no tiene enlaces disponibles');
        return { info: r, files, src };
    }

    // ---------- Pestaña 2: TikTok & Instagram ----------
    async function doSocial() {
        const rawInput = $('cbSocialUrl').value.trim();
        const url = extractUrl(rawInput);
        if (url && url !== rawInput) $('cbSocialUrl').value = url;
        if (!url) {
            showToast('Pega primero un enlace de TikTok o Instagram', 'info');
            return;
        }
        const detected = detectSource(url);
        if (detected && detected !== 'tiktok' && detected !== 'instagram') {
            if (detected === 'spotify') {
                activateTab('tab-spotify');
                $('urlInput').value = url;
                if (typeof window.fetchInfo === 'function') window.fetchInfo();
                return;
            }
            activateTab('tab-enlace');
            $('cbUrl').value = url;
            doUrl();
            return;
        }

        const btn = $('cbSocialBtn');
        btn.disabled = true;
        $('cbSocialStatus').innerHTML = renderWaveLoader('Extrayendo contenido en alta calidad...');
        $('cbSocialResult').innerHTML = '';

        try {
            const { info, files, src } = await resolveSocialDownload(url);
            $('cbSocialStatus').innerHTML = '';

            const badgeIcon = src === 'tiktok' ? 'fab fa-tiktok' : 'fab fa-instagram';
            const badgeText = src === 'tiktok' ? 'TIKTOK · SIN MARCA' : 'INSTAGRAM';
            const stats = info.stats || {};
            const statPills = [
                stats.vistas ? `<span><i class="fas fa-eye"></i> ${esc(stats.vistas)}</span>` : '',
                stats.likes ? `<span><i class="fas fa-heart"></i> ${esc(stats.likes)}</span>` : '',
                stats.comentarios ? `<span><i class="fas fa-comment"></i> ${esc(stats.comentarios)}</span>` : ''
            ].filter(Boolean).join('');

            const thumb = thumbLink(info.miniatura || files[0]?.thumb || '');

            $('cbSocialResult').innerHTML = `
                <div class="social-result-card">
                    <div class="social-preview">
                        ${thumb
                            ? `<img src="${esc(thumb)}" alt="Vista previa" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';">`
                            : ''}
                        <div class="social-thumb-fallback" style="${thumb ? 'display:none' : 'display:flex'}">
                            <i class="${badgeIcon}"></i>
                        </div>
                        <span class="social-badge ${src}"><i class="${badgeIcon}"></i> ${badgeText}</span>
                    </div>
                    <div class="social-info">
                        <div class="social-author">${esc(info.autor || (src === 'tiktok' ? 'Creador de TikTok' : 'Instagram'))}${info.duracion ? ` · <small>${esc(info.duracion)}</small>` : ''}</div>
                        <p class="social-caption">${esc(info.titulo || 'Contenido listo para descargar')}</p>
                        ${statPills ? `<div class="social-stats">${statPills}</div>` : ''}
                        <div class="social-actions">
                            ${files.map((f, idx) => `
                                <a class="cb-btn ${idx === 0 ? 'cb-btn-primary' : 'cb-btn-secondary'}" href="${fileLink(f.dlurl, f.name)}" download="${esc(f.name)}">
                                    <i class="fas ${f.icon}"></i> ${esc(f.label)}
                                </a>`).join('')}
                        </div>
                    </div>
                </div>`;
            showToast('¡Contenido listo para guardar!', 'success');
        } catch (e) {
            $('cbSocialStatus').innerHTML = `<span class="cb-err"><i class="fas fa-triangle-exclamation"></i> ${esc(e.message)}</span>`;
            showToast(e.message, 'error');
        } finally {
            btn.disabled = false;
        }
    }
    $('cbSocialBtn')?.addEventListener('click', doSocial);
    $('cbSocialUrl')?.addEventListener('keydown', e => e.key === 'Enter' && doSocial());

    // ---------- Pestaña 3: Explorar / Buscar ----------
    function normalize(src, it) {
        if (src === 'youtube') return { titulo: it.titulo, artista: it.canal?.nombre, img: it.miniatura, dur: it.duracion, url: it.url };
        if (src === 'applemusic') return { titulo: it.titulo, artista: it.artista, img: it.imagen, dur: it.album, url: it.appleMusic, preview: it.preview };
        return { titulo: it.titulo, artista: it.artista, img: it.portada, dur: it.duracion, url: it.url, preview: it.preview };
    }

    async function doSearch() {
        const q = $('cbQuery').value.trim();
        const src = $('cbSource').value;
        if (!q) {
            showToast('Escribe el nombre de una canción o artista', 'info');
            return;
        }
        const btn = $('cbSearchBtn');
        btn.disabled = true;
        $('cbSearchStatus').innerHTML = renderWaveLoader('Buscando en el catálogo...');
        $('cbResults').innerHTML = '';

        try {
            const data = await xsApi(`buscar/${src}`, { q });
            const items = (data.resultados || []).map(it => normalize(src, it));
            $('cbSearchStatus').innerHTML = items.length
                ? `<span class="cb-count">${items.length} resultados encontrados</span>`
                : 'No se encontraron coincidencias';

            $('cbResults').innerHTML = items.map((it, i) => `
                <li class="cb-item" style="animation-delay:${i * 45}ms">
                    <img src="${esc(thumbLink(it.img))}" alt="" loading="lazy" onerror="this.style.opacity='0.2'">
                    <div class="cb-meta">
                        <strong>${esc(it.titulo)}</strong>
                        <span>${esc(it.artista || '')}${it.dur ? ' · ' + esc(it.dur) : ''}</span>
                        ${it.preview ? `<audio controls preload="none" src="${esc(it.preview)}"></audio>` : ''}
                    </div>
                    <div class="cb-actions">
                        ${src === 'youtube'
                            ? `<button data-i="${i}" data-f="ytmp3" title="Descargar MP3"><i class="fas fa-music"></i> MP3</button>
                               <button data-i="${i}" data-f="ytmp4" class="btn-alt" title="Descargar MP4"><i class="fas fa-video"></i> MP4</button>`
                            : `<button data-i="${i}" data-f="ytmp3" title="Descargar"><i class="fas fa-arrow-down"></i> MP3</button>`}
                    </div>
                </li>`).join('');

            $('cbResults').querySelectorAll('button').forEach(b => b.addEventListener('click', async () => {
                const it = items[b.dataset.i];
                const fmt = b.dataset.f;
                const chosenQuality = fmt === 'ytmp4'
                    ? ($('cbSearchVideoQuality')?.value || '720p')
                    : ($('cbSearchAudioQuality')?.value || '320');
                const old = b.innerHTML;
                b.disabled = true;
                b.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
                try {
                    const { files } = await resolveMusicDownload(it.url, fmt, chosenQuality);
                    triggerDownload(files[0].dlurl, files[0].name);
                    b.innerHTML = '<i class="fas fa-check"></i> Listo';
                    showToast(`Descargando (${chosenQuality}): ${it.titulo}`, 'success');
                } catch (e) {
                    showToast(e.message, 'error');
                    b.innerHTML = old;
                } finally {
                    b.disabled = false;
                }
            }));
        } catch (e) {
            $('cbSearchStatus').innerHTML = `<span class="cb-err"><i class="fas fa-triangle-exclamation"></i> ${esc(e.message)}</span>`;
        } finally {
            btn.disabled = false;
        }
    }
    $('cbSearchBtn')?.addEventListener('click', doSearch);
    $('cbQuery')?.addEventListener('keydown', e => e.key === 'Enter' && doSearch());

    // ---------- Pestaña 4: YouTube / Deezer / Apple Music por enlace ----------
    function renderUrlResultCard(url, result, knownVideoQualities = null) {
        const { info, files, src, format, selectedQuality } = result;
        const img = thumbLink(info.imagen || info.miniatura || '');
        const videoList = Array.isArray(knownVideoQualities) && knownVideoQualities.length
            ? knownVideoQualities
            : (Array.isArray(info.calidades) && info.calidades.length ? info.calidades : VIDEO_QUALITIES.map(v => v.value));
        const audioList = (Array.isArray(info.bitrates) && info.bitrates.length
            ? info.bitrates.map(String)
            : AUDIO_QUALITIES.map(a => a.value));

        const activeVideoQ = format === 'ytmp4' ? String(info.calidad || selectedQuality || '') : '';
        const activeAudioQ = format === 'ytmp3' ? String(info.bitrate || '').trim() : '';

        const videoChipsHtml = src === 'youtube' ? `
            <div class="quality-panel-group">
                <span class="qp-title"><i class="fas fa-video"></i> Calidades de Video disponibles</span>
                <div class="qp-chips">
                    ${videoList.map(q => {
                        const badge = VIDEO_BADGE[q] ? ` <small>${VIDEO_BADGE[q]}</small>` : '';
                        const isActive = activeVideoQ === q;
                        return `<button type="button" class="qp-chip${isActive ? ' active' : ''}" data-fmt="ytmp4" data-q="${esc(q)}">${esc(q)}${badge}</button>`;
                    }).join('')}
                </div>
            </div>` : '';

        const audioChipsHtml = (src === 'youtube' || src === 'spotify' || src === 'deezer' || src === 'applemusic') ? `
            <div class="quality-panel-group">
                <span class="qp-title"><i class="fas fa-headphones"></i> Calidades de Audio disponibles</span>
                <div class="qp-chips">
                    ${audioList.map(br => {
                        const isActive = activeAudioQ === String(br);
                        return `<button type="button" class="qp-chip${isActive ? ' active' : ''}" data-fmt="ytmp3" data-q="${esc(br)}">${esc(br)} kbps</button>`;
                    }).join('')}
                </div>
            </div>` : '';

        const qualityPanelHtml = (videoChipsHtml || audioChipsHtml)
            ? `<div class="quality-panel">${videoChipsHtml}${audioChipsHtml}</div>`
            : '';

        $('cbUrlResult').innerHTML = `
            <div class="cb-result-wrap">
                <div class="cb-item cb-big">
                    ${img ? `<img src="${esc(img)}" alt="">` : ''}
                    <div class="cb-meta">
                        <strong>${esc(info.titulo)}</strong>
                        <span>${esc(info.artista || info.canal || '')}${info.duracion ? ' · ' + esc(info.duracion) : ''}</span>
                        <div class="cb-meta-pills">
                            ${selectedQuality ? `<span class="cb-q-badge"><i class="fas ${format === 'ytmp4' ? 'fa-video' : 'fa-music'}"></i> ${esc(selectedQuality)}</span>` : ''}
                            ${info.tamano ? `<span class="cb-q-badge cb-size-badge"><i class="fas fa-hard-drive"></i> ${esc(info.tamano)}</span>` : ''}
                            ${info.vence_en_minutos ? `<span class="cb-q-badge"><i class="fas fa-clock"></i> ${esc(info.vence_en_minutos)} min</span>` : ''}
                        </div>
                    </div>
                    <div class="cb-actions">
                        ${files.map(f => `<a class="cb-btn" href="${fileLink(f.dlurl, f.name)}" download="${esc(f.name)}"><i class="fas ${f.icon}"></i> ${esc(f.label)}</a>`).join('')}
                    </div>
                </div>
                ${qualityPanelHtml}
            </div>`;

        $('cbUrlResult').querySelectorAll('.qp-chip').forEach(chip => {
            chip.addEventListener('click', async () => {
                const fmt = chip.dataset.fmt;
                const q = chip.dataset.q;
                const allChips = $('cbUrlResult').querySelectorAll('.qp-chip');
                allChips.forEach(c => c.disabled = true);
                const oldHtml = chip.innerHTML;
                chip.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${esc(q)}`;
                $('cbUrlStatus').innerHTML = renderWaveLoader(`Preparando ${fmt === 'ytmp4' ? `video ${q}` : `audio ${q} kbps`}...`);
                try {
                    const nextResult = await resolveMusicDownload(url, fmt, q);
                    $('cbUrlStatus').innerHTML = '';
                    const mergedVideoQualities = (Array.isArray(nextResult.info.calidades) && nextResult.info.calidades.length)
                        ? nextResult.info.calidades
                        : videoList;
                    renderUrlResultCard(url, nextResult, mergedVideoQualities);
                    showToast(`Listo en ${fmt === 'ytmp4' ? q : `${q} kbps`}${nextResult.info.tamano ? ` (${nextResult.info.tamano})` : ''}`, 'success');
                } catch (e) {
                    chip.innerHTML = oldHtml;
                    allChips.forEach(c => c.disabled = false);
                    $('cbUrlStatus').innerHTML = `<span class="cb-err"><i class="fas fa-triangle-exclamation"></i> ${esc(e.message)}</span>`;
                    showToast(e.message, 'error');
                }
            });
        });
    }

    async function doUrl() {
        const rawInput = $('cbUrl').value.trim();
        const url = extractUrl(rawInput);
        if (url && url !== rawInput) $('cbUrl').value = url;
        if (!url) {
            showToast('Pega un enlace para convertir', 'info');
            return;
        }
        const detected = detectSource(url);
        if (detected === 'tiktok' || detected === 'instagram') {
            activateTab('tab-social');
            $('cbSocialUrl').value = url;
            doSocial();
            return;
        }

        const btn = $('cbUrlBtn');
        btn.disabled = true;
        const fmt = $('cbYtFormat').value;
        const q = $('cbYtQuality')?.value || (fmt === 'ytmp4' ? '720p' : '320');
        $('cbUrlStatus').innerHTML = renderWaveLoader(`Preparando ${fmt === 'ytmp4' ? `video ${q}` : `audio ${q} kbps`}...`);
        $('cbUrlResult').innerHTML = '';

        try {
            const result = await resolveMusicDownload(url, fmt, q);
            $('cbUrlStatus').innerHTML = '';
            renderUrlResultCard(url, result, result.info.calidades || null);
            showToast('¡Archivo listo! Puedes cambiar de calidad abajo.', 'success');
        } catch (e) {
            $('cbUrlStatus').innerHTML = `<span class="cb-err"><i class="fas fa-triangle-exclamation"></i> ${esc(e.message)}</span>`;
            showToast(e.message, 'error');
        } finally {
            btn.disabled = false;
        }
    }
    $('cbUrlBtn')?.addEventListener('click', doUrl);
    $('cbUrl')?.addEventListener('keydown', e => e.key === 'Enter' && doUrl());

    // ---------- Pestaña 5: Letras ----------
    async function doLyrics() {
        const q = $('cbLyricsQuery').value.trim();
        if (!q) {
            showToast('Escribe el título de una canción', 'info');
            return;
        }
        const btn = $('cbLyricsBtn');
        btn.disabled = true;
        $('cbLyricsStatus').innerHTML = renderWaveLoader('Buscando letra sincronizada...');
        $('cbLyrics').classList.add('hidden');

        try {
            const { resultado: r } = await xsApi('letra', { q });
            if (!r) throw new Error('No se encontró la letra');
            $('cbLyricsStatus').innerHTML = '';
            const lyricsText = r.instrumental ? '🎵 Pista instrumental' : (r.letra || 'Sin letra disponible');
            $('cbLyrics').innerHTML = `
                <div class="cb-lyrics-head">
                    <div>
                        <h3>${esc(r.titulo)}</h3>
                        <p class="cb-sub">${esc(r.artista)}${r.album ? ' · ' + esc(r.album) : ''}</p>
                    </div>
                    <button type="button" id="cbCopyLyrics" class="cb-copy-btn">
                        <i class="fas fa-copy"></i> Copiar letra
                    </button>
                </div>
                <pre id="cbLyricsPre">${esc(lyricsText)}</pre>`;
            $('cbLyrics').classList.remove('hidden');

            $('cbCopyLyrics')?.addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(lyricsText);
                    showToast('¡Letra copiada al portapapeles!', 'success');
                } catch (_) {
                    showToast('No se pudo copiar automáticamente', 'error');
                }
            });
        } catch (e) {
            $('cbLyricsStatus').innerHTML = `<span class="cb-err"><i class="fas fa-triangle-exclamation"></i> ${esc(e.message)}</span>`;
        } finally {
            btn.disabled = false;
        }
    }
    $('cbLyricsBtn')?.addEventListener('click', doLyrics);
    $('cbLyricsQuery')?.addEventListener('keydown', e => e.key === 'Enter' && doLyrics());
})();
