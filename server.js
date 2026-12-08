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
const MAX_GLOBAL_DOWNLOADS = parseInt(process.env.MAX_GLOBAL_DOWNLOADS || '6', 10);
const MAX_YTDLP_PROCS = parseInt(process.env.MAX_YTDLP_PROCS || '2', 10);
const ALBUM_CONCURRENCY = parseInt(process.env.ALBUM_CONCURRENCY || '4', 10);
const MAX_ALBUM_TRACKS = parseInt(process.env.MAX_ALBUM_TRACKS || '100', 10);
const MAX_ACTIVE_ALBUMS = parseInt(process.env.MAX_ACTIVE_ALBUMS || '8', 10);
const SESSION_TTL_MS = 20 * 60 * 1000; // 20 min

const globalDownloadSem = createSemaphore(MAX_GLOBAL_DOWNLOADS);
const ytDlpSem = createSemaphore(MAX_YTDLP_PROCS);

// Helper asíncrono seguro para borrar archivos sin lanzar excepción
async function safeUnlink(filePath) {
    if (!filePath) return;
    try { await fsp.unlink(filePath); } catch (_) {}
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

app.use(cors());
app.use(express.static('public'));
app.use(express.json({ limit: '1mb' }));

// Global Request Logger
app.use((req, res, next) => {
    if (!req.url.startsWith('/api/track-progress') && !req.url.startsWith('/api/album-progress')) {
        log(`[Incoming] ${req.method} ${req.url}`);
    }
    next();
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

// Motor principal de descarga - TURBO 4.0 (X's API c/ retry > SC > Audiomack > YouTube)
async function downloadAudio(trackId, trackName, trackArtist, outputPath, session = null) {
    return globalDownloadSem.run(async () => {
        const query = `${trackArtist} - ${trackName}`;
        const baseOptions = {
            extractAudio: true,
            audioFormat: 'mp3',
            audioQuality: 0,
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

        // INTENTO 0: X's API (MP3 directo desde Spotify, con reintento ante 429)
        if (trackId) {
            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    setStatus("Descargando (X's Turbo)...");
                    const api = await httpClient.get(`${XS_BASE}/api/descargas/spotify`, {
                        params: { url: `https://open.spotify.com/track/${trackId}` },
                        timeout: 60000,
                        validateStatus: () => true
                    });
                    if (api.status === 429 && attempt === 1) {
                        log(`[XS] Rate limit 429 para ${trackId}, esperando 4s...`);
                        await sleep(4000);
                        continue;
                    }
                    const dlurl = api.data?.resultado?.dlurl;
                    if (api.status !== 200 || !dlurl) throw new Error(`HTTP ${api.status}`);
                    await streamUrlToFile(dlurl, outputPath, 120000);
                    const st = await fsp.stat(outputPath).catch(() => null);
                    if (st && st.size > 500000) return outputPath;
                    await safeUnlink(outputPath);
                } catch (e) {
                    log(`[XS Skip] ${e.message.substring(0, 80)}`);
                    await safeUnlink(outputPath);
                    break;
                }
            }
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
        const { id, name, artist, image } = req.body || {};
        if (!id || !name || !artist) {
            return res.status(400).json({ error: 'Faltan datos de la canción (id, name o artist)' });
        }

        const sessionId = 'trk_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        log(`[Track] Starting session ${sessionId} for "${name}" by "${artist}" (ID: ${id})`);

        trackSessions[sessionId] = {
            id: String(id),
            name: String(name),
            artist: String(artist),
            image: image ? String(image) : '',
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
        session.dynamicStatus = 'Iniciando descarga (Turbo)...';
        const [, cover] = await Promise.all([
            downloadAudio(session.id, session.name, session.artist, tempFile, session),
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
        const { name: albumName, tracks, image: albumCover } = req.body || {};
        if (!Array.isArray(tracks) || tracks.length === 0) {
            return res.status(400).json({ error: 'La lista de canciones está vacía o es inválida' });
        }

        const activeAlbums = Object.values(albumSessions).filter(s => s.status === 'downloading').length;
        if (activeAlbums >= MAX_ACTIVE_ALBUMS) {
            return res.status(429).json({ error: 'Servidor procesando varias playlists ahora mismo. Intenta en unos segundos.' });
        }

        const safeTracks = tracks.slice(0, MAX_ALBUM_TRACKS);
        const sessionId = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

        log(`[Album] Starting session ${sessionId} for "${albumName}" (${safeTracks.length} tracks)`);

        albumSessions[sessionId] = {
            albumName: String(albumName || 'Album'),
            tracks: safeTracks,
            albumCover: albumCover ? String(albumCover) : '',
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
            await downloadAudio(tId, tName, tArtist, tempFile, session);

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
        while (lastSent < session.progress.length) {
            const p = session.progress[lastSent];
            sendSafe({ type: 'track', ...p, completed: lastSent + 1, total: session.total });
            lastSent++;
        }

        if (session.status === 'done' || session.status === 'error') {
            sendSafe({ type: 'done', status: session.status, completed: session.completed, total: session.total });
            clearInterval(interval);
            try { res.end(); } catch (_) {}
        }
    }, 450);

    req.on('close', () => clearInterval(interval));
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
        setTimeout(() => { safeUnlink(zp); }, 5000);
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
    try {
        const qs = new URLSearchParams(req.query).toString();
        const r = await httpClient.get(`${XS_BASE}/api/${endpoint}${qs ? '?' + qs : ''}`, {
            timeout: 75000,
            validateStatus: () => true
        });
        // Ocultar metadatos internos de proveedor si vienen en la respuesta
        if (r.data && typeof r.data === 'object' && r.data.resultado && typeof r.data.resultado === 'object') {
            delete r.data.resultado.fuente;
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
    const { url, name } = req.query;
    let parsed;
    try { parsed = new URL(url); } catch { return res.status(400).send('URL inválida'); }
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

        // Cortar por puntos de código Unicode completos (evita romper emojis y URIError)
        const rawChars = Array.from(String(name || 'descarga').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim());
        const safe = rawChars.slice(0, 140).join('').trim() || 'descarga';
        const asciiFallback = safe.replace(/[^\x20-\x7E]/g, '').replace(/["\\]/g, '').trim() || `download${path.extname(safe) || '.bin'}`;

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
