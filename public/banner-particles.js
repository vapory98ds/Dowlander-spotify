// ===== Motor Interactivo de Banner en Partículas (X's Studio v2) =====
(() => {
    const DEFAULT_BANNER_SRC = 'default-banner.jpg';
    const STORAGE_KEY_IMG = 'xs_banner_custom_image_v1';
    const STORAGE_KEY_CFG = 'xs_banner_particle_cfg_v2';

    const stage = document.getElementById('bannerStage');
    const bgWrap = stage?.querySelector('.hero-banner-bg');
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
    const resetBtn = document.getElementById('bannerResetBtn');
    const editToggle = document.getElementById('bannerEditToggle');
    const controlsBar = document.getElementById('bannerControlsBar');
    const customBadge = document.getElementById('bannerCustomBadge');

    const isMobile = window.matchMedia('(max-width: 640px)').matches;
    const defaultCfg = {
        gap: isMobile ? 4 : 3,
        radius: 100,
        glitch: true,
        glow: true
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
                glow: typeof parsed.glow === 'boolean' ? parsed.glow : true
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
                glow: Boolean(glowToggle?.checked)
            }));
        } catch { /* modo privado o cuota llena */ }
    }

    function notify(msg, type = 'info') {
        if (typeof window.xsToast === 'function') {
            window.xsToast(msg, type);
        }
    }

    const cfg = loadConfig();
    if (gapSlider) gapSlider.value = String(cfg.gap);
    if (gapValue) gapValue.textContent = String(cfg.gap);
    if (radiusSlider) radiusSlider.value = String(cfg.radius);
    if (radiusValue) radiusValue.textContent = String(cfg.radius);
    if (glitchToggle) glitchToggle.checked = cfg.glitch;
    if (glowToggle) glowToggle.checked = cfg.glow;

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

    const mouse = {
        x: -9999,
        y: -9999,
        radius: cfg.radius
    };

    function applyGlowState() {
        if (!backdropImg) return;
        const showGlow = glowToggle ? glowToggle.checked : true;
        if (!canvasReady) {
            // Mientras las partículas se arman o si file:// impide leer píxeles, mostramos la imagen real
            backdropImg.style.opacity = '0.92';
        } else {
            backdropImg.style.opacity = showGlow ? '0.22' : '0';
        }
    }

    class Particle {
        constructor(x, y, color, size, instant = false) {
            if (instant) {
                this.x = x;
                this.y = y;
            } else {
                // Efecto ensamblado suave sin salir demasiado de su posición final
                this.x = x + (Math.random() - 0.5) * Math.min(260, width * 0.45);
                this.y = y + (Math.random() - 0.5) * Math.min(180, height * 0.55);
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

            // Sutil efecto glitch horizontal/vertical tipo CRT
            if (glitchEnabled && !reducedMotion && Math.random() < 0.0022) {
                this.y += (Math.random() - 0.5) * 16;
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
        const aspectSrc = srcW / srcH;

        // Llenar el hero de borde a borde con cover para banners apaisados,
        // o contain para imágenes verticales/cuadradas subidas por el usuario.
        let drawW, drawH, offsetX, offsetY;
        if (aspectSrc >= 1.4) {
            const scale = Math.max(width / srcW, height / srcH);
            drawW = Math.max(1, Math.floor(srcW * scale));
            drawH = Math.max(1, Math.floor(srcH * scale));
            offsetX = Math.floor((width - drawW) / 2);
            offsetY = Math.floor((height - drawH) * 0.28);
        } else {
            const scale = Math.min((width * 0.9) / srcW, (height * 0.92) / srcH);
            drawW = Math.max(1, Math.floor(srcW * scale));
            drawH = Math.max(1, Math.floor(srcH * scale));
            offsetX = Math.floor((width - drawW) / 2);
            offsetY = Math.floor((height - drawH) / 2);
        }

        const tempCanvas = document.createElement('canvas');
        const tempCtx = tempCanvas.getContext('2d', { willReadFrequently: true });
        tempCanvas.width = drawW;
        tempCanvas.height = drawH;
        tempCtx.drawImage(source, 0, 0, drawW, drawH);

        let imageData;
        try {
            imageData = tempCtx.getImageData(0, 0, drawW, drawH).data;
        } catch (err) {
            // Si el navegador bloquea lectura de píxeles (ej. abierto directo vía file://),
            // mantenemos visible la imagen real en el banner sin romper la experiencia.
            canvasReady = false;
            particles = [];
            ctx.clearRect(0, 0, width, height);
            applyGlowState();
            return;
        }

        const maxParticles = isMobile ? 7000 : 20000;
        const estimatedTotal = (Math.min(drawW, width) / userGap) * (Math.min(drawH, height) / userGap);
        let gap = userGap;
        if (estimatedTotal > maxParticles * 1.25) {
            gap = Math.max(userGap, Math.ceil(Math.sqrt((Math.min(drawW, width) * Math.min(drawH, height)) / maxParticles)));
        }

        const bgMode = detectBackgroundMode(imageData, drawW, drawH);
        const particleSize = Math.max(1.6, gap * 0.88);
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
        const targetEl = bgWrap || stage;
        const rect = targetEl.getBoundingClientRect();
        const nextW = Math.max(280, Math.floor(rect.width));
        const nextH = Math.max(220, Math.floor(rect.height));
        if (nextW === width && nextH === height && particles.length > 0) return;

        width = canvas.width = nextW;
        height = canvas.height = nextH;

        if (currentImage) {
            createParticlesFromSource(currentImage, instant);
        }
    }

    function drawFrame() {
        // Limpiar con transparencia para dejar visible el glow sutil del banner y no crear bordes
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

    function loadImageSrc(src, isCustom = false, persist = false) {
        // Actualizamos la imagen de respaldo de inmediato para que nunca quede negro
        if (backdropImg) {
            backdropImg.src = src;
        }

        const img = new Image();
        // NO establecer crossOrigin para imágenes locales / same-origin / data URLs
        // (evita bloqueos CORS en file:// y proxies)
        if (/^https?:\/\//i.test(src) && !src.startsWith(window.location.origin)) {
            img.crossOrigin = 'anonymous';
        }

        img.onload = () => {
            currentImage = img;
            usingCustomImage = isCustom;
            updateBadge();

            if (persist && isCustom) {
                try {
                    const dataToSave = (src.length < 1800000) ? src : compressDataUrl(img);
                    if (dataToSave) {
                        localStorage.setItem(STORAGE_KEY_IMG, dataToSave);
                    }
                } catch {
                    notify('El banner se aplicó para esta sesión (imagen muy pesada para guardar).', 'info');
                }
            }

            resizeCanvas(false);
            createParticlesFromSource(img, false);
            ensureAnimating();
        };

        img.onerror = () => {
            if (isCustom) {
                notify('No se pudo cargar esa imagen. Restaurando banner por defecto.', 'error');
                try { localStorage.removeItem(STORAGE_KEY_IMG); } catch {}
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
                notify('¡Banner actualizado en el motor de partículas!', 'success');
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
        const isOpen = controlsBar?.classList.contains('is-open');
        setPopoverOpen(!isOpen);
    });

    controlsBar?.addEventListener('click', (e) => {
        e.stopPropagation();
    });

    document.addEventListener('click', () => {
        setPopoverOpen(false);
    });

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

    resetBtn?.addEventListener('click', () => {
        try { localStorage.removeItem(STORAGE_KEY_IMG); } catch {}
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
        resizeTimer = setTimeout(() => resizeCanvas(true), 120);
    });

    function init() {
        applyGlowState();
        resizeCanvas(true);

        let saved = null;
        try {
            saved = localStorage.getItem(STORAGE_KEY_IMG);
        } catch {}

        if (saved && saved.startsWith('data:image/')) {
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
