import { JkBmsCodec, PROTOCOL_LABELS, formatHex, parseHexString } from './bms-codec.js?v=20261217c';
import { BmsController } from './bms-controller.js?v=20261217c';

let currentTab = 'dashboard';
let customServiceInput = '';
let hexPayloadInput = 'DD 5A E1 02 00 00 FF 1D 77';
let selectedWriteKey = '';
let socCalTarget = 100;

const tabContent = document.getElementById('tab-content');
const shieldBadge = document.getElementById('shield-badge');
const webBleWarning = document.getElementById('webble-warning');
const errorModal = document.getElementById('error-modal');
const errorDetailText = document.getElementById('error-detail-text');
const toastEl = document.getElementById('toast');

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.add('hidden'), 2400);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const controller = new BmsController(() => render());

if (!controller.isWebBluetoothSupported) {
  webBleWarning.classList.remove('hidden');
}

// Theme
const savedDark = localStorage.getItem('toto_dark') === '1';
if (savedDark) document.body.classList.add('dark');
document.getElementById('theme-btn').textContent = savedDark ? '☀️' : '🌙';
document.getElementById('theme-btn').addEventListener('click', () => {
  const isDark = document.body.classList.toggle('dark');
  localStorage.setItem('toto_dark', isDark ? '1' : '0');
  document.getElementById('theme-btn').textContent = isDark ? '☀️' : '🌙';
});

document.getElementById('diag-btn').addEventListener('click', () => {
  controller.showDiagnosticDialog();
});

document.getElementById('copy-error-btn').addEventListener('click', async () => {
  const text = errorDetailText.textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    showToast('Raw error copied to clipboard');
  } catch {
    showToast('Copy failed — select text manually');
  }
});

function closeErrorModal() {
  errorModal.classList.add('hidden');
  controller.clearLastError();
}
document.getElementById('close-error-btn').addEventListener('click', closeErrorModal);
document.getElementById('modal-close-x').addEventListener('click', closeErrorModal);

for (const btn of document.querySelectorAll('.nav-btn')) {
  btn.addEventListener('click', () => {
    currentTab = btn.dataset.tab;
    for (const b of document.querySelectorAll('.nav-btn')) {
      b.classList.toggle('active', b === btn);
    }
    render();
  });
}

function render() {
  shieldBadge.classList.toggle('hidden', !controller.rakshakGuardEnabled);

  if (controller.lastErrorDetail) {
    errorDetailText.textContent = controller.lastErrorDetail;
    errorModal.classList.remove('hidden');
  } else {
    errorModal.classList.add('hidden');
  }

  if (currentTab === 'dashboard') renderDashboard();
  else if (currentTab === 'cells') renderCells();
  else if (currentTab === 'settings') renderSettings();
  else renderConsole();
}

function renderDashboard() {
  const t = controller.telemetry;
  const connected = controller.isConnected;
  const locked = connected && !t.dischargeMosOn;
  const lockCardClass = !connected ? 'card' : locked ? 'card locked-tint' : 'card unlocked-tint';
  const dotClass = connected ? (controller.isDemo ? 'dot demo' : 'dot online') : 'dot';

  const statusSub =
    controller.statusMessage ||
    (connected ? `Connected • ${PROTOCOL_LABELS[t.protocol] || t.protocol}` : 'Tap Connect to find your Toto battery');

  const powerW = Math.abs(t.totalVoltageV * t.currentA).toFixed(0);
  const maxTemp = t.temperaturesC.length ? `${Math.max(...t.temperaturesC).toFixed(1)} °C` : '--';
  const bp = controller.batteryProfile;
  const detectedLine = bp
    ? `${bp.seriesLabel ? `${bp.seriesLabel} ` : ''}${bp.chemistry}${bp.nominalVoltageLabel ? ` (${bp.nominalVoltageLabel})` : ''} • ${PROTOCOL_LABELS[t.protocol] || t.protocol}`
    : (controller.hasReceivedTelemetry
        ? `${PROTOCOL_LABELS[t.protocol] || t.protocol}`
        : 'Detecting battery model & type...');

  tabContent.innerHTML = `
    <div class="card">
      <div class="row-between">
        <div class="row" style="min-width:0;flex:1;">
          <span class="${dotClass}"></span>
          <div style="min-width:0;">
            <div style="font-family:Outfit,sans-serif;font-weight:700;font-size:15.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ${escapeHtml(connected ? t.deviceName : 'Battery Not Connected')}
            </div>
            <div style="font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ${escapeHtml(statusSub)}
            </div>
            ${
              connected
                ? `<div style="font-size:11px;color:var(--sky);font-weight:600;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                    ${escapeHtml(detectedLine)}${t.modelName && t.modelName !== t.deviceName ? ` • ${escapeHtml(t.modelName)}` : ''}
                  </div>`
                : ''
            }
          </div>
        </div>
        ${
          connected
            ? `<button id="disconnect-btn" class="btn btn-outline-crimson">Disconnect</button>`
            : `<button id="connect-btn" class="btn btn-emerald">Connect</button>`
        }
      </div>
      ${
        !connected
          ? `
        <div style="margin-top:12px;display:grid;gap:8px;">
          <select id="proto-select">
            ${Object.entries(PROTOCOL_LABELS)
              .map(
                ([k, label]) =>
                  `<option value="${k}" ${controller.selectedProtocol === k ? 'selected' : ''}>${escapeHtml(label)}</option>`,
              )
              .join('')}
          </select>
          <input id="custom-uuid-input" type="text" placeholder="Optional custom Service UUID (e.g. ff00 or full UUID)" value="${escapeHtml(customServiceInput)}" />
        </div>`
          : ''
      }
    </div>

    <div class="${lockCardClass}">
      <div style="font-family:Outfit,sans-serif;font-weight:800;font-size:17px;">
        ${!connected ? 'NO BATTERY CONNECTED' : locked ? '🔒 TOTO IS LOCKED' : '🔓 TOTO IS UNLOCKED'}
      </div>
      <div style="font-size:12.5px;color:var(--muted);margin:4px 0 12px;">
        ${
          !connected
            ? 'Connect via Web Bluetooth to unlock and start your Toto.'
            : locked
              ? 'Power is OFF. Tap the green button below to start your Toto.'
              : 'Power is ON. You can drive your Toto normally.'
        }
      </div>
      ${
        !connected
          ? `
        <div class="row">
          <button id="find-unlock-btn" class="btn btn-emerald" style="flex:1;">Find &amp; Unlock Battery</button>
          <button id="demo-btn" class="btn btn-outline">Practice</button>
        </div>`
          : `
        <button id="main-lock-btn" class="btn btn-full ${locked ? 'btn-emerald' : 'btn-crimson'}" ${controller.isWritingCommand ? 'disabled' : ''}>
          ${
            controller.isWritingCommand
              ? 'SENDING COMMAND...'
              : locked
                ? 'UNLOCK & START TOTO'
                : 'LOCK TOTO (STOP POWER)'
          }
        </button>
        ${
          locked
            ? `
          <button id="force-unlock-btn" class="btn btn-full btn-outline-amber" style="margin-top:8px;" ${controller.isWritingCommand ? 'disabled' : ''}>
            🔑 Force Unlock (Try All Protocols)
          </button>
          ${
            !controller.hasReceivedTelemetry && !controller.isDemo
              ? `<button id="deep-probe-btn" class="btn btn-full btn-outline" style="margin-top:8px;">
                  🔍 Probe BMS Protocol (No RX Yet)
                </button>`
              : ''
          }
          ${
            t.activeProtections.length
              ? `<div style="margin-top:8px;color:var(--crimson);font-size:12px;font-weight:600;">Active BMS Lock/Fault: ${escapeHtml(t.activeProtections.join(', '))}</div>`
              : ''
          }`
            : ''
        }`
      }
    </div>

    <div class="card">
      <div class="gauge-wrap">
        <div class="gauge-ring ${locked ? 'locked' : ''}" style="--pct:${connected ? t.socPercent : 0}">
          <div class="gauge-inner">
            <div class="soc">${connected ? `${t.socPercent}%` : '--'}</div>
            <div class="volts">${connected ? `${t.totalVoltageV.toFixed(2)} V • ${t.currentA.toFixed(1)} A` : 'Offline'}</div>
          </div>
        </div>
      </div>
      <div class="grid-2">
        <div class="metric-box"><small>Power Use</small><strong>${connected ? `${powerW} W` : '--'}</strong></div>
        <div class="metric-box"><small>Battery Left</small><strong>${connected ? `${t.remainingAh.toFixed(0)} / ${t.nominalAh.toFixed(0)} Ah` : '--'}</strong></div>
        <div class="metric-box"><small>Total Charges</small><strong>${connected ? `${t.cycleCount} times` : '--'}</strong></div>
        <div class="metric-box"><small>Battery Heat</small><strong>${connected ? maxTemp : '--'}</strong></div>
      </div>
    </div>

    <div class="card">
      <h3 class="card-title">Main Battery Switches</h3>
      <div class="switch-row">
        <div>
          <div class="title">Drive Power (Unlock / Lock)</div>
          <div class="sub">${connected ? (t.dischargeMosOn ? 'ON — Toto can start & drive' : 'OFF — Toto is locked') : 'Connect battery first'}</div>
        </div>
        <input id="sw-discharge" type="checkbox" class="toggle" ${connected && t.dischargeMosOn ? 'checked' : ''} ${connected ? '' : 'disabled'} />
      </div>
      <div class="switch-row">
        <div>
          <div class="title">Allow Charging</div>
          <div class="sub">${connected ? (t.chargeMosOn ? 'ON — Charger can charge battery' : 'OFF — Charging is paused') : 'Connect battery first'}</div>
        </div>
        <input id="sw-charge" type="checkbox" class="toggle" ${connected && t.chargeMosOn ? 'checked' : ''} ${connected ? '' : 'disabled'} />
      </div>
    </div>

    <div class="card">
      <h3 class="card-title">🛡 Anti-Lock Shield (Rakshak Guard)</h3>
      <div class="switch-row">
        <div>
          <div class="title">Block Unauthorized Locks</div>
          <div class="sub">Auto-restores Drive Power if cut externally. Blocked: ${controller.blockedLockAttempts}</div>
        </div>
        <input id="sw-rakshak" type="checkbox" class="toggle" ${controller.rakshakGuardEnabled ? 'checked' : ''} />
      </div>
      ${
        controller.isDemo
          ? `<button id="sim-attack-btn" class="btn btn-full btn-outline-amber" style="margin-top:10px;">Simulate Stranger Lock Attack</button>`
          : ''
      }
    </div>
  `;

  document.getElementById('connect-btn')?.addEventListener('click', () => controller.connectViaWebBluetooth(customServiceInput));
  document.getElementById('find-unlock-btn')?.addEventListener('click', () => controller.connectViaWebBluetooth(customServiceInput));
  document.getElementById('disconnect-btn')?.addEventListener('click', () => controller.disconnect());
  document.getElementById('demo-btn')?.addEventListener('click', () => controller.startDemoMode(controller.selectedProtocol));
  document.getElementById('proto-select')?.addEventListener('change', (e) => controller.setPreferredProtocol(e.target.value));
  document.getElementById('custom-uuid-input')?.addEventListener('input', (e) => {
    customServiceInput = e.target.value;
  });
  document.getElementById('main-lock-btn')?.addEventListener('click', () => {
    if (locked) controller.unlockVehicle();
    else controller.lockVehicle();
  });
  document.getElementById('force-unlock-btn')?.addEventListener('click', () => controller.forceUnlockAllProtocols());
  document.getElementById('deep-probe-btn')?.addEventListener('click', () => controller._probeAllProtocols(true));
  document.getElementById('sw-discharge')?.addEventListener('change', (e) => controller.setDischargeMos(e.target.checked));
  document.getElementById('sw-charge')?.addEventListener('change', (e) => controller.setChargeMos(e.target.checked));
  document.getElementById('sw-rakshak')?.addEventListener('change', (e) => controller.setRakshakGuard(e.target.checked));
  document.getElementById('sim-attack-btn')?.addEventListener('click', () => controller.simulateStrangerLockAttack());
}

function renderCells() {
  const t = controller.telemetry;
  const cells = t.cellVoltagesV;
  const minV = cells.length ? Math.min(...cells) : 0;
  const maxV = cells.length ? Math.max(...cells) : 0;
  const deltaMv = cells.length ? ((maxV - minV) * 1000).toFixed(0) : '0';

  tabContent.innerHTML = `
    <div class="card">
      <h3 class="card-title">Cell Balance Summary</h3>
      <div class="grid-2">
        <div class="metric-box"><small>Lowest Cell</small><strong>${cells.length ? `${minV.toFixed(3)} V` : '--'}</strong></div>
        <div class="metric-box"><small>Highest Cell</small><strong>${cells.length ? `${maxV.toFixed(3)} V` : '--'}</strong></div>
        <div class="metric-box"><small>Cell Gap (Delta)</small><strong>${cells.length ? `${deltaMv} mV` : '--'}</strong></div>
        <div class="metric-box"><small>Cell Count</small><strong>${cells.length ? `${cells.length}S` : '--'}</strong></div>
      </div>
    </div>
    <div class="card">
      <h3 class="card-title">Individual Cell Voltages</h3>
      ${
        cells.length
          ? `<div class="cell-grid">
              ${cells
                .map((v, i) => {
                  const pct = Math.max(0, Math.min(100, ((v - 2.6) / (3.65 - 2.6)) * 100));
                  return `
                    <div class="cell-item">
                      <div class="row-between"><small style="color:var(--muted)">Cell ${i + 1}</small><strong>${v.toFixed(3)} V</strong></div>
                      <div class="cell-bar"><div style="width:${pct.toFixed(0)}%"></div></div>
                    </div>`;
                })
                .join('')}
            </div>`
          : `<div style="font-size:13px;color:var(--muted);">Connect to a BMS to inspect live cell voltages.</div>`
      }
    </div>
  `;
}

function renderSettings() {
  const t = controller.telemetry;
  const s = controller.settings;
  const connected = controller.isConnected;

  tabContent.innerHTML = `
    <div class="card">
      <h3 class="card-title">Easy Toto Controls</h3>
      <div class="row">
        <button id="s-unlock-all" class="btn btn-emerald" style="flex:1;" ${connected ? '' : 'disabled'}>Unlock All</button>
        <button id="s-lock-all" class="btn btn-crimson" style="flex:1;" ${connected ? '' : 'disabled'}>Lock All</button>
      </div>
      <button id="s-force-unlock" class="btn btn-full btn-outline-amber" style="margin-top:10px;" ${connected && !controller.isWritingCommand ? '' : 'disabled'}>
        🔑 Force Unlock (Try All Protocols)
      </button>
      <button id="s-poll-now" class="btn btn-full btn-outline" style="margin-top:10px;" ${connected ? '' : 'disabled'}>
        Refresh Battery Info
      </button>
    </div>

    <div class="card">
      <h3 class="card-title">Battery Power &amp; Protection Switches</h3>
      <div class="switch-row">
        <div><div class="title">Drive Power (Unlock / Lock Toto)</div><div class="sub">ON = Toto can drive • OFF = Locked</div></div>
        <input id="s-sw-dis" type="checkbox" class="toggle" ${connected && t.dischargeMosOn ? 'checked' : ''} ${connected ? '' : 'disabled'} />
      </div>
      <div class="switch-row">
        <div><div class="title">Allow Charging</div><div class="sub">ON = Charger works • OFF = Stopped</div></div>
        <input id="s-sw-chg" type="checkbox" class="toggle" ${connected && t.chargeMosOn ? 'checked' : ''} ${connected ? '' : 'disabled'} />
      </div>
      <div class="switch-row">
        <div><div class="title">Anti-Lock Protection</div><div class="sub">Blocks strangers from locking battery</div></div>
        <input id="s-sw-rak" type="checkbox" class="toggle" ${controller.rakshakGuardEnabled ? 'checked' : ''} />
      </div>
      <div class="switch-row">
        <div><div class="title">Auto Cell Balance</div><div class="sub">Keeps cells equal (JK BMS)</div></div>
        <input id="s-sw-bal" type="checkbox" class="toggle" ${connected && (t.balancerOn ?? s.balancerEnabled) ? 'checked' : ''} ${connected ? '' : 'disabled'} />
      </div>
    </div>

    <div class="card">
      <h3 class="card-title">Fix Battery % Meter (Daly 0x21)</h3>
      <div style="font-size:13px;font-weight:600;">Target Battery %: <span id="soc-val">${socCalTarget}</span>%</div>
      <input id="soc-slider" type="range" min="0" max="100" step="5" value="${socCalTarget}" style="width:100%;margin:10px 0;" />
      <div class="row">
        <button id="soc-set-btn" class="btn btn-sky" style="flex:1;" ${connected ? '' : 'disabled'}>Set Battery %</button>
        <button id="soc-100-btn" class="btn btn-outline" ${connected ? '' : 'disabled'}>Sync 100%</button>
      </div>
    </div>

    <div class="card">
      <h3 class="card-title">Mechanic / EEPROM Settings</h3>
      <div class="chip-wrap" style="margin-bottom:10px;">
        <button id="preset-lfp" class="chip">Toto 51.2V (LiFePO4)</button>
        <button id="preset-nmc" class="chip">Li-ion NMC</button>
      </div>
      <div class="grid-2">
        <div><small>Max Cell (mV)</small><input id="f-ovp" type="number" value="${s.cellOvpMv}" /></div>
        <div><small>Charge Resume (mV)</small><input id="f-ovpr" type="number" value="${s.cellOvprMv}" /></div>
        <div><small>Min Cell (mV)</small><input id="f-uvp" type="number" value="${s.cellUvpMv}" /></div>
        <div><small>Drive Resume (mV)</small><input id="f-uvpr" type="number" value="${s.cellUvprMv}" /></div>
        <div><small>Balance Start (mV)</small><input id="f-bal" type="number" value="${s.balanceStartMv}" /></div>
        <div><small>Capacity (Ah)</small><input id="f-cap" type="number" value="${s.nominalCapacityAh}" /></div>
      </div>
      <button id="save-eeprom-btn" class="btn btn-full btn-emerald" style="margin-top:12px;" ${connected ? '' : 'disabled'}>
        Save Settings to Battery
      </button>
    </div>
  `;

  document.getElementById('s-unlock-all')?.addEventListener('click', () => controller.setMosStates(true, true, 'Unlock Drive + Charge'));
  document.getElementById('s-lock-all')?.addEventListener('click', () => controller.setMosStates(false, false, 'Lock Everything'));
  document.getElementById('s-force-unlock')?.addEventListener('click', () => controller.forceUnlockAllProtocols());
  document.getElementById('s-poll-now')?.addEventListener('click', () => controller.pollOnce());

  document.getElementById('s-sw-dis')?.addEventListener('change', (e) => controller.setDischargeMos(e.target.checked));
  document.getElementById('s-sw-chg')?.addEventListener('change', (e) => controller.setChargeMos(e.target.checked));
  document.getElementById('s-sw-rak')?.addEventListener('change', (e) => controller.setRakshakGuard(e.target.checked));
  document.getElementById('s-sw-bal')?.addEventListener('change', (e) => controller.setBalancerSwitch(e.target.checked));

  document.getElementById('soc-slider')?.addEventListener('input', (e) => {
    socCalTarget = Number(e.target.value);
    document.getElementById('soc-val').textContent = String(socCalTarget);
  });
  document.getElementById('soc-set-btn')?.addEventListener('click', () => controller.calibrateSoc(socCalTarget));
  document.getElementById('soc-100-btn')?.addEventListener('click', () => controller.calibrateSoc(100));

  document.getElementById('preset-lfp')?.addEventListener('click', () => {
    document.getElementById('f-ovp').value = 3650;
    document.getElementById('f-ovpr').value = 3500;
    document.getElementById('f-uvp').value = 2650;
    document.getElementById('f-uvpr').value = 2900;
    document.getElementById('f-bal').value = 3400;
    showToast('Loaded Toto 51.2V LiFePO4 preset');
  });
  document.getElementById('preset-nmc')?.addEventListener('click', () => {
    document.getElementById('f-ovp').value = 4200;
    document.getElementById('f-ovpr').value = 4100;
    document.getElementById('f-uvp').value = 2800;
    document.getElementById('f-uvpr').value = 3000;
    document.getElementById('f-bal').value = 3900;
    showToast('Loaded Li-ion NMC preset');
  });

  document.getElementById('save-eeprom-btn')?.addEventListener('click', () => {
    controller.applyBmsSettings({
      ...controller.settings,
      cellOvpMv: Number(document.getElementById('f-ovp').value) || 3650,
      cellOvprMv: Number(document.getElementById('f-ovpr').value) || 3500,
      cellUvpMv: Number(document.getElementById('f-uvp').value) || 2650,
      cellUvprMv: Number(document.getElementById('f-uvpr').value) || 2900,
      balanceStartMv: Number(document.getElementById('f-bal').value) || 3400,
      nominalCapacityAh: Number(document.getElementById('f-cap').value) || 100,
    });
  });
}

function renderConsole() {
  const writables = controller.discoveredCharacteristics.filter(
    (g) => g.canWrite || g.canWriteWithoutResponse,
  );
  if (!selectedWriteKey && writables.length) {
    selectedWriteKey = `${writables[0].serviceUuid}|${writables[0].characteristicUuid}`;
  }
  const jkUnlockHex = formatHex(JkBmsCodec.buildWriteRegisterFrame(0x1e, 1, 4));

  tabContent.innerHTML = `
    <div class="card">
      <h3 class="card-title">Raw BLE Hex Command &amp; Presets</h3>
      <div class="chip-wrap" style="margin-bottom:10px;">
        <button class="chip preset-hex" data-hex="DD 5A E1 02 00 00 FF 1D 77">JBD Unlock</button>
        <button class="chip preset-hex" data-hex="DD A5 03 00 FF FD 77">JBD Read 0x03</button>
        <button class="chip preset-hex" data-hex="A5 80 D9 08 01 00 00 00 00 00 00 00 07">Daly Unlock (0x80)</button>
        <button class="chip preset-hex" data-hex="A5 40 D9 08 01 00 00 00 00 00 00 00 C7">Daly Unlock (0x40)</button>
        <button class="chip preset-hex" data-hex="${jkUnlockHex}">JK Unlock</button>
      </div>
      ${
        writables.length
          ? `<select id="write-char-select" style="margin-bottom:10px;">
              ${writables
                .map((g) => {
                  const k = `${g.serviceUuid}|${g.characteristicUuid}`;
                  return `<option value="${k}" ${selectedWriteKey === k ? 'selected' : ''}>${g.serviceUuid.slice(0, 8)} / ${g.characteristicUuid.slice(0, 8)}</option>`;
                })
                .join('')}
            </select>`
          : ''
      }
      <input id="hex-input" type="text" value="${escapeHtml(hexPayloadInput)}" style="font-family:'JetBrains Mono',monospace;margin-bottom:10px;" />
      <button id="send-hex-btn" class="btn btn-full btn-sky" ${controller.isConnected ? '' : 'disabled'}>Send Hex Packet</button>
      <div class="row" style="margin-top:10px;">
        <input id="jbd-pin-input" type="text" placeholder="JBD PIN (e.g. 123456)" value="123456" />
        <button id="send-pin-btn" class="btn btn-outline-amber" ${controller.isConnected ? '' : 'disabled'}>Send PIN</button>
      </div>
    </div>

    <div class="card">
      <div class="row-between" style="margin-bottom:8px;">
        <h3 class="card-title" style="margin:0;">Live Activity &amp; Packet Logs</h3>
        <button id="clear-logs-btn" class="chip">Clear</button>
      </div>
      <div class="mono-box" style="max-height:360px;">
        ${
          controller.logs.length
            ? controller.logs
                .slice(0, 60)
                .map((e) => {
                  const ts = e.timestamp.toTimeString().slice(0, 8);
                  return `<div class="log-line log-${e.direction}">[${ts}] [${e.direction.toUpperCase()}] ${escapeHtml(e.message)}</div>`;
                })
                .join('')
            : '<div style="color:var(--muted)">No packets logged yet.</div>'
        }
      </div>
    </div>
  `;

  for (const btn of document.querySelectorAll('.preset-hex')) {
    btn.addEventListener('click', () => {
      hexPayloadInput = btn.dataset.hex;
      document.getElementById('hex-input').value = hexPayloadInput;
    });
  }
  document.getElementById('write-char-select')?.addEventListener('change', (e) => {
    selectedWriteKey = e.target.value;
  });
  document.getElementById('hex-input')?.addEventListener('input', (e) => {
    hexPayloadInput = e.target.value;
  });
  document.getElementById('send-hex-btn')?.addEventListener('click', () => {
    const bytes = parseHexString(hexPayloadInput);
    if (!bytes) {
      showToast('Invalid even-length hex bytes');
      return;
    }
    const [svc, ch] = (selectedWriteKey || 'ff00|ff02').split('|');
    controller.sendCustomHex(svc, ch, bytes);
  });
  document.getElementById('send-pin-btn')?.addEventListener('click', () => {
    const pin = document.getElementById('jbd-pin-input')?.value || '';
    controller.sendJbdPin(pin);
  });
  document.getElementById('clear-logs-btn')?.addEventListener('click', () => controller.clearLogs());
}

render();
