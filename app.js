(() => {
    'use strict';

    // --- YAPILANDIRMA ---
    const STORAGE_KEY_PC_NAME = 'hizliyazdir_pc_name';
    const STORAGE_KEY_ORG_NAME = 'hizliyazdir_org_name';
    const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB
    const CHUNK_SIZE = 48 * 1024; // 48 KB (iOS Safari + Chrome WebRTC için güvenli)
    const MAX_IMAGE_DIM = 2400; // A4 baskı için ~200-300 DPI kalite
    const IMAGE_OPTIMIZE_THRESHOLD = 1.5 * 1024 * 1024; // 1.5 MB üstü fotoğrafları optimize et
    const CONNECT_TIMEOUT_MS = 14000;
    const ACK_TIMEOUT_MS = 20000;
    const AUTO_DELETE_MS = 10 * 60 * 1000; // 10 dakika sonra otomatik silme
    const MAX_DOCS_IN_GALLERY = 30; // Bellek koruması için oturum içi maksimum belge sınırı

    const ALLOWED_MIME_TYPES = new Set([
        'image/jpeg',
        'image/png',
        'image/webp',
        'image/gif',
        'image/avif',
        'image/heic',
        'image/heif',
        'image/bmp',
        'application/pdf'
    ]);

    const CANVAS_CONVERTIBLE_MIMES = new Set([
        'image/avif',
        'image/heic',
        'image/heif',
        'image/bmp'
    ]);

    // Farklı ağlar (4G/5G <-> Kurumsal Wi-Fi) için TURN sunucusu ekleyebilirsiniz.
    // Örn: Cloudflare Calls TURN veya Metered.ca ücretsiz TURN bilgileri buraya eklenir.
    const TURN_SERVERS = [
        // {
        //     urls: 'turn:example.turn.server:3478',
        //     username: 'USERNAME',
        //     credential: 'CREDENTIAL'
        // }
    ];

    const PEER_CONFIG = {
        config: {
            iceServers: [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' },
                { urls: 'stun:global.stun.twilio.com:3478' },
                ...TURN_SERVERS
            ]
        }
    };

    // PDF.js worker ayarı
    if (window.pdfjsLib) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    }

    // --- UYGULAMA DURUMU ---
    let pcName = localStorage.getItem(STORAGE_KEY_PC_NAME) || '';
    let orgName = localStorage.getItem(STORAGE_KEY_ORG_NAME) || '';
    let peer = null;
    let isPeerDestroying = false;
    let currentSessionId = '';
    let activeReceiverConns = new Set();
    let incomingTransfers = new Map();
    let receivedDocs = []; // { id, kind: 'image'|'pdf', name, mimeType, size, blob, objectUrl, time, expiresAt, pageCount, thumbnailUrl }
    let activePrintObjectUrls = [];
    let autoDeleteTimer = null;

    // Gönderici durumu
    let senderPeer = null;
    let senderConn = null;
    let senderTargetId = '';
    let senderTargetName = 'Bilgisayar';
    let senderConnectTimer = null;
    let isSending = false;
    let isSenderExited = false;
    let pendingAcks = new Map();
    let pendingExitResolve = null;

    // --- DOM YARDIMCILARI ---
    const $ = (id) => document.getElementById(id);

    let toastTimer = null;
    function showToast(message) {
        const toast = $('toast');
        if (!toast) return;
        toast.textContent = message;
        toast.classList.remove('opacity-0', 'translate-y-2');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            toast.classList.add('opacity-0', 'translate-y-2');
        }, 3000);
    }

    function showView(viewId) {
        ['setup-view', 'receiver-view', 'sender-view'].forEach((id) => {
            $(id).classList.add('hidden');
        });
        $(viewId).classList.remove('hidden');

        const headerControls = $('header-controls');
        if (viewId === 'receiver-view') {
            headerControls.classList.remove('hidden');
        } else {
            headerControls.classList.add('hidden');
        }
    }

    function formatBytes(bytes) {
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    function generateSecureId() {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const randomValues = new Uint8Array(12);
        crypto.getRandomValues(randomValues);
        let raw = '';
        for (let i = 0; i < randomValues.length; i++) {
            raw += chars[randomValues[i] % chars.length];
        }
        return `HY-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
    }

    function generateTransferId() {
        const bytes = new Uint8Array(8);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }

    function setReceiverStatus(state, text) {
        const badge = $('connection-badge');
        const dot = $('connection-dot');
        const label = $('connection-status-text');
        if (!badge || !dot || !label) return;

        label.textContent = text;
        badge.classList.remove(
            'bg-emerald-50', 'border-emerald-200/70', 'text-emerald-700',
            'bg-amber-50', 'border-amber-200/70', 'text-amber-700',
            'bg-rose-50', 'border-rose-200/70', 'text-rose-700'
        );
        dot.classList.remove('bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'animate-pulse');

        if (state === 'ready' || state === 'connected') {
            badge.classList.add('bg-emerald-50', 'border-emerald-200/70', 'text-emerald-700');
            dot.classList.add('bg-emerald-500');
            if (state === 'ready') dot.classList.add('animate-pulse');
        } else if (state === 'error') {
            badge.classList.add('bg-rose-50', 'border-rose-200/70', 'text-rose-700');
            dot.classList.add('bg-rose-500');
        } else {
            badge.classList.add('bg-amber-50', 'border-amber-200/70', 'text-amber-700');
            dot.classList.add('bg-amber-500', 'animate-pulse');
        }
    }

    // --- 1. BAŞLANGIÇ & OLAY BAĞLANTILARI ---
    function bindEvents() {
        $('pc-name-form').addEventListener('submit', (e) => {
            e.preventDefault();
            const pcVal = $('pc-name-input').value.trim();
            const orgVal = $('org-name-input').value.trim();
            if (!pcVal) return;
            pcName = pcVal;
            orgName = orgVal;
            localStorage.setItem(STORAGE_KEY_PC_NAME, pcName);
            localStorage.setItem(STORAGE_KEY_ORG_NAME, orgName);
            initReceiverMode();
        });

        $('btn-open-settings').addEventListener('click', () => {
            $('modal-org-name-input').value = orgName;
            $('modal-pc-name-input').value = pcName;
            $('settings-modal').classList.remove('hidden');
            $('modal-pc-name-input').focus();
        });

        $('btn-close-settings').addEventListener('click', () => {
            $('settings-modal').classList.add('hidden');
        });

        $('settings-modal').addEventListener('click', (e) => {
            if (e.target === $('settings-modal')) {
                $('settings-modal').classList.add('hidden');
            }
        });

        $('modal-pc-name-form').addEventListener('submit', (e) => {
            e.preventDefault();
            const pcVal = $('modal-pc-name-input').value.trim();
            const orgVal = $('modal-org-name-input').value.trim();
            if (!pcVal) return;
            pcName = pcVal;
            orgName = orgVal;
            localStorage.setItem(STORAGE_KEY_PC_NAME, pcName);
            localStorage.setItem(STORAGE_KEY_ORG_NAME, orgName);
            updateReceiverIdentityUi();
            generateQRCode(currentSessionId);
            $('settings-modal').classList.add('hidden');
            showToast('Cihaz bilgileri güncellendi');
        });

        $('btn-copy-link').addEventListener('click', copyShareLink);
        $('btn-regenerate').addEventListener('click', () => {
            startPeerReceiver();
            showToast('Yeni gizli QR kod oluşturuldu');
        });
        $('btn-clear-all').addEventListener('click', () => clearAllDocs(false));
        $('btn-print-all').addEventListener('click', printAllDocs);

        $('mobile-file-input').addEventListener('change', handleMobileFilesSelected);
        $('mobile-pdf-input').addEventListener('change', handleMobileFilesSelected);
        $('btn-sender-exit').addEventListener('click', handleSenderExit);
        $('btn-sender-retry').addEventListener('click', () => {
            connectToReceiver();
        });

        window.addEventListener('afterprint', cleanupPrintArea);
        window.addEventListener('beforeunload', () => {
            receivedDocs.forEach((doc) => {
                if (doc.objectUrl) URL.revokeObjectURL(doc.objectUrl);
            });
            cleanupPrintArea();
            if (peer) {
                isPeerDestroying = true;
                try { peer.destroy(); } catch (_) {}
            }
            if (senderPeer) {
                try { senderPeer.destroy(); } catch (_) {}
            }
        });
    }

    function initApp() {
        bindEvents();

        const urlParams = new URLSearchParams(window.location.search);
        const targetPeerId = urlParams.get('send');
        const targetPcName = urlParams.get('name');
        const targetOrgName = urlParams.get('org');

        if (targetPeerId) {
            initSenderMode(
                targetPeerId.trim(),
                (targetPcName || 'Bilgisayar').trim().slice(0, 30),
                (targetOrgName || '').trim().slice(0, 50)
            );
            return;
        }

        if (!pcName) {
            showView('setup-view');
            $('org-name-input').focus();
        } else {
            initReceiverMode();
        }
    }

    // --- 2. ALICI (BİLGİSAYAR) MODU ---
    function updateReceiverIdentityUi() {
        $('header-pc-name').textContent = pcName;
        $('qr-pc-name').textContent = pcName;
        const qrOrg = $('qr-org-name');
        if (orgName) {
            qrOrg.textContent = orgName;
            qrOrg.classList.remove('hidden');
        } else {
            qrOrg.textContent = '';
            qrOrg.classList.add('hidden');
        }
    }

    function initReceiverMode() {
        showView('receiver-view');
        updateReceiverIdentityUi();
        startAutoDeleteLoop();
        startPeerReceiver();
    }

    function startAutoDeleteLoop() {
        if (autoDeleteTimer) clearInterval(autoDeleteTimer);
        autoDeleteTimer = setInterval(purgeExpiredDocs, 15000);
    }

    function purgeExpiredDocs() {
        if (receivedDocs.length === 0) return;
        const now = Date.now();
        let removedCount = 0;

        receivedDocs = receivedDocs.filter((doc) => {
            if (doc.expiresAt && now >= doc.expiresAt) {
                if (doc.objectUrl) URL.revokeObjectURL(doc.objectUrl);
                removedCount += 1;
                return false;
            }
            return true;
        });

        renderGallery();
        if (removedCount > 0) {
            showToast(`${removedCount} belge 10 dakika dolduğu için otomatik silindi`);
        }
    }

    function getShareUrl(sessionId) {
        const baseUrl = window.location.href.split('?')[0].split('#')[0];
        let url = `${baseUrl}?send=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(pcName)}`;
        if (orgName) {
            url += `&org=${encodeURIComponent(orgName)}`;
        }
        return url;
    }

    function generateQRCode(sessionId) {
        const container = $('qrcode');
        container.textContent = '';
        if (typeof window.QRCode !== 'function') {
            container.textContent = 'QR kütüphanesi yüklenemedi.';
            return;
        }
        new window.QRCode(container, {
            text: getShareUrl(sessionId),
            width: 180,
            height: 180,
            colorDark: '#0f172a',
            colorLight: '#ffffff',
            correctLevel: window.QRCode.CorrectLevel.M
        });
    }

    function startPeerReceiver() {
        if (peer) {
            isPeerDestroying = true;
            try { peer.destroy(); } catch (_) {}
            peer = null;
        }
        activeReceiverConns.clear();
        incomingTransfers.clear();
        hideReceiverTransferBar();

        currentSessionId = generateSecureId();
        $('session-code-display').textContent = currentSessionId;
        setReceiverStatus('connecting', 'Sunucuya bağlanıyor...');
        generateQRCode(currentSessionId);

        if (typeof window.Peer !== 'function') {
            setReceiverStatus('error', 'Bağlantı modülü yüklenemedi');
            showToast('İnternet bağlantınızı kontrol edin.');
            return;
        }

        isPeerDestroying = false;
        peer = new window.Peer(currentSessionId, PEER_CONFIG);

        peer.on('open', () => {
            setReceiverStatus('ready', 'Bağlantıya Hazır');
        });

        peer.on('connection', (conn) => {
            if (activeReceiverConns.size >= 1) {
                conn.on('open', () => {
                    sendSafe(conn, {
                        type: 'connection-rejected',
                        reason: 'Bu oturuma zaten başka bir telefon bağlı.'
                    });
                    setTimeout(() => {
                        try { conn.close(); } catch (_) {}
                    }, 150);
                });
                return;
            }

            activeReceiverConns.add(conn);
            setReceiverStatus('connected', 'Telefon Bağlandı');
            showToast('Telefon bağlandı!');

            conn.on('data', (payload) => {
                handleIncomingData(conn, payload);
            });

            conn.on('close', () => {
                activeReceiverConns.delete(conn);
                if (activeReceiverConns.size === 0) {
                    setReceiverStatus('ready', 'Bağlantıya Hazır');
                }
            });

            conn.on('error', () => {
                activeReceiverConns.delete(conn);
                if (activeReceiverConns.size === 0) {
                    setReceiverStatus('ready', 'Bağlantıya Hazır');
                }
            });
        });

        peer.on('disconnected', () => {
            if (isPeerDestroying) return;
            setReceiverStatus('connecting', 'Yeniden bağlanıyor...');
            setTimeout(() => {
                if (peer && !peer.destroyed && !isPeerDestroying) {
                    try { peer.reconnect(); } catch (_) {}
                }
            }, 2000);
        });

        peer.on('error', (err) => {
            if (isPeerDestroying) return;
            if (err && err.type === 'unavailable-id') {
                startPeerReceiver();
                return;
            }
            setReceiverStatus('error', 'Bağlantı Hatası');
            showToast('Sinyal sunucusuna ulaşılamadı. QR kodu yenileyin.');
        });
    }

    async function copyShareLink() {
        const url = getShareUrl(currentSessionId);
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(url);
                showToast('Bağlantı kopyalandı');
                return;
            }
        } catch (_) {
            // Fallback'e düş
        }
        const tempInput = document.createElement('input');
        tempInput.value = url;
        document.body.appendChild(tempInput);
        tempInput.select();
        document.execCommand('copy');
        document.body.removeChild(tempInput);
        showToast('Bağlantı kopyalandı');
    }

    // --- PARÇALI (CHUNKED) VERİ ALIMI ---
    function updateReceiverTransferBar(name, pct) {
        const bar = $('receiver-transfer-bar');
        bar.classList.remove('hidden');
        $('receiver-transfer-name').textContent = `Alınıyor: ${name}`;
        $('receiver-transfer-pct').textContent = `${pct}%`;
        $('receiver-transfer-fill').style.width = `${pct}%`;
    }

    function hideReceiverTransferBar() {
        $('receiver-transfer-bar').classList.add('hidden');
        $('receiver-transfer-fill').style.width = '0%';
    }

    async function handleIncomingData(conn, data) {
        if (!data || typeof data !== 'object') return;

        if (data.type === 'session-exit') {
            incomingTransfers.clear();
            hideReceiverTransferBar();
            clearAllDocs(true);
            sendSafe(conn, { type: 'session-exit-ack' });
            showToast('Telefon oturumu kapattı, tüm belgeler silindi');
            setTimeout(() => {
                startPeerReceiver();
            }, 250);
            return;
        }

        if (data.type === 'file-start') {
            const { transferId, name, mimeType, size, totalChunks } = data;
            if (receivedDocs.length >= MAX_DOCS_IN_GALLERY) {
                sendSafe(conn, { type: 'file-error', transferId, reason: 'Maksimum belge sınırına (30) ulaşıldı. Önce eskileri temizleyin.' });
                return;
            }
            if (!transferId || !ALLOWED_MIME_TYPES.has(mimeType)) {
                sendSafe(conn, { type: 'file-error', transferId, reason: 'Desteklenmeyen dosya türü.' });
                return;
            }
            if (typeof size !== 'number' || size <= 0 || size > MAX_FILE_SIZE) {
                sendSafe(conn, { type: 'file-error', transferId, reason: 'Dosya boyutu 25 MB sınırını aşıyor.' });
                return;
            }
            if (!Number.isInteger(totalChunks) || totalChunks <= 0 || totalChunks > 1000) {
                sendSafe(conn, { type: 'file-error', transferId, reason: 'Geçersiz aktarım paketi.' });
                return;
            }

            const safeName = String(name || 'Belge').slice(0, 120);
            incomingTransfers.set(transferId, {
                name: safeName,
                mimeType,
                size,
                totalChunks,
                receivedCount: 0,
                chunks: new Array(totalChunks)
            });
            updateReceiverTransferBar(safeName, 0);
            return;
        }

        if (data.type === 'file-chunk') {
            const transfer = incomingTransfers.get(data.transferId);
            if (!transfer) return;
            const idx = data.index;
            if (!Number.isInteger(idx) || idx < 0 || idx >= transfer.totalChunks) return;

            let bytes;
            if (data.data instanceof ArrayBuffer) {
                bytes = new Uint8Array(data.data);
            } else if (ArrayBuffer.isView(data.data)) {
                bytes = new Uint8Array(data.data.buffer, data.data.byteOffset, data.data.byteLength);
            } else {
                return;
            }

            if (!transfer.chunks[idx]) {
                transfer.receivedCount += 1;
            }
            transfer.chunks[idx] = bytes;

            const pct = Math.min(99, Math.round((transfer.receivedCount / transfer.totalChunks) * 100));
            updateReceiverTransferBar(transfer.name, pct);
            return;
        }

        if (data.type === 'file-end') {
            const transfer = incomingTransfers.get(data.transferId);
            if (!transfer) return;
            incomingTransfers.delete(data.transferId);

            if (transfer.receivedCount !== transfer.totalChunks) {
                hideReceiverTransferBar();
                sendSafe(conn, { type: 'file-error', transferId: data.transferId, reason: 'Eksik veri paketi.' });
                showToast('Aktarım eksik tamamlandı, lütfen tekrar deneyin.');
                return;
            }

            const rawBlob = new Blob(transfer.chunks, { type: transfer.mimeType });

            const actualMime = await detectVerifiedMimeType(rawBlob, transfer.mimeType);
            if (!actualMime) {
                hideReceiverTransferBar();
                sendSafe(conn, { type: 'file-error', transferId: data.transferId, reason: 'Dosya içeriği desteklenen bir görsel veya PDF değil.' });
                showToast('Geçersiz veya bozuk dosya reddedildi.');
                return;
            }

            const blob = actualMime === transfer.mimeType
                ? rawBlob
                : new Blob(transfer.chunks, { type: actualMime });

            hideReceiverTransferBar();
            addDocToGallery(blob, transfer.name, actualMime);
            sendSafe(conn, { type: 'file-ack', transferId: data.transferId });
            showToast(`Yeni belge alındı: ${transfer.name}`);
        }
    }

    async function detectVerifiedMimeType(blob, claimedMime) {
        try {
            const buf = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
            if (claimedMime === 'application/pdf') {
                const isPdf = buf.length >= 5 &&
                    buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2D; // %PDF-
                return isPdf ? 'application/pdf' : null;
            }

            if (claimedMime && claimedMime.startsWith('image/')) {
                if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
                    return 'image/jpeg';
                }
                if (buf.length >= 8 &&
                    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
                    buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) {
                    return 'image/png';
                }
                if (buf.length >= 4 &&
                    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
                    return 'image/gif';
                }
                if (buf.length >= 12 &&
                    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
                    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
                    return 'image/webp';
                }
            }
            return null;
        } catch (_) {
            return null;
        }
    }

    function sendSafe(conn, payload) {
        try {
            if (conn && conn.open) conn.send(payload);
        } catch (_) {}
    }

    // --- BELGE GALERİSİ (FOTOĞRAF & PDF) ---
    function addDocToGallery(blob, name, mimeType) {
        const now = new Date();
        const timeStr = now.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
        const isPdf = mimeType === 'application/pdf';
        const objectUrl = URL.createObjectURL(blob);

        const doc = {
            id: 'd_' + generateTransferId(),
            kind: isPdf ? 'pdf' : 'image',
            name,
            mimeType,
            size: blob.size,
            blob,
            objectUrl,
            time: timeStr,
            expiresAt: Date.now() + AUTO_DELETE_MS,
            pageCount: null,
            thumbnailUrl: null
        };

        receivedDocs.unshift(doc);
        renderGallery();

        if (isPdf) {
            generatePdfPreview(doc);
        }
    }

    async function generatePdfPreview(doc) {
        if (!window.pdfjsLib) return;
        try {
            const arrayBuffer = await doc.blob.arrayBuffer();
            const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
            doc.pageCount = pdf.numPages;

            const page = await pdf.getPage(1);
            const unscaledViewport = page.getViewport({ scale: 1 });
            const scale = Math.min(1.5, 480 / unscaledViewport.width);
            const viewport = page.getViewport({ scale });

            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            await page.render({ canvasContext: ctx, viewport }).promise;
            doc.thumbnailUrl = canvas.toDataURL('image/jpeg', 0.85);
            await pdf.destroy();

            renderGallery();
        } catch (_) {
            // PDF önizleme başarısız olsa da belge listede kalır ve açılabilir
        }
    }

    function renderGallery() {
        const grid = $('doc-grid');
        const empty = $('empty-gallery');
        const countBadge = $('doc-count-badge');
        const btnPrintAll = $('btn-print-all');
        const btnClearAll = $('btn-clear-all');

        countBadge.textContent = String(receivedDocs.length);

        if (receivedDocs.length === 0) {
            grid.classList.add('hidden');
            grid.textContent = '';
            empty.classList.remove('hidden');
            btnPrintAll.disabled = true;
            btnClearAll.disabled = true;
            return;
        }

        empty.classList.add('hidden');
        grid.classList.remove('hidden');
        btnPrintAll.disabled = false;
        btnClearAll.disabled = false;

        const fragment = document.createDocumentFragment();
        receivedDocs.forEach((doc) => {
            fragment.appendChild(createDocCard(doc));
        });

        grid.textContent = '';
        grid.appendChild(fragment);
    }

    function createDocCard(doc) {
        const card = document.createElement('div');
        card.className = 'bg-white rounded-2xl border border-slate-200/80 overflow-hidden shadow-sm flex flex-col fade-in group';

        // Önizleme alanı
        const previewWrap = document.createElement('div');
        previewWrap.className = 'relative aspect-[4/3] bg-slate-100 overflow-hidden flex items-center justify-center';

        if (doc.kind === 'image' || doc.thumbnailUrl) {
            const img = document.createElement('img');
            img.src = doc.kind === 'image' ? doc.objectUrl : doc.thumbnailUrl;
            img.alt = doc.name;
            img.className = 'w-full h-full object-contain bg-slate-50';
            previewWrap.appendChild(img);
        } else {
            // PDF önizleme yüklenirken gösterilen yer tutucu
            const placeholder = document.createElement('div');
            placeholder.className = 'flex flex-col items-center justify-center text-slate-400 p-4';
            placeholder.innerHTML = `
                <svg xmlns="http://www.w3.org/2000/svg" class="w-10 h-10 mb-2 text-rose-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                </svg>
                <span class="text-xs font-semibold text-slate-600">PDF Belgesi</span>
            `;
            previewWrap.appendChild(placeholder);
        }

        // Tür / Sayfa etiketi
        if (doc.kind === 'pdf') {
            const badge = document.createElement('span');
            badge.className = 'absolute top-2.5 left-2.5 px-2.5 py-1 rounded-lg bg-rose-600/95 text-white text-[11px] font-semibold shadow-sm';
            badge.textContent = doc.pageCount ? `PDF • ${doc.pageCount} Sayfa` : 'PDF';
            previewWrap.appendChild(badge);
        }

        // Sil butonu
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.title = 'Sil';
        deleteBtn.className = 'absolute top-2.5 right-2.5 w-8 h-8 rounded-lg bg-white/90 hover:bg-rose-600 text-slate-600 hover:text-white shadow-sm flex items-center justify-center transition-colors';
        deleteBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </svg>
        `;
        deleteBtn.addEventListener('click', () => deleteDoc(doc.id));
        previewWrap.appendChild(deleteBtn);

        // Alt bilgi ve aksiyonlar
        const footer = document.createElement('div');
        footer.className = 'p-3.5 flex items-center justify-between gap-2 border-t border-slate-100';

        const meta = document.createElement('div');
        meta.className = 'min-w-0';

        const nameEl = document.createElement('p');
        nameEl.className = 'text-xs font-semibold text-slate-800 truncate';
        nameEl.textContent = doc.name;

        const subEl = document.createElement('p');
        subEl.className = 'text-[11px] text-slate-400';
        const remainingMin = doc.expiresAt
            ? Math.max(1, Math.ceil((doc.expiresAt - Date.now()) / 60000))
            : 10;
        subEl.textContent = `${doc.time} • ${formatBytes(doc.size)} • ${remainingMin} dk`;

        meta.appendChild(nameEl);
        meta.appendChild(subEl);

        const actions = document.createElement('div');
        actions.className = 'shrink-0 flex items-center gap-1.5';

        if (doc.kind === 'pdf') {
            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.title = 'PDF olarak yeni sekmede aç';
            openBtn.className = 'px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-semibold transition-colors';
            openBtn.textContent = 'Aç';
            openBtn.addEventListener('click', () => {
                window.open(doc.objectUrl, '_blank', 'noopener');
            });
            actions.appendChild(openBtn);
        }

        const printBtn = document.createElement('button');
        printBtn.type = 'button';
        printBtn.className = 'px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition-colors flex items-center gap-1';
        printBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
            </svg>
            <span>Yazdır</span>
        `;
        printBtn.addEventListener('click', () => printDocs([doc]));
        actions.appendChild(printBtn);

        footer.appendChild(meta);
        footer.appendChild(actions);

        card.appendChild(previewWrap);
        card.appendChild(footer);
        return card;
    }

    function deleteDoc(id) {
        const target = receivedDocs.find((d) => d.id === id);
        if (target && target.objectUrl) {
            URL.revokeObjectURL(target.objectUrl);
        }
        receivedDocs = receivedDocs.filter((d) => d.id !== id);
        renderGallery();
    }

    function clearAllDocs(silent = false) {
        receivedDocs.forEach((doc) => {
            if (doc.objectUrl) URL.revokeObjectURL(doc.objectUrl);
        });
        receivedDocs = [];
        renderGallery();
        if (!silent) {
            showToast('Tüm belgeler temizlendi');
        }
    }

    // --- YAZDIRMA MOTORU (FOTOĞRAF + ÇOK SAYFALI PDF) ---
    function setPrintLoading(visible, text = 'Yazdırmaya hazırlanıyor...') {
        const overlay = $('print-loading-overlay');
        $('print-loading-text').textContent = text;
        if (visible) {
            overlay.classList.remove('hidden');
        } else {
            overlay.classList.add('hidden');
        }
    }

    function cleanupPrintArea() {
        const printArea = $('print-area');
        if (printArea) printArea.textContent = '';
        activePrintObjectUrls.forEach((u) => URL.revokeObjectURL(u));
        activePrintObjectUrls = [];
    }

    async function renderPdfPagesForPrint(doc) {
        if (!window.pdfjsLib) {
            throw new Error('PDF motoru yüklenemedi.');
        }
        const arrayBuffer = await doc.blob.arrayBuffer();
        const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        const pageUrls = [];

        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
            setPrintLoading(true, `${doc.name} hazırlanıyor (${pageNum}/${pdf.numPages})...`);
            const page = await pdf.getPage(pageNum);
            const viewport = page.getViewport({ scale: 2.5 });

            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            await page.render({ canvasContext: ctx, viewport }).promise;

            const pageBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.94));
            const url = URL.createObjectURL(pageBlob);
            activePrintObjectUrls.push(url);
            pageUrls.push(url);
        }

        await pdf.destroy();
        return pageUrls;
    }

    function waitForImageReady(img) {
        if (typeof img.decode === 'function') {
            return img.decode().catch(() => {});
        }
        if (img.complete) return Promise.resolve();
        return new Promise((resolve) => {
            img.onload = resolve;
            img.onerror = resolve;
        });
    }

    async function printDocs(docs) {
        if (!docs || docs.length === 0) return;

        cleanupPrintArea();
        setPrintLoading(true, 'Belgeler yazdırmaya hazırlanıyor...');

        const printArea = $('print-area');
        const imagesToWait = [];

        try {
            for (const doc of docs) {
                if (doc.kind === 'image') {
                    const wrapper = document.createElement('div');
                    wrapper.className = 'print-item';
                    const img = document.createElement('img');
                    img.src = doc.objectUrl;
                    img.alt = doc.name;
                    wrapper.appendChild(img);
                    printArea.appendChild(wrapper);
                    imagesToWait.push(img);
                } else if (doc.kind === 'pdf') {
                    const pageUrls = await renderPdfPagesForPrint(doc);
                    pageUrls.forEach((url, idx) => {
                        const wrapper = document.createElement('div');
                        wrapper.className = 'print-item print-item-pdf';
                        const img = document.createElement('img');
                        img.src = url;
                        img.alt = `${doc.name} - Sayfa ${idx + 1}`;
                        wrapper.appendChild(img);
                        printArea.appendChild(wrapper);
                        imagesToWait.push(img);
                    });
                }
            }

            await Promise.all(imagesToWait.map(waitForImageReady));
            setPrintLoading(false);
            window.print();
        } catch (err) {
            setPrintLoading(false);
            cleanupPrintArea();
            showToast('Yazdırma hazırlığında hata oluştu.');
        }
    }

    function printAllDocs() {
        // Kronolojik sırada (ilk gönderilen önce) yazdır
        const ordered = [...receivedDocs].reverse();
        printDocs(ordered);
    }

    // --- 3. GÖNDERİCİ (TELEFON) MODU ---
    function setSenderUiState(state, message) {
        const pill = $('sender-status-pill');
        const dot = $('sender-status-dot');
        const statusText = $('sender-status-text');
        const errorBox = $('sender-error-box');
        const errorText = $('sender-error-text');
        const uploadLabel = $('mobile-upload-label');
        const fileInput = $('mobile-file-input');
        const uploadTitle = $('mobile-upload-title');
        const pdfLabel = $('mobile-pdf-label');
        const pdfInput = $('mobile-pdf-input');

        const toggleUploadTargets = (enabled, titleText) => {
            [uploadLabel, pdfLabel].forEach((lbl) => {
                if (!lbl) return;
                if (enabled) {
                    lbl.classList.remove('cursor-not-allowed', 'opacity-50', 'pointer-events-none');
                    lbl.classList.add('cursor-pointer');
                } else {
                    lbl.classList.add('cursor-not-allowed', 'opacity-50', 'pointer-events-none');
                    lbl.classList.remove('cursor-pointer');
                }
            });
            if (fileInput) fileInput.disabled = !enabled;
            if (pdfInput) pdfInput.disabled = !enabled;
            if (uploadTitle) uploadTitle.textContent = titleText;
        };

        pill.classList.remove(
            'bg-amber-50', 'text-amber-700', 'border-amber-200/70',
            'bg-emerald-50', 'text-emerald-700', 'border-emerald-200/70',
            'bg-rose-50', 'text-rose-700', 'border-rose-200/70'
        );
        dot.classList.remove('bg-amber-500', 'bg-emerald-500', 'bg-rose-500', 'animate-pulse');

        if (state === 'connected') {
            pill.classList.add('bg-emerald-50', 'text-emerald-700', 'border-emerald-200/70');
            dot.classList.add('bg-emerald-500');
            statusText.textContent = 'Bağlı:';
            errorBox.classList.add('hidden');
            toggleUploadTargets(true, 'Fotoğraf Seç veya Çek');
        } else if (state === 'error') {
            pill.classList.add('bg-rose-50', 'text-rose-700', 'border-rose-200/70');
            dot.classList.add('bg-rose-500');
            statusText.textContent = 'Bağlantı Yok:';
            errorText.textContent = message || 'Bilgisayara ulaşılamadı. Bilgisayardaki sayfanın açık olduğundan emin olun.';
            errorBox.classList.remove('hidden');
            toggleUploadTargets(false, 'Bağlantı kesildi');
        } else {
            pill.classList.add('bg-amber-50', 'text-amber-700', 'border-amber-200/70');
            dot.classList.add('bg-amber-500', 'animate-pulse');
            statusText.textContent = 'Bağlanıyor:';
            errorBox.classList.add('hidden');
            toggleUploadTargets(false, 'Bağlantı bekleniyor...');
        }
    }

    function initSenderMode(targetId, targetName, targetOrg = '') {
        senderTargetId = targetId;
        senderTargetName = targetName;
        showView('sender-view');
        $('sender-target-name').textContent = targetName;

        const orgBadge = $('sender-org-badge');
        const orgText = $('sender-org-name');
        if (targetOrg) {
            orgText.textContent = targetOrg;
            orgBadge.classList.remove('hidden');
        } else {
            orgText.textContent = '';
            orgBadge.classList.add('hidden');
        }

        connectToReceiver();
    }

    function connectToReceiver() {
        isSenderExited = false;
        clearTimeout(senderConnectTimer);
        if (senderPeer) {
            try { senderPeer.destroy(); } catch (_) {}
            senderPeer = null;
            senderConn = null;
        }

        if (typeof window.Peer !== 'function') {
            setSenderUiState('error', 'Bağlantı modülü yüklenemedi. İnternet bağlantınızı kontrol edin.');
            return;
        }

        setSenderUiState('connecting');

        senderConnectTimer = setTimeout(() => {
            if (!senderConn || !senderConn.open) {
                setSenderUiState(
                    'error',
                    'Bilgisayara bağlanılamadı. Bilgisayardaki HızlıYazdır sekmesinin açık olduğundan emin olun veya farklı ağdaysanız tekrar deneyin.'
                );
            }
        }, CONNECT_TIMEOUT_MS);

        senderPeer = new window.Peer(PEER_CONFIG);

        senderPeer.on('open', () => {
            senderConn = senderPeer.connect(senderTargetId, { reliable: true });

            senderConn.on('open', () => {
                clearTimeout(senderConnectTimer);
                setSenderUiState('connected');
                showToast(`${senderTargetName} ile güvenli bağlantı kuruldu`);
            });

            senderConn.on('data', (msg) => {
                if (!msg || typeof msg !== 'object') return;
                if (msg.type === 'file-ack' && pendingAcks.has(msg.transferId)) {
                    const resolver = pendingAcks.get(msg.transferId);
                    pendingAcks.delete(msg.transferId);
                    resolver.resolve();
                } else if (msg.type === 'file-error' && pendingAcks.has(msg.transferId)) {
                    const resolver = pendingAcks.get(msg.transferId);
                    pendingAcks.delete(msg.transferId);
                    resolver.reject(new Error(msg.reason || 'Alıcı dosyayı reddetti.'));
                } else if (msg.type === 'connection-rejected') {
                    isSenderExited = true;
                    clearTimeout(senderConnectTimer);
                    setSenderUiState('error', msg.reason || 'Bu oturuma zaten başka bir cihaz bağlı.');
                } else if (msg.type === 'session-exit-ack' && pendingExitResolve) {
                    const resolveExit = pendingExitResolve;
                    pendingExitResolve = null;
                    resolveExit();
                }
            });

            senderConn.on('close', () => {
                clearTimeout(senderConnectTimer);
                rejectAllPendingAcks('Bağlantı kesildi.');
                if (isSenderExited) return;
                setSenderUiState('error', 'Bilgisayar ile bağlantı kesildi. Bilgisayardaki sekme kapanmış olabilir.');
            });

            senderConn.on('error', () => {
                clearTimeout(senderConnectTimer);
                rejectAllPendingAcks('Aktarım hatası oluştu.');
                setSenderUiState('error', 'Bağlantı sırasında bir hata oluştu.');
            });
        });

        senderPeer.on('error', (err) => {
            clearTimeout(senderConnectTimer);
            rejectAllPendingAcks('Sunucu hatası.');
            if (err && err.type === 'peer-unavailable') {
                setSenderUiState('error', 'Bu QR kodun süresi dolmuş veya bilgisayardaki sayfa kapatılmış. Bilgisayardan QR kodu yenileyin.');
            } else {
                setSenderUiState('error', 'Bağlantı kurulamadı. Lütfen tekrar deneyin.');
            }
        });
    }

    function rejectAllPendingAcks(reason) {
        pendingAcks.forEach((entry) => entry.reject(new Error(reason)));
        pendingAcks.clear();
    }

    function resolveMimeType(file) {
        if (file.type && ALLOWED_MIME_TYPES.has(file.type)) return file.type;
        const lower = (file.name || '').toLowerCase();
        if (lower.endsWith('.pdf')) return 'application/pdf';
        if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
        if (lower.endsWith('.png')) return 'image/png';
        if (lower.endsWith('.webp')) return 'image/webp';
        if (lower.endsWith('.gif')) return 'image/gif';
        if (lower.endsWith('.avif')) return 'image/avif';
        if (lower.endsWith('.heic')) return 'image/heic';
        if (lower.endsWith('.heif')) return 'image/heif';
        return file.type || '';
    }

    async function optimizeImageIfNeeded(file, mimeType) {
        if (mimeType === 'application/pdf' || mimeType === 'image/gif') {
            return { blob: file, mimeType };
        }

        const mustConvert = CANVAS_CONVERTIBLE_MIMES.has(mimeType);
        if (!mustConvert && file.size <= IMAGE_OPTIMIZE_THRESHOLD) {
            return { blob: file, mimeType };
        }

        const objectUrl = URL.createObjectURL(file);
        try {
            const img = await new Promise((resolve, reject) => {
                const el = new Image();
                el.onload = () => resolve(el);
                el.onerror = reject;
                el.src = objectUrl;
            });

            const maxSide = Math.max(img.naturalWidth, img.naturalHeight);
            const scale = maxSide > MAX_IMAGE_DIM ? MAX_IMAGE_DIM / maxSide : 1;
            const width = Math.round(img.naturalWidth * scale);
            const height = Math.round(img.naturalHeight * scale);

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, width, height);
            ctx.drawImage(img, 0, 0, width, height);

            const optimizedBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.90));
            if (optimizedBlob && (mustConvert || optimizedBlob.size < file.size)) {
                return { blob: optimizedBlob, mimeType: 'image/jpeg' };
            }
            return { blob: file, mimeType };
        } catch (_) {
            return { blob: file, mimeType };
        } finally {
            URL.revokeObjectURL(objectUrl);
        }
    }

    async function waitForBufferDrain(conn) {
        const dc = conn.dataChannel;
        if (!dc) return;
        while (dc.bufferedAmount > 512 * 1024) {
            if (!conn.open) throw new Error('Bağlantı kesildi.');
            await new Promise((r) => setTimeout(r, 20));
        }
    }

    function addSenderStatusRow(name, status, detailText) {
        const list = $('sender-sent-list');
        const row = document.createElement('div');
        row.className = 'flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border text-xs font-medium fade-in';

        if (status === 'success') {
            row.classList.add('bg-emerald-50', 'border-emerald-200/70', 'text-emerald-800');
        } else {
            row.classList.add('bg-rose-50', 'border-rose-200/70', 'text-rose-700');
        }

        const nameSpan = document.createElement('span');
        nameSpan.className = 'truncate pr-2';
        nameSpan.textContent = name;

        const statusSpan = document.createElement('span');
        statusSpan.className = 'shrink-0 font-semibold';
        statusSpan.textContent = detailText;

        row.appendChild(nameSpan);
        row.appendChild(statusSpan);
        list.prepend(row);
    }

    async function sendSingleFile(file) {
        if (!senderConn || !senderConn.open) {
            throw new Error('Bilgisayar bağlantısı açık değil.');
        }

        const detectedMime = resolveMimeType(file);
        if (!ALLOWED_MIME_TYPES.has(detectedMime)) {
            throw new Error('Sadece fotoğraf (JPG, PNG, WEBP) ve PDF desteklenir.');
        }

        if (file.size > MAX_FILE_SIZE) {
            throw new Error('Dosya 25 MB sınırından büyük.');
        }

        const { blob, mimeType } = await optimizeImageIfNeeded(file, detectedMime);
        const arrayBuffer = await blob.arrayBuffer();
        const totalChunks = Math.max(1, Math.ceil(arrayBuffer.byteLength / CHUNK_SIZE));
        const transferId = generateTransferId();

        // Alıcı onayını (ACK) hazırla
        const ackPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pendingAcks.delete(transferId);
                reject(new Error('Bilgisayardan onay alınamadı.'));
            }, ACK_TIMEOUT_MS);

            pendingAcks.set(transferId, {
                resolve: () => {
                    clearTimeout(timer);
                    resolve();
                },
                reject: (err) => {
                    clearTimeout(timer);
                    reject(err);
                }
            });
        });

        senderConn.send({
            type: 'file-start',
            transferId,
            name: file.name,
            mimeType,
            size: arrayBuffer.byteLength,
            totalChunks
        });

        for (let i = 0; i < totalChunks; i++) {
            if (!senderConn || !senderConn.open) {
                throw new Error('Gönderim sırasında bağlantı kesildi.');
            }
            await waitForBufferDrain(senderConn);
            const start = i * CHUNK_SIZE;
            const end = Math.min(arrayBuffer.byteLength, start + CHUNK_SIZE);
            const slice = arrayBuffer.slice(start, end);

            senderConn.send({
                type: 'file-chunk',
                transferId,
                index: i,
                data: slice
            });

            const pct = Math.min(98, Math.round(((i + 1) / totalChunks) * 100));
            $('sender-progress-pct').textContent = `${pct}%`;
            $('sender-progress-fill').style.width = `${pct}%`;
        }

        senderConn.send({ type: 'file-end', transferId });
        await ackPromise;

        $('sender-progress-pct').textContent = '100%';
        $('sender-progress-fill').style.width = '100%';
    }

    async function handleMobileFilesSelected(event) {
        const input = event.target;
        const files = Array.from(input.files || []);
        input.value = ''; // Aynı dosyanın tekrar seçilebilmesi için sıfırla

        if (files.length === 0) return;
        if (isSending) {
            showToast('Önceki gönderim tamamlanıyor, lütfen bekleyin.');
            return;
        }
        if (!senderConn || !senderConn.open) {
            showToast('Bilgisayara bağlı değil.');
            return;
        }

        isSending = true;
        const progressBox = $('sender-progress');
        const progressText = $('sender-progress-text');
        progressBox.classList.remove('hidden');

        let successCount = 0;
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            progressText.textContent = `Gönderiliyor (${i + 1}/${files.length}): ${file.name}`;
            $('sender-progress-pct').textContent = '0%';
            $('sender-progress-fill').style.width = '0%';

            try {
                await sendSingleFile(file);
                successCount += 1;
                addSenderStatusRow(file.name, 'success', 'İletildi ✓');
            } catch (err) {
                addSenderStatusRow(file.name, 'error', err.message || 'Gönderilemedi');
            }
        }

        progressBox.classList.add('hidden');
        isSending = false;

        if (successCount > 0) {
            showToast(`${successCount} belge bilgisayara iletildi!`);
        }
    }

    async function handleSenderExit() {
        if (isSenderExited) return;
        const exitBtn = $('btn-sender-exit');
        if (exitBtn) {
            exitBtn.disabled = true;
            exitBtn.textContent = 'Siliniyor ve çıkılıyor...';
        }

        isSenderExited = true;
        clearTimeout(senderConnectTimer);
        rejectAllPendingAcks('Kullanıcı çıkış yaptı.');

        if (senderConn && senderConn.open) {
            await new Promise((resolve) => {
                const timer = setTimeout(() => {
                    pendingExitResolve = null;
                    resolve();
                }, 900);

                pendingExitResolve = () => {
                    clearTimeout(timer);
                    resolve();
                };

                try {
                    senderConn.send({ type: 'session-exit' });
                } catch (_) {
                    clearTimeout(timer);
                    pendingExitResolve = null;
                    resolve();
                }
            });
        }

        if (senderConn) {
            try { senderConn.close(); } catch (_) {}
            senderConn = null;
        }
        if (senderPeer) {
            try { senderPeer.destroy(); } catch (_) {}
            senderPeer = null;
        }

        $('sender-sent-list').textContent = '';
        $('sender-progress').classList.add('hidden');
        $('sender-exit-wrap').classList.add('hidden');
        $('sender-exited-box').classList.remove('hidden');

        setSenderUiState('error', 'Oturum sonlandırıldı.');
        $('sender-error-box').classList.add('hidden');
        $('sender-status-text').textContent = 'Çıkış Yapıldı:';
        showToast('Güvenli çıkış yapıldı, belgeler silindi');
    }

    document.addEventListener('DOMContentLoaded', initApp);
})();
