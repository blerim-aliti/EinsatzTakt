let currentSession = null;
let company = null;
let timerInterval = null;
let clockInTime = null;
let pauseStartTime = null;
let totalPauseMs = 0;
let isPaused = false;
let currentGpsLocation = null;
let scheduleWeekStart = null;
let scheduleData = { shifts: [] };
let absenceData = [];
let balanceData = { workers: [] };
let companyQrScanner = null;
const API_BASE_URL = ['einsatztakt.de', 'www.einsatztakt.de'].includes(window.location.hostname)
  ? 'https://einsatztakt.onrender.com'
  : window.location.origin;
let qrLibraryLoading = null;

if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

async function api(url, options = {}) {
  let response;
  try {
    response = await fetch(new URL(url, API_BASE_URL), {
      ...options,
      credentials: 'include',
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers
      }
    });
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error('Das Backend ist derzeit nicht erreichbar. Bitte versuchen Sie es später erneut.');
    }
    throw error;
  }
  const contentType = response.headers.get('content-type') || '';
  const result = response.status === 204 || !contentType.includes('application/json')
    ? {}
    : await response.json();
  if (!response.ok) {
    const error = result.error || (response.status === 404
      ? 'Das Backend ist auf dieser Website noch nicht bereitgestellt. Anmeldung und App-Funktionen sind daher noch nicht verfügbar.'
      : 'Die Anfrage ist fehlgeschlagen.');
    throw new Error(error);
  }
  return result;
}

function openModal(id) { document.getElementById(id).classList.remove('hidden'); }
function closeModal(id) { document.getElementById(id).classList.add('hidden'); }
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function showError(error) {
  alert(error instanceof Error ? error.message : 'Ein unerwarteter Fehler ist aufgetreten.');
}

function loadQrLibrary() {
  if (typeof Html5Qrcode !== 'undefined') return Promise.resolve();
  if (!qrLibraryLoading) {
    qrLibraryLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('/vendor/html5-qrcode/html5-qrcode.min.js', API_BASE_URL).href;
      script.onload = resolve;
      script.onerror = () => reject(new Error('Der QR-Scanner konnte nicht geladen werden.'));
      document.head.appendChild(script);
    });
  }
  return qrLibraryLoading;
}

function handleNewsletterSubmit(event) {
  event.preventDefault();
  const form = event.target;
  const button = document.getElementById('newsletter-btn');
  button.disabled = true;
  button.innerText = 'Sende...';
  fetch(form.action, {
    method: 'POST',
    body: new FormData(form),
    headers: { Accept: 'application/json' }
  }).then(response => {
    if (!response.ok) throw new Error('Die Anmeldung konnte nicht gesendet werden.');
    document.getElementById('newsletter-success').classList.remove('hidden');
    form.reset();
  }).catch(showError).finally(() => {
    button.disabled = false;
    button.innerText = 'Abonnieren';
  });
}

function handleContactSubmit(event) {
  event.preventDefault();
  const form = event.target;
  const button = document.getElementById('contact-submit-btn');
  button.disabled = true;
  fetch(form.action, {
    method: 'POST',
    body: new FormData(form),
    headers: { Accept: 'application/json' }
  }).then(response => {
    if (!response.ok) throw new Error('Ihre Nachricht konnte nicht gesendet werden.');
    document.getElementById('contact-success-msg').classList.remove('hidden');
    form.reset();
  }).catch(showError).finally(() => {
    button.disabled = false;
  });
}

async function handleCompanyRegistration(event) {
  event.preventDefault();
  const button = document.getElementById('reg-submit-btn');
  button.disabled = true;
  button.innerText = 'Erstelle Firma...';
  const value = id => document.getElementById(id).value.trim();
  try {
    const result = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({
        name: value('reg-company-name'),
        branch: value('reg-company-branch'),
        street: value('reg-street'),
        city: value('reg-city'),
        phone: value('reg-phone'),
        chefName: value('reg-chef-name'),
        email: value('reg-chef-email'),
        pass: document.getElementById('reg-chef-password').value
      })
    });
    document.getElementById('success-company-code').innerText = result.code;
    const qrImage = document.getElementById('company-qr-code');
    qrImage.src = result.qrCode;
    qrImage.classList.remove('hidden');
    const downloadQr = document.getElementById('download-company-qr');
    downloadQr.href = result.qrCode;
    downloadQr.classList.remove('hidden');
    document.getElementById('modal-register-company').classList.add('hidden');
    openModal('modal-reg-success');
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
    button.innerText = 'Firma kostenfrei anlegen & Code sicher anzeigen';
  }
}

async function copyCompanyCode() {
  try {
    await navigator.clipboard.writeText(document.getElementById('success-company-code').innerText);
    alert('Firmen-Code kopiert!');
  } catch (error) {
    showError(new Error('Der Firmen-Code konnte nicht in die Zwischenablage kopiert werden.'));
  }
}

async function handleChefLogin(event) {
  event.preventDefault();
  try {
    await api('/api/login/chef', {
      method: 'POST',
      body: JSON.stringify({
        email: document.getElementById('login-chef-email').value.trim(),
        pass: document.getElementById('login-chef-pin').value
      })
    });
    closeModal('modal-chef-login');
    await loadDashboard();
  } catch (error) {
    showError(error);
  }
}

async function handleMitarbeiterLogin(event) {
  event.preventDefault();
  try {
    await api('/api/login/worker', {
      method: 'POST',
      body: JSON.stringify({
        code: document.getElementById('login-firmencode').value.trim().toUpperCase(),
        email: document.getElementById('login-worker-email').value.trim(),
        pin: document.getElementById('login-worker-pin').value
      })
    });
    await stopCompanyQrScanner();
    closeModal('modal-mitarbeiter-login');
    await loadDashboard();
  } catch (error) {
    showError(error);
  }
}

function localDateString(date = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function localTimeString() {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Berlin',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(new Date());
}

function isShiftUpcoming(shift) {
  const today = localDateString();
  return shift.date > today || (shift.date === today && shift.startTime > localTimeString());
}

function updateShiftStartMinimum() {
  const date = document.getElementById('shift-date').value;
  document.getElementById('shift-start').min = date === localDateString() ? localTimeString() : '00:00';
}

function shiftDate(date, days) {
  const result = new Date(`${date}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

function getMonday(dateString = localDateString()) {
  const date = new Date(`${dateString}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

function formatMinutes(minutes) {
  const sign = minutes < 0 ? '−' : '+';
  const absolute = Math.abs(minutes);
  return `${sign}${Math.floor(absolute / 60)}:${String(absolute % 60).padStart(2, '0')}`;
}

function formatDate(date) {
  return new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${date}T00:00:00.000Z`));
}

async function loadDashboard() {
  currentSession = await api('/api/session');
  company = await api(`/api/company/${encodeURIComponent(currentSession.companyCode)}`);
  if (!scheduleWeekStart) scheduleWeekStart = getMonday();
  await refreshWorkspaceData();
  renderDashboard();
}

async function refreshWorkspaceData() {
  const weekEnd = shiftDate(scheduleWeekStart, 6);
  const today = localDateString();
  const monthStart = `${today.slice(0, 7)}-01`;
  const query = `from=${encodeURIComponent(scheduleWeekStart)}&to=${encodeURIComponent(weekEnd)}`;
  const [schedule, absences, balance] = await Promise.all([
    api(`/api/schedule?${query}`),
    api('/api/absences'),
    api(`/api/hour-balance?from=${encodeURIComponent(monthStart)}&to=${encodeURIComponent(today)}`)
  ]);
  scheduleData = schedule;
  absenceData = absences.absences;
  balanceData = balance;
}

function renderDashboard() {
  if (!currentSession || !company) return;
  document.getElementById('app-dashboard').classList.remove('hidden');
  document.getElementById('dash-company-name').innerText = company.name;
  document.getElementById('dash-firmcode-badge').innerText = `Code: ${company.code}`;

  const workerView = document.getElementById('dash-mitarbeiter-view');
  const chefView = document.getElementById('dash-chef-view');
  const badge = document.getElementById('dash-user-badge');
  if (currentSession.role === 'chef') {
    badge.innerText = 'Inhaber';
    chefView.classList.remove('hidden');
    workerView.classList.add('hidden');
    renderChefView(company);
  } else {
    badge.innerText = `Mitarbeiter: ${currentSession.userName}`;
    chefView.classList.add('hidden');
    workerView.classList.remove('hidden');
    document.getElementById('dash-project-select').innerHTML = company.projects.map(project =>
      `<option value="${Number(project.id)}">${escapeHtml(project.name)}</option>`
    ).join('');
  }
  renderWorkspace();
  renderCompanyLogs(company);
  lucide.createIcons();
}

function renderWorkspace() {
  const isChef = currentSession.role === 'chef';
  const workerOptions = company.workers.map(worker =>
    `<option value="${Number(worker.id)}">${escapeHtml(worker.name)}${worker.department ? ` · ${escapeHtml(worker.department)}` : ''}</option>`
  ).join('');
  const shiftWorker = document.getElementById('shift-worker');
  const sickWorker = document.getElementById('sick-worker');
  shiftWorker.innerHTML = workerOptions || '<option value="">Zuerst Mitarbeiter anlegen</option>';
  sickWorker.innerHTML = workerOptions || '<option value="">Zuerst Mitarbeiter anlegen</option>';
  document.getElementById('schedule-form').classList.toggle('hidden', !isChef);
  document.getElementById('sickness-form').classList.toggle('hidden', !isChef);
  document.getElementById('absence-request-form').classList.toggle('hidden', isChef);

  const today = localDateString();
  document.getElementById('shift-date').min = today;
  document.getElementById('shift-date').value ||= today;
  updateShiftStartMinimum();
  document.getElementById('absence-start').min = shiftDate(today, 1);
  document.getElementById('absence-end').min = shiftDate(today, 1);
  document.getElementById('sick-start').max = today;
  document.getElementById('sick-end').max = today;
  document.getElementById('sick-start').value ||= today;
  document.getElementById('sick-end').value ||= today;

  const weekEnd = shiftDate(scheduleWeekStart, 6);
  document.getElementById('schedule-range').innerText = `${formatDate(scheduleWeekStart)} – ${formatDate(weekEnd)}`;
  document.getElementById('schedule-list').innerHTML = scheduleData.shifts.length
    ? scheduleData.shifts.map(shift => `
      <div class="p-3 bg-slate-50 rounded-xl border border-slate-200 flex flex-wrap justify-between gap-2">
        <div>
          <div class="font-bold text-slate-800">${escapeHtml(shift.workerName)} · ${escapeHtml(formatDate(shift.date))}</div>
          <div class="text-slate-600">${escapeHtml(shift.startTime)}–${escapeHtml(shift.endTime)} · Pause ${Number(shift.breakMins)} Min.${shift.title ? ` · ${escapeHtml(shift.title)}` : ''}</div>
          ${shift.location ? `<div class="text-slate-500">${escapeHtml(shift.location)}</div>` : ''}
        </div>
        ${isChef && isShiftUpcoming(shift) ? `
          <div class="self-start flex gap-3">
            <button data-action="edit-shift" data-id="${Number(shift.id)}" class="text-slate-700 font-bold">Bearbeiten</button>
            <button data-action="delete-shift" data-id="${Number(shift.id)}" class="text-red-600 font-bold">Löschen</button>
          </div>
        ` : ''}
      </div>
    `).join('')
    : '<div class="text-slate-400 py-2">Für diese Woche sind keine Dienste geplant.</div>';

  const statusLabels = { pending: 'Offen', approved: 'Genehmigt', rejected: 'Abgelehnt', reported: 'Erfasst' };
  const typeLabels = { sick: 'Krankmeldung', vacation: 'Urlaub', day_off: 'Freier Tag' };
  document.getElementById('absence-list').innerHTML = absenceData.length
    ? absenceData.map(absence => `
      <div class="p-3 bg-slate-50 rounded-xl border border-slate-200">
        <div class="flex flex-wrap justify-between gap-1">
          <strong>${escapeHtml(typeLabels[absence.type] || absence.type)}${isChef ? ` · ${escapeHtml(absence.workerName)}` : ''}</strong>
          <span class="font-bold ${absence.status === 'approved' || absence.status === 'reported' ? 'text-emerald-700' : absence.status === 'rejected' ? 'text-red-600' : 'text-amber-700'}">${escapeHtml(statusLabels[absence.status] || absence.status)}</span>
        </div>
        <div class="text-slate-600">${escapeHtml(formatDate(absence.startDate))} – ${escapeHtml(formatDate(absence.endDate))}</div>
        ${absence.createdByName ? `<div class="text-slate-400">Erfasst von ${escapeHtml(absence.createdByName)}</div>` : ''}
        ${isChef && absence.status === 'pending' ? `
          <div class="flex gap-2 mt-2">
            <button data-action="absence-decision" data-id="${Number(absence.id)}" data-status="approved" class="px-3 py-1.5 bg-emerald-600 text-white font-bold rounded-lg">Genehmigen</button>
            <button data-action="absence-decision" data-id="${Number(absence.id)}" data-status="rejected" class="px-3 py-1.5 bg-slate-200 text-slate-700 font-bold rounded-lg">Ablehnen</button>
          </div>
        ` : ''}
      </div>
    `).join('')
    : '<div class="text-slate-400">Keine Abwesenheiten vorhanden.</div>';

  document.getElementById('hour-balance-list').innerHTML = balanceData.workers.length
    ? balanceData.workers.map(worker => `
      <div class="p-3 bg-slate-50 rounded-xl border border-slate-200 flex justify-between items-center gap-3">
        <div><div class="font-bold text-slate-800">${escapeHtml(worker.name)}</div><div class="text-slate-500">${Math.floor(Number(worker.creditedMinutes || 0) / 60)} gutgeschriebene Std. im Monat</div></div>
        <div class="font-mono font-black ${worker.balanceMinutes < 0 ? 'text-red-600' : 'text-emerald-700'}">${escapeHtml(formatMinutes(Number(worker.balanceMinutes || 0)))} Std.</div>
      </div>
    `).join('')
    : '<div class="text-slate-400">Noch keine Stundenkonto-Daten für diesen Monat.</div>';
  const unassignedLogCount = Number(balanceData.unassignedLogCount || 0);
  const balanceWarning = document.getElementById('hour-balance-warning');
  balanceWarning.classList.toggle('hidden', !isChef || unassignedLogCount === 0);
  balanceWarning.innerText = unassignedLogCount
    ? `${unassignedLogCount} ältere Zeiteinträge konnten keiner Person eindeutig zugeordnet werden und sind nicht im Stundenkonto enthalten.`
    : '';
}

function renderChefView(data) {
  document.getElementById('dash-worker-list').innerHTML = data.workers.length
    ? data.workers.map(worker => `
      <div class="flex justify-between items-center p-2.5 bg-slate-50 rounded-xl border border-slate-200">
        <div><div class="font-bold text-slate-800">${escapeHtml(worker.name)}</div><div class="text-slate-500">${escapeHtml(worker.email)}</div></div>
        <span class="font-mono bg-emerald-100 text-emerald-700 font-bold px-2 py-0.5 rounded">PIN sicher gespeichert</span>
      </div>
    `).join('')
    : '<div class="text-slate-400">Keine Mitarbeiter vorhanden.</div>';

  document.getElementById('dash-tickets-list').innerHTML = data.tickets.length
    ? data.tickets.map(ticket => `
      <div class="p-3 bg-slate-50 rounded-xl border border-slate-200">
        <div class="flex justify-between font-bold text-slate-800"><span>${escapeHtml(ticket.subject)}</span><span class="text-[10px] text-slate-400">${escapeHtml(ticket.date)}</span></div>
        <p class="text-slate-600 text-xs mt-1">${escapeHtml(ticket.message)}</p>
        <div class="text-[10px] text-red-600 font-bold mt-1">Von: ${escapeHtml(ticket.worker)}</div>
      </div>
    `).join('')
    : '<div class="text-slate-400">Keine Support-Tickets.</div>';
}

async function addWorkerToCompany() {
  const nameInput = document.getElementById('add-worker-name');
  const emailInput = document.getElementById('add-worker-email');
  const pinInput = document.getElementById('add-worker-pin');
  try {
    await api('/api/company/worker', {
      method: 'POST',
      body: JSON.stringify({
        name: nameInput.value.trim(),
        email: emailInput.value.trim(),
        pin: pinInput.value,
        department: document.getElementById('add-worker-department').value.trim()
      })
    });
    nameInput.value = '';
    emailInput.value = '';
    pinInput.value = '';
    document.getElementById('add-worker-department').value = '';
    await loadDashboard();
  } catch (error) {
    showError(error);
  }
}

async function addShift(event) {
  event.preventDefault();
  const shiftId = document.getElementById('shift-edit-id').value;
  try {
    await api(shiftId ? `/api/schedule/${Number(shiftId)}` : '/api/schedule', {
      method: shiftId ? 'PUT' : 'POST',
      body: JSON.stringify({
        workerId: Number(document.getElementById('shift-worker').value),
        date: document.getElementById('shift-date').value,
        startTime: document.getElementById('shift-start').value,
        endTime: document.getElementById('shift-end').value,
        breakMins: Number(document.getElementById('shift-break').value),
        title: document.getElementById('shift-title').value.trim(),
        location: document.getElementById('shift-location').value.trim()
      })
    });
    event.target.reset();
    document.getElementById('shift-edit-id').value = '';
    document.getElementById('shift-date').value = localDateString();
    document.getElementById('schedule-form-title').innerText = 'Einsatz planen';
    event.target.querySelector('button[type="submit"]').innerText = 'Dienst eintragen';
    event.target.querySelector('[data-action="cancel-shift-edit"]').classList.add('hidden');
    await loadDashboard();
  } catch (error) {
    showError(error);
  }
}

function editShift(button) {
  const shift = scheduleData.shifts.find(item => item.id === Number(button.dataset.id));
  if (!shift || !isShiftUpcoming(shift)) return;
  document.getElementById('shift-edit-id').value = String(shift.id);
  document.getElementById('shift-worker').value = String(shift.workerId);
  document.getElementById('shift-date').value = shift.date;
  updateShiftStartMinimum();
  document.getElementById('shift-start').value = shift.startTime;
  document.getElementById('shift-end').value = shift.endTime;
  document.getElementById('shift-break').value = String(shift.breakMins);
  document.getElementById('shift-title').value = shift.title;
  document.getElementById('shift-location').value = shift.location;
  document.getElementById('schedule-form-title').innerText = 'Dienst bearbeiten';
  document.querySelector('#schedule-form button[type="submit"]').innerText = 'Änderungen speichern';
  document.querySelector('#schedule-form [data-action="cancel-shift-edit"]').classList.remove('hidden');
  document.getElementById('schedule-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function cancelShiftEdit() {
  const form = document.getElementById('schedule-form');
  form.reset();
  document.getElementById('shift-edit-id').value = '';
  document.getElementById('shift-date').value = localDateString();
  updateShiftStartMinimum();
  document.getElementById('schedule-form-title').innerText = 'Einsatz planen';
  form.querySelector('button[type="submit"]').innerText = 'Dienst eintragen';
  form.querySelector('[data-action="cancel-shift-edit"]').classList.add('hidden');
}

async function requestAbsence(event) {
  event.preventDefault();
  try {
    await api('/api/absences', {
      method: 'POST',
      body: JSON.stringify({
        type: document.getElementById('absence-type').value,
        startDate: document.getElementById('absence-start').value,
        endDate: document.getElementById('absence-end').value
      })
    });
    event.target.reset();
    await loadDashboard();
  } catch (error) {
    showError(error);
  }
}

async function reportSickness(event) {
  event.preventDefault();
  try {
    await api('/api/absences/sickness', {
      method: 'POST',
      body: JSON.stringify({
        workerId: Number(document.getElementById('sick-worker').value),
        startDate: document.getElementById('sick-start').value,
        endDate: document.getElementById('sick-end').value
      })
    });
    event.target.reset();
    await loadDashboard();
  } catch (error) {
    showError(error);
  }
}

async function decideAbsence(button) {
  try {
    await api(`/api/absences/${Number(button.dataset.id)}/decision`, {
      method: 'PATCH',
      body: JSON.stringify({ status: button.dataset.status })
    });
    await loadDashboard();
  } catch (error) {
    showError(error);
  }
}

async function deleteShift(button) {
  try {
    await api(`/api/schedule/${Number(button.dataset.id)}`, { method: 'DELETE', body: '{}' });
    await loadDashboard();
  } catch (error) {
    showError(error);
  }
}

async function changeScheduleWeek(offset) {
  scheduleWeekStart = shiftDate(scheduleWeekStart, offset * 7);
  try {
    await refreshWorkspaceData();
    renderWorkspace();
    lucide.createIcons();
  } catch (error) {
    showError(error);
  }
}

async function stopCompanyQrScanner() {
  if (!companyQrScanner) return;
  const scanner = companyQrScanner;
  companyQrScanner = null;
  try {
    await scanner.stop();
    scanner.clear();
  } catch (error) {
    document.getElementById('qr-reader-status').innerText = 'Der Scanner konnte nicht ordnungsgemäß beendet werden.';
  }
}

async function startCompanyQrScanner() {
  const panel = document.getElementById('qr-reader-panel');
  const status = document.getElementById('qr-reader-status');
  panel.classList.remove('hidden');
  if (!window.isSecureContext) {
    status.innerText = 'Der QR-Scanner benötigt HTTPS. Alternativ können Sie den Firmen-Code manuell eingeben.';
    return;
  }
  try {
    await loadQrLibrary();
    companyQrScanner = new Html5Qrcode('qr-reader');
    await companyQrScanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 220, height: 220 } },
      async decodedText => {
        const code = decodedText.trim().toUpperCase();
        if (!/^ET-(?:[A-F0-9]{32}|\d{4})$/.test(code)) {
          status.innerText = 'Dieser QR-Code enthält keinen gültigen EinsatzTakt-Firmen-Code.';
          return;
        }
        document.getElementById('login-firmencode').value = code;
        status.innerText = 'Firmen-Code erkannt.';
        await stopCompanyQrScanner();
        panel.classList.add('hidden');
      },
      () => {}
    );
    status.innerText = 'QR-Code der Firma in den Rahmen halten.';
  } catch (error) {
    companyQrScanner = null;
    status.innerText = error instanceof Error
      ? `${error.message} Bitte geben Sie den Firmen-Code manuell ein.`
      : 'Kamera nicht verfügbar. Bitte Berechtigung erteilen oder den Firmen-Code manuell eingeben.';
  }
}

async function submitWorkerTicket(event) {
  event.preventDefault();
  try {
    await api('/api/tickets', {
      method: 'POST',
      body: JSON.stringify({
        subject: document.getElementById('ticket-subject').value.trim(),
        message: document.getElementById('ticket-message').value.trim()
      })
    });
    alert('Ticket an Chef gesendet!');
    event.target.reset();
  } catch (error) {
    showError(error);
  }
}

function clockIn() {
  clockInTime = new Date();
  totalPauseMs = 0;
  isPaused = false;
  pauseStartTime = null;
  document.getElementById('dash-pause-timer').innerText = '00:00:00';
  currentGpsLocation = null;
  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(position => {
      currentGpsLocation = {
        lat: Number(position.coords.latitude.toFixed(5)),
        lng: Number(position.coords.longitude.toFixed(5))
      };
      document.getElementById('gps-status-indicator').classList.remove('hidden');
    }, () => {});
  }
  document.getElementById('btn-clock-in').disabled = true;
  document.getElementById('btn-pause').disabled = false;
  document.getElementById('btn-pause').classList.remove('opacity-50', 'cursor-not-allowed');
  document.getElementById('btn-clock-out').disabled = false;
  document.getElementById('btn-clock-out').classList.remove('opacity-50', 'cursor-not-allowed');
  updateTimer();
  timerInterval = setInterval(updateTimer, 1000);
}

function formatDuration(milliseconds) {
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function updateTimer() {
  if (!clockInTime) return;
  const currentPauseMs = totalPauseMs + (isPaused ? Date.now() - pauseStartTime.getTime() : 0);
  const elapsed = Math.max(0, Date.now() - clockInTime.getTime() - currentPauseMs);
  document.getElementById('dash-timer').innerText = formatDuration(elapsed);
  document.getElementById('dash-pause-timer').innerText = formatDuration(currentPauseMs);
}

function togglePause() {
  const buttonText = document.getElementById('btn-pause-text');
  const pauseButton = document.getElementById('btn-pause');
  if (!isPaused) {
    isPaused = true;
    pauseStartTime = new Date();
    buttonText.innerText = 'Pause beenden';
    pauseButton.classList.replace('bg-amber-500', 'bg-emerald-600');
    pauseButton.classList.replace('hover:bg-amber-600', 'hover:bg-emerald-700');
    document.getElementById('dash-timer-status').innerText = '⏸ PAUSE LÄUFT';
    updateTimer();
  } else {
    isPaused = false;
    totalPauseMs += Date.now() - pauseStartTime.getTime();
    pauseStartTime = null;
    buttonText.innerText = 'Pause starten';
    pauseButton.classList.replace('bg-emerald-600', 'bg-amber-500');
    pauseButton.classList.replace('hover:bg-emerald-700', 'hover:bg-amber-600');
    document.getElementById('dash-timer-status').innerText = 'Zeiterfassung läuft...';
    updateTimer();
  }
}

async function clockOut() {
  const button = document.getElementById('btn-clock-out');
  button.disabled = true;
  try {
    const pauseMs = totalPauseMs + (isPaused ? Date.now() - pauseStartTime.getTime() : 0);
    const hours = (Date.now() - clockInTime.getTime() - pauseMs) / 3600000;
    await api('/api/logs', {
      method: 'POST',
      body: JSON.stringify({
        projectId: Number(document.getElementById('dash-project-select').value),
        hours: Number(hours.toFixed(2)),
        pauseMins: Math.round(pauseMs / 60000),
        lat: currentGpsLocation?.lat ?? null,
        lng: currentGpsLocation?.lng ?? null
      })
    });
    clearInterval(timerInterval);
    clockInTime = null;
    pauseStartTime = null;
    document.getElementById('dash-pause-timer').innerText = formatDuration(pauseMs);
    totalPauseMs = 0;
    isPaused = false;
    currentGpsLocation = null;
    document.getElementById('dash-timer').innerText = '00:00:00';
    document.getElementById('dash-timer-status').innerText = 'Gespeichert!';
    document.getElementById('gps-status-indicator').classList.add('hidden');
    document.getElementById('btn-clock-in').disabled = false;
    document.getElementById('btn-pause').disabled = true;
    document.getElementById('btn-pause').classList.add('opacity-50', 'cursor-not-allowed');
    document.getElementById('btn-clock-out').classList.add('opacity-50', 'cursor-not-allowed');
    await loadDashboard();
  } catch (error) {
    showError(error);
    button.disabled = false;
  }
}

function renderCompanyLogs(data) {
  const details = document.getElementById('print-company-info');
  details.innerText = `Firma: ${data.name} | ${data.street || ''}, ${data.city || ''} | Code: ${data.code}`;
  document.getElementById('dash-logs-list').innerHTML = data.logs.length ? data.logs.map(log => {
    const hasGps = Number.isFinite(Number(log.lat)) && Number.isFinite(Number(log.lng));
    const gps = hasGps ? `${Number(log.lat)},${Number(log.lng)}` : '';
    return `
      <div class="p-3 bg-slate-50 rounded-xl border border-slate-200 flex justify-between items-center">
        <div>
          <div class="font-bold text-slate-800">${escapeHtml(log.project)}</div>
          <div class="text-slate-500">${escapeHtml(log.worker)} • ${escapeHtml(log.date)} ${log.pauseMins ? `• Pause: ${Number(log.pauseMins)} Min.` : ''}</div>
          ${hasGps ? `<a href="https://www.google.com/maps?q=${encodeURIComponent(gps)}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 text-[11px] text-red-600 hover:underline font-semibold mt-1"><i data-lucide="map-pin" class="w-3 h-3"></i> GPS: ${escapeHtml(log.lat)}, ${escapeHtml(log.lng)}</a>` : ''}
        </div>
        <div class="font-mono font-bold text-red-600 text-sm">${Number(log.hours).toFixed(2)} Std.</div>
      </div>
    `;
  }).join('') : '<div class="text-slate-400 text-center py-4">Keine Arbeitszeiten protokolliert</div>';
  lucide.createIcons();
}

function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function exportCompanyCSV() {
  if (!company) return;
  const rows = [
    ['Datum', 'Mitarbeiter', 'Projekt', 'Stunden', 'Pause_Minuten', 'GPS_Lat', 'GPS_Lng'],
    ...company.logs.map(log => [
      log.date, log.worker, log.project, log.hours, log.pauseMins || 0, log.lat || '', log.lng || ''
    ])
  ];
  const csv = rows.map(row => row.map(csvCell).join(';')).join('\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  link.download = `Zeiten_${company.code}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

async function logoutApp() {
  try {
    await api('/api/logout', { method: 'POST', body: '{}' });
    currentSession = null;
    company = null;
    document.getElementById('app-dashboard').classList.add('hidden');
  } catch (error) {
    showError(error);
  }
}

window.addEventListener('load', async () => {
  if (!window.location.hash) window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  const dateLabel = document.querySelector('[data-today-date]');
  if (dateLabel) {
    dateLabel.textContent = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: 'short' }).format(new Date());
  }
  lucide.createIcons();
  document.getElementById('contact-form').addEventListener('submit', handleContactSubmit);
  document.getElementById('newsletter-form').addEventListener('submit', handleNewsletterSubmit);
  document.getElementById('worker-login-form').addEventListener('submit', handleMitarbeiterLogin);
  document.getElementById('chef-login-form').addEventListener('submit', handleChefLogin);
  document.getElementById('register-company-form').addEventListener('submit', handleCompanyRegistration);
  document.getElementById('worker-ticket-form').addEventListener('submit', submitWorkerTicket);
  document.getElementById('schedule-form').addEventListener('submit', addShift);
  document.getElementById('shift-date').addEventListener('change', () => {
    updateShiftStartMinimum();
  });
  document.getElementById('absence-request-form').addEventListener('submit', requestAbsence);
  document.getElementById('sickness-form').addEventListener('submit', reportSickness);

  document.addEventListener('click', event => {
    const target = event.target.closest('[data-modal-open], [data-modal-close], [data-action]');
    if (!target) return;
    if (target.dataset.modalOpen) return openModal(target.dataset.modalOpen);
    if (target.dataset.modalClose) {
      if (target.dataset.modalClose === 'modal-mitarbeiter-login') stopCompanyQrScanner();
      return closeModal(target.dataset.modalClose);
    }
    const actions = {
      'copy-company-code': copyCompanyCode,
      'show-dashboard': async () => {
        closeModal('modal-reg-success');
        try {
          await loadDashboard();
        } catch (error) {
          showError(error);
        }
      },
      logout: logoutApp,
      'clock-in': clockIn,
      'clock-pause': togglePause,
      'clock-out': clockOut,
      'add-worker': addWorkerToCompany,
      'schedule-prev': () => changeScheduleWeek(-1),
      'schedule-next': () => changeScheduleWeek(1),
      'edit-shift': () => editShift(target),
      'absence-decision': () => decideAbsence(target),
      'delete-shift': () => deleteShift(target),
      'cancel-shift-edit': cancelShiftEdit,
      'scan-company-qr': startCompanyQrScanner,
      'stop-company-qr': stopCompanyQrScanner,
      print: () => window.print(),
      'export-csv': exportCompanyCSV
    };
    const action = actions[target.dataset.action];
    if (action) action();
  });

  try {
    await loadDashboard();
  } catch (error) {
    if (!/Nicht angemeldet|Bitte zuerst anmelden|Backend ist auf dieser Website noch nicht bereitgestellt/.test(error.message)) {
      showError(error);
    }
  }
});
