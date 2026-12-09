import { bestDistinctMatch, checkFaceQuality, stableFrames } from './scan-quality.mjs';

const $ = id => document.getElementById(id);
const icons = () => window.lucide?.createIcons();
window.addEventListener('load', icons, { once: true });

const zone = 'Asia/Bangkok';
const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: zone });
const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeStyle: 'medium', hourCycle: 'h23' });
const thaiDate = new Intl.DateTimeFormat('th-TH', { timeZone: zone, dateStyle: 'full' });
const demo = !window.ATTENDANCE_FIREBASE;
const storageKey = 'korat-attendance-demo-v1';
let today = dateFormat.format(new Date());
let role = demo ? 'admin' : '';
let admin = false;
let faces = [];
let logs = [];
let ready = demo;
let backend;
let references = [];
let stream;
let cameraEpoch = 0;
let scanTimer;
let resultTimer;
let captureStream;
let captureEpoch = 0;
let captureDescriptor;
let editing;
let session = 0;
let unsubscribe = [];

const samples = [
    { docId: 'sample1', name: 'นักเรียนตัวอย่าง ก', id: '00101', room: 'ม.1/1' },
    { docId: 'sample2', name: 'นักเรียนตัวอย่าง ข', id: '00102', room: 'ม.1/1' },
    { docId: 'sample3', name: 'นักเรียนตัวอย่าง ค', id: '00201', room: 'ม.2/1' }
];
const initialDemo = {
    faces: samples,
    logs: samples.slice(1).map((student, index) => ({
        ...student, docId: 'example' + index, dateValue: today, time: index ? '08:12:00' : '07:48:00',
        status: index ? 'LATE' : 'ON TIME', method: 'manual'
    }))
};
let demoState = initialDemo;

function readDemo() {
    try {
        const saved = JSON.parse(localStorage.getItem(storageKey));
        if (Array.isArray(saved?.faces) && Array.isArray(saved?.logs)) demoState = saved;
    } catch { /* Keep demo usable when browser storage is unavailable. */ }
    return demoState;
}

async function updateDemo(change) {
    const commit = () => {
        const state = readDemo();
        const result = change(state);
        try { localStorage.setItem(storageKey, JSON.stringify(state)); } catch {
            message('connection', 'เบราว์เซอร์เก็บข้อมูลทดลองได้เฉพาะระหว่างเปิดหน้านี้');
        }
        renderDemo();
        return result;
    };
    return navigator.locks ? navigator.locks.request(storageKey, commit) : commit();
}

function message(id, text = '', tone = '') {
    $(id).textContent = text;
    $(id).dataset.tone = tone;
}

async function busy(button, action) {
    if (button.disabled) return;
    button.disabled = true;
    try { return await action(); }
    finally { button.disabled = false; }
}

function tick() {
    const now = new Date();
    const day = dateFormat.format(now);
    if (day !== today) {
        for (const id of ['summaryDate', 'historyDate']) {
            if ($(id).value === today) $(id).value = day;
        }
        if ($('summaryMonth').value === today.slice(0, 7)) $('summaryMonth').value = day.slice(0, 7);
        today = day;
        clearResult();
        renderAdmin();
    }
    $('clock').textContent = timeFormat.format(now);
    $('date').textContent = thaiDate.format(now);
}

$('summaryDate').value = $('historyDate').value = today;
$('summaryMonth').value = today.slice(0, 7);
tick();
setInterval(tick, 1000);

function renderDemo() {
    ({ faces, logs } = readDemo());
    rebuildReferences();
    renderAdmin();
}

function setAdmin(value) {
    admin = value;
    stopCamera();
    clearResult();
    message('manualMessage');
    $('studentCode').value = '';
    $('admin').hidden = !value;
    $('kiosk').hidden = value;
    $('pageTitle').textContent = value ? 'จัดการการเข้าเรียน' : 'เช็กชื่อเข้าเรียน';
    $('pageSubtitle').textContent = value
        ? 'ดูสรุปการเข้าเรียน จัดการนักเรียน และส่งออกรายงาน'
        : 'เลือกสแกนใบหน้าหรือกรอกรหัสนักเรียนเพื่อบันทึกเวลาเข้าเรียน';
    $('staff').querySelector('span').textContent = value
        ? 'กลับหน้าจุดเช็กชื่อ' : role === 'admin' && !demo ? 'บัญชีเจ้าหน้าที่' : role === 'kiosk' ? 'ออกจากระบบ' : 'สำหรับเจ้าหน้าที่';
    if (value) renderAdmin();
}

function refreshAccess() {
    $('checkIn').querySelector('button').disabled = !ready || !role;
    $('cameraButton').disabled = !ready || !role;
}

function descriptorOf(data) {
    return Array.isArray(data.descriptor) && data.descriptor.length === 128 && data.descriptor.every(Number.isFinite)
        ? data.descriptor : null;
}

function normalizeStudent(snapshot) {
    const data = snapshot.data();
    const [name, id, room] = typeof data.label === 'string' ? data.label.split('|') : [];
    const student = {
        docId: snapshot.id, name: data.name ?? name, id: String(data.id ?? id ?? ''),
        room: data.room ?? room ?? '-', descriptor: descriptorOf(data)
    };
    return typeof student.name === 'string' && student.name.trim() && /^\d{1,24}$/.test(student.id) ? student : null;
}

async function initFirebase() {
    try {
        const base = 'https://www.gstatic.com/firebasejs/12.0.0/';
        const [appSDK, authSDK, store] = await Promise.all([
            import(base + 'firebase-app.js'), import(base + 'firebase-auth.js'), import(base + 'firebase-firestore.js')
        ]);
        const app = appSDK.initializeApp(window.ATTENDANCE_FIREBASE);
        const auth = authSDK.getAuth(app);
        await authSDK.setPersistence(auth, authSDK.browserSessionPersistence);
        const db = store.getFirestore(app);
        backend = { ...store, db, auth, authSDK };
        authSDK.onIdTokenChanged(auth, async user => {
            const currentSession = ++session;
            unsubscribe.forEach(stop => stop());
            unsubscribe = [];
            role = '';
            ready = false;
            faces = [];
            logs = [];
            rebuildReferences();
            setAdmin(false);
            refreshAccess();
            if (!user) {
                message('connection', 'ให้เจ้าหน้าที่เข้าสู่ระบบเพื่อเปิดจุดเช็กชื่อ');
                return;
            }
            try {
                const { claims } = await authSDK.getIdTokenResult(user);
                if (currentSession !== session) return;
                role = claims.attendanceRole === 'admin' || claims.attendanceRole === 'kiosk' ? claims.attendanceRole : '';
                if (role === 'kiosk' || !role) $('staff').querySelector('span').textContent = 'ออกจากระบบ';
                if (!role) {
                    message('connection', 'บัญชีนี้ยังไม่ได้รับสิทธิ์ใช้งาน');
                    return;
                }
                message('connection', 'กำลังโหลดรายชื่อนักเรียน…');
                unsubscribe.push(store.onSnapshot(store.collection(db, 'faces'), snapshot => {
                    faces = snapshot.docs.map(normalizeStudent).filter(Boolean);
                    ready = true;
                    rebuildReferences();
                    refreshAccess();
                    message('connection', role === 'admin' ? 'บัญชีผู้ดูแลพร้อมใช้งาน' : 'จุดเช็กชื่อพร้อมใช้งาน');
                    renderAdmin();
                }, () => {
                    ready = false;
                    refreshAccess();
                    stopCamera();
                    message('connection', 'อ่านรายชื่อนักเรียนไม่ได้ กรุณาตรวจสอบสิทธิ์หรือการเชื่อมต่อ');
                }));
                if (role === 'admin') {
                    unsubscribe.push(store.onSnapshot(store.collection(db, 'attendance'), snapshot => {
                        logs = snapshot.docs.map(row => ({ ...row.data(), docId: row.id }));
                        message('adminMessage');
                        renderAdmin();
                    }, () => message('adminMessage', 'โหลดประวัติเข้าเรียนไม่ได้', 'error')));
                }
            } catch { message('connection', 'ตรวจสอบสิทธิ์บัญชีไม่ได้'); }
        });
    } catch { message('connection', 'เปิดระบบ Firebase ไม่สำเร็จ กรุณาตรวจสอบการตั้งค่า'); }
}

$('staff').onclick = async () => {
    if (demo || role === 'admin') {
        setAdmin(!admin);
        return;
    }
    if (backend?.auth.currentUser) {
        try { await backend.authSDK.signOut(backend.auth); }
        catch { message('connection', 'ออกจากระบบไม่สำเร็จ'); }
        return;
    }
    if (backend) {
        message('loginMessage');
        $('login').showModal();
    }
};

if (!demo) {
    const signOut = document.createElement('button');
    signOut.className = 'outline';
    signOut.textContent = 'ออกจากระบบ';
    signOut.onclick = async () => {
        try { await backend.authSDK.signOut(backend.auth); }
        catch { message('adminMessage', 'ออกจากระบบไม่สำเร็จ', 'error'); }
    };
    $('admin').querySelector('.tabs').append(signOut);
}

$('loginForm').onsubmit = event => {
    event.preventDefault();
    busy(event.submitter, async () => {
        try {
            await backend.authSDK.signInWithEmailAndPassword(backend.auth, $('email').value.trim(), $('password').value);
            $('loginForm').reset();
            $('login').close();
        } catch { message('loginMessage', 'เข้าสู่ระบบไม่สำเร็จ กรุณาตรวจสอบอีเมล รหัสผ่าน และการเชื่อมต่อ', 'error'); }
    });
};

document.querySelectorAll('[data-close]').forEach(button => {
    button.onclick = () => $(button.dataset.close).close();
});

function logTime(row) {
    return row.createdAt?.toDate ? timeFormat.format(row.createdAt.toDate()) : String(row.time ?? '—');
}

function logDate(row) {
    if (typeof row.dateValue === 'string' && row.dateValue) return row.dateValue;
    const date = row.timestamp?.toDate?.() ?? new Date(row.timestamp ?? NaN);
    return Number.isNaN(date.getTime()) ? '' : dateFormat.format(date);
}

async function checkIn(student, method) {
    if (!ready || !role) throw new Error('Access unavailable');
    const now = new Date();
    const dateValue = dateFormat.format(now);
    const time = timeFormat.format(now);
    const entry = { name: student.name, id: student.id, room: student.room, dateValue, date: thaiDate.format(now),
        time, status: time > '08:00:00' ? 'LATE' : 'ON TIME', method, timestamp: now.toISOString() };
    const docId = dateValue + '_' + student.id;
    if (demo) {
        return updateDemo(state => {
            const existing = state.logs.find(row => String(row.id) === student.id && logDate(row) === dateValue);
            if (existing) return { entry: existing, duplicate: true };
            state.logs.unshift({ ...entry, docId });
            return { entry, duplicate: false };
        });
    }
    const ref = backend.doc(backend.db, 'attendance', docId);
    return backend.runTransaction(backend.db, async transaction => {
        const existing = await transaction.get(ref);
        if (existing.exists()) return { entry: existing.data(), duplicate: true };
        transaction.set(ref, { ...entry, studentDocId: student.docId, createdAt: backend.serverTimestamp() });
        return { entry, duplicate: false };
    });
}

const statuses = { LATE: 'มาสาย', 'ON TIME': 'ตรงเวลา' };
function clearResult() {
    clearTimeout(resultTimer);
    message('result', 'รอการเช็กชื่อ');
}
function announce(result) {
    const text = result.duplicate
        ? 'เช็กชื่อแล้ววันนี้ เวลา ' + logTime(result.entry)
        : 'บันทึกสำเร็จ · ' + logTime(result.entry) + ' · ' + (statuses[result.entry.status] ?? 'บันทึกเวลาแล้ว');
    message('result', text, 'ok');
    clearTimeout(resultTimer);
    resultTimer = setTimeout(clearResult, 9000);
    return text;
}

$('sampleCode').onclick = () => {
    $('studentCode').value = '00101';
    $('studentCode').focus();
};

$('checkIn').onsubmit = event => {
    event.preventDefault();
    busy(event.submitter, async () => {
        if (!ready || !role) return message('manualMessage', 'จุดเช็กชื่อยังไม่พร้อม', 'error');
        const code = $('studentCode').value.trim();
        const matches = faces.filter(student => student.id === code);
        if (matches.length !== 1) return message('manualMessage',
            matches.length ? 'พบรหัสซ้ำ กรุณาติดต่อเจ้าหน้าที่' : 'ไม่พบรหัสนักเรียน กรุณาตรวจสอบแล้วลองใหม่', 'error');
        message('manualMessage', 'กำลังบันทึก…');
        try {
            message('manualMessage', announce(await checkIn(matches[0], 'manual')), 'ok');
            $('studentCode').value = '';
            $('studentCode').focus();
            setTimeout(() => {
                if (!$('studentCode').value && $('manualMessage').dataset.tone === 'ok') message('manualMessage');
            }, 9000);
        } catch { message('manualMessage', 'บันทึกไม่ได้ กรุณาตรวจสอบการเชื่อมต่อแล้วลองใหม่', 'error'); }
    });
};

function loadScript(src) {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.onload = resolve;
        script.onerror = reject;
        document.head.append(script);
    });
}
let modelLoad;
function loadModels() {
    modelLoad ??= (async () => {
        if (!window.faceapi) await loadScript('https://cdn.jsdelivr.net/npm/face-api.js@0.22.2/dist/face-api.min.js');
        const url = 'https://justadudewhohacks.github.io/face-api.js/models';
        await Promise.all([faceapi.nets.tinyFaceDetector, faceapi.nets.faceLandmark68Net, faceapi.nets.faceRecognitionNet]
            .map(net => net.loadFromUri(url)));
        rebuildReferences();
    })().catch(error => { modelLoad = undefined; throw error; });
    return modelLoad;
}

function rebuildReferences() {
    const counts = new Map();
    for (const student of faces) counts.set(student.id, (counts.get(student.id) ?? 0) + 1);
    references = faces.filter(student => counts.get(student.id) === 1 && descriptorOf(student))
        .map(student => ({ docId: student.docId, vector: new Float32Array(student.descriptor) }));
    candidate = undefined;
    candidateCount = 0;
}

const qualityMessages = {
    multiple: 'กรุณาอยู่หน้ากล้องทีละคน',
    missing: 'มองตรงเข้ากล้องและจัดใบหน้าให้อยู่ในกรอบ',
    far: 'ขยับเข้ามาใกล้กล้องอีกเล็กน้อย',
    cropped: 'ขยับให้เห็นใบหน้าครบทั้งหน้า',
    dark: 'ใบหน้ามืด ลองเปิดไฟด้านหน้าและหลบแสงด้านหลัง',
    bright: 'แสงบนใบหน้าจ้าเกินไป ลองขยับออกจากแสงตรง'
};

const lightCanvas = document.createElement('canvas');
lightCanvas.width = 96;
lightCanvas.height = 72;
const lightContext = lightCanvas.getContext('2d', { willReadFrequently: true });

async function inspectFrame(video) {
    const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.round(video.videoWidth * scale);
    const height = Math.round(video.videoHeight * scale);
    if (!width || !height) return { quality: 'missing' };
    const frameCanvas = document.createElement('canvas');
    frameCanvas.width = width;
    frameCanvas.height = height;
    frameCanvas.getContext('2d').drawImage(video, 0, 0, width, height);
    lightContext.drawImage(frameCanvas, 0, 0, lightCanvas.width, lightCanvas.height);
    const pixels = lightContext.getImageData(0, 0, lightCanvas.width, lightCanvas.height);
    const detections = await faceapi.detectAllFaces(frameCanvas,
        new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 }))
        .withFaceLandmarks().withFaceDescriptors();
    return { quality: checkFaceQuality(detections, pixels, { width, height }), descriptor: detections[0]?.descriptor };
}

async function getCamera() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera requires HTTPS');
    return navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
    });
}

function stopCamera() {
    cameraEpoch++;
    candidate = undefined;
    accepted = undefined;
    candidateCount = 0;
    lastAttempt = 0;
    clearTimeout(scanTimer);
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
    $('camera').srcObject = null;
    $('viewfinder').classList.remove('live');
    $('mirror').hidden = true;
    $('cameraState').classList.remove('live');
    $('cameraState').querySelector('span').textContent = 'ปิดกล้อง';
    $('cameraButton').innerHTML = '<i data-lucide="video"></i> เปิดกล้อง';
    message('scanHint');
    icons();
}
$('mirror').onclick = () => {
    const mirrored = $('viewfinder').classList.toggle('mirrored');
    $('mirror').setAttribute('aria-pressed', String(mirrored));
};
$('cameraButton').onclick = () => busy($('cameraButton'), async () => {
    if (stream) {
        stopCamera();
        return message('cameraMessage', 'ปิดกล้องแล้ว');
    }
    const epoch = ++cameraEpoch;
    message('cameraMessage', 'กำลังเปิดกล้อง…');
    try {
        const opened = await getCamera();
        if (epoch !== cameraEpoch) return opened.getTracks().forEach(track => track.stop());
        stream = opened;
        opened.getVideoTracks()[0].addEventListener('ended', () => {
            if (stream === opened) { stopCamera(); message('cameraMessage', 'กล้องถูกตัดการเชื่อมต่อ', 'error'); }
        });
        $('camera').srcObject = opened;
        await $('camera').play();
        if (epoch !== cameraEpoch) return;
        $('viewfinder').classList.add('live');
        $('mirror').hidden = false;
        $('cameraState').classList.add('live');
        $('cameraState').querySelector('span').textContent = 'เปิดกล้อง';
        $('cameraButton').innerHTML = '<i data-lucide="video-off"></i> ปิดกล้อง';
        icons();
        if (demo) return message('cameraMessage', 'ทดลองภาพจากกล้องได้ในโหมดนี้');
        message('cameraMessage', 'กำลังโหลดระบบสแกน…');
        loadModels().then(() => {
            if (epoch !== cameraEpoch) return;
            message('cameraMessage', 'พร้อมสแกนใบหน้า');
            scan(epoch);
        }).catch(() => {
            if (epoch === cameraEpoch) message('cameraMessage', 'โหลดระบบสแกนไม่สำเร็จ กรุณาเปิดกล้องใหม่หรือใช้รหัส', 'error');
        });
    } catch {
        if (epoch !== cameraEpoch) return;
        stopCamera();
        message('cameraMessage', 'เปิดกล้องไม่ได้ กรุณาตรวจสอบสิทธิ์กล้อง หรือเช็กชื่อด้วยรหัส', 'error');
    }
});

let candidate;
let candidateCount = 0;
let lastAttempt = 0;
let accepted;
async function scan(epoch) {
    if (epoch !== cameraEpoch) return;
    try {
        const roster = references;
        if (!roster.length) return message('scanHint', 'ยังไม่มีข้อมูลใบหน้าที่พร้อมสแกน');
        const { quality, descriptor } = await inspectFrame($('camera'));
        if (epoch !== cameraEpoch || roster !== references) return;
        const result = quality === 'ok' ? bestDistinctMatch(descriptor, roster) : { status: quality };
        const match = result.docId;
        if (!match) {
            candidate = undefined;
            candidateCount = 0;
            accepted = undefined;
            const fallback = result.status === 'ambiguous'
                ? 'ผลใกล้เคียงหลายคน กรุณาเช็กชื่อด้วยรหัส'
                : 'ยืนยันใบหน้าไม่ได้ กรุณาเช็กชื่อด้วยรหัส';
            return message('scanHint', qualityMessages[result.status] ?? fallback);
        }
        if (candidate !== match) accepted = undefined;
        candidateCount = candidate === match ? Math.min(stableFrames, candidateCount + 1) : 1;
        candidate = match;
        message('scanHint', accepted === match ? 'เช็กชื่อแล้ว' : 'กำลังยืนยันใบหน้า มองตรงและอยู่นิ่ง ๆ');
        if (candidateCount >= stableFrames && accepted !== match && Date.now() - lastAttempt > 2500) {
            const student = faces.find(face => face.docId === match);
            if (student) {
                lastAttempt = Date.now();
                const result = await checkIn(student, 'face');
                if (epoch === cameraEpoch) {
                    accepted = match;
                    announce(result);
                }
            }
        }
    } catch {
        if (epoch === cameraEpoch) {
            candidate = undefined;
            candidateCount = 0;
            message('scanHint', 'สแกนหรือบันทึกไม่ได้ กรุณาลองใหม่หรือใช้รหัส');
        }
    } finally {
        if (epoch === cameraEpoch) scanTimer = setTimeout(() => scan(epoch), 350);
    }
}

document.addEventListener('visibilitychange', () => {
    if (document.hidden) { stopCamera(); stopCapture(); }
});
window.addEventListener('pagehide', () => { stopCamera(); stopCapture(); });

function element(tag, text = '', className = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
}

function table(id, rows, columns, fallback) {
    const body = $(id);
    body.replaceChildren(...rows);
    if (!rows.length) {
        const cell = element('td', fallback, 'empty');
        cell.colSpan = columns;
        body.insertRow().append(cell);
    }
}

function row(...values) {
    const tr = element('tr');
    for (const value of values) {
        const cell = tr.insertCell();
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value ?? '—';
    }
    return tr;
}

function action(label, perform, danger = false) {
    const button = element('button', label, 'outline' + (danger ? ' danger' : ''));
    button.type = 'button';
    button.onclick = () => busy(button, perform);
    return button;
}

function matches(item, query) {
    return [item.name, item.id, item.room].some(value => String(value ?? '').toLowerCase().includes(query));
}

function selectedHistory() {
    const query = $('historySearch').value.trim().toLowerCase();
    const status = $('historyStatus').value;
    return logs.filter(log => logDate(log) === $('historyDate').value && (!status || log.status === status) && matches(log, query))
        .sort((a, b) => logTime(b).localeCompare(logTime(a)));
}

function renderAdmin() {
    if (!admin) return;
    if (!$('summary').hidden) renderSummary();
    if (!$('students').hidden) {
        const query = $('studentSearch').value.trim().toLowerCase();
        const students = faces.filter(student => matches(student, query));
        table('studentRows', students.map(student => {
            const buttons = element('div', '', 'row-actions');
            buttons.append(action('แก้ไข', () => openStudent(student)),
                action('ลบ', () => removeRecord('faces', student), true));
            return row(student.name, student.id, student.room, descriptorOf(student) ? 'ลงทะเบียนแล้ว' : 'ยังไม่ลงทะเบียน', buttons);
        }), 5, 'ไม่พบรายชื่อนักเรียน');
    }
    if (!$('history').hidden) {
        const history = selectedHistory();
        $('export').disabled = !history.length;
        table('historyRows', history.map(log => {
            const who = element('div', log.name ?? '—');
            who.append(element('small', String(log.id ?? '')));
            return row(who, log.room, logTime(log), element('span', statuses[log.status] ?? 'ไม่ระบุ', 'pill' + (log.status === 'LATE' ? ' late' : '')),
                log.method === 'manual' ? 'รหัส' : log.method === 'face' ? 'ใบหน้า' : 'ไม่ระบุ',
                action('ลบ', () => removeRecord('attendance', log), true));
        }), 6, 'ไม่มีรายการที่ตรงกับตัวกรอง');
    }
}

function renderSummary() {
    const daily = logs.filter(log => logDate(log) === $('summaryDate').value);
    const late = daily.filter(log => log.status === 'LATE').length;
    const onTime = daily.filter(log => log.status === 'ON TIME').length;
    const cards = [['เช็กชื่อแล้ว', daily.length], ['ตรงเวลา', onTime], ['มาสาย', late]];
    $('stats').replaceChildren(...cards.map(([label, count]) => {
        const card = element('div', '', 'card stat');
        card.append(element('small', label), element('strong', String(count)));
        return card;
    }));
    const rooms = new Map();
    for (const log of daily) {
        const key = log.room || 'ไม่ระบุ';
        const group = rooms.get(key) ?? { total: 0, onTime: 0, late: 0 };
        group.total++;
        if (log.status === 'ON TIME') group.onTime++;
        if (log.status === 'LATE') group.late++;
        rooms.set(key, group);
    }
    const groups = [...rooms.entries()].sort(([a], [b]) => String(a).localeCompare(String(b), 'th', { numeric: true }));
    $('rooms').replaceChildren(...groups.map(([room, group]) => {
        const item = element('div', '', 'room');
        const bar = element('div', '', 'bar');
        bar.setAttribute('aria-hidden', 'true');
        const segment = element('span');
        segment.style.width = (100 * group.onTime / group.total) + '%';
        bar.style.background = 'linear-gradient(to right, #f1bb69 ' + (100 * (group.onTime + group.late) / group.total) + '%, #e8ebe9 0)';
        bar.append(segment);
        item.append(element('strong', String(room)), bar, element('small', 'ตรงเวลา ' + group.onTime + ' · มาสาย ' + group.late + ' · รวม ' + group.total));
        return item;
    }));
    if (!groups.length) $('rooms').append(element('p', 'ไม่มีข้อมูลในวันที่เลือก', 'empty'));

    const lateByStudent = new Map();
    const month = $('summaryMonth').value;
    for (const log of logs) {
        if (!month || log.status !== 'LATE' || !logDate(log).startsWith(month + '-')) continue;
        const key = String(log.id ?? log.name);
        const item = lateByStudent.get(key) ?? { name: log.name, room: log.room, count: 0 };
        item.count++;
        lateByStudent.set(key, item);
    }
    table('lateRows', [...lateByStudent.values()].sort((a, b) => b.count - a.count)
        .map(item => row(item.name + ' · ' + (item.room || '—'), item.count)), 2, 'ไม่มีรายการมาสายในเดือนที่เลือก');
}

document.querySelectorAll('[data-tab]').forEach(button => {
    button.onclick = () => {
        document.querySelectorAll('[data-tab]').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
        document.querySelectorAll('.pane').forEach(pane => { pane.hidden = pane.id !== button.dataset.tab; });
        renderAdmin();
    };
});
for (const id of ['summaryDate', 'summaryMonth', 'historyDate', 'historyStatus', 'historySearch', 'studentSearch']) {
    $(id).addEventListener('input', renderAdmin);
}

async function removeRecord(collectionName, record) {
    if (!admin || !confirm('ยืนยันลบรายการของ ' + (record.name || 'นักเรียน') + ' ?')) return;
    try {
        if (demo) {
            const key = collectionName === 'faces' ? 'faces' : 'logs';
            await updateDemo(state => { state[key] = state[key].filter(item => item.docId !== record.docId); });
        } else {
            await backend.deleteDoc(backend.doc(backend.db, collectionName, record.docId));
        }
        message('adminMessage', 'ลบรายการแล้ว', 'ok');
    } catch { message('adminMessage', 'ลบไม่สำเร็จ กรุณาลองใหม่', 'error'); }
}

function openStudent(student) {
    editing = student;
    captureDescriptor = null;
    $('studentTitle').textContent = student ? 'แก้ไขข้อมูลนักเรียน' : 'เพิ่มนักเรียน';
    $('studentName').value = student?.name ?? '';
    $('studentId').value = student?.id ?? '';
    $('studentId').readOnly = Boolean(student);
    $('studentRoom').value = student?.room ?? '';
    $('captureButton').hidden = demo;
    message('studentMessage');
    $('studentDialog').showModal();
}
$('newStudent').onclick = () => openStudent();
$('studentDialog').addEventListener('close', stopCapture);

function stopCapture() {
    captureEpoch++;
    captureStream?.getTracks().forEach(track => track.stop());
    captureStream = undefined;
    $('captureCamera').srcObject = null;
    $('captureCamera').hidden = true;
    $('captureButton').textContent = 'เปิดกล้องเพื่อบันทึกใบหน้า';
}
stopCapture();

$('captureButton').onclick = () => busy($('captureButton'), async () => {
    const epoch = captureEpoch;
    try {
        if (!captureStream) {
            const opened = await getCamera();
            if (epoch !== captureEpoch) return opened.getTracks().forEach(track => track.stop());
            captureStream = opened;
            $('captureCamera').srcObject = captureStream;
            $('captureCamera').hidden = false;
            await $('captureCamera').play();
            if (epoch === captureEpoch) $('captureButton').textContent = 'ถ่ายใบหน้า';
            return;
        }
        message('studentMessage', 'กำลังตรวจใบหน้า…');
        await loadModels();
        if (epoch !== captureEpoch) return;
        const { quality, descriptor } = await inspectFrame($('captureCamera'));
        if (epoch !== captureEpoch) return;
        if (quality !== 'ok') return message('studentMessage', qualityMessages[quality], 'error');
        captureDescriptor = Array.from(descriptor);
        stopCapture();
        message('studentMessage', 'จับใบหน้าแล้ว กดบันทึกนักเรียนเพื่อยืนยัน', 'ok');
    } catch {
        if (epoch === captureEpoch) {
            stopCapture();
            message('studentMessage', 'จับใบหน้าไม่ได้ กรุณาตรวจสิทธิ์กล้องและการเชื่อมต่อ', 'error');
        }
    }
});

$('studentForm').onsubmit = event => {
    event.preventDefault();
    busy(event.submitter, async () => {
        if (!admin) return;
        const name = $('studentName').value.trim();
        const id = $('studentId').value.trim();
        const room = $('studentRoom').value.trim();
        if (!name || !room || !/^\d{1,24}$/.test(id)) return message('studentMessage', 'กรุณากรอกชื่อ รหัส และห้องให้ครบ', 'error');
        if (!editing && faces.some(student => student.id === id)) return message('studentMessage', 'รหัสนี้มีในระบบแล้ว', 'error');
        const original = editing;
        const newDescriptor = captureDescriptor;
        const data = { name, id, room, descriptor: newDescriptor ?? descriptorOf(original ?? {}) };
        try {
            if (demo) {
                await updateDemo(state => {
                    if (original) {
                        const index = state.faces.findIndex(student => student.docId === original.docId);
                        if (index < 0) throw new Error('Missing student');
                        state.faces[index] = { ...data, docId: original.docId };
                    } else {
                        if (state.faces.some(student => student.id === id)) throw new Error('Duplicate ID');
                        state.faces.push({ ...data, docId: 'student_' + id });
                    }
                });
            } else {
                const ref = backend.doc(backend.db, 'faces', original?.docId ?? 'student_' + id);
                await backend.runTransaction(backend.db, async transaction => {
                    const existing = await transaction.get(ref);
                    if (existing.exists() !== Boolean(original)) throw new Error('Student record changed');
                    if (original && !newDescriptor) {
                        transaction.update(ref, { name, id, room });
                    } else {
                        transaction.set(ref, data);
                    }
                });
            }
            $('studentDialog').close();
            message('adminMessage', 'บันทึกข้อมูลนักเรียนแล้ว', 'ok');
        } catch { message('studentMessage', 'บันทึกไม่ได้ กรุณาตรวจสอบรหัสซ้ำหรือการเชื่อมต่อ', 'error'); }
    });
};

$('export').onclick = () => busy($('export'), async () => {
    const entries = selectedHistory();
    if (!admin || !entries.length) return;
    const day = $('historyDate').value;
    try {
        if (!window.XLSX) await loadScript('https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js');
        if (!admin) return;
        const sheet = XLSX.utils.json_to_sheet(entries.map(log => ({
            'ชื่อ–สกุล': String(log.name ?? ''), 'รหัสนักเรียน': String(log.id ?? ''), 'ห้อง': String(log.room ?? ''),
            'วันที่': logDate(log), 'เวลา': logTime(log), 'สถานะ': statuses[log.status] ?? 'ไม่ระบุ',
            'วิธี': log.method === 'face' ? 'ใบหน้า' : log.method === 'manual' ? 'รหัส' : 'ไม่ระบุ'
        })));
        sheet['!cols'] = [{ wch: 28 }, { wch: 17 }, { wch: 12 }, { wch: 15 }, { wch: 12 }, { wch: 14 }, { wch: 14 }];
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, sheet, 'การเข้าเรียน');
        XLSX.writeFile(book, 'attendance-' + day + '.xlsx');
    } catch { message('adminMessage', 'ส่งออก Excel ไม่สำเร็จ กรุณาตรวจสอบการเชื่อมต่อแล้วลองใหม่', 'error'); }
});

if (demo) {
    $('downloadProject').hidden = !location.hostname.endsWith('--3000--preview.chatgpt.site');
    message('connection', 'ข้อมูลสมมติ · บันทึกบนเบราว์เซอร์นี้');
    renderDemo();
    window.addEventListener('storage', event => { if (event.key === storageKey) renderDemo(); });
} else {
    $('demoHint').hidden = true;
    message('mode', 'ระบบโรงเรียน');
    refreshAccess();
    initFirebase();
}
