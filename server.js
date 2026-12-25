const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const { getData, getPreview, getTracks } = require('spotify-url-info')(fetch);
const NodeID3 = require('node-id3');
const archiver = require('archiver');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const https = require('https');
const { pipeline } = require('stream');
const axios = require('axios');
const ytDlp = require('yt-dlp-exec');
const ytSearch = require('yt-search');
const crypto = require('crypto');
const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;

// Servicio externo (configurable con la variable de entorno XS_API_BASE)
const XS_BASE = process.env.XS_API_BASE || Buffer.from('aHR0cHM6Ly9jaGlsbGJvdHdlYi52ZXJjZWwuYXBw', 'base64').toString();

const app = express();
const PORT = process.env.PORT || 3000;
const LOG_FILE = path.join(__dirname, 'server_debug.log');
const TEMP_DIR = path.join(__dirname, 'temp');

if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

// ================== Logging asíncrono no bloqueante ==================
let logStream = null;
let logBytesWritten = 0;
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB máx para no llenar disco

function openLogStream() {
    try {
        logStream = fs.createWriteStream(LOG_FILE, { flags: 'w' });
        logBytesWritten = 0;
        logStream.on('error', (err) => {
            console.error('Log stream error:', err.message);
            logStream = null;
        });
    } catch (e) {
        logStream = null;
    }
}
openLogStream();

function log(msg) {
    const timestamp = new Date().toISOString();
    const line = `[${timestamp}] ${msg}\n`;
    console.log(msg);
    if (logStream) {
        if (logBytesWritten > MAX_LOG_BYTES) {
            try { logStream.end(); } catch (_) {}
            openLogStream();
        }
        if (logStream) {
            logBytesWritten += Buffer.byteLength(line);
            logStream.write(line);
        }
    }
}

// ================== Escudo global anti-caídas ==================
process.on('uncaughtException', (err) => {
    log(`[CRITICAL] uncaughtException interceptada (servidor sigue vivo): ${err && err.stack ? err.stack : err}`);
});

process.on('unhandledRejection', (reason) => {
    log(`[CRITICAL] unhandledRejection interceptada (servidor sigue vivo): ${reason && reason.stack ? reason.stack : reason}`);
});

// ================== Cliente HTTP con pool controlado ==================
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32, timeout: 60000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, timeout: 60000 });
const httpClient = axios.create({
    httpAgent,
    httpsAgent,
    timeout: 60000,
    headers: {
        'User-Agent': BROWSER_UA,
        'Accept': '*/*'
    }
});

// ================== Semáforos anti-saturación (CPU / RAM / Rate-limit) ==================
function createSemaphore(max) {
    let active = 0;
    const queue = [];
    return {
        get active() { return active; },
        get pending() { return queue.length; },
        async acquire() {
            if (active < max) {
                active++;
                return;
            }
            await new Promise(resolve => queue.push(resolve));
            active++;
        },
        release() {
            active = Math.max(0, active - 1);
            if (queue.length > 0) {
                const next = queue.shift();
                next();
            }
        },
        async run(fn) {
            await this.acquire();
            try {
                return await fn();
            } finally {
                this.release();
            }
        }
    };
}

// Límites seguros para instancias tipo Render (evita OOM y bloqueos 429)
const MAX_GLOBAL_DOWNLOADS = parseInt(process.env.MAX_GLOBAL_DOWNLOADS || '8', 10);
const MAX_YTDLP_PROCS = parseInt(process.env.MAX_YTDLP_PROCS || '2', 10);
const ALBUM_CONCURRENCY = parseInt(process.env.ALBUM_CONCURRENCY || '6', 10);
const MAX_ALBUM_TRACKS = parseInt(process.env.MAX_ALBUM_TRACKS || '100', 10);
const MAX_ACTIVE_ALBUMS = parseInt(process.env.MAX_ACTIVE_ALBUMS || '8', 10);
const SESSION_TTL_MS = 20 * 60 * 1000; // 20 min

// Circuit breaker breve para upstream de Spotify si devuelve 403/502 (acelera álbumes y playlists)
let spotifyUpstreamDownUntil = 0;

const globalDownloadSem = createSemaphore(MAX_GLOBAL_DOWNLOADS);
const ytDlpSem = createSemaphore(MAX_YTDLP_PROCS);

// Helper asíncrono seguro para borrar archivos sin lanzar excepción
async function safeUnlink(filePath) {
    if (!filePath) return;
    try { await fsp.unlink(filePath); } catch (_) {}
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

app.disable('x-powered-by');
app.set('trust proxy', 1);

// ================== Cabeceras de seguridad ==================
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    next();
});

// ================== CORS estricto + escudo anti-uso externo de la API ==================
const EXTRA_ALLOWED_ORIGINS = new Set(
    String(process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(s => s.trim().replace(/\/+$/, ''))
        .filter(Boolean)
);

function isAllowedOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // navegación directa / mismo origen sin header Origin
    try {
        const origUrl = new URL(origin);
        const hostHeader = String(req.headers.host || '').split(',')[0].trim();
        if (origUrl.host === hostHeader) return true;
        if (EXTRA_ALLOWED_ORIGINS.has(origUrl.origin)) return true;
    } catch {
        return false;
    }
    return false;
}

app.use('/api', (req, res, next) => {
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (!isAllowedOrigin(req) || (fetchSite === 'cross-site' && req.path !== '/health')) {
        return res.status(403).json({ ok: false, error: 'Acceso no autorizado' });
    }
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(req)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
    }
    next();
});

// ================== Rate limiting en memoria por IP (anti-scraping / abuso) ==================
const rateBuckets = new Map();
function createRateLimiter(windowMs, maxReqs, bucketName) {
    return (req, res, next) => {
        if (req.path === '/health' || req.path === '/visits/stream' || req.path.startsWith('/track-progress') || req.path.startsWith('/album-progress')) {
            return next();
        }
        const now = Date.now();
        const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
        const key = `${bucketName}:${ip}`;
        let entry = rateBuckets.get(key);
        if (!entry || now > entry.resetAt) {
            entry = { count: 0, resetAt: now + windowMs };
            rateBuckets.set(key, entry);
        }
        entry.count++;
        if (entry.count > maxReqs) {
            const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
            res.setHeader('Retry-After', String(retrySec));
            return res.status(429).json({ ok: false, error: 'Demasiadas peticiones. Espera unos segundos e intenta de nuevo.' });
        }
        next();
    };
}
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of rateBuckets.entries()) {
        if (now > v.resetAt) rateBuckets.delete(k);
    }
}, 2 * 60 * 1000).unref();

app.use('/api', createRateLimiter(60 * 1000, 100, 'api'));
app.use('/api/xs/descargas', createRateLimiter(60 * 1000, 35, 'dl'));
app.use('/api/start-track-download', createRateLimiter(60 * 1000, 20, 'trk'));
app.use('/api/start-album-download', createRateLimiter(60 * 1000, 8, 'alb'));
app.use('/api/support-email', createRateLimiter(10 * 60 * 1000, 5, 'sup'));

app.use(express.static('public', {
    dotfiles: 'deny',
    index: 'index.html'
}));
app.use(express.json({ limit: '1mb' }));

// Global Request Logger
app.use((req, res, next) => {
    if (!req.url.startsWith('/api/track-progress') && !req.url.startsWith('/api/album-progress') && !req.url.startsWith('/api/visits/stream')) {
        log(`[Incoming] ${req.method} ${req.url}`);
    }
    next();
});

// ================== Estadísticas de visitas diarias en tiempo real ==================
const DATA_DIR = path.join(__dirname, 'data');
const VISITS_FILE = path.join(DATA_DIR, 'visits.json');
const SUPPORT_LOG_FILE = path.join(DATA_DIR, 'support-messages.jsonl');
const SUPPORT_EMAIL = 'studiosoportexs@gmail.com';

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function getTodayDateKey() {
    return new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD en hora local del servidor
}

function loadVisitsStore() {
    try {
        if (fs.existsSync(VISITS_FILE)) {
            const raw = JSON.parse(fs.readFileSync(VISITS_FILE, 'utf8'));
            if (raw && typeof raw === 'object') {
                return {
                    total: Number(raw.total) || 0,
                    days: (raw.days && typeof raw.days === 'object') ? raw.days : {}
                };
            }
        }
    } catch (e) {
        log(`[Visits] Error leyendo visits.json: ${e.message}`);
    }
    return { total: 0, days: {} };
}

const visitsStore = loadVisitsStore();
const visitSseClients = new Set();
let visitsSaveTimer = null;

function scheduleVisitsSave() {
    if (visitsSaveTimer) return;
    visitsSaveTimer = setTimeout(async () => {
        visitsSaveTimer = null;
        try {
            // Mantener solo los últimos 45 días para mantener el archivo ligero
            const keys = Object.keys(visitsStore.days).sort();
            if (keys.length > 45) {
                for (const oldKey of keys.slice(0, keys.length - 45)) {
                    delete visitsStore.days[oldKey];
                }
            }
            await fsp.writeFile(VISITS_FILE, JSON.stringify(visitsStore, null, 2), 'utf8');
        } catch (e) {
            log(`[Visits] Error guardando visits.json: ${e.message}`);
        }
    }, 600);
}

function getVisitStatsPayload() {
    const todayKey = getTodayDateKey();
    return {
        ok: true,
        today: Number(visitsStore.days[todayKey]) || 0,
        total: Number(visitsStore.total) || 0,
        online: visitSseClients.size,
        date: todayKey,
        updatedAt: new Date().toISOString()
    };
}

function broadcastVisitStats() {
    if (visitSseClients.size === 0) return;
    const payload = `data: ${JSON.stringify(getVisitStatsPayload())}\n\n`;
    for (const clientRes of visitSseClients) {
        try {
            clientRes.write(payload);
        } catch (_) {
            visitSseClients.delete(clientRes);
        }
    }
}

app.get('/api/visits', (req, res) => {
    res.json(getVisitStatsPayload());
});

app.post('/api/visits/hit', (req, res) => {
    const todayKey = getTodayDateKey();
    visitsStore.days[todayKey] = (Number(visitsStore.days[todayKey]) || 0) + 1;
    visitsStore.total = (Number(visitsStore.total) || 0) + 1;
    scheduleVisitsSave();
    broadcastVisitStats();
    res.json(getVisitStatsPayload());
});

app.get('/api/visits/stream', (req, res) => {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    visitSseClients.add(res);
    broadcastVisitStats();

    const keepalive = setInterval(() => {
        try {
            res.write(': keepalive\n\n');
        } catch (_) {
            clearInterval(keepalive);
            visitSseClients.delete(res);
        }
    }, 25000);

    req.on('close', () => {
        clearInterval(keepalive);
        visitSseClients.delete(res);
        broadcastVisitStats();
    });
});

// ================== Envío directo de sugerencias / dudas a soporte ==================
app.post('/api/support-email', async (req, res) => {
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const cleanType = body.type === 'Duda' ? 'Duda' : 'Sugerencia';
        const cleanName = String(body.senderName || '').trim().slice(0, 80);
        const cleanEmail = String(body.senderEmail || '').trim().slice(0, 120);
        const cleanMessage = String(body.message || '').trim().slice(0, 2000);

        if (cleanMessage.length < 5) {
            return res.status(400).json({ ok: false, error: 'Escribe un mensaje de al menos 5 caracteres.' });
        }
        if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            return res.status(400).json({ ok: false, error: 'El correo ingresado no es válido.' });
        }

        const record = {
            at: new Date().toISOString(),
            type: cleanType,
            name: cleanName || 'Anónimo',
            email: cleanEmail || 'No proporcionado',
            message: cleanMessage
        };

        try {
            await fsp.appendFile(SUPPORT_LOG_FILE, JSON.stringify(record) + '\n', 'utf8');
        } catch (logErr) {
            log(`[Support] Error guardando respaldo local: ${logErr.message}`);
        }

        const originHeader = req.headers.origin || `http://${req.headers.host || 'localhost:3000'}`;
        const subject = `[X's Studio · ${cleanType}] Nuevo mensaje de ${cleanName || 'un usuario'}`;

        // 1. Si hay RESEND_API_KEY configurado, usar Resend
        if (process.env.RESEND_API_KEY) {
            await httpClient.post('https://api.resend.com/emails', {
                from: process.env.RESEND_FROM || 'X\'s Studio <onboarding@resend.dev>',
                to: [SUPPORT_EMAIL],
                reply_to: cleanEmail || undefined,
                subject,
                text: `Tipo: ${cleanType}\nNombre: ${record.name}\nCorreo: ${record.email}\nFecha: ${record.at}\n\nMensaje:\n${cleanMessage}`
            }, {
                headers: {
                    'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
                    'Content-Type': 'application/json'
                },
                timeout: 12000
            });
            log(`[Support] Mensaje enviado via Resend a ${SUPPORT_EMAIL}`);
            return res.json({ ok: true, delivered: true, message: `Mensaje enviado directamente a ${SUPPORT_EMAIL}.` });
        }

        // 2. Envío directo sin configuración via FormSubmit AJAX
        const fsResp = await httpClient.post(
            `https://formsubmit.co/ajax/${encodeURIComponent(SUPPORT_EMAIL)}`,
            {
                name: record.name,
                email: cleanEmail || 'noreply@xs-studio.app',
                _subject: subject,
                tipo: cleanType,
                correo_usuario: record.email,
                mensaje: cleanMessage,
                _template: 'table',
                _captcha: 'false'
            },
            {
                headers: {
                    'Accept': 'application/json',
                    'Content-Type': 'application/json',
                    'Origin': originHeader,
                    'Referer': `${originHeader}/`
                },
                timeout: 12000,
                validateStatus: () => true
            }
        );

        const fsData = fsResp.data || {};
        const fsMsg = String(fsData.message || '');
        const isSuccess = fsResp.status >= 200 && fsResp.status < 300 && (fsData.success === true || fsData.success === 'true');

        if (isSuccess) {
            log(`[Support] Mensaje enviado via FormSubmit a ${SUPPORT_EMAIL}`);
            return res.json({
                ok: true,
                delivered: true,
                message: `¡Mensaje enviado directamente a ${SUPPORT_EMAIL}!`
            });
        }

        if (/activation|activate/i.test(fsMsg)) {
            log(`[Support] FormSubmit requiere activación en ${SUPPORT_EMAIL}`);
            return res.json({
                ok: true,
                delivered: false,
                needsActivation: true,
                message: `Mensaje enviado. Si es la primera vez, confirma el enlace de activación en ${SUPPORT_EMAIL}.`
            });
        }

        log(`[Support] FormSubmit respondió ${fsResp.status}: ${fsMsg}`);
        return res.status(502).json({
            ok: false,
            savedLocally: true,
            error: 'No se pudo enviar por el servicio de correo directo en este momento.'
        });
    } catch (err) {
        log(`[Support] Error enviando correo: ${err.message}`);
        return res.status(502).json({
            ok: false,
            savedLocally: true,
            error: 'Error de conexión al enviar el correo directo.'
        });
    }
});

// Ruta base para UptimeRobot (evitar que la app se duerma en Render)
app.get('/ping', (req, res) => {
    res.send('Servidor de Xavi M. online 24/7 ✅');
});

app.get('/api/health', (req, res) => {
    const mem = process.memoryUsage();
    res.json({
        ok: true,
        uptimeSec: Math.round(process.uptime()),
        rssMB: Math.round(mem.rss / 1048576),
        activeDownloads: globalDownloadSem.active,
        queuedDownloads: globalDownloadSem.pending
    });
});

app.get('/', (req, res) => {
    res.send('Servidor de Xavi en línea y funcionando 24/7');
});

// Helper: Download Image con timeout y tope de tamaño
async function downloadImage(url) {
    if (!url) return null;
    try {
        const response = await httpClient.get(url, {
            responseType: 'arraybuffer',
            timeout: 15000,
            maxContentLength: 8 * 1024 * 1024
        });
        return Buffer.from(response.data);
    } catch (e) {
        return null;
    }
}

// Verifica que el archivo descargado dure más de 60 segundos (no es preview)
async function checkFileDuration(filePath) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (val) => {
            if (!settled) {
                settled = true;
                resolve(val);
            }
        };

        const ffprobePath = path.join(path.dirname(ffmpegPath), 'ffprobe');
        let ffprobe;
        try {
            ffprobe = require('child_process').spawn(
                ffprobePath,
                ['-v', 'error', '-show_entries', 'format=duration',
                 '-of', 'default=noprint_wrappers=1:nokey=1', filePath]
            );
        } catch (e) {
            return done(999);
        }

        const timer = setTimeout(() => {
            try { ffprobe.kill('SIGKILL'); } catch (_) {}
            done(999);
        }, 10000);

        let output = '';
        ffprobe.stdout.on('data', d => output += d);
        ffprobe.on('close', () => {
            clearTimeout(timer);
            const secs = parseFloat(output.trim());
            done(isNaN(secs) ? 999 : secs);
        });
        ffprobe.on('error', () => {
            clearTimeout(timer);
            done(999);
        });
    });
}

// Descarga un stream HTTP a disco con limpieza garantizada
async function streamUrlToFile(url, outputPath, timeoutMs = 120000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await httpClient.get(url, {
            responseType: 'stream',
            timeout: timeoutMs,
            signal: controller.signal,
            maxRedirects: 5
        });
        await new Promise((resolve, reject) => {
            const writer = fs.createWriteStream(outputPath);
            pipeline(response.data, writer, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    } finally {
        clearTimeout(timer);
    }
}

// ================== Validadores de calidad ==================
const ALLOWED_AUDIO_BITRATES = new Set([128, 192, 320]);
const ALLOWED_VIDEO_QUALITIES = new Set(['2160p', '1440p', '1080p', '720p', '480p', '360p', '240p', '144p']);

function normalizeBitrate(raw, fallback = 320) {
    const num = parseInt(raw, 10);
    return ALLOWED_AUDIO_BITRATES.has(num) ? num : fallback;
}

function normalizeVideoQuality(raw, fallback = '720p') {
    const val = String(raw || '').trim().toLowerCase();
    const withP = /^\d+$/.test(val) ? `${val}p` : val;
    return ALLOWED_VIDEO_QUALITIES.has(withP) ? withP : fallback;
}

// Motor principal de descarga - TURBO 4.0 (X's API c/ retry > SC > Audiomack > YouTube)
async function downloadAudio(trackId, trackName, trackArtist, outputPath, session = null, bitrate = 320) {
    const targetBitrate = normalizeBitrate(bitrate, 320);
    return globalDownloadSem.run(async () => {
        const query = `${trackArtist} - ${trackName}`;
        const baseOptions = {
            extractAudio: true,
            audioFormat: 'mp3',
            audioQuality: `${targetBitrate}K`,
            ffmpegLocation: path.dirname(ffmpegPath),
            output: outputPath,
            noCheckCertificates: true,
            noWarnings: true,
            preferFreeFormats: true,
            noPlaylist: true,
            noCacheDir: true,
            addHeader: [
                'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
            ]
        };

        const cFrags = session ? (session.tracks ? 6 : 12) : 12;

        const setStatus = (msg) => {
            if (session && session.status !== 'done' && session.status !== 'error') {
                session.dynamicStatus = msg;
            }
        };

        const acceptFile = async (source) => {
            try {
                const st = await fsp.stat(outputPath);
                if (!st.isFile() || st.size < 200000) {
                    await safeUnlink(outputPath);
                    return false;
                }
            } catch (_) {
                return false;
            }
            const duration = await checkFileDuration(outputPath);
            if (duration < 60) {
                log(`[${source}] Archivo corto (${Math.round(duration)}s) detectado - descartando`);
                await safeUnlink(outputPath);
                return false;
            }
            log(`[${source}] ✔ Duración OK: ${Math.round(duration)}s`);
            return true;
        };

        // INTENTO 0: X's API directo de Spotify (solo si pidieron 128 kbps y el circuito no está abierto)
        if (trackId && targetBitrate <= 128 && Date.now() > spotifyUpstreamDownUntil) {
            try {
                setStatus("Descargando (X's Turbo)...");
                const api = await httpClient.get(`${XS_BASE}/api/descargas/spotify`, {
                    params: { url: `https://open.spotify.com/track/${trackId}` },
                    timeout: 10000,
                    validateStatus: () => true
                });
                const dlurl = api.data?.resultado?.dlurl;
                if (api.status === 200 && dlurl) {
                    await streamUrlToFile(dlurl, outputPath, 120000);
                    const st = await fsp.stat(outputPath).catch(() => null);
                    if (st && st.size > 200000) return outputPath;
                    await safeUnlink(outputPath);
                } else {
                    if (api.status >= 500 || api.status === 403) {
                        spotifyUpstreamDownUntil = Date.now() + 2 * 60 * 1000;
                    }
                    log(`[XS Spotify Skip] HTTP ${api.status}`);
                }
            } catch (e) {
                log(`[XS Skip] ${e.message.substring(0, 80)}`);
                await safeUnlink(outputPath);
            }
        }

        // INTENTO 0.5: YouTube Turbo API con bitrate exacto (128 / 192 / 320 kbps) y reintento rápido
        try {
            setStatus(`Preparando audio (${targetBitrate} kbps)...`);
            const cleanTitle = String(trackName || '').replace(/\s*\([^)]*feat\.?[^)]*\)/gi, '').trim() || trackName;
            const ytRes = await ytSearch(`${trackArtist} - ${cleanTitle} official audio`);
            const bestVideo = pickBestYouTubeMatch(ytRes?.videos, { titulo: trackName, artista: trackArtist });
            if (bestVideo) {
                for (let attempt = 1; attempt <= 2; attempt++) {
                    try {
                        const ytDl = await httpClient.get(`${XS_BASE}/api/descargas/ytmp3`, {
                            params: { url: bestVideo.url, bitrate: targetBitrate },
                            timeout: 35000,
                            validateStatus: () => true
                        });
                        const dlurl = ytDl.data?.resultado?.dlurl;
                        if (ytDl.status === 200 && dlurl) {
                            await streamUrlToFile(dlurl, outputPath, 120000);
                            const st = await fsp.stat(outputPath).catch(() => null);
                            if (st && st.size > 150000) {
                                log(`[YT-API] ✔ Audio OK (${targetBitrate}kbps): ${bestVideo.title}`);
                                return outputPath;
                            }
                            await safeUnlink(outputPath);
                        }
                    } catch (innerErr) {
                        await safeUnlink(outputPath);
                        if (attempt === 1) await sleep(800);
                        else log(`[YT-API Retry Fail] ${innerErr.message}`);
                    }
                }
            }
        } catch (e) {
            log(`[YT-API Skip] ${String(e.message || e).substring(0, 80)}`);
            await safeUnlink(outputPath);
        }

        // Los motores yt-dlp comparten semáforo estricto para proteger la RAM del servidor
        return ytDlpSem.run(async () => {
            // INTENTO 1: SoundCloud
            try {
                setStatus('Buscando en SoundCloud...');
                log(`[SC] Descargando: ${query}`);
                await ytDlp(`scsearch3:${query}`, {
                    ...baseOptions,
                    concurrentFragments: cFrags,
                    matchFilter: 'duration > 60',
                    maxDownloads: 1
                });
                if (await acceptFile('SC')) return outputPath;
            } catch (e) {
                log(`[SC Skip] ${String(e.message || e).substring(0, 80)}`);
                await safeUnlink(outputPath);
            }

            // INTENTO 2: Audiomack
            try {
                setStatus('Buscando en Audiomack...');
                log(`[AM] Descargando: ${query}`);
                await ytDlp(`audiomacksearch1:${query}`, {
                    ...baseOptions,
                    concurrentFragments: cFrags,
                    matchFilter: 'duration > 60'
                });
                if (await acceptFile('AM')) return outputPath;
            } catch (e) {
                log(`[AM Error] ${String(e.message || e).substring(0, 80)}`);
                await safeUnlink(outputPath);
            }

            // INTENTO 3: YouTube
            try {
                setStatus('Buscando en YouTube...');
                log(`[YT] Descargando: ${query}`);
                await ytDlp(`ytsearch1:${query}`, {
                    ...baseOptions,
                    concurrentFragments: Math.min(cFrags, 8)
                });
                if (await acceptFile('YT')) return outputPath;
            } catch (e) {
                log(`[YT Error] ${String(e.message || e).substring(0, 80)}`);
                await safeUnlink(outputPath);
            }

            throw new Error('No se encontró la pista completa en ninguna fuente.');
        });
    });
}

// ================== Sesiones en memoria + recolector automático ==================
const trackSessions = {};
const albumSessions = {};
const localXsFiles = new Map();
const proxyTokenMap = new Map(); // token opaco -> { targetUrl, createdAt } (oculta XS_BASE al navegador)
const PROXY_TOKEN_TTL_MS = 15 * 60 * 1000;
const MAX_PROXY_TOKENS = 2000;

function registerProxyToken(targetUrl) {
    if (!targetUrl || typeof targetUrl !== 'string') return '';
    if (proxyTokenMap.size >= MAX_PROXY_TOKENS) {
        const oldestKey = proxyTokenMap.keys().next().value;
        if (oldestKey) proxyTokenMap.delete(oldestKey);
    }
    const token = crypto.randomBytes(16).toString('hex');
    proxyTokenMap.set(token, { targetUrl, createdAt: Date.now() });
    return `/api/xs-file?t=${token}`;
}

function sanitizeUpstreamPayload(data) {
    if (!data || typeof data !== 'object') return data;
    const resObj = data.resultado;
    if (!resObj || typeof resObj !== 'object') return data;

    // Nunca exponer metadatos internos del proveedor upstream
    delete resObj.fuente;
    delete resObj.provider;

    // Reemplazar URLs reales de descarga por tokens opacos del propio servidor
    const maybeWrap = (u) => {
        if (!u || typeof u !== 'string') return u;
        if (u.startsWith('local://')) return registerProxyToken(u);
        try {
            const parsed = new URL(u);
            if (parsed.origin === XS_BASE) return registerProxyToken(parsed.href);
        } catch {}
        return u;
    };

    if (resObj.dlurl) resObj.dlurl = maybeWrap(resObj.dlurl);
    if (resObj.m4a) resObj.m4a = maybeWrap(resObj.m4a);
    if (Array.isArray(resObj.medios)) {
        resObj.medios.forEach(m => {
            if (m && typeof m === 'object' && m.url) {
                m.url = maybeWrap(m.url);
            }
        });
    }
    return data;
}

// Limpieza inicial de /temp al arrancar y barrido periódico cada 3 min
async function sweepTempAndSessions(maxAgeMs = SESSION_TTL_MS) {
    const now = Date.now();

    for (const [sid, s] of Object.entries(trackSessions)) {
        if (now - (s.createdAt || 0) > maxAgeMs) {
            await safeUnlink(s.filePath);
            delete trackSessions[sid];
            log(`[GC] Track session expirada limpiada: ${sid}`);
        }
    }

    for (const [sid, s] of Object.entries(albumSessions)) {
        if (now - (s.createdAt || 0) > maxAgeMs) {
            if (Array.isArray(s.createdFiles)) {
                for (const f of s.createdFiles) await safeUnlink(f.path);
            }
            await safeUnlink(s.zipPath);
            delete albumSessions[sid];
            log(`[GC] Album session expirada limpiada: ${sid}`);
        }
    }

    for (const [token, entry] of localXsFiles.entries()) {
        if (now - (entry.createdAt || 0) > maxAgeMs) {
            await safeUnlink(entry.filePath);
            localXsFiles.delete(token);
            log(`[GC] Archivo XS local expirado limpiado: ${token}`);
        }
    }

    for (const [token, entry] of proxyTokenMap.entries()) {
        if (now - (entry.createdAt || 0) > PROXY_TOKEN_TTL_MS) {
            proxyTokenMap.delete(token);
        }
    }

    try {
        const files = await fsp.readdir(TEMP_DIR);
        for (const file of files) {
            const full = path.join(TEMP_DIR, file);
            const st = await fsp.stat(full).catch(() => null);
            if (st && st.isFile() && (now - st.mtimeMs > maxAgeMs + 5 * 60 * 1000)) {
                await safeUnlink(full);
                log(`[GC] Archivo temporal antiguo eliminado: ${file}`);
            }
        }
    } catch (_) {}
}

// Al iniciar el servidor, borrar archivos huérfanos viejos (>30 min)
sweepTempAndSessions(25 * 60 * 1000).catch(() => {});
setInterval(() => {
    sweepTempAndSessions(SESSION_TTL_MS).catch(() => {});
}, 3 * 60 * 1000).unref();

// ================== Descarga de pista individual (respaldo) ==================
app.post('/api/start-track-download', async (req, res) => {
    try {
        const { id, name, artist, image, bitrate } = req.body || {};
        if (!id || !name || !artist) {
            return res.status(400).json({ error: 'Faltan datos de la canción (id, name o artist)' });
        }

        const targetBitrate = normalizeBitrate(bitrate, 320);
        const sessionId = 'trk_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        log(`[Track] Starting session ${sessionId} for "${name}" by "${artist}" (ID: ${id}, ${targetBitrate}kbps)`);

        trackSessions[sessionId] = {
            id: String(id),
            name: String(name),
            artist: String(artist),
            image: image ? String(image) : '',
            bitrate: targetBitrate,
            status: 'downloading',
            filePath: null,
            error: null,
            createdAt: Date.now()
        };

        processTrack(sessionId).catch((err) => {
            log(`[Track] Unhandled processTrack error: ${err.message}`);
            if (trackSessions[sessionId]) {
                trackSessions[sessionId].status = 'error';
                trackSessions[sessionId].error = err.message;
            }
        });

        res.json({ sessionId });
    } catch (e) {
        log(`Track Start Error: ${e.message}`);
        res.status(500).json({ error: e.message });
    }
});

async function processTrack(sessionId) {
    const session = trackSessions[sessionId];
    if (!session) return;

    const safeName = session.name.replace(/[^a-z0-9]/gi, '_').slice(0, 80) || 'track';
    const tempFile = path.join(TEMP_DIR, `${sessionId}_${safeName}.mp3`);

    try {
        session.dynamicStatus = `Iniciando descarga (${session.bitrate || 320} kbps)...`;
        const [, cover] = await Promise.all([
            downloadAudio(session.id, session.name, session.artist, tempFile, session, session.bitrate || 320),
            downloadImage(session.image)
        ]);

        session.dynamicStatus = 'Aplicando metadatos e imagen de portada...';
        try {
            const tags = { title: session.name, artist: session.artist };
            if (cover) tags.APIC = cover;
            await NodeID3.Promise.write(tags, tempFile);
        } catch (tagErr) {
            log(`[Track] Aviso ID3 no crítico: ${tagErr.message}`);
        }

        session.filePath = tempFile;
        session.status = 'done';
        log(`[Track] ${sessionId} Ready`);
    } catch (e) {
        await safeUnlink(tempFile);
        session.error = e.message;
        session.status = 'error';
        log(`[Track] ${sessionId} Error: ${e.message}`);
    }
}

app.get('/api/track-progress/:sessionId', (req, res) => {
    const { sessionId } = req.params;
    const session = trackSessions[sessionId];

    if (!session) return res.status(404).json({ error: 'Session not found' });

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*'
    });

    const sendSafe = (payload) => {
        if (!res.writableEnded && !res.destroyed) {
            try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch (_) {}
        }
    };

    const interval = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
            clearInterval(interval);
            return;
        }
        if (session.status === 'done' || session.status === 'error') {
            sendSafe({ status: session.status, error: session.error, message: 'Descarga finalizada' });
            clearInterval(interval);
            try { res.end(); } catch (_) {}
        } else {
            sendSafe({ status: 'downloading', message: session.dynamicStatus || 'Descargando...' });
        }
    }, 400);

    req.on('close', () => clearInterval(interval));
});

app.get('/api/download-track-file/:sessionId', (req, res) => {
    const { sessionId } = req.params;
    const session = trackSessions[sessionId];

    if (!session || session.status !== 'done' || !session.filePath || !fs.existsSync(session.filePath)) {
        return res.status(404).send('File not ready');
    }

    const downloadName = `${session.name.replace(/[\\/:*?"<>|]/g, '').slice(0, 120) || 'cancion'}.mp3`;
    res.download(session.filePath, downloadName, () => {
        const fp = session.filePath;
        delete trackSessions[sessionId];
        setTimeout(() => { safeUnlink(fp); }, 5000);
    });
});

// ================== Descarga de Álbumes y Playlists ==================
async function downloadParallel(tasks, concurrency, onProgress) {
    const results = new Array(tasks.length);
    let currentIndex = 0;

    async function worker() {
        while (currentIndex < tasks.length) {
            const idx = currentIndex++;
            try {
                const result = await tasks[idx]();
                results[idx] = { success: true, result };
                onProgress(idx, true);
            } catch (e) {
                results[idx] = { success: false, error: e.message };
                onProgress(idx, false, e.message);
            }
        }
    }

    const workers = [];
    for (let i = 0; i < Math.min(concurrency, tasks.length); i++) {
        workers.push(worker());
    }
    await Promise.all(workers);
    return results;
}

app.post('/api/start-album-download', async (req, res) => {
    try {
        const { name: albumName, tracks, image: albumCover, bitrate } = req.body || {};
        if (!Array.isArray(tracks) || tracks.length === 0) {
            return res.status(400).json({ error: 'La lista de canciones está vacía o es inválida' });
        }

        const activeAlbums = Object.values(albumSessions).filter(s => s.status === 'downloading').length;
        if (activeAlbums >= MAX_ACTIVE_ALBUMS) {
            return res.status(429).json({ error: 'Servidor procesando varias playlists ahora mismo. Intenta en unos segundos.' });
        }

        const targetBitrate = normalizeBitrate(bitrate, 320);
        const safeTracks = tracks.slice(0, MAX_ALBUM_TRACKS);
        const sessionId = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

        log(`[Album] Starting session ${sessionId} for "${albumName}" (${safeTracks.length} tracks, ${targetBitrate}kbps)`);

        albumSessions[sessionId] = {
            albumName: String(albumName || 'Album'),
            tracks: safeTracks,
            albumCover: albumCover ? String(albumCover) : '',
            bitrate: targetBitrate,
            status: 'downloading',
            progress: [],
            completed: 0,
            total: safeTracks.length,
            createdFiles: [],
            zipReady: false,
            zipPath: null,
            createdAt: Date.now()
        };

        processAlbum(sessionId).catch((err) => {
            log(`[Album] Unhandled processAlbum error: ${err.message}`);
            if (albumSessions[sessionId]) {
                albumSessions[sessionId].status = 'error';
            }
        });

        res.json({ sessionId, total: safeTracks.length });
    } catch (e) {
        log(`Album Start Error: ${e.message}`);
        res.status(500).json({ error: e.message });
    }
});

async function processAlbum(sessionId) {
    const session = albumSessions[sessionId];
    if (!session) return;

    const { albumName, tracks, albumCover } = session;
    const cover = await downloadImage(albumCover);
    const folderName = albumName.replace(/[^a-z0-9 _-]/gi, '').trim() || 'Playlist';

    const tasks = tracks.map((track, i) => {
        return async () => {
            const tName = String(track?.name || `Track ${i + 1}`);
            const tArtist = String(track?.artist || 'Unknown');
            const tId = track?.id ? String(track.id) : '';
            const safeName = tName.replace(/[^a-z0-9 _-]/gi, '').trim().slice(0, 70) || `track_${i + 1}`;
            const tempFile = path.join(TEMP_DIR, `${sessionId}_${i}_${safeName}.mp3`);

            log(`[Album ${sessionId}] Downloading ${i + 1}/${tracks.length}: ${tName} (ID: ${tId})`);
            await downloadAudio(tId, tName, tArtist, tempFile, session, session.bitrate || 320);

            try {
                const tags = {
                    title: tName,
                    artist: tArtist,
                    album: albumName,
                    trackNumber: `${i + 1}/${tracks.length}`
                };
                if (cover) tags.APIC = cover;
                await NodeID3.Promise.write(tags, tempFile);
            } catch (tagErr) {
                log(`[Album ${sessionId}] Aviso ID3 en pista ${i + 1}: ${tagErr.message}`);
            }

            const cleanEntryName = tName.replace(/[\\/:*?"<>|]/g, '').trim() || `Track ${i + 1}`;
            session.createdFiles.push({ path: tempFile, name: `${folderName}/${String(i + 1).padStart(2, '0')} - ${cleanEntryName}.mp3` });
            return tempFile;
        };
    });

    await downloadParallel(tasks, ALBUM_CONCURRENCY, (idx, success, errMsg) => {
        session.completed++;
        session.progress.push({
            index: idx,
            name: tracks[idx]?.name || `Track ${idx + 1}`,
            success,
            error: errMsg || null
        });
        log(`[Album ${sessionId}] Progress: ${session.completed}/${session.total}`);
    });

    if (session.createdFiles.length === 0) {
        session.status = 'error';
        log(`[Album ${sessionId}] Ninguna pista pudo descargarse`);
        return;
    }

    // Empaquetar ZIP y borrar inmediatamente los MP3 sueltos para liberar el 50% de disco
    const zipPath = path.join(TEMP_DIR, `${sessionId}_${folderName}.zip`);
    try {
        await new Promise((resolve, reject) => {
            const output = fs.createWriteStream(zipPath);
            const archive = archiver('zip', { store: true });

            output.on('close', resolve);
            output.on('error', reject);
            archive.on('error', reject);
            archive.pipe(output);

            session.createdFiles.forEach(f => {
                if (fs.existsSync(f.path)) {
                    archive.file(f.path, { name: f.name });
                }
            });

            archive.finalize();
        });

        // Borrar pistas individuales ya empaquetadas
        for (const f of session.createdFiles) {
            await safeUnlink(f.path);
        }
        session.createdFiles = [];

        session.zipPath = zipPath;
        session.zipReady = true;
        session.status = 'done';
        log(`[Album ${sessionId}] ZIP ready: ${zipPath}`);
    } catch (e) {
        for (const f of session.createdFiles) {
            await safeUnlink(f.path);
        }
        session.createdFiles = [];
        await safeUnlink(zipPath);
        session.status = 'error';
        log(`[Album ${sessionId}] ZIP Error: ${e.message}`);
    }
}

app.get('/api/album-progress/:sessionId', (req, res) => {
    const { sessionId } = req.params;
    const session = albumSessions[sessionId];

    if (!session) {
        return res.status(404).json({ error: 'Session not found' });
    }

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*'
    });

    let lastSent = 0;
    let ticks = 0;
    const sendSafe = (payload) => {
        if (!res.writableEnded && !res.destroyed) {
            try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch (_) {}
        }
    };

    const interval = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
            clearInterval(interval);
            return;
        }
        ticks++;
        while (lastSent < session.progress.length) {
            const p = session.progress[lastSent];
            sendSafe({ type: 'track', ...p, completed: lastSent + 1, total: session.total });
            lastSent++;
        }

        if (session.status === 'done' || session.status === 'error') {
            sendSafe({ type: 'done', status: session.status, completed: session.completed, total: session.total });
            clearInterval(interval);
            try { res.end(); } catch (_) {}
        } else if (ticks % 20 === 0) {
            // Keepalive cada ~9s para evitar que proxies (Render/Cloudflare) cierren el SSE inactivo
            try { res.write(': keepalive\n\n'); } catch (_) {}
        }
    }, 450);

    req.on('close', () => clearInterval(interval));
});

app.get('/api/album-status/:sessionId', (req, res) => {
    const session = albumSessions[req.params.sessionId];
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json({
        status: session.status,
        completed: session.completed,
        total: session.total,
        zipReady: Boolean(session.zipReady),
        progress: session.progress
    });
});

app.get('/api/download-album-zip/:sessionId', (req, res) => {
    const { sessionId } = req.params;
    const session = albumSessions[sessionId];

    if (!session || !session.zipReady || !session.zipPath || !fs.existsSync(session.zipPath)) {
        return res.status(404).send('ZIP not ready');
    }

    const zipDownloadName = `${session.albumName.replace(/[\\/:*?"<>|]/g, '').slice(0, 100) || 'Album'}.zip`;
    res.download(session.zipPath, zipDownloadName, () => {
        const zp = session.zipPath;
        delete albumSessions[sessionId];
        setTimeout(() => { safeUnlink(zp); }, 30000);
    });
});

// ================== Info de Spotify ==================
app.get('/api/info', async (req, res) => {
    try {
        const url = String(req.query.url || '').trim();
        if (!url || !/^https?:\/\//i.test(url)) {
            return res.status(400).json({ error: 'Enlace inválido' });
        }
        log(`[Info] ${url}`);

        const isAlbum = url.includes('/album/');
        const isPlaylist = url.includes('/playlist/');
        const type = isAlbum ? 'album' : (isPlaylist ? 'playlist' : 'track');

        let name = 'Unknown', artist = 'Unknown', image = '', id = '';
        try {
            const preview = await getPreview(url);
            name = preview.title || 'Unknown';
            artist = preview.artist || preview.description || 'Unknown';
            image = preview.image || '';
            if (type === 'track') {
                const parts = url.split('/');
                id = parts[parts.length - 1].split('?')[0];
            }
            log(`[Info] Preview OK: ${name} by ${artist} (ID: ${id})`);
        } catch (previewErr) {
            log(`[Info] getPreview error: ${previewErr.message}`);
        }

        let tracks = [];
        if (type === 'album' || type === 'playlist') {
            try {
                const trackList = await getTracks(url);
                tracks = (trackList || []).map(t => {
                    const trackId = t.uri ? t.uri.split(':').pop() : '';
                    return {
                        id: trackId,
                        name: t.name || 'Unknown',
                        artist: t.artist || (Array.isArray(t.artists) ? t.artists.map(a => a.name).join(', ') : 'Unknown'),
                        image
                    };
                });
            } catch (tracksErr) {
                log(`[Info] getTracks failed: ${tracksErr.message}`);
            }

            if (tracks.length === 0) {
                try {
                    const data = await getData(url);
                    const rawTracks = data.trackList || [];
                    tracks = rawTracks.map(t => {
                        const trackId = t.id || (t.uri ? t.uri.split(':').pop() : '');
                        return {
                            id: trackId,
                            name: t.title || t.name || 'Unknown',
                            artist: t.subtitle || artist || 'Unknown',
                            image
                        };
                    });
                } catch (dataErr) {
                    log(`[Info] getData fallback failed: ${dataErr.message}`);
                }
            }
        }

        res.json({ type, name, artist, image, id, tracks });
    } catch (e) {
        log(`[Info] FATAL Error: ${e.message}`);
        res.status(500).json({ error: e.message });
    }
});

// ================== Reparación local para Deezer y Apple Music ==================
function formatDurationSec(secs) {
    const total = Math.max(0, Math.round(Number(secs) || 0));
    if (!total) return '';
    const mins = Math.floor(total / 60);
    const rem = total % 60;
    return `${mins}:${String(rem).padStart(2, '0')}`;
}

function parseDurationStr(str) {
    if (typeof str === 'number') return str;
    const parts = String(str || '').trim().split(':').map(Number);
    if (parts.length === 2 && !parts.some(isNaN)) return parts[0] * 60 + parts[1];
    if (parts.length === 3 && !parts.some(isNaN)) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
}

function normalizeMatchText(str, stripParens = false) {
    let s = String(str || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (stripParens) {
        s = s.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
        s = s.replace(/\s+-\s+(single|ep|remaster(ed)?(\s+\d+)?|deluxe.*)$/i, ' ');
    }
    return s.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function tokenizeMatchText(str) {
    return normalizeMatchText(str, true).split(' ').filter(w => w.length >= 2);
}

function decodeHtmlEntities(str) {
    return String(str || '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
}

async function resolveDeezerTrack(rawUrl) {
    let trackUrl = rawUrl;
    let match = trackUrl.match(/\/track\/(\d+)/i);

    if (!match) {
        try {
            const resp = await httpClient.get(rawUrl, {
                timeout: 12000,
                maxRedirects: 6,
                validateStatus: () => true,
                headers: { 'User-Agent': BROWSER_UA }
            });
            const finalUrl = resp.request?.res?.responseUrl || resp.headers?.location || '';
            if (finalUrl) trackUrl = finalUrl;
            match = trackUrl.match(/\/track\/(\d+)/i);

            if (!match && typeof resp.data === 'string') {
                const ogMatch = resp.data.match(/property=["']og:url["'][^>]+content=["']([^"']+)["']/i)
                    || resp.data.match(/\/track\/(\d+)/i);
                if (ogMatch) {
                    const candidate = ogMatch[1] || ogMatch[0];
                    match = String(candidate).match(/(\d+)/);
                }
            }
        } catch (e) {
            log(`[XS-Repair][Deezer] Error siguiendo redirección: ${e.message}`);
        }
    }

    if (!match) {
        throw new Error('Enlace de Deezer inválido. Pega el enlace de una canción (track) de Deezer.');
    }

    const trackId = match[1];
    const { data } = await httpClient.get(`https://api.deezer.com/track/${trackId}`, {
        timeout: 12000,
        validateStatus: () => true
    });

    if (!data || data.error || !data.title) {
        throw new Error('El descargador no encontró esa canción en Deezer.');
    }

    const durSec = Number(data.duration) || 0;
    const contributors = Array.isArray(data.contributors)
        ? data.contributors.map(c => c && c.name).filter(Boolean)
        : [];
    const primaryArtist = data.artist?.name || contributors[0] || '';

    return {
        titulo: data.title,
        artista: primaryArtist,
        allArtists: contributors.length ? contributors : [primaryArtist],
        album: data.album?.title || '',
        duracionSegundos: durSec,
        duracion: formatDurationSec(durSec),
        imagen: data.album?.cover_xl || data.album?.cover_big || data.album?.cover_medium || ''
    };
}

async function resolveAppleMusicTrack(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error('Enlace de Apple Music inválido.');
    }

    const iParam = parsed.searchParams.get('i');
    const songMatch = parsed.pathname.match(/\/(?:song|music-video)\/(?:[^/]+\/)?(\d+)/i);
    const albumMatch = !iParam && !songMatch ? parsed.pathname.match(/\/album\/(?:[^/]+\/)?(\d+)/i) : null;
    const countryMatch = parsed.pathname.match(/^\/([a-z]{2})\//i);
    const country = countryMatch ? countryMatch[1].toLowerCase() : 'us';

    const trackId = iParam || (songMatch ? songMatch[1] : null);
    const lookupId = trackId || (albumMatch ? albumMatch[1] : null);

    if (lookupId) {
        const countries = country === 'us' ? ['us'] : [country, 'us'];
        for (const c of countries) {
            try {
                const params = trackId
                    ? { id: lookupId, country: c }
                    : { id: lookupId, entity: 'song', country: c };
                const r = await httpClient.get('https://itunes.apple.com/lookup', {
                    params,
                    timeout: 12000,
                    validateStatus: () => true
                });
                const results = Array.isArray(r.data?.results) ? r.data.results : [];
                const songs = results.filter(item => item.wrapperType === 'track' && item.trackName);

                if (trackId && songs[0]) {
                    const item = songs[0];
                    const durSec = item.trackTimeMillis ? Math.round(item.trackTimeMillis / 1000) : 0;
                    return {
                        titulo: item.trackName,
                        artista: item.artistName || '',
                        allArtists: [item.artistName || ''],
                        album: item.collectionName || '',
                        duracionSegundos: durSec,
                        duracion: formatDurationSec(durSec),
                        imagen: (item.artworkUrl100 || item.artworkUrl60 || '').replace(/\/\d+x\d+bb\./, '/1000x1000bb.')
                    };
                }

                // Si pegaron el enlace de un álbum tipo Single (1 pista) sin ?i=
                if (!trackId && songs.length === 1) {
                    const item = songs[0];
                    const durSec = item.trackTimeMillis ? Math.round(item.trackTimeMillis / 1000) : 0;
                    return {
                        titulo: item.trackName,
                        artista: item.artistName || '',
                        allArtists: [item.artistName || ''],
                        album: item.collectionName || '',
                        duracionSegundos: durSec,
                        duracion: formatDurationSec(durSec),
                        imagen: (item.artworkUrl100 || item.artworkUrl60 || '').replace(/\/\d+x\d+bb\./, '/1000x1000bb.')
                    };
                }

                if (!trackId && songs.length > 1) {
                    throw new Error('Ese enlace es de un álbum de Apple Music. Selecciona una canción específica y copia su enlace.');
                }
            } catch (e) {
                if (e.message.includes('álbum de Apple Music')) throw e;
                log(`[XS-Repair][Apple] iTunes lookup error (${c}): ${e.message}`);
            }
        }
    }

    // Respaldo por HTML para enlaces regionales o formatos especiales
    try {
        const htmlResp = await httpClient.get(rawUrl, {
            timeout: 12000,
            headers: { 'User-Agent': BROWSER_UA },
            validateStatus: () => true
        });
        if (typeof htmlResp.data === 'string' && htmlResp.data.length > 0) {
            const titleTag = htmlResp.data.match(/<title>([^<]+)<\/title>/i)?.[1] || '';
            const cleanTitleTag = decodeHtmlEntities(titleTag).replace(/\s*[-–|]\s*Apple\s*Music.*$/i, '').trim();
            // Formato típico: "Título - Song by Artista" o "Título - Canción de Artista"
            const parsedTitle = cleanTitleTag.match(/^(.+?)\s+[-–]\s+(?:Song by|Canción de|Música de)\s+(.+)$/i);
            const ogImgMatch = htmlResp.data.match(/property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
            const durIso = htmlResp.data.match(/property=["']music:song:duration["'][^>]+content=["']PT(?:(\d+)M)?(?:(\d+)S)?["']/i);
            const durSec = durIso ? ((parseInt(durIso[1] || '0', 10) * 60) + parseInt(durIso[2] || '0', 10)) : 0;

            if (parsedTitle) {
                return {
                    titulo: parsedTitle[1].trim(),
                    artista: parsedTitle[2].trim(),
                    allArtists: [parsedTitle[2].trim()],
                    album: '',
                    duracionSegundos: durSec,
                    duracion: formatDurationSec(durSec),
                    imagen: ogImgMatch ? ogImgMatch[1] : ''
                };
            }
        }
    } catch (e) {
        log(`[XS-Repair][Apple] HTML fallback error: ${e.message}`);
    }

    throw new Error('No se encontró esa canción en Apple Music. Asegúrate de pegar el enlace de una canción.');
}

function pickBestSpotifyMatch(results, meta) {
    if (!Array.isArray(results) || results.length === 0) return null;

    const targetFull = normalizeMatchText(meta.titulo, false);
    const targetBase = normalizeMatchText(meta.titulo, true);
    const targetTitleTokens = tokenizeMatchText(meta.titulo);
    const artistTokens = tokenizeMatchText((meta.allArtists || [meta.artista]).join(' '));
    const targetDur = meta.duracionSegundos || 0;

    let best = null;
    let bestScore = -Infinity;

    for (const cand of results) {
        if (!cand || !cand.url) continue;
        const candFull = normalizeMatchText(cand.titulo, false);
        const candBase = normalizeMatchText(cand.titulo, true);
        const candArtist = normalizeMatchText(cand.artista, false);
        const candDur = parseDurationStr(cand.duracion);

        let score = 0;
        let titleMatched = false;

        if (candFull === targetFull) {
            score += 60;
            titleMatched = true;
        } else if (candBase && targetBase && candBase === targetBase) {
            score += 45;
            titleMatched = true;
        } else if (candBase && targetBase && (candBase.includes(targetBase) || targetBase.includes(candBase))) {
            score += 30;
            titleMatched = true;
        } else if (targetTitleTokens.length > 0) {
            const hits = targetTitleTokens.filter(t => candBase.includes(t)).length;
            if (hits / targetTitleTokens.length >= 0.6) {
                score += Math.round((hits / targetTitleTokens.length) * 28);
                titleMatched = true;
            }
        }

        if (!titleMatched) continue;

        const artistMatched = artistTokens.some(t => candArtist.includes(t));
        if (!artistMatched) continue;
        score += 30;

        if (targetDur > 0 && candDur > 0) {
            const diff = Math.abs(candDur - targetDur);
            if (diff <= 3) score += 40;
            else if (diff <= 8) score += 25;
            else if (diff <= 15) score += 10;
            else if (diff > 25) score -= 50;
        }

        if (score > bestScore) {
            bestScore = score;
            best = cand;
        }
    }

    return bestScore >= 55 ? best : null;
}

function pickBestYouTubeMatch(videos, meta) {
    if (!Array.isArray(videos) || videos.length === 0) return null;

    const titleRawLower = String(meta.titulo || '').toLowerCase();
    const bannedWords = ['live', 'en vivo', 'cover', 'karaoke', 'slowed', 'reverb', 'nightcore', '8d', 'instrumental', 'tutorial', 'reaction', 'reaccion']
        .filter(w => !titleRawLower.includes(w));

    const targetBase = normalizeMatchText(meta.titulo, true);
    const artistTokens = tokenizeMatchText(meta.artista);
    const targetDur = meta.duracionSegundos || 0;

    let best = null;
    let bestScore = -Infinity;

    for (const v of videos.slice(0, 8)) {
        if (!v || !v.url || (v.seconds && v.seconds < 45)) continue;
        const vt = normalizeMatchText(v.title, false);
        const va = normalizeMatchText(v.author?.name || '', false);

        let score = 0;
        if (targetBase && vt.includes(targetBase)) score += 40;
        if (artistTokens.some(t => vt.includes(t) || va.includes(t))) score += 25;
        if (/\b(official\s+audio|audio\s+oficial|topic|lyrics|letra)\b/i.test(v.title) || /\s-\sTopic$/i.test(v.author?.name || '')) {
            score += 15;
        }
        if (bannedWords.some(w => vt.includes(w))) score -= 45;

        if (targetDur > 0 && v.seconds > 0) {
            const diff = Math.abs(v.seconds - targetDur);
            if (diff <= 4) score += 35;
            else if (diff <= 12) score += 20;
            else if (diff <= 25) score += 5;
            else if (diff > 45) score -= 40;
        }

        if (score > bestScore) {
            bestScore = score;
            best = v;
        }
    }

    return bestScore >= 20 ? best : (videos.find(v => v && v.url && (!v.seconds || v.seconds >= 45)) || null);
}

async function handleSpotifyDownload(rawUrl, rawBitrate) {
    const cleanUrl = String(rawUrl || '').trim();
    if (!cleanUrl) {
        return { status: 400, data: { ok: false, error: 'Falta el enlace de Spotify' } };
    }
    const targetBitrate = normalizeBitrate(rawBitrate, 320);

    // Si pidieron 128 kbps (o no especificaron bitrate), intentamos upstream rápido primero
    if ((!rawBitrate || targetBitrate <= 128) && Date.now() > spotifyUpstreamDownUntil) {
        try {
            const upstream = await httpClient.get(`${XS_BASE}/api/descargas/spotify`, {
                params: { url: cleanUrl },
                timeout: 8000,
                validateStatus: () => true
            });
            if (upstream.status === 200 && upstream.data?.ok && upstream.data?.resultado?.dlurl) {
                if (upstream.data.resultado && typeof upstream.data.resultado === 'object') {
                    upstream.data.resultado.bitrate = upstream.data.resultado.bitrate || 128;
                    upstream.data.resultado.bitrates = [320, 192, 128];
                }
                return { status: 200, data: upstream.data };
            }
            if (upstream.status >= 500 || upstream.status === 403) {
                spotifyUpstreamDownUntil = Date.now() + 2 * 60 * 1000;
            }
            log(`[XS-Spotify] Upstream omitido (HTTP ${upstream.status}), usando motor de calidades...`);
        } catch (e) {
            log(`[XS-Spotify] Upstream error: ${e.message}`);
        }
    }

    try {
        const preview = await getPreview(cleanUrl);
        const meta = {
            titulo: preview?.title || 'Track',
            artista: preview?.artist || preview?.description || '',
            allArtists: [preview?.artist || ''],
            album: '',
            duracionSegundos: 0,
            duracion: '',
            imagen: preview?.image || ''
        };

        let audio = await resolveExternalAudioUrl(meta, targetBitrate, true);
        if (!audio) {
            audio = await resolveLocalAudioFallback(meta, targetBitrate);
        }

        const resultado = {
            tipo: 'cancion',
            titulo: meta.titulo,
            artista: meta.artista,
            imagen: meta.imagen,
            bitrate: audio.bitrate || targetBitrate,
            bitrates: [320, 192, 128],
            dlurl: audio.dlurl
        };
        if (audio.vence_en_minutos) {
            resultado.vence_en_minutos = audio.vence_en_minutos;
        }

        return { status: 200, data: { ok: true, resultado } };
    } catch (e) {
        log(`[XS-Spotify] Error: ${e.message}`);
        return { status: 500, data: { ok: false, error: 'No se pudo procesar la canción de Spotify en este momento.' } };
    }
}

async function resolveExternalAudioUrl(meta, bitrate = 128, skipSpotifyUpstream = false) {
    const cleanTitle = String(meta.titulo || '').replace(/\s*\([^)]*feat\.?[^)]*\)/gi, '').trim() || meta.titulo;
    const query = `${meta.artista} ${cleanTitle}`.trim();
    const targetBitrate = normalizeBitrate(bitrate, 128);

    // Estrategia 1: Buscar pista equivalente en Spotify y usar descargas/spotify (si el circuito está sano)
    if (!skipSpotifyUpstream && targetBitrate <= 128 && Date.now() > spotifyUpstreamDownUntil) {
        try {
            const spSearch = await httpClient.get(`${XS_BASE}/api/buscar/spotify`, {
                params: { q: query },
                timeout: 10000,
                validateStatus: () => true
            });
            const bestMatch = pickBestSpotifyMatch(spSearch.data?.resultados, meta);
            if (bestMatch) {
                for (let attempt = 1; attempt <= 2; attempt++) {
                    const spDl = await httpClient.get(`${XS_BASE}/api/descargas/spotify`, {
                        params: { url: bestMatch.url },
                        timeout: 10000,
                        validateStatus: () => true
                    });
                    if (spDl.status === 429 && attempt === 1) {
                        await sleep(2500);
                        continue;
                    }
                    const dlurl = spDl.data?.resultado?.dlurl;
                    if (spDl.status === 200 && dlurl) {
                        log(`[XS-Repair] Resuelto vía Spotify (${bestMatch.titulo} - ${bestMatch.artista})`);
                        return { dlurl, bitrate: targetBitrate };
                    }
                    if (spDl.status >= 500 || spDl.status === 403) {
                        spotifyUpstreamDownUntil = Date.now() + 2 * 60 * 1000;
                    }
                    break;
                }
            }
        } catch (e) {
            log(`[XS-Repair] Spotify fallback error: ${e.message}`);
        }
    }

    // Estrategia 2: Buscar en YouTube con yt-search y obtener MP3 en descargas/ytmp3 con bitrate elegido
    try {
        const ytRes = await ytSearch(`${meta.artista} - ${cleanTitle} official audio`);
        const bestVideo = pickBestYouTubeMatch(ytRes?.videos, meta);
        if (bestVideo) {
            const ytDl = await httpClient.get(`${XS_BASE}/api/descargas/ytmp3`, {
                params: { url: bestVideo.url, bitrate: targetBitrate },
                timeout: 35000,
                validateStatus: () => true
            });
            const dlurl = ytDl.data?.resultado?.dlurl;
            if (ytDl.status === 200 && dlurl) {
                log(`[XS-Repair] Resuelto vía YouTube (${bestVideo.title}, ${targetBitrate}kbps)`);
                return {
                    dlurl,
                    bitrate: ytDl.data.resultado.bitrate || targetBitrate,
                    vence_en_minutos: ytDl.data.resultado.vence_en_minutos
                };
            }
        }
    } catch (e) {
        log(`[XS-Repair] YT-Search fallback error: ${e.message}`);
    }

    return null;
}

async function resolveLocalAudioFallback(meta, bitrate = 320) {
    const targetBitrate = normalizeBitrate(bitrate, 320);
    const token = 'xs_' + Date.now().toString(36) + '_' + crypto.randomBytes(5).toString('hex');
    const tempFile = path.join(TEMP_DIR, `${token}.mp3`);

    const [, cover] = await Promise.all([
        downloadAudio(null, meta.titulo, meta.artista || 'Unknown', tempFile, null, targetBitrate),
        downloadImage(meta.imagen)
    ]);

    try {
        const tags = { title: meta.titulo, artist: meta.artista || 'Unknown' };
        if (meta.album) tags.album = meta.album;
        if (cover) tags.APIC = cover;
        await NodeID3.Promise.write(tags, tempFile);
    } catch (tagErr) {
        log(`[XS-Repair] Aviso ID3 no crítico: ${tagErr.message}`);
    }

    localXsFiles.set(token, { filePath: tempFile, createdAt: Date.now() });
    log(`[XS-Repair] Resuelto vía motor local (${token}, ${targetBitrate}kbps)`);
    return { dlurl: `local://${token}`, bitrate: targetBitrate };
}

async function handleDeezerOrAppleDownload(endpoint, rawUrl, rawBitrate) {
    const cleanUrl = String(rawUrl || '').trim();
    if (!cleanUrl) {
        return { status: 400, data: { ok: false, error: 'Falta el enlace de la canción' } };
    }
    const targetBitrate = normalizeBitrate(rawBitrate, 320);

    // Intentar primero el proveedor upstream solo si no se pidió un bitrate específico distinto de 128
    if (!rawBitrate) {
        try {
            const upstream = await httpClient.get(`${XS_BASE}/api/${endpoint}`, {
                params: { url: cleanUrl },
                timeout: 10000,
                validateStatus: () => true
            });
            if (upstream.status === 200 && upstream.data?.ok && (upstream.data?.resultado?.dlurl || upstream.data?.resultado?.m4a)) {
                if (upstream.data.resultado && typeof upstream.data.resultado === 'object') {
                    delete upstream.data.resultado.fuente;
                }
                return { status: 200, data: upstream.data };
            }
        } catch (e) {
            log(`[XS-Repair] Upstream ${endpoint} omitido: ${e.message}`);
        }
    }

    try {
        const meta = endpoint === 'descargas/deezer'
            ? await resolveDeezerTrack(cleanUrl)
            : await resolveAppleMusicTrack(cleanUrl);

        let audio = await resolveExternalAudioUrl(meta, targetBitrate);
        if (!audio) {
            audio = await resolveLocalAudioFallback(meta, targetBitrate);
        }

        const resultado = {
            tipo: 'cancion',
            titulo: meta.titulo,
            artista: meta.artista,
            album: meta.album,
            duracion: meta.duracion,
            imagen: meta.imagen,
            bitrate: audio.bitrate || targetBitrate,
            bitrates: [320, 192, 128],
            dlurl: audio.dlurl
        };
        if (audio.vence_en_minutos) {
            resultado.vence_en_minutos = audio.vence_en_minutos;
        }

        return { status: 200, data: { ok: true, resultado } };
    } catch (e) {
        log(`[XS-Repair] Error en ${endpoint}: ${e.message}`);
        return { status: 404, data: { ok: false, error: e.message || 'No se encontró esa canción' } };
    }
}

// ================== X's API (proxy blindado) ==================
const XS_ALLOWED = new Set([
    'buscar/spotify', 'buscar/deezer', 'buscar/applemusic', 'buscar/youtube',
    'descargas/spotify', 'descargas/deezer', 'descargas/applemusic',
    'descargas/ytmp3', 'descargas/ytmp4',
    'descargas/tiktok', 'descargas/tiktok2', 'descargas/instagram',
    'letra'
]);

app.get(/^\/api\/xs\/(.+)$/, async (req, res) => {
    const endpoint = req.params[0].replace(/\/+$/, '');
    if (!XS_ALLOWED.has(endpoint)) {
        return res.status(404).json({ ok: false, error: 'Endpoint no permitido' });
    }
    if (endpoint === 'descargas/spotify') {
        const result = await handleSpotifyDownload(req.query.url, req.query.bitrate);
        return res.status(result.status).json(sanitizeUpstreamPayload(result.data));
    }
    if (endpoint === 'descargas/deezer' || endpoint === 'descargas/applemusic') {
        const result = await handleDeezerOrAppleDownload(endpoint, req.query.url, req.query.bitrate);
        return res.status(result.status).json(sanitizeUpstreamPayload(result.data));
    }
    try {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(req.query || {})) {
            if (v !== undefined && v !== null && String(v).trim() !== '') {
                params.set(k, String(v).trim());
            }
        }
        if (endpoint === 'descargas/ytmp3' && params.has('bitrate')) {
            params.set('bitrate', String(normalizeBitrate(params.get('bitrate'), 320)));
        }
        if (endpoint === 'descargas/ytmp4' && params.has('calidad')) {
            params.set('calidad', normalizeVideoQuality(params.get('calidad'), '720p'));
        }
        const qs = params.toString();
        const r = await httpClient.get(`${XS_BASE}/api/${endpoint}${qs ? '?' + qs : ''}`, {
            timeout: 75000,
            validateStatus: () => true
        });
        // Ocultar metadatos y URLs internas del proveedor antes de responder al navegador
        if (r.data && typeof r.data === 'object' && r.data.resultado && typeof r.data.resultado === 'object') {
            if (endpoint === 'descargas/ytmp3' && !r.data.resultado.bitrates) {
                r.data.resultado.bitrates = [320, 192, 128];
            }
            sanitizeUpstreamPayload(r.data);
        }
        res.status(r.status).json(r.data);
    } catch (e) {
        log(`[XS] Error ${endpoint}: ${e.message}`);
        res.status(502).json({ ok: false, error: 'El servicio tardó demasiado o no está disponible. Intenta de nuevo.' });
    }
});

// Streaming seguro de archivos de descarga con cierre limpio si el cliente cancela
function mimeFromFilename(filename, upstreamType) {
    const clean = String(upstreamType || '').toLowerCase();
    if (clean && clean !== 'application/octet-stream' && clean !== 'binary/octet-stream') {
        return upstreamType;
    }
    const ext = path.extname(filename).toLowerCase();
    if (ext === '.mp4') return 'video/mp4';
    if (ext === '.mp3') return 'audio/mpeg';
    if (ext === '.m4a') return 'audio/mp4';
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.png') return 'image/png';
    if (ext === '.webp') return 'image/webp';
    return 'application/octet-stream';
}

app.get('/api/xs-file', async (req, res) => {
    const { t, name } = req.query;
    const token = String(t || '').trim();
    const tokenEntry = token ? proxyTokenMap.get(token) : null;
    if (!tokenEntry) {
        return res.status(404).send('Enlace de descarga inválido o expirado');
    }
    if (Date.now() - tokenEntry.createdAt > PROXY_TOKEN_TTL_MS) {
        proxyTokenMap.delete(token);
        return res.status(410).send('El enlace de descarga ya expiró');
    }
    const url = tokenEntry.targetUrl;
    let parsed;
    try { parsed = new URL(url); } catch { return res.status(400).send('URL inválida'); }

    // Cortar por puntos de código Unicode completos (evita romper emojis y URIError)
    const rawChars = Array.from(String(name || 'descarga').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim());
    const safe = rawChars.slice(0, 140).join('').trim() || 'descarga';
    const asciiFallback = safe.replace(/[^\x20-\x7E]/g, '').replace(/["\\]/g, '').trim() || `download${path.extname(safe) || '.bin'}`;

    if (parsed.protocol === 'local:') {
        const token = parsed.hostname || parsed.pathname.replace(/^\/+/, '');
        const entry = localXsFiles.get(token);
        if (!entry || !entry.filePath || !fs.existsSync(entry.filePath)) {
            return res.status(404).send('El archivo ya expiró o no está disponible');
        }
        const st = await fsp.stat(entry.filePath).catch(() => null);
        res.setHeader('Content-Type', mimeFromFilename(safe, 'audio/mpeg'));
        if (st && st.size > 0) res.setHeader('Content-Length', st.size);
        res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safe)}`);
        const stream = fs.createReadStream(entry.filePath);
        return pipeline(stream, res, (err) => {
            if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
                log(`[XS-Local] Stream interrumpido: ${err.message}`);
            }
        });
    }

    if (parsed.origin !== XS_BASE) return res.status(400).send('Origen no permitido');

    const controller = new AbortController();
    res.on('close', () => {
        if (!res.writableFinished) controller.abort();
    });

    try {
        const r = await httpClient.get(parsed.href, {
            responseType: 'stream',
            timeout: 120000,
            maxRedirects: 5,
            signal: controller.signal,
            headers: {
                'User-Agent': BROWSER_UA,
                'Accept': '*/*'
            },
            validateStatus: (status) => status >= 200 && status < 300 && status !== 204
        });

        res.setHeader('Content-Type', mimeFromFilename(safe, r.headers['content-type']));
        if (r.headers['content-length'] && r.headers['content-length'] !== '0') {
            res.setHeader('Content-Length', r.headers['content-length']);
        }
        res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safe)}`);

        pipeline(r.data, res, (err) => {
            if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE' && err.name !== 'CanceledError') {
                log(`[XS] Stream interrumpido: ${err.message}`);
            }
        });
    } catch (e) {
        if (e.name === 'CanceledError' || e.code === 'ERR_CANCELED') return;
        log(`[XS] Error archivo: ${e.message}`);
        if (!res.headersSent) {
            res.status(502).send('No se pudo descargar el archivo (puede haber expirado)');
        }
    }
});

// Proxy ligero de miniaturas para Instagram / TikTok (evita bloqueo CORP/CORS de CDNs sociales)
const THUMB_HOST_PATTERNS = [
    /(^|\.)cdninstagram\.com$/i,
    /(^|\.)fbcdn\.net$/i,
    /(^|\.)tikcdn\.io$/i,
    /(^|\.)tiktokcdn(-us)?\.com$/i,
    /(^|\.)tikwm\.com$/i,
    /(^|\.)ytimg\.com$/i,
    /(^|\.)scdn\.co$/i,
    /(^|\.)dzcdn\.net$/i,
    /(^|\.)mzstatic\.com$/i
];

app.get('/api/xs-thumb', async (req, res) => {
    const rawUrl = String(req.query.url || '');
    let parsed;
    try { parsed = new URL(rawUrl); } catch { return res.status(400).end(); }
    if (!/^https?:$/i.test(parsed.protocol)) return res.status(400).end();
    if (!THUMB_HOST_PATTERNS.some(rx => rx.test(parsed.hostname))) {
        return res.status(403).end();
    }

    const controller = new AbortController();
    res.on('close', () => {
        if (!res.writableFinished) controller.abort();
    });

    try {
        const r = await httpClient.get(parsed.href, {
            responseType: 'stream',
            timeout: 12000,
            maxContentLength: 6 * 1024 * 1024,
            signal: controller.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
            }
        });
        res.setHeader('Content-Type', r.headers['content-type'] || 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        pipeline(r.data, res, () => {});
    } catch (_) {
        if (!res.headersSent) res.status(502).end();
    }
});

// Middleware final de errores de Express (evita stack traces crudos o caídas)
app.use((err, req, res, next) => {
    log(`[Express Error] ${err.message}`);
    if (!res.headersSent) {
        res.status(500).json({ ok: false, error: 'Error interno del servidor' });
    }
});

// Bind to 0.0.0.0
app.listen(PORT, '0.0.0.0', () => {
    log(`Server listening on http://0.0.0.0:${PORT}`);

    const os = require('os');
    const qrcode = require('qrcode-terminal');
    const interfaces = os.networkInterfaces();
    let localIP = 'localhost';

    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                localIP = iface.address;
                break;
            }
        }
    }

    const url = `http://${localIP}:${PORT}`;
    console.log('\n========================================');
    console.log(`  🌐 Local:   http://localhost:${PORT}`);
    console.log(`  📱 Red:     ${url}`);
    console.log('========================================');
    console.log('\n📱 Escanea el QR con tu teléfono:\n');
    qrcode.generate(url, { small: true });
    console.log('');
});
