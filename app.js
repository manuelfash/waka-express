(() => {
  const soloFee = 3500;
  const localDateISO = (date = new Date()) => {
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  };
  const formatServiceDate = value => new Date(`${value}T00:00:00`).toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  let stores = [];
  let serviceAreas = [];
  let serviceAreaSchedules = [];
  let dateRunSlots = [];
  let orders = [];
  let runs = [];
  let riders = [];
  let dispatchConfig = { runDurationMinutes: 150, turnaroundMinutes: 30 };
  let currentUser = null;
  let currentStatus = 'All';
  let activityStatus = 'All';
  let currentView = 'customer';
  let mobileMoreOpen = false;
  let selectedRunId = null;
  let editingRiderId = null;
  let editingServiceAreaId = null;
  let toastTimer;
  const feeQuoteRequests = { delivery: 0, customer: 0 };
  let riderMap = null;
  let riderMapHasCentered = false;
  const riderMapMarkers = new Map();
  let locationPollTimer = null;
  let sharingRunId = null;
  let locationSendPending = false;
  let locationFixPending = false;
  let locationCleanupPending = false;
  let locationSendPromise = Promise.resolve();
  let lastLocationSentAt = 0;
  let locationSharingGeneration = 0;
  let locationSharingMessage = 'Your location is not being shared.';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  const formatMoney = amount => `₦${Number(amount || 0).toLocaleString('en-NG')}`;
  const storeFor = id => stores.find(store => store.id === id) || { name: 'Business customer', short: 'BC', color: 'green' };
  const activeRiders = () => riders.filter(rider => rider.active);
  const riderForOrder = order => riders.find(rider => rider.id === order.riderId) || riders.find(rider => rider.name === order.riderName);
  const timeOrder = value => {
    const [clock, meridian] = String(value).split(' ');
    let [hours, minutes] = clock.split(':').map(Number);
    if (meridian === 'PM' && hours !== 12) hours += 12;
    if (meridian === 'AM' && hours === 12) hours = 0;
    return hours * 60 + minutes;
  };
  const routeKey = order => order.runId;
  const riderConflictForRun = (riderId, serviceDate, time, currentRunId) => {
    const current = runs.find(run => run.id === currentRunId);
    if (!current) return null;
    const start = Date.parse(`${serviceDate}T00:00:00Z`) + timeOrder(time) * 60000;
    const end = start + Number(current.durationMinutes || dispatchConfig.runDurationMinutes) * 60000 + dispatchConfig.turnaroundMinutes * 60000;
    return runs.find(run => {
      if (run.id === currentRunId || run.riderId !== riderId || run.status === 'Completed') return false;
      const otherStart = Date.parse(`${run.serviceDate}T00:00:00Z`) + timeOrder(run.time) * 60000;
      const otherEnd = otherStart + Number(run.durationMinutes || dispatchConfig.runDurationMinutes) * 60000 + dispatchConfig.turnaroundMinutes * 60000;
      return start < otherEnd && otherStart < end;
    }) || null;
  };
  const paymentSatisfied = order => order.paymentStatus === 'Paid' || order.payer === 'recipient';
  const canDispatch = order => paymentSatisfied(order) && ['Scheduled', 'Awaiting pickup', 'At dispatch hub'].includes(order.status);
  const canAssignToRun = order => ['Scheduled', 'Awaiting pickup', 'Awaiting hub drop-off', 'At dispatch hub'].includes(order.status);
  const runsForDate = serviceDate => runs
    .filter(run => run.serviceDate === serviceDate)
    .sort((a, b) => timeOrder(a.time) - timeOrder(b.time) || a.zone.localeCompare(b.zone));
  const zoneColors = new Map([['Surulere', 'green'], ['Yaba', 'purple'], ['Ikeja', 'orange'], ['Lekki', 'blue'], ['Victoria Island', 'pink']]);
  const zoneColor = zone => zoneColors.get(zone) || 'green';
  const badge = status => `<span class="status-badge status-${status.toLowerCase().replaceAll(' ', '-')}">${escapeHtml(status)}</span>`;
  const initials = name => name.split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
  const statusAction = status => ({ Scheduled: 'Assign through route', 'Awaiting pickup': 'Assign through route', 'Awaiting hub drop-off': 'Confirm hub receipt', 'At dispatch hub': 'Ready for scheduled run', 'Rider assigned': 'Confirm pickup', 'Picked up': 'Mark in transit', 'In transit': 'Mark delivered', Delivered: 'Delivered' })[status] || 'Update parcel';
  const nextStatus = status => ({ Scheduled: 'Rider assigned', 'Awaiting pickup': 'Rider assigned', 'Awaiting hub drop-off': 'At dispatch hub', 'Rider assigned': 'Picked up', 'Picked up': 'In transit', 'In transit': 'Delivered' })[status] || status;
  const requiresRouteAssignment = order => ['Scheduled', 'Awaiting pickup', 'At dispatch hub'].includes(order.status);
  const canAdminUpdate = order => order.status !== 'Delivered' && !requiresRouteAssignment(order) && (paymentSatisfied(order) || order.status === 'Awaiting hub drop-off');
  function showToast(message) {
    const toast = $('#toast');
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2700);
  }

  function setLocationSharingMessage(message) {
    locationSharingMessage = message;
    const status = $('#riderLocationStatus');
    if (status) status.textContent = message;
  }

  async function stopLocationSharing(message = 'Your location is not being shared.', clearSavedLocation = true) {
    if (locationCleanupPending) return;
    locationCleanupPending = true;
    if (locationPollTimer !== null) window.clearInterval(locationPollTimer);
    locationPollTimer = null;
    locationSharingGeneration += 1;
    locationFixPending = false;
    sharingRunId = null;
    setLocationSharingMessage(message);
    const button = $('#riderLocationButton');
    if (button) button.textContent = 'Share my location';
    if (clearSavedLocation && currentUser?.role === 'rider') {
      try {
        await locationSendPromise;
        await apiRequest('/api/rider/location', { method: 'DELETE' });
      } catch (error) {
        setLocationSharingMessage(`Sharing stopped, but the last location could not be cleared: ${error.message}`);
      }
    }
    locationCleanupPending = false;
    const activeRun = runs.find(run => run.riderId === $('#riderSelect').value && run.status === 'In progress');
    if (button) button.disabled = !activeRun || !navigator.geolocation;
  }

  async function sendRiderLocation(position, generation) {
    if (locationPollTimer === null || generation !== locationSharingGeneration || locationSendPending || document.visibilityState !== 'visible') return;
    if (Date.now() - lastLocationSentAt < 8000) return;
    locationSendPending = true;
    locationSendPromise = (async () => {
      try {
        await apiRequest('/api/rider/location', {
          method: 'POST',
          body: JSON.stringify({
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracy: position.coords.accuracy
          })
        });
        if (generation === locationSharingGeneration) {
          lastLocationSentAt = Date.now();
          setLocationSharingMessage(`Sharing with dispatch · updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
        }
      } catch (error) {
        if (generation === locationSharingGeneration) setLocationSharingMessage(`Location update failed: ${error.message}`);
      } finally {
        locationSendPending = false;
      }
    })();
    await locationSendPromise;
  }

  function reportLocationError(error, generation) {
    if (generation !== locationSharingGeneration) return;
    const messages = {
      1: 'Location permission was denied. Allow location access in your device settings.',
      2: 'Your location is currently unavailable. Check GPS and try again.',
      3: 'GPS took too long to respond. Keep the app open and try again.'
    };
    if (error.code === 1) {
      void stopLocationSharing(messages[error.code]);
    } else {
      setLocationSharingMessage(messages[error.code] || `Unable to read your location: ${error.message}`);
    }
  }

  function requestRiderLocation(generation) {
    if (locationPollTimer === null || generation !== locationSharingGeneration || locationFixPending || document.visibilityState !== 'visible') return;
    locationFixPending = true;
    try {
      navigator.geolocation.getCurrentPosition(
        position => {
          if (generation !== locationSharingGeneration) return;
          locationFixPending = false;
          void sendRiderLocation(position, generation);
        },
        error => {
          if (generation !== locationSharingGeneration) return;
          locationFixPending = false;
          reportLocationError(error, generation);
        },
        { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
      );
    } catch (error) {
      if (generation !== locationSharingGeneration) return;
      locationFixPending = false;
      setLocationSharingMessage(`Unable to read your location: ${error.message}`);
    }
  }

  function startLocationSharing(run) {
    if (locationCleanupPending) return;
    if (!navigator.geolocation) {
      setLocationSharingMessage('This device does not support location sharing.');
      return;
    }
    sharingRunId = run.id;
    lastLocationSentAt = 0;
    setLocationSharingMessage('Waiting for GPS location permission…');
    $('#riderLocationButton').textContent = 'Stop sharing';
    try {
      const generation = ++locationSharingGeneration;
      locationPollTimer = window.setInterval(() => requestRiderLocation(generation), 10000);
      requestRiderLocation(generation);
    } catch (error) {
      locationPollTimer = null;
      sharingRunId = null;
      setLocationSharingMessage(`Unable to start location sharing: ${error.message}`);
      $('#riderLocationButton').textContent = 'Share my location';
    }
  }

  function renderLocationSharing(activeRun) {
    const card = $('#riderLocationShare');
    const button = $('#riderLocationButton');
    if (!card || !button) return;
    card.classList.toggle('hidden', !activeRun);
    button.disabled = !activeRun || !navigator.geolocation || locationCleanupPending;
    button.textContent = locationPollTimer === null ? 'Share my location' : 'Stop sharing';
    if (!navigator.geolocation && activeRun) {
      locationSharingMessage = 'Location is unavailable. Use HTTPS and allow location access in your browser.';
    }
    $('#riderLocationStatus').textContent = locationSharingMessage;
    if (locationPollTimer !== null && (!activeRun || activeRun.id !== sharingRunId)) {
      void stopLocationSharing('Sharing stopped because there is no active run.');
    }
  }

  function initializeRiderMap() {
    const status = $('#riderMapStatus');
    if (riderMap) return riderMap;
    if (!window.L) {
      status.textContent = 'The map library could not be loaded. Check your internet connection and reload.';
      return null;
    }
    riderMap = window.L.map('riderLiveMap').setView([6.5244, 3.3792], 11);
    window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(riderMap);
    return riderMap;
  }

  async function refreshRiderLocations() {
    if (currentUser?.role !== 'admin' || currentView !== 'overview' || document.visibilityState !== 'visible') return;
    const map = initializeRiderMap();
    if (!map) return;
    const status = $('#riderMapStatus');
    try {
      const { locations } = await apiRequest('/api/rider-locations');
      const currentIds = new Set(locations.map(location => location.riderId));
      for (const [riderId, marker] of riderMapMarkers) {
        if (!currentIds.has(riderId)) {
          marker.remove();
          riderMapMarkers.delete(riderId);
        }
      }
      for (const location of locations) {
        const position = [location.latitude, location.longitude];
        const updated = new Date(location.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const accuracy = location.accuracyMeters === null ? '' : `<br>Accuracy ±${Math.round(location.accuracyMeters)} m`;
        const popup = `<strong>${escapeHtml(location.riderName)}</strong><br>${escapeHtml(location.zone)} · ${escapeHtml(location.departureTime)}<br>Updated ${escapeHtml(updated)}${accuracy}`;
        const marker = riderMapMarkers.get(location.riderId);
        if (marker) {
          marker.setLatLng(position).setPopupContent(popup);
        } else {
          riderMapMarkers.set(location.riderId, window.L.marker(position).addTo(map).bindPopup(popup));
        }
      }
      if (!locations.length) {
        riderMapHasCentered = false;
        status.textContent = 'No riders are currently sharing during an active run.';
      } else {
        status.textContent = `${locations.length} active ${locations.length === 1 ? 'rider' : 'riders'} · updates every 10 seconds while the rider app is open.`;
        if (!riderMapHasCentered && riderMapMarkers.size === 1) {
          map.setView([locations[0].latitude, locations[0].longitude], 14);
          riderMapHasCentered = true;
        } else if (!riderMapHasCentered) {
          map.fitBounds(window.L.featureGroup([...riderMapMarkers.values()]).getBounds().pad(0.18), { maxZoom: 14 });
          riderMapHasCentered = true;
        }
      }
    } catch (error) {
      status.textContent = `Unable to refresh rider locations: ${error.message}`;
    }
  }

  function toggleLocationSharing() {
    if (locationCleanupPending) return;
    if (locationPollTimer !== null) {
      void stopLocationSharing();
      return;
    }
    const riderId = $('#riderSelect').value;
    const run = runs.find(item => item.riderId === riderId && item.status === 'In progress');
    if (!run) {
      setLocationSharingMessage('Location sharing is available only during an in-progress run.');
      return;
    }
    startLocationSharing(run);
  }

  async function apiRequest(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error?.message || `Request failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function showAuthGate() {
    $('#authGate').classList.remove('hidden');
    $('#appShell').classList.add('hidden');
    currentUser = null;
    stores = [];
    serviceAreas = [];
    serviceAreaSchedules = [];
    dateRunSlots = [];
    orders = [];
    runs = [];
    riders = [];
  }

  function applyUser(user) {
    currentUser = user;
    $('#authGate').classList.add('hidden');
    $('#appShell').classList.remove('hidden');
    $('#sidebarUserName').textContent = user.name;
    $('#sidebarUserEmail').textContent = user.email;
    $('#topAvatar').textContent = initials(user.name).slice(0, 1) || 'W';
    const admin = user.role === 'admin';
    $$('[data-view]').forEach(item => {
      item.classList.toggle('hidden', !admin && item.dataset.view !== user.role);
    });
    $$('.admin-only').forEach(item => item.classList.toggle('hidden', !admin));
  }

  async function refreshState(showErrors = true) {
    try {
      const state = await apiRequest('/api/state');
      stores = state.stores || [];
      serviceAreas = state.serviceAreas || [];
      serviceAreaSchedules = state.serviceAreaSchedules || [];
      dateRunSlots = state.dateRunSlots || [];
      riders = state.riders || [];
      orders = state.orders || [];
      runs = state.runs || [];
      dispatchConfig = state.dispatchConfig || dispatchConfig;
      render();
      return true;
    } catch (error) {
      if (error.status === 401) showAuthGate();
      if (showErrors) showToast(error.message);
      return false;
    }
  }

  async function signOut() {
    try {
      if (currentUser?.role === 'rider') await stopLocationSharing('Your location is no longer being shared.');
      await apiRequest('/api/auth/logout', { method: 'POST' });
      showAuthGate();
    } catch (error) {
      if (error.status === 401) showAuthGate();
      else showToast(`Could not securely sign out: ${error.message}`);
    }
  }

  function runRiderPicker(order) {
    const available = activeRiders().filter(rider => !riderConflictForRun(rider.id, order.serviceDate, order.time, order.runId));
    if (!available.length) return '<span>No riders are available for this run.</span>';
    const options = available.map(rider => `<option value="${escapeHtml(rider.id)}">${escapeHtml(rider.name)}</option>`).join('');
    return `<div class="delivery-rider-assignment"><select class="route-rider-select delivery-rider-select" data-assignment-order="${escapeHtml(order.id)}" aria-label="Choose a rider for ${escapeHtml(order.id)}"><option value="">Choose rider</option>${options}</select><button type="button" class="secondary-button" data-assign-delivery-run="${escapeHtml(order.runId)}" data-assignment-order="${escapeHtml(order.id)}">Assign</button><small>Applies to all parcels in this run.</small></div>`;
  }

  function orderRow(order, includeRecipient = false) {
    const store = storeFor(order.storeId);
    const riderCell = order.riderName
      ? `<span>${escapeHtml(order.riderName)}</span>`
      : currentUser?.role === 'admin' && canAssignToRun(order)
      ? includeRecipient
        ? runRiderPicker(order)
        : `<button type="button" class="text-button" data-assign-run="${escapeHtml(order.runId)}">Assign in Runs →</button>`
      : '<span>Not assigned</span>';
    return `<tr>
      <td><span class="parcel-id">${escapeHtml(order.id)}</span><span class="parcel-item">${escapeHtml(order.item)}</span></td>
      <td><span class="store-cell"><span class="store-mark ${escapeHtml(store.color)}">${escapeHtml(store.short)}</span><span class="store-name">${escapeHtml(store.name)}</span></span></td>
      ${includeRecipient ? `<td><span class="recipient-name">${escapeHtml(order.recipient)}</span><span class="recipient-phone">${escapeHtml(order.phone)}</span></td>` : ''}
      <td><span>${escapeHtml(order.address || order.zone)}</span></td>
      <td><span class="route-cell">${escapeHtml(formatServiceDate(order.serviceDate))}<span> · ${escapeHtml(order.time)} · ${escapeHtml(order.zone)}</span></span></td>
      <td>${riderCell}</td>
      <td><span class="fee-cell">${formatMoney(order.fee)}</span></td>
      <td>${order.payer === 'recipient' ? '<span class="payment-pending-button">Pay on receipt</span>' : order.paymentStatus === 'Paid' ? '<span class="payment-badge">Paid</span>' : '<span class="payment-pending-button">Payment pending</span>'}</td>
      <td>${badge(order.status)}</td>
      <td><button class="row-menu" data-update-status="${escapeHtml(order.id)}" aria-label="${statusAction(order.status)}" title="${statusAction(order.status)}" ${canAdminUpdate(order) ? '' : 'disabled'}>···</button></td>
    </tr>`;
  }

  function orderCard(order, includeRecipient = false) {
    const store = storeFor(order.storeId);
    const phone = String(order.phone || '').replace(/[^\d+]/g, '');
    const payment = order.payer === 'recipient' ? 'Pay on receipt' : order.paymentStatus === 'Paid' ? 'Paid' : 'Payment pending';
    const assignFromDeliveries = currentUser?.role === 'admin' && includeRecipient && !order.riderName && canAssignToRun(order);
    const statusControl = currentUser?.role === 'admin' && canAdminUpdate(order)
      ? `<button class="primary-button mobile-parcel-action" data-update-status="${escapeHtml(order.id)}">${escapeHtml(statusAction(order.status))} <span>→</span></button>`
      : assignFromDeliveries
      ? runRiderPicker(order)
      : currentUser?.role === 'admin' && !order.riderName && canAssignToRun(order)
      ? `<button type="button" class="primary-button mobile-parcel-action" data-assign-run="${escapeHtml(order.runId)}">Assign rider in Runs <span>→</span></button><span class="mobile-parcel-note">Assignment does not dispatch a parcel; payment is still required.</span>`
      : currentUser?.role === 'admin' && order.riderName && canAssignToRun(order)
      ? `<span class="mobile-parcel-note">Assigned to ${escapeHtml(order.riderName)} through this run.</span>`
      : order.status === 'Delivered'
      ? '<span class="mobile-parcel-note completed">Delivery complete</span>'
      : '<span class="mobile-parcel-note">Payment must be verified before dispatch</span>';
    return `<article class="mobile-parcel-card"><div class="mobile-parcel-top"><div><strong>${escapeHtml(order.id)}${order.createdVia === 'whatsapp' ? '<small class="source-pill">WhatsApp</small>' : ''}</strong><span>${escapeHtml(order.item)}</span></div>${badge(order.status)}</div><div class="mobile-parcel-business"><span class="store-mark ${escapeHtml(store.color)}">${escapeHtml(store.short)}</span><strong>${escapeHtml(store.name)}</strong></div>    <div class="mobile-parcel-details"><div><small>DESTINATION</small><span>${escapeHtml(order.address || order.zone)}</span></div>${includeRecipient ? `<div><small>RECIPIENT</small><span>${escapeHtml(order.recipient)} · <a href="tel:${escapeHtml(phone)}">${escapeHtml(order.phone)}</a></span></div>` : ''}<div><small>ROUTE RUN</small><span>${escapeHtml(formatServiceDate(order.serviceDate))} · ${escapeHtml(order.zone)} · ${escapeHtml(order.time)}</span></div><div><small>ASSIGNED RIDER</small><span>${escapeHtml(order.riderName || 'Not assigned')}</span></div><div><small>FEE · PAYMENT</small><span>${formatMoney(order.fee)} · ${payment}</span></div></div><div class="mobile-parcel-actions">${statusControl}</div></article>`;
  }

  function runCard(run) {
    const people = [...new Map(run.orders.map(order => [order.storeId, storeFor(order.storeId)])).values()];
    const count = run.orders.length;
    const max = 8;
    const dots = people.slice(0, 4).map(store => `<span class="mini-avatar" title="${escapeHtml(store.name)}">${escapeHtml(store.short.slice(0, 1))}</span>`).join('');
    const progress = Math.min(100, Math.round(count / max * 100));
    return `<article class="run-card" role="button" tabindex="0" data-open-run="${escapeHtml(run.id)}">
      <div class="run-top"><div class="zone-name"><span class="zone-dot ${zoneColor(run.zone)}"></span>${escapeHtml(run.zone)}</div><span class="run-time">${escapeHtml(run.time)} · ${escapeHtml(formatServiceDate(run.serviceDate))}</span></div>
      <p class="run-route">Computer Village <span>→</span> ${escapeHtml(run.zone)} axis</p>
      <div class="run-stats"><div class="run-parcels"><span class="parcel-stack">${dots}</span><span><strong>${count}</strong> ${count === 1 ? 'parcel' : 'parcels'}</span></div><span class="run-occupancy">${escapeHtml(run.status)}</span></div>
      <div class="fill-track"><span style="width:${progress}%"></span></div>
    </article>`;
  }

  function renderOverview() {
    const todayOrders = orders.filter(order => order.serviceDate === localDateISO());
    const groups = runsForDate(localDateISO());
    const completed = todayOrders.filter(order => order.status === 'Delivered').length;
    const activeOrders = todayOrders.filter(order => order.status !== 'Delivered');
    const saving = todayOrders.length ? Math.round(todayOrders.reduce((sum, order) => sum + Math.max(0, soloFee - order.fee), 0) / todayOrders.length) : 0;
    $('#statParcels').textContent = todayOrders.length;
    const activeRuns = groups.filter(run => run.orders.some(order => order.status !== 'Delivered'));
    $('#statRuns').textContent = activeRuns.length;
    $('#statZones').textContent = new Set(activeRuns.map(run => run.zone)).size;
    $('#statSaving').textContent = formatMoney(saving);
    $('#statDelivered').textContent = `${todayOrders.length ? Math.round(completed / todayOrders.length * 100) : 0}%`;
    $('#statDeliveredCount').textContent = completed;
    $('#statTrend').textContent = `${Math.min(35, Math.max(0, Math.round(todayOrders.length * 2.3)))}%`;
    $('#deliveryNavCount').textContent = activeOrders.length;
    $('#overviewRuns').innerHTML = groups.slice(0, 3).map(runCard).join('') || '<div class="route-empty">No route runs yet. Add a delivery to get started.</div>';
    renderRiders();
    const visible = [...orders].sort((a, b) => b.createdAt - a.createdAt).filter(order => activityStatus === 'All' || order.status === activityStatus).slice(0, 5);
    $('#recentRows').innerHTML = visible.map(order => orderRow(order)).join('');
    $('#recentMobileCards').innerHTML = visible.map(order => orderCard(order)).join('');
    $('#activityCount').textContent = activityStatus === 'All' ? orders.length : orders.filter(order => order.status === activityStatus).length;
    $('#emptyRecent').classList.toggle('hidden', visible.length > 0);
  }

  function renderRiders() {
    const activeStatuses = ['Rider assigned', 'Picked up', 'In transit'];
    const monitored = new Map();
    runsForDate(localDateISO()).forEach(run => run.orders.filter(order => activeStatuses.includes(order.status)).forEach(order => {
      const rider = riderForOrder(order);
      if (!rider) return;
      const key = `${run.id}::${rider.id}`;
      if (!monitored.has(key)) monitored.set(key, { run, rider, orders: [] });
      monitored.get(key).orders.push(order);
    }));
    const activeRuns = [...monitored.values()];
    $('#riderGrid').innerHTML = activeRuns.length ? activeRuns.slice(0, 4).map(({ run, rider, orders: riderOrders }) => {
      const picked = riderOrders.some(order => ['Picked up', 'In transit'].includes(order.status));
      const riderStatus = picked ? 'Picking up / delivering' : 'Assigned · heading to pickup';
      const location = riderOrders.find(order => order.riderLocation)?.riderLocation || rider.location || 'Location unavailable';
      return `<article class="rider-card"><div class="rider-card-head"><span class="rider-avatar">${escapeHtml(rider.initials)}</span><div><strong>${escapeHtml(rider.name)}</strong><small>Bike rider · ${escapeHtml(run.zone)} run</small></div></div><div class="rider-location"><span>⌖</span><div><small>Last reported area</small><strong>${escapeHtml(location)}</strong></div></div><div class="rider-card-foot"><span>${escapeHtml(riderStatus)}</span><b>${riderOrders.length} ${riderOrders.length === 1 ? 'parcel' : 'parcels'}</b></div><div class="rider-card-note">${rider.active ? 'Available' : 'Unavailable for new runs'} · Live GPS is not connected</div></article>`;
    }).join('') : '<div class="route-empty">No active rider assignments. Assign a rider to a scheduled run to monitor progress here.</div>';
  }

  function renderRiderDirectory() {
    const active = activeRiders().length;
    const onRuns = riders.filter(rider => orders.some(order => riderForOrder(order)?.id === rider.id && order.status !== 'Delivered')).length;
    $('#riderTotal').textContent = riders.length;
    $('#activeRiderTotal').textContent = active;
    $('#ridersOnRuns').textContent = onRuns;
    $('#riderNavCount').textContent = active;
    $('#riderDirectory').innerHTML = riders.length ? [...riders].sort((a, b) => a.name.localeCompare(b.name)).map(rider => {
      const assigned = orders.filter(order => riderForOrder(order)?.id === rider.id && order.status !== 'Delivered').length;
      const phone = rider.phone ? `<a href="tel:${escapeHtml(rider.phone.replace(/[^\d+]/g, ''))}">${escapeHtml(rider.phone)}</a>` : '<span>Phone not added</span>';
      const registration = rider.bikeRegistration ? escapeHtml(rider.bikeRegistration) : 'Not recorded';
      return `<article class="managed-rider-card"><div class="managed-rider-head"><span class="rider-avatar">${escapeHtml(rider.initials)}</span><div class="managed-rider-name"><strong>${escapeHtml(rider.name)}</strong><span class="rider-availability ${rider.active ? 'available' : 'unavailable'}">${rider.active ? 'Available' : 'Unavailable'}</span></div></div><div class="managed-rider-details"><div><small>PHONE</small>${phone}</div><div><small>BIKE REGISTRATION</small><span>${registration}</span></div></div><div class="managed-rider-footer"><span>${assigned} active ${assigned === 1 ? 'parcel' : 'parcels'}</span><div class="managed-rider-actions"><button type="button" class="secondary-button" data-edit-rider="${escapeHtml(rider.id)}">Edit</button><button type="button" class="secondary-button" data-toggle-rider="${escapeHtml(rider.id)}">${rider.active ? 'Set unavailable' : 'Set available'}</button></div></div></article>`;
    }).join('') : '<div class="route-empty">No riders added yet. Add a rider to make them available for route assignment.</div>';
  }

  function populateCustomerAccounts() {
    const select = $('#customerBookingForm [name="store"]');
    const previous = select.value;
    select.innerHTML = stores.map(store => `<option value="${escapeHtml(store.id)}">${escapeHtml(store.name)}</option>`).join('');
    select.disabled = currentUser?.role === 'customer';
    if (currentUser?.role === 'customer') select.value = currentUser.storeId;
    if (stores.some(store => store.id === previous)) select.value = previous;
    if (currentUser?.role === 'customer') select.value = currentUser.storeId;
  }

  function populateServiceAreaOptions() {
    const activeAreas = serviceAreas.filter(area => area.active);
    [$('#customerBookingForm').elements.zone, $('#deliveryForm').elements.zone].forEach(select => {
      const previous = select.value;
      select.innerHTML = activeAreas.length
        ? activeAreas.map(area => `<option value="${escapeHtml(area.name)}">${escapeHtml(area.name)}</option>`).join('')
        : '<option value="" disabled selected>No service areas available</option>';
      select.disabled = !activeAreas.length;
      select.value = activeAreas.some(area => area.name === previous) ? previous : activeAreas[0]?.name || '';
    });
  }

  function syncDailyRouteOptions(form) {
    const select = form.elements.time;
    const previous = select.value;
    const serviceDate = form.elements.serviceDate.value || localDateISO();
    const now = new Date();
    const today = localDateISO(now);
    const currentMinute = now.getHours() * 60 + now.getMinutes();
    const area = serviceAreas.find(item => item.active && item.name === form.elements.zone.value);
    const weekday = new Date(`${serviceDate}T00:00:00Z`).getUTCDay();
    const weeklyTimes = area
      ? serviceAreaSchedules.filter(schedule => schedule.serviceAreaId === area.id && schedule.weekday === weekday).map(schedule => schedule.time)
      : [];
    const oneOffTimes = dateRunSlots.filter(slot => slot.serviceDate === serviceDate && slot.zone === form.elements.zone.value).map(slot => slot.time);
    const times = [...new Set([...weeklyTimes, ...oneOffTimes])]
      .sort((a, b) => timeOrder(a) - timeOrder(b))
      .filter(time => serviceDate > today || serviceDate === today && timeOrder(time) > currentMinute);
    select.innerHTML = times.length
      ? times.map(time => `<option value="${escapeHtml(time)}">${escapeHtml(time)}</option>`).join('')
      : '<option value="" disabled selected>No departures scheduled for this area and date</option>';
    select.value = times.includes(previous) ? previous : times[0] || '';
  }

  function updatePickupForm() {
    const form = $('#customerBookingForm');
    const selfDrop = form.elements.pickupMethod.value === 'Self drop-off';
    const addressField = $('#pickupAddressField');
    const addressInput = form.elements.pickupAddress;
    addressField.classList.toggle('hidden', selfDrop);
    addressInput.disabled = selfDrop;
    addressInput.required = !selfDrop;
  }

  function updatePayerForm() {
    const recipientPays = $('#customerBookingForm').elements.payer.value === 'recipient';
    $('#paymentMethodTitle').textContent = recipientPays ? 'Recipient pays on receipt' : 'Business pays now';
    $('#paymentMethodNote').textContent = recipientPays ? 'No upfront checkout required' : 'Secure checkout by Paystack';
    $('#payerHint').textContent = recipientPays
      ? 'The recipient pays the delivery fee when they receive the parcel.'
      : 'The fee is calculated by the server; dispatch starts after Paystack confirms payment.';
    $('#customerSubmitButton').innerHTML = recipientPays ? 'Request delivery <span>→</span>' : 'Book and pay <span>→</span>';
  }

  function renderCustomerBookings() {
    const selectedStore = $('#customerBookingForm [name="store"]').value;
    const accountOrders = [...orders].filter(order => order.storeId === selectedStore).sort((a, b) => b.createdAt - a.createdAt);
    $('#customerBookings').innerHTML = accountOrders.length ? accountOrders.map(order => {
      const riderNote = order.status === 'Awaiting hub drop-off'
        ? 'Drop your parcel at the Wakatrón dispatch hub'
        : order.status === 'At dispatch hub'
        ? 'Received at hub · awaiting the scheduled run'
        : order.status === 'Awaiting pickup' || order.status === 'Scheduled'
        ? 'Rider pickup will be assigned to the selected run'
        : `${order.riderName || 'Assigned rider'} · ${order.riderLocation || 'Location unavailable'}`;
      const paymentNote = order.payer === 'recipient' ? `${order.recipientPaymentCollected ? 'Collected' : 'Pay on receipt'} · ${formatMoney(order.fee)}` : order.paymentStatus === 'Paid' ? `Paid · ${formatMoney(order.fee)}` : `Payment pending · ${formatMoney(order.fee)}`;
      const payAction = order.payer === 'business' && order.paymentStatus !== 'Paid' ? `<button class="secondary-button" type="button" data-pay-order="${escapeHtml(order.id)}">Pay now · ${formatMoney(order.fee)}</button>` : '';
      return `<article class="customer-order-card"><div class="customer-order-main"><div><span class="parcel-id">${escapeHtml(order.id)}</span><span class="parcel-item">To ${escapeHtml(order.recipient)} · ${escapeHtml(order.item)}</span></div>${badge(order.status)}</div><div class="customer-order-details"><span>⌖ ${escapeHtml(formatServiceDate(order.serviceDate))} · ${escapeHtml(order.zone)} · ${escapeHtml(order.time)}</span><span>${escapeHtml(paymentNote)}</span>${payAction}</div><div class="customer-order-rider"><span>⌖</span><span>${escapeHtml(riderNote)}</span></div>${pinShare(order)}</article>`;
    }).join('') : '<div class="route-empty">No bookings on this business account yet. Book a pickup above to get started.</div>';
  }

  function populateRiderOptions() {
    const select = $('#riderSelect');
    const previous = select.value;
    if (currentUser?.role === 'rider') {
      select.innerHTML = riders.map(rider => `<option value="${escapeHtml(rider.id)}">${escapeHtml(rider.name)}</option>`).join('');
      select.value = riders[0]?.id || '';
      return;
    }
    const assignedIds = new Set(orders.filter(order => order.status !== 'Delivered').map(order => riderForOrder(order)?.id).filter(Boolean));
    const riderOptions = riders.filter(rider => rider.active || assignedIds.has(rider.id));
    select.innerHTML = riderOptions.length
      ? riderOptions.map(rider => `<option value="${escapeHtml(rider.id)}">${escapeHtml(rider.name)}${rider.active ? '' : ' · unavailable'}</option>`).join('')
      : '<option value="">No riders available</option>';
    select.value = riderOptions.some(rider => rider.id === previous) ? previous : riderOptions[0]?.id || '';
  }

  function renderRiderApp() {
    const riderId = $('#riderSelect').value;
    const activeRun = runs.find(run => run.riderId === riderId && run.status === 'In progress');
    renderLocationSharing(activeRun);
    const riderOrders = orders.filter(order => riderForOrder(order)?.id === riderId);
    const assigned = riderOrders.filter(order => order.status !== 'Delivered').sort((a, b) => a.serviceDate.localeCompare(b.serviceDate) || timeOrder(a.time) - timeOrder(b.time));
    const history = riderOrders.filter(order => order.status === 'Delivered').sort((a, b) => b.serviceDate.localeCompare(a.serviceDate) || timeOrder(b.time) - timeOrder(a.time));
    const today = localDateISO();
    const upcomingRuns = runs
      .filter(run => run.riderId === riderId && !run.orders.length && run.status !== 'Completed' && run.serviceDate > today)
      .sort((a, b) => a.serviceDate.localeCompare(b.serviceDate) || timeOrder(a.time) - timeOrder(b.time));
    $('#riderAppSummary').innerHTML = `<div><span class="rider-summary-count">${assigned.length}</span><span><strong>${assigned.length === 1 ? 'active stop' : 'active stops'}</strong><small>Assigned by Wakatrón dispatch</small></span></div>`;
    $('#riderAppJobs').innerHTML = assigned.length ? assigned.map((order, index) => {
      const store = storeFor(order.storeId);
      const pickup = order.pickupAddress || `${store.name} · Computer Village, Ikeja`;
      const pickupName = order.pickupMethod === 'Self drop-off' ? 'WAKA EXPRESS DISPATCH HUB' : store.name;
      const phone = String(order.phone || '').replace(/[^\d+]/g, '');
      const buttonText = paymentSatisfied(order)
        ? ({ 'Rider assigned': 'Mark picked up', 'Picked up': 'Start delivery', 'In transit': order.payer === 'recipient' ? `Confirm ${formatMoney(order.fee)} received & deliver` : 'Mark delivered' })[order.status]
        : null;
      const pickupMap = `https://www.openstreetmap.org/search?query=${encodeURIComponent(`${pickup}, Ikeja, Lagos, Nigeria`)}`;
      const dropoffMap = `https://www.openstreetmap.org/search?query=${encodeURIComponent(`${order.address}, ${order.zone}, Lagos, Nigeria`)}`;
      const riderAction = !paymentSatisfied(order)
        ? '<span class="rider-payment-note">Payment pending · dispatch updates are locked.</span>'
        : buttonText
        ? `<button class="primary-button rider-status-button" data-update-status="${escapeHtml(order.id)}" ${order.payer === 'recipient' && order.status === 'In transit' ? 'data-confirm-recipient-payment="true"' : ''}>${buttonText} <span>→</span></button>${order.payer === 'recipient' && order.status === 'In transit' ? '<small class="recipient-cod-note">Tap only after receiving the delivery fee.</small>' : ''}`
        : badge('Delivered');
      return `<article class="rider-job-card"><div class="rider-job-top"><div><span class="rider-job-number">STOP ${String(index + 1).padStart(2, '0')} · ${escapeHtml(formatServiceDate(order.serviceDate))} · ${escapeHtml(order.time)}</span><h2>${escapeHtml(order.id)}</h2></div>${badge(order.status)}</div><p class="rider-job-item">${escapeHtml(order.item)} <span>· ${escapeHtml(order.size)}</span></p><div class="rider-stop pickup"><span class="stop-marker">P</span><div><small>PICK UP FROM · ${escapeHtml(pickupName)}</small><strong>${escapeHtml(pickup)}</strong></div><a class="directions-button" href="${escapeHtml(pickupMap)}" target="_blank" rel="noopener noreferrer">Open pickup map ↗</a></div><div class="rider-stop dropoff"><span class="stop-marker">D</span><div><small>DELIVER TO · ${escapeHtml(order.recipient)}</small><strong>${escapeHtml(order.address)}</strong><a href="tel:${escapeHtml(phone)}">${escapeHtml(order.phone)} · Call recipient</a></div><a class="directions-button" href="${escapeHtml(dropoffMap)}" target="_blank" rel="noopener noreferrer">Open drop-off map ↗</a></div><div class="rider-job-footer"><span>Tracking ${escapeHtml(order.id)} · delivery fee ${formatMoney(order.fee)}</span>${riderAction}</div></article>`;
    }).join('') : '<div class="rider-empty"><span>✓</span><strong>No assigned stops</strong><p>Parcel details will appear here when a parcel is booked onto one of your runs.</p></div>';
    $('#riderUpcomingRunsSection').classList.toggle('hidden', !upcomingRuns.length);
    $('#riderUpcomingRuns').innerHTML = upcomingRuns.map(run => `
      <article class="rider-upcoming-run">
        <div><small>${run.assignmentSource === 'date' ? 'ONE-OFF ASSIGNMENT' : 'WEEKLY SCHEDULE'}</small><strong>${escapeHtml(run.zone)} · ${escapeHtml(run.time)}</strong></div>
        <span>${escapeHtml(formatServiceDate(run.serviceDate))}</span>
        <span>Awaiting parcels</span>
      </article>`).join('');
    $('#riderHistoryList').innerHTML = history.length ? history.map(order => `<article class="customer-order-card"><div class="customer-order-main"><div><span class="parcel-id">${escapeHtml(order.id)}</span><span class="parcel-item">Delivered to ${escapeHtml(order.recipient)}</span></div>${badge(order.status)}</div><div class="customer-order-details"><span>${escapeHtml(formatServiceDate(order.serviceDate))} · ${escapeHtml(order.zone)} · ${escapeHtml(order.time)}</span><span>${escapeHtml(order.item)}</span></div></article>`).join('') : '<div class="route-empty">Completed deliveries will appear here.</div>';
  }

  function renderDeliveries() {
    const query = ($('#deliverySearch').value || '').trim().toLowerCase();
    let filtered = [...orders].sort((a, b) => b.createdAt - a.createdAt);
    if (currentStatus !== 'All') filtered = filtered.filter(order => order.status === currentStatus);
    if (query) filtered = filtered.filter(order => {
      const store = storeFor(order.storeId);
      return [order.id, order.item, order.recipient, order.phone, order.zone, order.address, order.serviceDate, store.name].some(value => String(value || '').toLowerCase().includes(query));
    });
    $('#deliveryRows').innerHTML = filtered.map(order => orderRow(order, true)).join('');
    $('#deliveryMobileCards').innerHTML = filtered.map(order => orderCard(order, true)).join('');
    $('#emptyDeliveries').classList.toggle('hidden', filtered.length > 0);
    $('#countAll').textContent = orders.length;
    $('#countAwaiting').textContent = orders.filter(order => ['Awaiting pickup', 'Scheduled'].includes(order.status)).length;
    $('#countHubDrop').textContent = orders.filter(order => order.status === 'Awaiting hub drop-off').length;
    $('#countHubReady').textContent = orders.filter(order => order.status === 'At dispatch hub').length;
    $('#countAssigned').textContent = orders.filter(order => order.status === 'Rider assigned').length;
    $('#countPickedUp').textContent = orders.filter(order => order.status === 'Picked up').length;
    $('#countTransit').textContent = orders.filter(order => order.status === 'In transit').length;
    $('#countDelivered').textContent = orders.filter(order => order.status === 'Delivered').length;
  }

  function renderRunDetails(run) {
    const panel = $('#runDetail');
    if (!run) {
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');
    $('#runDetailTitle').textContent = `${run.zone} · ${run.time}`;
    $('#runDetailDate').textContent = formatServiceDate(run.serviceDate);
    $('#runDetailStatus').textContent = run.status;
    $('#runDetailStatus').className = `status-badge run-status-${run.status.toLowerCase().replaceAll(' ', '-')}`;
    const rider = riders.find(item => item.id === run.riderId);
    $('#runDetailRider').textContent = rider ? `Assigned rider · ${rider.name}` : 'No rider assigned';
    $('#runDetailParcels').innerHTML = run.orders.length
      ? run.orders.map(order => orderCard(order, true)).join('')
      : '<div class="route-empty">No parcels are assigned to this run yet.</div>';
  }

  function renderRoutes() {
    const serviceDate = $('#runDateFilter').value || localDateISO();
    const groups = runsForDate(serviceDate);
    $('#routeList').innerHTML = groups.length ? groups.map(run => {
      const scheduled = run.orders.filter(canDispatch).length;
      const assignable = run.orders.filter(canAssignToRun);
      const assignedRider = riders.find(rider => rider.id === run.riderId) || riders.find(rider => run.orders.some(order => riderForOrder(order)?.id === rider.id && order.status !== 'Delivered'));
      const assignedRiderConflict = assignedRider ? riderConflictForRun(assignedRider.id, run.serviceDate, run.time, run.id) : null;
      const eligibleRiders = activeRiders().filter(rider => !riderConflictForRun(rider.id, run.serviceDate, run.time, run.id));
      const canContinueAssignedRider = Boolean(assignedRider?.active && !assignedRiderConflict);
      const pendingPayment = assignable.filter(order => !paymentSatisfied(order)).length;
      const riderChoices = assignable.length ? eligibleRiders : assignedRider ? [assignedRider] : eligibleRiders;
      const action = !assignable.length
        ? assignedRiderConflict ? `Conflict · ${assignedRider.name}` : assignedRider ? `Assigned · ${assignedRider.name}` : run.status
        : assignedRiderConflict
        ? `Conflict · ${assignedRider.name}`
        : assignedRider
        ? scheduled ? `Add ${scheduled} ${scheduled === 1 ? 'parcel' : 'parcels'}` : `Assigned · ${assignedRider.name}`
        : eligibleRiders.length
        ? scheduled ? `Assign ${scheduled} ${scheduled === 1 ? 'parcel' : 'parcels'}` : `Assign rider · ${pendingPayment} pending payment`
        : `No rider free at ${run.time}`;
      const riderOptions = `<option value="">${eligibleRiders.length ? 'Choose rider' : `No riders free at ${run.time}`}</option>${riderChoices.map(rider => `<option value="${escapeHtml(rider.id)}" ${rider.id === assignedRider?.id && canContinueAssignedRider ? 'selected' : ''}>${escapeHtml(rider.name)}${rider.active ? '' : ' · unavailable'}</option>`).join('')}`;
      const riderSelectDisabled = !assignable.length || !eligibleRiders.length || canContinueAssignedRider;
      const pending = run.orders.filter(order => !paymentSatisfied(order)).length;
      const hubDrop = run.orders.filter(order => order.status === 'Awaiting hub drop-off').length;
      const runNote = assignedRiderConflict
        ? `Conflict: also assigned to ${assignedRiderConflict.zone} at ${assignedRiderConflict.time}`
        : assignedRider && pending ? `Rider · ${assignedRider.name} · ${pending} awaiting payment`
        : pending ? `${pending} awaiting payment`
        : hubDrop ? `${hubDrop} awaiting hub drop-off`
        : assignedRider ? `Rider · ${assignedRider.name}` : 'Rider not assigned';
      const weekday = new Date(`${run.serviceDate}T00:00:00Z`).getUTCDay();
      const hasWeeklySlot = serviceAreaSchedules.some(schedule => schedule.zone === run.zone && schedule.weekday === weekday && schedule.time === run.time);
      const legacy = hasWeeklySlot || run.assignmentSource === 'date' ? '' : '<small class="legacy-run-note">Legacy departure · existing run</small>';
      const actionDisabled = !assignable.length || (scheduled
        ? !eligibleRiders.length && !canContinueAssignedRider
        : Boolean(assignedRider) || !eligibleRiders.length);
      return `<article class="route-row"><div class="route-time-icon ${zoneColor(run.zone)}">◷</div><div class="route-main"><strong>${escapeHtml(run.zone)}</strong><small>Computer Village → ${escapeHtml(run.zone)} axis</small></div><div class="route-meta"><span>${escapeHtml(run.time)} departure</span><small>${escapeHtml(run.orders.length.toString())} ${run.orders.length === 1 ? 'parcel' : 'parcels'} · ${escapeHtml(run.status)}</small>${legacy}</div><div class="route-meta"><span>${formatMoney(run.orders.reduce((sum, order) => sum + order.fee, 0))}</span><small>${escapeHtml(runNote)}</small></div><label class="route-assign-cell"><small>ASSIGN RIDER</small><select class="route-rider-select" data-rider-run="${escapeHtml(run.id)}" ${riderSelectDisabled ? 'disabled' : ''}>${riderOptions}</select></label><button class="route-action" data-start-run="${escapeHtml(run.id)}" ${actionDisabled ? 'disabled' : ''}>${escapeHtml(action)}</button><button class="text-button run-manifest-button" data-open-run="${escapeHtml(run.id)}">View manifest <span>→</span></button></article>`;
    }).join('') : '<div class="route-empty">No runs for this date yet. A run is created when a parcel is booked for a route and departure.</div>';
    const selectedRun = groups.find(run => run.id === selectedRunId);
    if (!selectedRun) selectedRunId = null;
    renderRunDetails(selectedRun);
  }

  function renderStores() {
    $('#storeTotal').textContent = stores.length;
    $('#storeGrid').innerHTML = stores.map(store => {
      const parcelCount = orders.filter(order => order.storeId === store.id).length;
      return `<article class="store-card"><div class="store-card-top"><span class="store-logo ${escapeHtml(store.color)}">${escapeHtml(store.short)}</span><strong>${escapeHtml(store.name)}</strong><span class="store-active">Active</span></div><p>${escapeHtml(store.category || 'Electronics & gadgets')}</p><div class="store-card-bottom"><span>Parcels this week</span><strong>${parcelCount}</strong></div><form class="store-whatsapp-form" data-store-whatsapp-form data-store-id="${escapeHtml(store.id)}"><label class="field"><span>WhatsApp ordering number</span><input name="whatsappPhone" type="tel" inputmode="tel" autocomplete="tel" value="${escapeHtml(store.whatsappPhone || '')}" placeholder="+234 801 234 5678" /></label><button class="secondary-button" type="submit">Save number</button></form></article>`;
    }).join('');
  }

  function renderServiceAreas() {
    const active = serviceAreas.filter(area => area.active).length;
    $('#serviceAreaTotal').textContent = serviceAreas.length;
    $('#activeServiceAreaTotal').textContent = active;
    $('#inactiveServiceAreaTotal').textContent = serviceAreas.length - active;
    const activeAreas = serviceAreas.filter(area => area.active);
    const runForm = $('#futureRunScheduleForm');
    const previousAreaId = runForm.elements.serviceAreaId.value;
    const previousRiderId = runForm.elements.riderId.value;
    runForm.elements.serviceAreaId.innerHTML = activeAreas.map(area => `<option value="${escapeHtml(area.id)}">${escapeHtml(area.name)}</option>`).join('');
    runForm.elements.serviceAreaId.value = activeAreas.some(area => area.id === previousAreaId) ? previousAreaId : activeAreas[0]?.id || '';
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const earliestFutureDate = localDateISO(tomorrow);
    runForm.elements.serviceDate.min = earliestFutureDate;
    if (!runForm.elements.serviceDate.value || runForm.elements.serviceDate.value < earliestFutureDate) {
      runForm.elements.serviceDate.value = earliestFutureDate;
    }
    runForm.elements.riderId.innerHTML = activeRiders().map(rider => `<option value="${escapeHtml(rider.id)}">${escapeHtml(rider.name)}</option>`).join('');
    runForm.elements.riderId.value = activeRiders().some(rider => rider.id === previousRiderId) ? previousRiderId : activeRiders()[0]?.id || '';
    runForm.querySelector('button[type="submit"]').disabled = !activeAreas.length || !activeRiders().length;

    const timeInputValue = value => {
      const minutes = timeOrder(value);
      return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    };
    const scheduleRiderOptions = selectedId => {
      const choices = riders.filter(rider => rider.active || rider.id === selectedId);
      return `<option value="">No default rider</option>${choices.map(rider => `<option value="${escapeHtml(rider.id)}" ${rider.id === selectedId ? 'selected' : ''}>${escapeHtml(rider.name)}${rider.active ? '' : ' · unavailable'}</option>`).join('')}`;
    };
    const weeklyDrafts = new Map($$('[data-area-schedule-form]', $('#serviceAreaList')).map(form => [
      form.dataset.areaScheduleForm,
      {
        weekday: form.elements.weekday.value,
        time: form.elements.time.value,
        riderId: form.elements.riderId.value,
        originalWeekday: form.dataset.originalWeekday,
        originalTime: form.dataset.originalTime
      }
    ]));
    $('#serviceAreaList').innerHTML = serviceAreas.length ? [...serviceAreas].sort((a, b) => a.name.localeCompare(b.name)).map(area => {
      const areaSchedules = serviceAreaSchedules.filter(schedule => schedule.serviceAreaId === area.id);
      const draft = weeklyDrafts.get(area.id);
      const scheduleRows = areaSchedules.length ? areaSchedules.map(schedule => `
        <div class="area-schedule-row">
          <strong>${WEEKDAYS[schedule.weekday]} · ${escapeHtml(schedule.time)}</strong>
          <span>${escapeHtml(schedule.riderName || 'No default rider')}</span>
          <div>
            <button type="button" class="text-button" data-edit-weekly-area="${escapeHtml(area.id)}" data-edit-weekly-day="${schedule.weekday}" data-edit-weekly-time="${timeInputValue(schedule.time)}" data-edit-weekly-rider="${escapeHtml(schedule.riderId || '')}">Edit</button>
            <button type="button" class="text-button" data-remove-weekly-area="${escapeHtml(area.id)}" data-remove-weekly-day="${schedule.weekday}" data-remove-weekly-time="${timeInputValue(schedule.time)}">Remove</button>
          </div>
        </div>`).join('') : '<div class="route-empty">No weekly departures configured for this area.</div>';
      return `
        <article class="service-area-card">
          <div class="service-area-card-header">
            <div class="service-area-info"><span class="zone-dot ${zoneColor(area.name)}"></span><div><strong>${escapeHtml(area.name)}</strong><small>${area.active ? 'Available for new bookings' : 'Unavailable for new bookings'}</small></div></div>
            <div class="service-area-actions"><button type="button" class="secondary-button" data-edit-service-area="${escapeHtml(area.id)}">Rename</button><button type="button" class="secondary-button" data-toggle-service-area="${escapeHtml(area.id)}">${area.active ? 'Set unavailable' : 'Make available'}</button></div>
          </div>
          <div class="area-schedule-editor">
            <div><strong>Weekly departures and rider defaults</strong><small>Applies to this area on the selected weekday and repeats weekly.</small></div>
            <form class="area-schedule-form" data-area-schedule-form="${escapeHtml(area.id)}" data-original-weekday="${escapeHtml(draft?.originalWeekday || '')}" data-original-time="${escapeHtml(draft?.originalTime || '')}">
              <label class="field"><span>Weekday</span><select name="weekday">${WEEKDAYS.map((day, index) => `<option value="${index}" ${String(index) === (draft?.weekday || '0') ? 'selected' : ''}>${day}</option>`).join('')}</select></label>
              <label class="field"><span>Departure</span><input name="time" type="time" required value="${escapeHtml(draft?.time || '11:00')}" /></label>
              <label class="field"><span>Default rider</span><select name="riderId">${scheduleRiderOptions(draft?.riderId || '')}</select></label>
              <button class="secondary-button" type="submit">${draft?.originalWeekday ? 'Update weekly slot' : 'Save weekly slot'}</button>
            </form>
            <div class="area-schedule-list">${scheduleRows}</div>
          </div>
        </article>`;
    }).join('') : '<div class="route-empty">No service areas have been added yet. Add one to make it available for bookings.</div>';

    const today = localDateISO();
    const upcoming = runs
      .filter(run => run.riderId && run.serviceDate > today && run.status !== 'Completed')
      .sort((a, b) => a.serviceDate.localeCompare(b.serviceDate) || timeOrder(a.time) - timeOrder(b.time) || a.zone.localeCompare(b.zone))
      .slice(0, 30);
    $('#serviceAreaUpcomingRuns').innerHTML = upcoming.length ? upcoming.map(run => {
      const rider = riders.find(item => item.id === run.riderId);
      return `<article class="area-upcoming-run"><span>${escapeHtml(formatServiceDate(run.serviceDate))}</span><strong>${escapeHtml(run.zone)} · ${escapeHtml(run.time)}</strong><span>${escapeHtml(rider?.name || 'Assigned rider')}</span><span>${run.orders.length} ${run.orders.length === 1 ? 'parcel' : 'parcels'}${run.orders.length ? '' : ' · awaiting parcels'}</span><button type="button" class="text-button" data-edit-run-schedule="${escapeHtml(run.id)}">Set date override</button></article>`;
    }).join('') : '<div class="route-empty">No future rider assignments. Add a weekly default or a one-off date assignment above.</div>';
  }

  function render() { populateCustomerAccounts(); populateServiceAreaOptions(); populateRiderOptions(); syncDailyRouteOptions($('#customerBookingForm')); syncDailyRouteOptions($('#deliveryForm')); renderOverview(); renderDeliveries(); renderRoutes(); renderStores(); renderServiceAreas(); renderRiderDirectory(); renderCustomerBookings(); renderRiderApp(); }

  function renderMobileNav(name) {
    const isAdmin = currentUser?.role === 'admin';
    const items = name === 'customer'
      ? [
          { label: 'Book', icon: '+', scroll: 'customerBookingForm', active: 'book' },
          { label: 'Track', icon: '⌖', scroll: 'customerBookingsSection', active: 'track' },
          { label: 'Help', icon: '?', help: true, active: 'help' }
        ]
      : name === 'rider'
      ? [
          { label: 'My run', icon: '↗', scroll: 'view-rider', active: 'run' },
          { label: 'History', icon: '✓', scroll: 'riderHistory', active: 'history' },
          { label: 'Help', icon: '?', help: true, active: 'help' }
        ]
      : isAdmin
      ? [
          { label: 'Home', icon: '⌂', view: 'overview', active: 'overview' },
          { label: 'Parcels', icon: '▤', view: 'deliveries', active: 'deliveries' },
          { label: 'Runs', icon: '↗', view: 'routes', active: 'routes' },
          { label: 'More', icon: '•••', more: true, active: 'more' }
        ]
      : [];
    const adminMoreViews = [
      { label: 'Rider management', view: 'riders', icon: '♙' },
      { label: 'Customers', view: 'stores', icon: '▦' },
      { label: 'Service areas', view: 'service-areas', icon: '⌖' }
    ];
    const inAdminMore = isAdmin && adminMoreViews.some(item => item.view === name);
    const selected = name === 'customer' ? 'book' : name === 'rider' ? 'run' : inAdminMore ? 'more' : name;
    $('#mobileBottomNav').innerHTML = items.map(item => {
      const action = item.more ? 'data-mobile-more' : item.view ? `data-mobile-view="${item.view}"` : item.scroll ? `data-mobile-scroll="${item.scroll}"` : 'data-mobile-help';
      const active = item.active === selected;
      const expanded = item.more ? `aria-expanded="${mobileMoreOpen}"` : '';
      return `<button type="button" class="mobile-nav-item ${active ? 'active' : ''}" ${action} ${expanded} aria-current="${active ? 'page' : 'false'}"><span class="mobile-nav-icon" aria-hidden="true">${item.icon}</span><span>${item.label}</span></button>`;
    }).join('');
    const moreMenu = $('#mobileMoreMenu');
    moreMenu.innerHTML = isAdmin ? adminMoreViews.map(item => `<button type="button" class="mobile-more-item ${name === item.view ? 'active' : ''}" data-mobile-view="${item.view}"><span aria-hidden="true">${item.icon}</span><span>${item.label}</span><b aria-hidden="true">›</b></button>`).join('') : '';
    moreMenu.classList.toggle('hidden', !isAdmin || !mobileMoreOpen);
  }

  function showView(name, scrollToTop = true) {
    const roleDefault = currentUser?.role === 'customer' ? 'customer' : currentUser?.role === 'rider' ? 'rider' : 'overview';
    const allowedViews = currentUser?.role === 'admin' ? ['overview', 'deliveries', 'routes', 'service-areas', 'riders', 'stores'] : [roleDefault];
    if (!allowedViews.includes(name)) name = roleDefault;
    currentView = name;
    mobileMoreOpen = false;
    $$('.view').forEach(view => view.classList.toggle('active', view.id === `view-${name}`));
    $$('.nav-item').forEach(item => item.classList.toggle('active', item.dataset.view === name));
    const title = ({ overview: 'Overview', deliveries: 'Deliveries', routes: 'Runs', 'service-areas': 'Service areas', riders: 'Riders', stores: 'Business customers', customer: 'Business portal', rider: 'Rider app' })[name] || 'Overview';
    $('#crumbTitle').textContent = title;
    const externalRole = name === 'customer' || name === 'rider';
    document.body.classList.toggle('customer-mode', externalRole);
    $('#brandModeLabel').textContent = name === 'customer' ? 'BUSINESS PORTAL' : name === 'rider' ? 'RIDER APP' : 'DISPATCH ADMIN';
    $('#sidebar').classList.remove('open');
    renderMobileNav(name);
    if (scrollToTop) window.scrollTo({ top: 0, behavior: 'smooth' });
    if (name === 'overview' && currentUser?.role === 'admin') {
      setTimeout(() => {
        if (currentView !== 'overview' || currentUser?.role !== 'admin') return;
        const map = initializeRiderMap();
        if (map) {
          map.invalidateSize();
          refreshRiderLocations();
        }
      }, 100);
    }
  }

  function openModal() {
    const select = $('#deliveryForm select[name="store"]');
    select.innerHTML = stores.map(store => `<option value="${escapeHtml(store.id)}">${escapeHtml(store.name)}</option>`).join('');
    $('#deliveryForm').reset();
    $('#deliveryForm').elements.serviceDate.value = localDateISO();
    syncDailyRouteOptions($('#deliveryForm'));
    updateFeePreview();
    $('#deliveryModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    setTimeout(() => $('#deliveryForm [name="recipient"]').focus(), 30);
  }
  function openRiderModal(id = null) {
    const rider = riders.find(item => item.id === id);
    editingRiderId = rider?.id || null;
    const form = $('#riderForm');
    form.reset();
    $('#riderModalTitle').textContent = rider ? 'Edit rider details' : 'Add a rider';
    form.querySelector('[type="submit"]').innerHTML = rider ? 'Save changes <span>→</span>' : 'Save rider <span>→</span>';
    $$('.account-credentials', form).forEach(field => {
      field.classList.toggle('hidden', Boolean(rider));
      field.querySelector('input').required = !rider;
    });
    if (rider) {
      form.elements.name.value = rider.name;
      form.elements.phone.value = rider.phone;
      form.elements.bikeRegistration.value = rider.bikeRegistration;
    }
    $('#riderModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    setTimeout(() => form.elements.name.focus(), 30);
  }

  function openStoreModal() {
    const form = $('#storeForm');
    form.reset();
    $('#storeModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    setTimeout(() => form.elements.name.focus(), 30);
  }

  function openServiceAreaModal(id = null) {
    const area = serviceAreas.find(item => item.id === id);
    editingServiceAreaId = area?.id || null;
    const form = $('#serviceAreaForm');
    form.reset();
    form.elements.name.value = area?.name || '';
    $('#serviceAreaModalTitle').textContent = area ? 'Rename service area' : 'Add a service area';
    form.querySelector('[type="submit"]').innerHTML = area ? 'Save changes <span>→</span>' : 'Add service area <span>→</span>';
    $('#serviceAreaModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    setTimeout(() => form.elements.name.focus(), 30);
  }

  async function saveServiceArea(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('[type="submit"]');
    const name = form.elements.name.value.trim();
    button.disabled = true;
    try {
      await apiRequest(editingServiceAreaId
        ? `/api/service-areas/${encodeURIComponent(editingServiceAreaId)}`
        : '/api/service-areas', {
        method: editingServiceAreaId ? 'PATCH' : 'POST',
        body: JSON.stringify({ name })
      });
      if (!await refreshState(false)) throw new Error('Service area was saved, but the list could not be refreshed.');
      const savedName = name;
      editingServiceAreaId = null;
      closeModal();
      showView('service-areas');
      showToast(`Service area ${savedName} saved.`);
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  async function toggleServiceArea(id) {
    const area = serviceAreas.find(item => item.id === id);
    if (!area) return;
    try {
      await apiRequest(`/api/service-areas/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: !area.active })
      });
      if (!await refreshState(false)) throw new Error('Service area was updated, but the list could not be refreshed.');
      showToast(area.active
        ? `${area.name} is unavailable for new bookings.`
        : `${area.name} is available for new bookings.`);
    } catch (error) {
      showToast(error.message);
    }
  }

  async function saveWeeklySchedule(event) {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector('[type="submit"]');
    const data = Object.fromEntries(new FormData(form).entries());
    button.disabled = true;
    try {
      await apiRequest('/api/service-area-run-schedules', {
        method: 'POST',
        body: JSON.stringify({
          serviceAreaId: form.dataset.areaScheduleForm,
          weekday: Number(data.weekday),
          time: data.time,
          riderId: data.riderId || null,
          previousWeekday: form.dataset.originalWeekday ? Number(form.dataset.originalWeekday) : null,
          previousTime: form.dataset.originalTime || null
        })
      });
      if (!await refreshState(false)) throw new Error('Weekly schedule was saved, but the views could not be refreshed.');
      showToast(`Weekly ${WEEKDAYS[Number(data.weekday)]} run updated for ${serviceAreas.find(area => area.id === form.dataset.areaScheduleForm)?.name || 'service area'}.`);
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  async function removeWeeklySchedule(button) {
    const params = new URLSearchParams({
      serviceAreaId: button.dataset.removeWeeklyArea,
      weekday: button.dataset.removeWeeklyDay,
      time: button.dataset.removeWeeklyTime
    });
    try {
      await apiRequest(`/api/service-area-run-schedules?${params.toString()}`, { method: 'DELETE' });
      if (!await refreshState(false)) throw new Error('Weekly departure was removed, but the views could not be refreshed.');
      showToast('Weekly departure removed. Runs with booked parcels remain assigned.');
    } catch (error) {
      showToast(error.message);
    }
  }

  async function saveFutureRunSchedule(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('[type="submit"]');
    const data = Object.fromEntries(new FormData(form).entries());
    button.disabled = true;
    try {
      const result = await apiRequest('/api/run-schedules/date', {
        method: 'POST',
        body: JSON.stringify(data)
      });
      if (!await refreshState(false)) throw new Error('Date assignment was saved, but the views could not be refreshed.');
      const area = serviceAreas.find(item => item.id === data.serviceAreaId);
      showToast(`${area?.name || 'Run'} · ${data.time} assigned for ${formatServiceDate(data.serviceDate)}${result.pendingPaymentCount ? ` · ${result.pendingPaymentCount} parcels await payment` : ''}.`);
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  function editFutureRunSchedule(runId) {
    const run = runs.find(item => item.id === runId);
    if (!run) return;
    const area = serviceAreas.find(item => item.name === run.zone);
    if (!area) return;
    const form = $('#futureRunScheduleForm');
    form.elements.serviceDate.value = run.serviceDate;
    form.elements.serviceAreaId.value = area.id;
    const minutes = timeOrder(run.time);
    form.elements.time.value = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    form.elements.riderId.value = run.riderId || '';
    form.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function closeModal() { $$('.modal-backdrop').forEach(modal => modal.classList.add('hidden')); document.body.style.overflow = ''; }

  async function updateFeePreview() {
    const form = $('#deliveryForm');
    const requestId = ++feeQuoteRequests.delivery;
    const quote = { zone: form.elements.zone.value, time: form.elements.time.value, size: form.elements.size.value, serviceDate: form.elements.serviceDate.value };
    if (!quote.time || !currentUser) { $('#feePreview').textContent = '—'; return; }
    $('#feePreview').textContent = 'Checking…';
    try {
      const result = await apiRequest('/api/quote', { method: 'POST', body: JSON.stringify(quote) });
      if (requestId === feeQuoteRequests.delivery) $('#feePreview').textContent = formatMoney(result.fee);
    } catch (error) {
      if (requestId === feeQuoteRequests.delivery) {
        $('#feePreview').textContent = 'Unavailable';
        showToast(error.message);
      }
    }
  }

  async function updateCustomerFeePreview() {
    const form = $('#customerBookingForm');
    const requestId = ++feeQuoteRequests.customer;
    const quote = { zone: form.elements.zone.value, time: form.elements.time.value, size: form.elements.size.value, serviceDate: form.elements.serviceDate.value };
    if (!quote.time || !currentUser) { $('#customerFeePreview').textContent = '—'; return; }
    $('#customerFeePreview').textContent = 'Checking…';
    try {
      const result = await apiRequest('/api/quote', { method: 'POST', body: JSON.stringify(quote) });
      if (requestId === feeQuoteRequests.customer) $('#customerFeePreview').textContent = formatMoney(result.fee);
    } catch (error) {
      if (requestId === feeQuoteRequests.customer) {
        $('#customerFeePreview').textContent = 'Unavailable';
        showToast(error.message);
      }
    }
  }

  async function createDelivery(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form).entries());
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const { order } = await apiRequest('/api/orders', {
        method: 'POST',
        body: JSON.stringify({
          storeId: data.store,
          recipient: data.recipient,
          phone: data.phone,
          pickupAddress: data.pickupAddress,
          pickupMethod: 'Rider pickup',
          address: data.address,
          zone: data.zone,
          serviceDate: data.serviceDate,
          time: data.time,
          item: data.item,
          size: data.size,
          payer: 'business'
        })
      });
      await refreshState(false);
      closeModal();
      openRunDetail(order.runId);
      showToast(`${order.id} recorded · payment is pending`);
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  async function createCustomerBooking(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form).entries());
    const button = $('#customerSubmitButton');
    button.disabled = true;
    try {
      const { order } = await apiRequest('/api/orders', {
        method: 'POST',
        body: JSON.stringify({
          storeId: data.store,
          recipient: data.recipient,
          phone: data.phone,
          pickupAddress: data.pickupAddress,
          pickupMethod: data.pickupMethod,
          address: data.address,
          zone: data.zone,
          serviceDate: data.serviceDate,
          time: data.time,
          item: data.item,
          size: data.size,
          payer: data.payer
        })
      });
      await refreshState(false);
      if (data.payer === 'business') {
        const checkout = await apiRequest(`/api/orders/${encodeURIComponent(order.id)}/payment`, { method: 'POST', body: JSON.stringify({}) });
        window.location.assign(checkout.authorizationUrl);
        return;
      }
      showView('customer', false);
      const trackButton = $('#mobileBottomNav [data-mobile-scroll="customerBookingsSection"]');
      $$('.mobile-nav-item').forEach(item => item.classList.toggle('active', item === trackButton));
      $('#customerBookingsSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
      showToast(`${order.id} booked · recipient pays on receipt`);
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  async function startPaystackCheckout(orderId) {
    try {
      const checkout = await apiRequest(`/api/orders/${encodeURIComponent(orderId)}/payment`, { method: 'POST', body: JSON.stringify({}) });
      window.location.assign(checkout.authorizationUrl);
    } catch (error) {
      showToast(error.message);
    }
  }

  async function verifyPaystackReturn() {
    const params = new URLSearchParams(window.location.search);
    const reference = params.get('reference');
    if (!reference) return;
    try {
      await apiRequest('/api/payments/paystack/verify', { method: 'POST', body: JSON.stringify({ reference }) });
      history.replaceState({}, '', window.location.pathname);
      await refreshState(false);
      showToast('Payment verified · your parcel is ready for dispatch.');
    } catch (error) {
      showToast(error.message);
    }
  }

  function askDeliveryProof(order) {
    const modal = $('#pinModal');
    const form = $('#pinForm');
    const input = form.elements.entry;
    const isAdmin = !$('#pinResend').dataset.rider && document.body.dataset.role === 'admin';
    form.reset();
    $('#pinModalText').textContent = `${order.id} for ${order.recipient}. Hand over the parcel, then ask for the 4-digit PIN.`;
    $('#pinLabel').textContent = isAdmin ? 'PIN, or reason for override' : 'Delivery PIN';
    input.inputMode = isAdmin ? 'text' : 'numeric';
    modal.classList.remove('hidden');
    input.focus();
    return new Promise(resolve => {
      const done = result => { modal.classList.add('hidden'); resolve(result); };
      $$('[data-pin-cancel]').forEach(button => { button.onclick = () => done(null); });
      $('#pinResend').onclick = async () => {
        try {
          await apiRequest(`/api/orders/${encodeURIComponent(order.id)}/pin`, { method: 'POST', body: '{}' });
          showToast('PIN sent to recipient.');
        } catch (error) {
          showToast(error.message);
        }
      };
      form.onsubmit = event => {
        event.preventDefault();
        const value = input.value.trim();
        if (/^\d{4}$/.test(value)) done({ pin: value });
        else if (isAdmin && value) done({ overrideReason: value });
        else showToast('Enter the 4-digit PIN.');
      };
    });
  }

  function pinShare(order) {
    if (!order.deliveryPin) return '';
    return `<div class="pin-card"><div><span class="pin-card-label">Delivery PIN</span><strong>${escapeHtml(order.deliveryPin)}</strong><small>Send this to ${escapeHtml(order.recipient)}. Never give it to the rider.</small></div><button type="button" class="pin-share-button" data-share-pin="${escapeHtml(order.id)}" aria-label="Share delivery PIN"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg></button></div>`;
  }

  async function sharePin(id) {
    const order = orders.find(item => item.id === id);
    if (!order?.deliveryPin) return;
    const text = `Your Waka Express parcel ${order.id}: delivery PIN ${order.deliveryPin}. Give it to the rider only after you receive the parcel.`;
    const nativeShare = window.Capacitor?.isPluginAvailable?.('Share') ? window.Capacitor.Plugins.Share : null;
    try {
      if (nativeShare) await nativeShare.share({ text });
      else if (navigator.share) await navigator.share({ text });
      else {
        await navigator.clipboard.writeText(text);
        showToast('Message copied. Paste it to the recipient.');
      }
    } catch (error) {
      if (!/abort|cancel/i.test(`${error.name} ${error.message}`)) showToast('Could not open sharing.');
    }
  }

  document.addEventListener('click', event => {
    const button = event.target.closest('[data-share-pin]');
    if (button) sharePin(button.dataset.sharePin);
  });

  async function updateOrder(id, recipientPaymentCollected = false) {
    const order = orders.find(item => item.id === id);
    if (!order || order.status === 'Delivered') { showToast('This parcel has already been delivered.'); return; }
    const next = nextStatus(order.status);
    if (next === order.status) return;
    const proof = next === 'Delivered' ? await askDeliveryProof(order) : {};
    if (!proof) return;
    try {
      await apiRequest(`/api/orders/${encodeURIComponent(id)}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next, recipientPaymentCollected, ...proof })
      });
      await refreshState(false);
      showToast(`${order.id}: ${next.toLowerCase()}`);
    } catch (error) {
      showToast(error.message);
      await refreshState(false);
    }
  }

  async function assignRunToRider(runId, riderId) {
    const run = runs.find(item => item.id === runId);
    if (!run) { showToast('Run not found. Refresh and try again.'); return; }
    if (!run.orders.some(canAssignToRun)) { showToast('This run has no parcels ready for rider assignment.'); return; }
    const rider = riders.find(item => item.id === riderId && item.active);
    if (!rider) { showToast('Choose an available rider for this run first.'); return; }
    const conflictingRun = riderConflictForRun(rider.id, run.serviceDate, run.time, runId);
    if (conflictingRun) {
      showToast(`${rider.name} is already assigned to ${conflictingRun.zone} at ${conflictingRun.time} on ${formatServiceDate(conflictingRun.serviceDate)}. Choose another rider.`);
      return;
    }
    try {
      const result = await apiRequest(`/api/runs/${encodeURIComponent(runId)}/assign`, {
        method: 'POST',
        body: JSON.stringify({ riderId: rider.id })
      });
      if (!await refreshState(false)) {
        showToast('Rider was assigned, but the updated run could not be loaded. Refresh the page.');
        return;
      }
      showToast(result.pendingPaymentCount
        ? `${rider.name} assigned to the run · ${result.pendingPaymentCount} parcel${result.pendingPaymentCount === 1 ? '' : 's'} still need payment before dispatch.`
        : `${rider.name} assigned · ${result.assignedCount} ${result.assignedCount === 1 ? 'parcel' : 'parcels'}`);
    } catch (error) {
      showToast(error.message);
      await refreshState(false);
    }
  }

  async function assignRunFromDelivery(runId, orderId) {
    const select = $$('.delivery-rider-select').find(item => item.dataset.assignmentOrder === orderId);
    await assignRunToRider(runId, select?.value || '');
  }

  async function dispatchRun(runId) {
    const select = $$('.route-rider-select').find(item => item.dataset.riderRun === runId);
    await assignRunToRider(runId, select?.value || '');
  }

  async function createRider(event) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget).entries());
    const button = event.currentTarget.querySelector('[type="submit"]');
    button.disabled = true;
    const rider = riders.find(item => item.id === editingRiderId);
    try {
      const body = rider
        ? { name: data.name, phone: data.phone, bikeRegistration: data.bikeRegistration }
        : data;
      const result = await apiRequest(rider ? `/api/riders/${encodeURIComponent(rider.id)}` : '/api/riders', {
        method: rider ? 'PATCH' : 'POST',
        body: JSON.stringify(body)
      });
      editingRiderId = null;
      await refreshState(false);
      closeModal();
      showView('riders');
      showToast(rider ? `${result.rider.name}’s rider profile was updated.` : `${result.rider.name} added with a sign-in account.`);
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  async function toggleRiderAvailability(id) {
    const rider = riders.find(item => item.id === id);
    if (!rider) return;
    try {
      await apiRequest(`/api/riders/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: !rider.active })
      });
      await refreshState(false);
      showToast(rider.active
        ? `${rider.name} is unavailable for new routes.`
        : `${rider.name} is available for new routes.`);
    } catch (error) {
      showToast(error.message);
    }
  }

  function initializeDate() {
    const now = new Date();
    const today = localDateISO(now);
    $('#todayText').textContent = now.toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short' });
    $('#view-overview .page-heading .eyebrow').textContent = `${now.toLocaleDateString('en-NG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).toUpperCase()}  •  WAKATRÓN OPERATIONS`;
    $('#customerBookingForm').elements.serviceDate.min = today;
    $('#customerBookingForm').elements.serviceDate.value = today;
    $('#deliveryForm').elements.serviceDate.min = today;
    $('#deliveryForm').elements.serviceDate.value = today;
    $('#runDateFilter').value = today;
  }

  function openRunDetail(runId) {
    const run = runs.find(item => item.id === runId);
    if (!run) return;
    selectedRunId = run.id;
    showView('routes');
    $('#runDateFilter').value = run.serviceDate;
    renderRoutes();
    $('#runDetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  $$('.nav-item').forEach(item => item.addEventListener('click', () => showView(item.dataset.view)));
  $$('[data-go]').forEach(button => button.addEventListener('click', () => showView(button.dataset.go)));
  $$('[data-new-delivery]').forEach(button => button.addEventListener('click', openModal));
  $('#addRider').addEventListener('click', openRiderModal);
  $('#addServiceArea').addEventListener('click', () => openServiceAreaModal());
  $('#signOutButton').addEventListener('click', signOut);
  $('#sidebarSignOut').addEventListener('click', signOut);
  $$('[data-close-modal]').forEach(button => button.addEventListener('click', closeModal));
  $$('.modal-backdrop').forEach(modal => modal.addEventListener('click', event => { if (event.target === modal) closeModal(); }));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closeModal(); });
  $('#deliveryForm').addEventListener('submit', createDelivery);
  $('#riderForm').addEventListener('submit', createRider);
  $('#serviceAreaForm').addEventListener('submit', saveServiceArea);
  $('#futureRunScheduleForm').addEventListener('submit', saveFutureRunSchedule);
  $('#serviceAreaList').addEventListener('submit', event => {
    if (event.target.matches('[data-area-schedule-form]')) void saveWeeklySchedule(event);
  });
  $('#storeForm').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('[type="submit"]');
    const data = Object.fromEntries(new FormData(form).entries());
    button.disabled = true;
    try {
      const { store } = await apiRequest('/api/stores', { method: 'POST', body: JSON.stringify(data) });
      await refreshState(false);
      closeModal();
      showView('stores');
      showToast(`${store.name} business account created.`);
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
  });
  $('#storeGrid').addEventListener('submit', async event => {
    const form = event.target;
    if (!form.matches('[data-store-whatsapp-form]')) return;
    event.preventDefault();
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const { store } = await apiRequest(`/api/stores/${encodeURIComponent(form.dataset.storeId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ whatsappPhone: form.elements.whatsappPhone.value })
      });
      stores = stores.map(item => item.id === store.id ? store : item);
      renderStores();
      showToast(store.whatsappPhone ? 'WhatsApp ordering number linked.' : 'WhatsApp number unlinked.');
    } catch (error) {
      showToast(error.message);
      button.disabled = false;
    }
  });
  $('#loginForm').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = $('#loginButton');
    const errorLabel = $('#loginError');
    const data = Object.fromEntries(new FormData(form).entries());
    button.disabled = true;
    errorLabel.textContent = '';
    try {
      const result = await apiRequest('/api/auth/login', { method: 'POST', body: JSON.stringify(data) });
      applyUser(result.user);
      const loaded = await refreshState(false);
      if (!loaded) throw new Error('Signed in, but your workspace could not be loaded. Please try again.');
      showView(result.user.role === 'admin' ? 'overview' : result.user.role);
      if (result.user.role !== 'rider') updateCustomerFeePreview();
      form.elements.password.value = '';
    } catch (error) {
      errorLabel.textContent = error.message;
      if (currentUser) showAuthGate();
    } finally {
      button.disabled = false;
    }
  });
  $('#deliveryForm').elements.zone.addEventListener('change', () => { syncDailyRouteOptions($('#deliveryForm')); updateFeePreview(); });
  $('#deliveryForm').elements.serviceDate.addEventListener('change', () => { syncDailyRouteOptions($('#deliveryForm')); updateFeePreview(); });
  ['time', 'size'].forEach(name => $('#deliveryForm').elements[name].addEventListener('change', updateFeePreview));
  $('#customerBookingForm').addEventListener('submit', createCustomerBooking);
  $('#customerBookingForm').elements.zone.addEventListener('change', () => { syncDailyRouteOptions($('#customerBookingForm')); updateCustomerFeePreview(); });
  $('#customerBookingForm').elements.serviceDate.addEventListener('change', () => { syncDailyRouteOptions($('#customerBookingForm')); updateCustomerFeePreview(); });
  ['time', 'size'].forEach(name => $('#customerBookingForm').elements[name].addEventListener('change', updateCustomerFeePreview));
  $('#runDateFilter').addEventListener('change', () => { selectedRunId = null; renderRoutes(); });
  $('#customerBookingForm').elements.pickupMethod.addEventListener('change', updatePickupForm);
  $('#customerBookingForm').elements.payer.addEventListener('change', updatePayerForm);
  $('#customerBookingForm [name="store"]').addEventListener('change', renderCustomerBookings);
  $('#riderSelect').addEventListener('change', renderRiderApp);
  $('#riderLocationButton').addEventListener('click', toggleLocationSharing);
  $('#refreshRiderMap').addEventListener('click', refreshRiderLocations);
  $('#deliverySearch').addEventListener('input', renderDeliveries);
  $('#statusTabs').addEventListener('click', event => {
    const button = event.target.closest('[data-status]');
    if (!button) return;
    currentStatus = button.dataset.status;
    $$('#statusTabs button').forEach(item => item.classList.toggle('selected', item === button));
    renderDeliveries();
  });
  $('#activityFilter').addEventListener('click', () => {
    const options = ['All', 'Awaiting pickup', 'Awaiting hub drop-off', 'At dispatch hub', 'Rider assigned', 'Picked up', 'In transit', 'Delivered'];
    activityStatus = options[(options.indexOf(activityStatus) + 1) % options.length];
    $('#activityFilter span').textContent = activityStatus === 'All' ? 'All statuses' : activityStatus;
    renderOverview();
  });
  document.addEventListener('click', event => {
    const payOrder = event.target.closest('[data-pay-order]');
    if (payOrder) { startPaystackCheckout(payOrder.dataset.payOrder); return; }
    const editServiceArea = event.target.closest('[data-edit-service-area]');
    if (editServiceArea) { openServiceAreaModal(editServiceArea.dataset.editServiceArea); return; }
    const serviceAreaToggle = event.target.closest('[data-toggle-service-area]');
    if (serviceAreaToggle) { toggleServiceArea(serviceAreaToggle.dataset.toggleServiceArea); return; }
    const editWeeklySchedule = event.target.closest('[data-edit-weekly-area]');
    if (editWeeklySchedule) {
      const form = $$('[data-area-schedule-form]').find(item => item.dataset.areaScheduleForm === editWeeklySchedule.dataset.editWeeklyArea);
      if (!form) return;
      form.elements.weekday.value = editWeeklySchedule.dataset.editWeeklyDay;
      form.elements.time.value = editWeeklySchedule.dataset.editWeeklyTime;
      form.elements.riderId.value = editWeeklySchedule.dataset.editWeeklyRider;
      form.dataset.originalWeekday = editWeeklySchedule.dataset.editWeeklyDay;
      form.dataset.originalTime = editWeeklySchedule.dataset.editWeeklyTime;
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const removeWeeklyScheduleButton = event.target.closest('[data-remove-weekly-area]');
    if (removeWeeklyScheduleButton) { removeWeeklySchedule(removeWeeklyScheduleButton); return; }
    const editRunSchedule = event.target.closest('[data-edit-run-schedule]');
    if (editRunSchedule) { editFutureRunSchedule(editRunSchedule.dataset.editRunSchedule); return; }
    const editRider = event.target.closest('[data-edit-rider]');
    if (editRider) { openRiderModal(editRider.dataset.editRider); return; }
    const riderToggle = event.target.closest('[data-toggle-rider]');
    if (riderToggle) { toggleRiderAvailability(riderToggle.dataset.toggleRider); return; }
    const update = event.target.closest('[data-update-status]');
    if (update) { updateOrder(update.dataset.updateStatus, update.dataset.confirmRecipientPayment === 'true'); return; }
    const assignRun = event.target.closest('[data-assign-run]');
    if (assignRun) { openRunDetail(assignRun.dataset.assignRun); return; }
    const assignDeliveryRun = event.target.closest('[data-assign-delivery-run]');
    if (assignDeliveryRun) {
      assignRunFromDelivery(assignDeliveryRun.dataset.assignDeliveryRun, assignDeliveryRun.dataset.assignmentOrder);
      return;
    }
    const start = event.target.closest('[data-start-run]');
    if (start) { dispatchRun(start.dataset.startRun); return; }
    const openRun = event.target.closest('[data-open-run]');
    if (openRun) { openRunDetail(openRun.dataset.openRun); return; }
  });
  document.addEventListener('keydown', event => {
    const card = event.target.closest('[data-open-run]');
    if (card && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); openRunDetail(card.dataset.openRun); }
  });
  $('#menuBtn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  $('#mobileBottomNav').addEventListener('click', event => {
    const button = event.target.closest('.mobile-nav-item');
    if (!button) return;
    if (button.hasAttribute('data-mobile-more')) {
      mobileMoreOpen = !mobileMoreOpen;
      renderMobileNav(currentView);
      return;
    }
    if (button.dataset.mobileView) {
      showView(button.dataset.mobileView);
      return;
    }
    if (button.dataset.mobileScroll) {
      $$('.mobile-nav-item').forEach(item => {
        const active = item === button;
        item.classList.toggle('active', active);
        item.setAttribute('aria-current', active ? 'page' : 'false');
      });
      document.getElementById(button.dataset.mobileScroll)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    showToast('Dispatch support is ready to help. Ask your Wakatrón team lead.');
  });
  $('#mobileMoreMenu').addEventListener('click', event => {
    const button = event.target.closest('[data-mobile-view]');
    if (button) showView(button.dataset.mobileView);
  });
  document.addEventListener('click', event => {
    if (mobileMoreOpen && !event.target.closest('#mobileBottomNav, #mobileMoreMenu')) {
      mobileMoreOpen = false;
      renderMobileNav(currentView);
    }
  });
  $('#helpBtn').addEventListener('click', () => showToast('Dispatch support is ready to help. Ask your Wakatrón team lead.'));
  $('#notificationBtn').addEventListener('click', () => showToast('You’re all caught up on dispatch updates.'));
  $('#inviteStore').addEventListener('click', openStoreModal);
  window.addEventListener('focus', () => {
    if (currentUser) refreshState(false);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && currentUser?.role === 'rider' && locationPollTimer !== null) {
      void stopLocationSharing('Location sharing paused because the app is no longer visible.');
      return;
    }
    if (currentUser && document.visibilityState === 'visible') {
      refreshState(false);
      refreshRiderLocations();
    }
  });
  setInterval(() => {
    if (currentUser && document.visibilityState === 'visible') refreshState(false);
  }, 30000);
  setInterval(() => {
    if (currentUser?.role === 'admin' && currentView === 'overview' && document.visibilityState === 'visible') {
      refreshRiderLocations();
    }
  }, 15000);

  initializeDate();
  updatePickupForm();
  updatePayerForm();
  apiRequest('/api/auth/me')
    .then(({ user }) => {
      applyUser(user);
      return refreshState(false).then(loaded => {
        if (!loaded) throw new Error('Unable to load your workspace.');
        showView(user.role === 'admin' ? 'overview' : user.role);
        if (user.role !== 'rider') updateCustomerFeePreview();
        return verifyPaystackReturn();
      });
    })
    .catch(() => showAuthGate());
})();
