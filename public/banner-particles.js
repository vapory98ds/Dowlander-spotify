// ===== Motor Interactivo de Banner en Partículas (X's Studio v3) =====
// - Adaptativo al formato real de la imagen (desktop, tablet y teléfono)
// - Persistencia permanente en IndexedDB + respaldo en localStorage
(() => {
    const DEFAULT_BANNER_SRC = 'default-banner.jpg';
    const STORAGE_KEY_IMG = 'xs_banner_custom_image_v1';
    const STORAGE_KEY_HAS_CUSTOM = 'xs_banner_has_custom_v1';
    const STORAGE_KEY_CFG = 'xs_banner_particle_cfg_v3';

    const IDB_NAME = 'xs_studio_banner_db';
    const IDB_STORE = 'assets';
    const IDB_KEY_BANNER = 'custom_banner_blob';

    const stage = document.getElementById('bannerStage');
    const bgWrap = stage?.querySelector('.hero-banner-bg');
    const ambientImg = document.getElementById('bannerAmbientImg');
    const backdropImg = document.getElementById('bannerBackdropImg');
    const canvas = document.getElementById('bannerParticleCanvas');
    if (!stage || !canvas) return;
    const ctx = canvas.getContext('2d');

    const uploadInput = document.getElementById('bannerUpload');
    const gapSlider = document.getElementById('bannerGapSlider');
    const gapValue = document.getElementById('bannerGapValue');
    const radiusSlider = document.getElementById('bannerRadiusSlider');
    const radiusValue = document.getElementById('bannerRadiusValue');
    const glitchToggle = document.getElementById('bannerGlitchToggle');
    const glowToggle = document.getElementById('bannerGlowToggle');
    const fitButtons = Array.from(document.querySelectorAll('[data-fit]'));
    const resetBtn = document.getElementById('bannerResetBtn');
    const editToggle = document.getElementById('bannerEditToggle');
    const controlsBar = document.getElementById('bannerControlsBar');
    const customBadge = document.getElementById('bannerCustomBadge');

    // ---------- Almacenamiento permanente (IndexedDB + fallback localStorage) ----------
    function openBannerDB() {
        return new Promise((resolve, reject) => {
            if (!('indexedDB' in window)) return reject(new Error('IndexedDB no disponible'));
            const req = indexedDB.open(IDB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function saveBannerToIDB(dataUrl) {
        try {
            const db = await openBannerDB();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(IDB_STORE, 'readwrite');
                tx.objectStore(IDB_STORE).put(dataUrl, IDB_KEY_BANNER);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
            db.close();
            try { localStorage.setItem(STORAGE_KEY_HAS_CUSTOM, '1'); } catch {}
            return true;
        } catch {
            return false;
        }
    }

    async function readBannerFromIDB() {
        try {
            const db = await openBannerDB();
            const val = await new Promise((resolve, reject) => {
                const tx = db.transaction(IDB_STORE, 'readonly');
                const req = tx.objectStore(IDB_STORE).get(IDB_KEY_BANNER);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => reject(req.error);
            });
            db.close();
            return (typeof val === 'string' && val.startsWith('data:image/')) ? val : null;
        } catch {
            return null;
        }
    }

    async function deleteBannerFromIDB() {
        try {
            const db = await openBannerDB();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(IDB_STORE, 'readwrite');
                tx.objectStore(IDB_STORE).delete(IDB_KEY_BANNER);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
            db.close();
        } catch {}
        try {
            localStorage.removeItem(STORAGE_KEY_IMG);
            localStorage.removeItem(STORAGE_KEY_HAS_CUSTOM);
        } catch {}
    }

    // ---------- Configuración ----------
    const isMobile = () => window.matchMedia('(max-width: 640px)').matches;
    const defaultCfg = {
        gap: isMobile() ? 4 : 3,
        radius: 100,
        glitch: true,
        glow: true,
        fit: 'contain' // 'contain' muestra TODA la imagen sin recortarla en PC ni teléfono
    };

    function loadConfig() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY_CFG);
            if (!raw) return { ...defaultCfg };
            const parsed = JSON.parse(raw);
            return {
                gap: Math.min(10, Math.max(2, Number(parsed.gap) || defaultCfg.gap)),
                radius: Math.min(200, Math.max(40, Number(parsed.radius) || defaultCfg.radius)),
                glitch: typeof parsed.glitch === 'boolean' ? parsed.glitch : true,
                glow: typeof parsed.glow === 'boolean' ? parsed.glow : true,
                fit: parsed.fit === 'cover' ? 'cover' : 'contain'
            };
        } catch {
            return { ...defaultCfg };
        }
    }

    function saveConfig() {
        try {
            localStorage.setItem(STORAGE_KEY_CFG, JSON.stringify({
                gap: Number(gapSlider?.value || defaultCfg.gap),
                radius: Number(radiusSlider?.value || defaultCfg.radius),
                glitch: Boolean(glitchToggle?.checked),
                glow: Boolean(glowToggle?.checked),
                fit: fitMode
            }));
        } catch {}
    }

    function notify(msg, type = 'info') {
        if (typeof window.xsToast === 'function') {
            window.xsToast(msg, type);
        }
    }

    const cfg = loadConfig();
    let fitMode = cfg.fit;
    let width = 0;
    let height = 0;
    let particles = [];
    let currentImage = null;
    let usingCustomImage = false;
    let animId = null;
    let isVisible = true;
    let isPageHidden = false;
    let glitchEnabled = cfg.glitch;
    let canvasReady = false;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const mouse = { x: -9999, y: -9999, radius: cfg.radius };

    if (gapSlider) gapSlider.value = String(cfg.gap);
    if (gapValue) gapValue.textContent = String(cfg.gap);
    if (radiusSlider) radiusSlider.value = String(cfg.radius);
    if (radiusValue) radiusValue.textContent = String(cfg.radius);
    if (glitchToggle) glitchToggle.checked = cfg.glitch;
    if (glowToggle) glowToggle.checked = cfg.glow;

    function syncFitUI() {
        fitButtons.forEach(btn => {
            btn.classList.toggle('active', btn.dataset.fit === fitMode);
        });
        stage.classList.toggle('banner-fit-cover', fitMode === 'cover');
        stage.classList.toggle('banner-fit-contain', fitMode !== 'cover');
        if (backdropImg) {
            backdropImg.style.objectFit = fitMode === 'cover' ? 'cover' : 'contain';
        }
    }
    syncFitUI();

    function applyGlowState() {
        if (!backdropImg) return;
        const showGlow = glowToggle ? glowToggle.checked : true;
        if (ambientImg) {
            ambientImg.style.opacity = showGlow ? '0.32' : '0';
        }
        if (!canvasReady) {
            backdropImg.style.opacity = '0.94';
        } else {
            backdropImg.style.opacity = showGlow ? '0.24' : '0';
        }
    }

    // Calcula las dimensiones exactas de dibujo para alinear imagen de respaldo + partículas
    function computeDrawBox(srcW, srcH, boxW, boxH) {
        if (fitMode === 'cover') {
            const scale = Math.max(boxW / srcW, boxH / srcH);
            const drawW = Math.max(1, Math.floor(srcW * scale));
            const drawH = Math.max(1, Math.floor(srcH * scale));
            return {
                drawW,
                drawH,
                offsetX: Math.floor((boxW - drawW) / 2),
                offsetY: Math.floor((boxH - drawH) * 0.25)
            };
        }
        // 'contain' — muestra el 100% de la imagen sin cortar bordes en PC ni móvil
        const scale = Math.min(boxW / srcW, boxH / srcH);
        const drawW = Math.max(1, Math.floor(srcW * scale));
        const drawH = Math.max(1, Math.floor(srcH * scale));
        return {
            drawW,
            drawH,
            offsetX: Math.floor((boxW - drawW) / 2),
            offsetY: Math.floor((boxH - drawH) / 2)
        };
    }

    // Adapta la altura del área del banner al formato (aspect ratio) real de la imagen
    function syncAdaptiveBannerHeight() {
        if (!bgWrap) return;
        const srcW = currentImage?.naturalWidth || 736;
        const srcH = currentImage?.naturalHeight || 226;
        const aspect = srcW / srcH;
        const vw = window.innerWidth || document.documentElement.clientWidth || 1024;
        const mobile = vw <= 640;

        // Altura ideal para mostrar la imagen completa al ancho del viewport
        const idealH = vw / aspect;
        const minH = mobile ? 145 : 210;
        const maxH = mobile ? Math.round(vw * 0.62) : Math.min(440, Math.round(window.innerHeight * 0.52));
        const finalH = Math.round(Math.max(minH, Math.min(maxH, idealH)));

        stage.style.setProperty('--banner-visual-h', `${finalH}px`);
    }

    class Particle {
        constructor(x, y, color, size, instant = false) {
            if (instant) {
                this.x = x;
                this.y = y;
            } else {
                this.x = x + (Math.random() - 0.5) * Math.min(200, width * 0.35);
                this.y = y + (Math.random() - 0.5) * Math.min(140, height * 0.45);
            }
            this.originX = x;
            this.originY = y;
            this.color = color;
            this.size = size;
            this.vx = 0;
            this.vy = 0;
            this.friction = 0.84;
            this.ease = 0.1;
        }

        update() {
            const dx = mouse.x - this.x;
            const dy = mouse.y - this.y;
            const distSq = dx * dx + dy * dy;
            const r = mouse.radius;

            if (distSq < r * r && distSq > 0.01) {
                const distance = Math.sqrt(distSq);
                const force = (r - distance) / r;
                const inv = 1 / distance;
                this.vx -= dx * inv * force * 9.0;
                this.vy -= dy * inv * force * 9.0;
            }

            this.vx += (this.originX - this.x) * this.ease;
            this.vy += (this.originY - this.y) * this.ease;

            this.vx *= this.friction;
            this.vy *= this.friction;

            this.x += this.vx;
            this.y += this.vy;

            if (glitchEnabled && !reducedMotion && Math.random() < 0.0022) {
                this.y += (Math.random() - 0.5) * 14;
            }
        }

        draw() {
            ctx.fillStyle = this.color;
            ctx.fillRect(this.x, this.y, this.size, this.size);
        }
    }

    function detectBackgroundMode(data, w, h) {
        let transparentCount = 0;
        let darkCount = 0;
        let lightCount = 0;
        let total = 0;

        const stepX = Math.max(1, Math.floor(w / 24));
        const stepY = Math.max(1, Math.floor(h / 12));

        for (let x = 0; x < w; x += stepX) {
            for (const y of [0, Math.min(h - 1, 2), Math.max(0, h - 3), h - 1]) {
                const i = (y * w + x) * 4;
                const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
                total++;
                if (a < 100) transparentCount++;
                else {
                    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    if (lum < 20) darkCount++;
                    else if (lum > 238) lightCount++;
                }
            }
        }
        for (let y = 0; y < h; y += stepY) {
            for (const x of [0, Math.min(w - 1, 2), Math.max(0, w - 3), w - 1]) {
                const i = (y * w + x) * 4;
                const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
                total++;
                if (a < 100) transparentCount++;
                else {
                    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    if (lum < 20) darkCount++;
                    else if (lum > 238) lightCount++;
                }
            }
        }

        if (transparentCount > total * 0.25) return 'transparent';
        if (darkCount > total * 0.45) return 'dark';
        if (lightCount > total * 0.55) return 'light';
        return 'none';
    }

    function createParticlesFromSource(source, instant = false) {
        if (!source || width <= 0 || height <= 0) return;

        const srcW = source.naturalWidth || source.width;
        const srcH = source.naturalHeight || source.height;
        if (!srcW || !srcH) return;

        const userGap = Number(gapSlider?.value || defaultCfg.gap);
        const { drawW, drawH, offsetX, offsetY } = computeDrawBox(srcW, srcH, width, height);

        const tempCanvas = document.createElement('canvas');
        const tempCtx = tempCanvas.getContext('2d', { willReadFrequently: true });
        tempCanvas.width = drawW;
        tempCanvas.height = drawH;
        tempCtx.drawImage(source, 0, 0, drawW, drawH);

        let imageData;
        try {
            imageData = tempCtx.getImageData(0, 0, drawW, drawH).data;
        } catch {
            canvasReady = false;
            particles = [];
            ctx.clearRect(0, 0, width, height);
            applyGlowState();
            return;
        }

        const visibleArea = Math.min(drawW, width) * Math.min(drawH, height);
        const maxParticles = isMobile() ? 7500 : 21000;
        const estimatedTotal = visibleArea / (userGap * userGap);
        let gap = userGap;
        if (estimatedTotal > maxParticles * 1.2) {
            gap = Math.max(userGap, Math.ceil(Math.sqrt(visibleArea / maxParticles)));
        }

        const bgMode = detectBackgroundMode(imageData, drawW, drawH);
        const particleSize = Math.max(1.5, gap * 0.88);
        const nextParticles = [];

        for (let y = 0; y < drawH; y += gap) {
            const py = offsetY + y;
            if (py < -gap || py > height + gap) continue;
            for (let x = 0; x < drawW; x += gap) {
                const px = offsetX + x;
                if (px < -gap || px > width + gap) continue;

                const idx = (y * drawW + x) * 4;
                const r = imageData[idx];
                const g = imageData[idx + 1];
                const b = imageData[idx + 2];
                const a = imageData[idx + 3];

                if (a <= 128) continue;
                if (bgMode === 'light' && r > 242 && g > 242 && b > 242) continue;
                if (bgMode === 'dark') {
                    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    if (lum < 12) continue;
                }

                nextParticles.push(new Particle(px, py, `rgb(${r},${g},${b})`, particleSize, instant));
            }
        }

        particles = nextParticles;
        canvasReady = particles.length > 0;
        applyGlowState();

        ctx.clearRect(0, 0, width, height);
        for (let i = 0; i < particles.length; i++) {
            particles[i].draw();
        }
    }

    function resizeCanvas(instant = true) {
        syncAdaptiveBannerHeight();
        const targetEl = bgWrap || stage;
        const rect = targetEl.getBoundingClientRect();
        const nextW = Math.max(240, Math.floor(rect.width));
        const nextH = Math.max(130, Math.floor(rect.height));
        if (nextW === width && nextH === height && particles.length > 0) return;

        width = canvas.width = nextW;
        height = canvas.height = nextH;

        if (currentImage) {
            createParticlesFromSource(currentImage, instant);
        }
    }

    function drawFrame() {
        ctx.clearRect(0, 0, width, height);
        for (let i = 0; i < particles.length; i++) {
            const p = particles[i];
            p.update();
            p.draw();
        }
    }

    function loop() {
        if (!isVisible || isPageHidden || !canvasReady) {
            animId = null;
            return;
        }
        drawFrame();
        animId = requestAnimationFrame(loop);
    }

    function ensureAnimating() {
        if (animId === null && isVisible && !isPageHidden && canvasReady && !reducedMotion) {
            animId = requestAnimationFrame(loop);
        }
    }

    function updateBadge() {
        if (customBadge) customBadge.classList.toggle('hidden', !usingCustomImage);
        if (resetBtn) resetBtn.classList.toggle('hidden', !usingCustomImage);
    }

    function compressDataUrl(img, maxW = 1280, quality = 0.86) {
        try {
            const scale = Math.min(1, maxW / img.width);
            const c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(img.width * scale));
            c.height = Math.max(1, Math.round(img.height * scale));
            const cctx = c.getContext('2d');
            cctx.drawImage(img, 0, 0, c.width, c.height);
            return c.toDataURL('image/jpeg', quality);
        } catch {
            return null;
        }
    }

    function setVisualSources(src) {
        if (backdropImg) backdropImg.src = src;
        if (ambientImg) ambientImg.src = src;
    }

    function loadImageSrc(src, isCustom = false, persist = false) {
        setVisualSources(src);

        const img = new Image();
        if (/^https?:\/\//i.test(src) && !src.startsWith(window.location.origin)) {
            img.crossOrigin = 'anonymous';
        }

        img.onload = async () => {
            currentImage = img;
            usingCustomImage = isCustom;
            updateBadge();

            if (persist && isCustom) {
                // Guardado permanente en IndexedDB (soporta imágenes grandes sin perder calidad)
                const okIDB = await saveBannerToIDB(src);
                // Respaldo opcional en localStorage solo si es liviana
                if (src.length < 1600000) {
                    try {
                        localStorage.setItem(STORAGE_KEY_IMG, src);
                        localStorage.setItem(STORAGE_KEY_HAS_CUSTOM, '1');
                    } catch {}
                } else if (!okIDB) {
                    const compressed = compressDataUrl(img);
                    if (compressed) {
                        try {
                            localStorage.setItem(STORAGE_KEY_IMG, compressed);
                            localStorage.setItem(STORAGE_KEY_HAS_CUSTOM, '1');
                        } catch {
                            notify('El banner se aplicó para esta sesión (espacio insuficiente en el navegador).', 'info');
                        }
                    }
                }
            }

            syncAdaptiveBannerHeight();
            // Esperar un frame para que el DOM actualice la altura antes de leer getBoundingClientRect()
            requestAnimationFrame(() => {
                width = 0;
                height = 0;
                resizeCanvas(false);
                ensureAnimating();
            });
        };

        img.onerror = async () => {
            if (isCustom) {
                notify('No se pudo cargar esa imagen. Restaurando banner por defecto.', 'error');
                await deleteBannerFromIDB();
                loadImageSrc(DEFAULT_BANNER_SRC, false, false);
            } else {
                canvasReady = false;
                applyGlowState();
            }
        };

        img.src = src;
    }

    function handleFile(file) {
        if (!file) return;
        if (!file.type || !file.type.startsWith('image/')) {
            notify('Por favor selecciona un archivo de imagen válido (JPG, PNG, WebP o GIF).', 'error');
            return;
        }
        const reader = new FileReader();
        reader.onload = (ev) => {
            const dataUrl = ev.target?.result;
            if (typeof dataUrl === 'string') {
                loadImageSrc(dataUrl, true, true);
                notify('¡Banner guardado permanentemente en tu navegador!', 'success');
            }
        };
        reader.readAsDataURL(file);
    }

    // ---------- Interacción de mouse y toque en todo el hero ----------
    function setPointerFromClient(clientX, clientY) {
        const rect = canvas.getBoundingClientRect();
        mouse.x = clientX - rect.left;
        mouse.y = clientY - rect.top;
    }

    stage.addEventListener('mousemove', (e) => {
        setPointerFromClient(e.clientX, e.clientY);
    });

    stage.addEventListener('mouseleave', () => {
        mouse.x = -9999;
        mouse.y = -9999;
    });

    stage.addEventListener('touchstart', (e) => {
        if (e.touches.length > 0) {
            setPointerFromClient(e.touches[0].clientX, e.touches[0].clientY);
        }
    }, { passive: true });

    stage.addEventListener('touchmove', (e) => {
        if (e.touches.length > 0) {
            setPointerFromClient(e.touches[0].clientX, e.touches[0].clientY);
        }
    }, { passive: true });

    window.addEventListener('touchend', () => {
        mouse.x = -9999;
        mouse.y = -9999;
    });

    // ---------- Drag & Drop sobre el banner ----------
    ['dragenter', 'dragover'].forEach(evtName => {
        stage.addEventListener(evtName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            stage.classList.add('is-dragover');
        });
    });

    ['dragleave', 'drop'].forEach(evtName => {
        stage.addEventListener(evtName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            stage.classList.remove('is-dragover');
        });
    });

    stage.addEventListener('drop', (e) => {
        const file = e.dataTransfer?.files?.[0];
        if (file) handleFile(file);
    });

    // ---------- Popover de tuerca y controles ----------
    function setPopoverOpen(open) {
        if (!controlsBar || !editToggle) return;
        controlsBar.classList.toggle('is-open', open);
        editToggle.classList.toggle('is-active', open);
        editToggle.setAttribute('aria-expanded', String(open));
    }

    editToggle?.addEventListener('click', (e) => {
        e.stopPropagation();
        setPopoverOpen(!controlsBar?.classList.contains('is-open'));
    });

    controlsBar?.addEventListener('click', (e) => {
        e.stopPropagation();
    });

    document.addEventListener('click', () => setPopoverOpen(false));
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') setPopoverOpen(false);
    });

    uploadInput?.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (file) handleFile(file);
        e.target.value = '';
    });

    gapSlider?.addEventListener('input', (e) => {
        const val = Number(e.target.value);
        if (gapValue) gapValue.textContent = String(val);
        saveConfig();
        if (currentImage) createParticlesFromSource(currentImage, true);
    });

    radiusSlider?.addEventListener('input', (e) => {
        const val = Number(e.target.value);
        mouse.radius = val;
        if (radiusValue) radiusValue.textContent = String(val);
        saveConfig();
    });

    glitchToggle?.addEventListener('change', (e) => {
        glitchEnabled = Boolean(e.target.checked);
        stage.classList.toggle('glitch-active', glitchEnabled);
        saveConfig();
    });
    stage.classList.toggle('glitch-active', glitchEnabled);

    glowToggle?.addEventListener('change', () => {
        applyGlowState();
        saveConfig();
    });

    fitButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            fitMode = btn.dataset.fit === 'cover' ? 'cover' : 'contain';
            syncFitUI();
            saveConfig();
            if (currentImage) createParticlesFromSource(currentImage, true);
        });
    });

    resetBtn?.addEventListener('click', async () => {
        await deleteBannerFromIDB();
        loadImageSrc(DEFAULT_BANNER_SRC, false, false);
        notify('Banner restaurado a la imagen por defecto.', 'success');
    });

    document.addEventListener('visibilitychange', () => {
        isPageHidden = document.hidden;
        if (!isPageHidden) ensureAnimating();
    });

    if ('IntersectionObserver' in window) {
        const io = new IntersectionObserver((entries) => {
            isVisible = entries.some(entry => entry.isIntersecting);
            if (isVisible) ensureAnimating();
        }, { threshold: 0.01 });
        io.observe(stage);
    }

    let resizeTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            syncAdaptiveBannerHeight();
            requestAnimationFrame(() => resizeCanvas(true));
        }, 120);
    });

    async function init() {
        applyGlowState();
        syncAdaptiveBannerHeight();

        // Evita parpadeo de imagen por defecto si el usuario ya guardó su banner
        let hasCustomFlag = false;
        try { hasCustomFlag = localStorage.getItem(STORAGE_KEY_HAS_CUSTOM) === '1'; } catch {}
        if (hasCustomFlag && backdropImg) backdropImg.style.opacity = '0';

        // 1) Buscar primero en IndexedDB (permanente, alta capacidad)
        let saved = await readBannerFromIDB();

        // 2) Respaldo / migración desde localStorage antiguo
        if (!saved) {
            try {
                const legacy = localStorage.getItem(STORAGE_KEY_IMG);
                if (legacy && legacy.startsWith('data:image/')) {
                    saved = legacy;
                    saveBannerToIDB(legacy).catch(() => {});
                }
            } catch {}
        }

        if (saved) {
            loadImageSrc(saved, true, false);
        } else {
            loadImageSrc(DEFAULT_BANNER_SRC, false, false);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();

// ===== Estadísticas de Visitas en Tiempo Real & Soporte Directo (Tuerquita) =====
(() => {
    const todayEl = document.getElementById('statVisitsToday');
    const onlineEl = document.getElementById('statVisitsOnline');
    const totalEl = document.getElementById('statVisitsTotal');

    function formatStatNum(val) {
        const n = Number(val);
        if (!Number.isFinite(n)) return '--';
        return n.toLocaleString('es-MX');
    }

    function renderVisitStats(data) {
        if (!data || !data.ok) return;
        if (todayEl) todayEl.textContent = formatStatNum(data.today);
        if (onlineEl) onlineEl.textContent = formatStatNum(data.online);
        if (totalEl) totalEl.textContent = formatStatNum(data.total);
    }

    function initRealtimeVisits() {
        // Registrar visita actual
        fetch('/api/visits/hit', { method: 'POST' })
            .then(r => r.ok ? r.json() : null)
            .then(renderVisitStats)
            .catch(() => {});

        // Suscribirse a actualizaciones en tiempo real via SSE
        if ('EventSource' in window) {
            try {
                const es = new EventSource('/api/visits/stream');
                es.onmessage = (ev) => {
                    try {
                        const data = JSON.parse(ev.data);
                        renderVisitStats(data);
                    } catch {}
                };
                es.onerror = () => {
                    // EventSource reintenta automáticamente; respaldar con GET si falla inicialmente
                };
                window.addEventListener('beforeunload', () => es.close());
                return;
            } catch {}
        }

        // Respaldo si EventSource no está disponible
        setInterval(() => {
            fetch('/api/visits')
                .then(r => r.ok ? r.json() : null)
                .then(renderVisitStats)
                .catch(() => {});
        }, 15000);
    }

    function initSupportForm() {
        const form = document.getElementById('supportFeedbackForm');
        if (!form) return;

        const typeButtons = Array.from(form.querySelectorAll('[data-support-type]'));
        const senderInput = document.getElementById('supportSenderEmail');
        const messageInput = document.getElementById('supportMessage');
        const sendBtn = document.getElementById('supportSendBtn');
        const statusEl = document.getElementById('supportStatus');

        let selectedType = 'Sugerencia';

        typeButtons.forEach((btn) => {
            btn.addEventListener('click', () => {
                selectedType = btn.dataset.supportType || 'Sugerencia';
                typeButtons.forEach((b) => b.classList.toggle('active', b === btn));
            });
        });

        function showStatus(text, isOk, fallbackMailtoUrl) {
            if (!statusEl) return;
            statusEl.className = `bcp-support-status ${isOk ? 'is-ok' : 'is-err'}`;
            statusEl.textContent = text;
            if (fallbackMailtoUrl) {
                const br = document.createElement('br');
                const a = document.createElement('a');
                a.href = fallbackMailtoUrl;
                a.textContent = 'Abrir correo alternativo (mailto)';
                statusEl.appendChild(br);
                statusEl.appendChild(a);
            }
        }

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const message = (messageInput?.value || '').trim();
            const sender = (senderInput?.value || '').trim();

            if (message.length < 5) {
                showStatus('Por favor escribe al menos 5 caracteres.', false);
                return;
            }

            const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sender);
            const payload = {
                type: selectedType,
                senderName: isEmail ? '' : sender,
                senderEmail: isEmail ? sender : '',
                message
            };

            const origHtml = sendBtn ? sendBtn.innerHTML : '';
            if (sendBtn) {
                sendBtn.disabled = true;
                sendBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i><span>Enviando...</span>';
            }
            if (statusEl) statusEl.className = 'bcp-support-status hidden';

            try {
                const resp = await fetch('/api/support-email', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await resp.json().catch(() => ({}));

                if (resp.ok && data.ok) {
                    showStatus(data.message || '¡Mensaje enviado a studiosoportexs@gmail.com!', true);
                    if (messageInput) messageInput.value = '';
                } else {
                    const subj = encodeURIComponent(`[X's Studio · ${selectedType}]`);
                    const body = encodeURIComponent(`${sender ? `De: ${sender}\n\n` : ''}${message}`);
                    const mailto = `mailto:studiosoportexs@gmail.com?subject=${subj}&body=${body}`;
                    showStatus(data.error || 'No se pudo enviar directamente.', false, mailto);
                }
            } catch {
                const subj = encodeURIComponent(`[X's Studio · ${selectedType}]`);
                const body = encodeURIComponent(`${sender ? `De: ${sender}\n\n` : ''}${message}`);
                const mailto = `mailto:studiosoportexs@gmail.com?subject=${subj}&body=${body}`;
                showStatus('Error de red al enviar el mensaje.', false, mailto);
            } finally {
                if (sendBtn) {
                    sendBtn.disabled = false;
                    sendBtn.innerHTML = origHtml;
                }
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            initRealtimeVisits();
            initSupportForm();
        });
    } else {
        initRealtimeVisits();
        initSupportForm();
    }
})();
