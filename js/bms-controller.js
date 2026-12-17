import {
  DalyBmsCodec,
  JbdBmsCodec,
  JkBmsCodec,
  PROTOCOL_LABELS,
  createDefaultSettings,
  createEmptyTelemetry,
  detectBatteryProfile,
  formatHex,
} from './bms-codec.js?v=20261217c';

const OPTIONAL_BLE_SERVICES = [
  0xff00, // JBD / Xiaoxiang
  0xfff0, // Daly
  0xffe0, // JK / HM-10 UART
  0xffe5, // Common UART TX
  0xae00, // OEM BMS
  0xfee7, // WeChat/OEM BLE
  0x1800,
  0x1801,
  0x180f, // Battery Service
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e', // Nordic UART
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class BmsController {
  constructor(onUpdate) {
    this._onUpdate = onUpdate;
    this.codecs = {
      jbd: new JbdBmsCodec(),
      daly: new DalyBmsCodec(),
      jk: new JkBmsCodec(),
    };

    this.connectionState = 'disconnected'; // disconnected | connecting | connected | demoMode
    this.selectedProtocol = localStorage.getItem('toto_protocol') || 'auto';
    this.activeProtocol = 'jbd';
    this.telemetry = createEmptyTelemetry();
    this.settings = createDefaultSettings();
    this.discoveredCharacteristics = [];
    this.logs = [];
    this.statusMessage = null;

    this.rakshakGuardEnabled = localStorage.getItem('toto_rakshak') === '1';
    this.userRequestedLock = false;
    this.blockedLockAttempts = 0;
    this.lastLockAlertAt = null;

    this.pollIntervalMs = 1600;
    this.isWritingCommand = false;
    this.hasReceivedTelemetry = false;
    this.lastErrorDetail = null;
    this.readValues = [];
    this.rxLogs = [];
    this.batteryProfile = null;
    this._autoConfiguredFromBattery = false;

    this._device = null;
    this._server = null;
    this._writeChar = null;
    this._notifyChar = null;
    this._allWriteChars = [];
    this._notifyListeners = [];
    this._pollTimer = null;
    this._demoTimer = null;
    this._probeTimer = null;
    this._isPolling = false;
    this._gattQueue = Promise.resolve();
    this._demoChargeOn = true;
    this._demoDischargeOn = false;
    this._onDisconnectedBound = this._handleUnexpectedDisconnect.bind(this);
  }

  get isDemo() {
    return this.connectionState === 'demoMode';
  }

  get isConnected() {
    return this.connectionState === 'connected' || this.connectionState === 'demoMode';
  }

  get isWebBluetoothSupported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  _notify() {
    if (this._onUpdate) this._onUpdate();
  }

  _setStatus(msg) {
    this.statusMessage = msg;
    this._notify();
  }

  _addLog(dir, msg) {
    const entry = {
      timestamp: new Date(),
      direction: dir,
      message: msg,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 200) this.logs.length = 200;
    if (dir === 'rx' || dir === 'alert') {
      this.rxLogs.unshift(entry);
      if (this.rxLogs.length > 50) this.rxLogs.length = 50;
    }
  }

  clearLogs() {
    this.logs = [];
    this.rxLogs = [];
    this._notify();
  }

  clearLastError() {
    if (this.lastErrorDetail == null) return;
    this.lastErrorDetail = null;
    this._notify();
  }

  showDiagnosticDialog(headline = 'Manual Diagnostic Snapshot') {
    this.lastErrorDetail = this.buildDiagnosticReport(headline);
    this._notify();
  }

  _setRawError(headline) {
    this.lastErrorDetail = this.buildDiagnosticReport(headline);
  }

  buildDiagnosticReport(headline = '') {
    const lines = [];
    if (headline) lines.push(`ERROR: ${headline}`);
    lines.push(`Status: ${this.statusMessage || '-'}`);
    lines.push(
      `State: ${this.connectionState} | Protocol: ${PROTOCOL_LABELS[this.activeProtocol] || this.activeProtocol} (selected=${PROTOCOL_LABELS[this.selectedProtocol] || this.selectedProtocol})`,
    );
    lines.push(`Device: ${this.telemetry.deviceName} [${this.telemetry.deviceId}]`);
    lines.push(`TelemetryReceived: ${this.hasReceivedTelemetry}`);
    lines.push(
      `MOS: CHG=${this.telemetry.chargeMosOn ? 'ON' : 'OFF'}, DIS=${this.telemetry.dischargeMosOn ? 'ON' : 'OFF'} | V=${this.telemetry.totalVoltageV.toFixed(2)}V | SOC=${this.telemetry.socPercent}%`,
    );
    lines.push(
      `Protections: flags=0x${this.telemetry.protectionFlags.toString(16)} (${this.telemetry.activeProtections.length ? this.telemetry.activeProtections.join(', ') : 'none'})`,
    );
    const wc = this._writeChar;
    const nc = this._notifyChar;
    lines.push(
      `WriteChar: ${wc ? `${wc.uuid} (W=${wc.properties.write}, WNR=${wc.properties.writeWithoutResponse})` : 'NONE'}`,
    );
    lines.push(
      `NotifyChar: ${nc ? `${nc.uuid} (N=${nc.properties.notify}, I=${nc.properties.indicate})` : 'NONE'}`,
    );
    lines.push(`--- GATT (${this.discoveredCharacteristics.length}) ---`);
    for (const g of this.discoveredCharacteristics.slice(0, 20)) {
      const flags = [
        g.canRead ? 'R' : null,
        g.canWrite ? 'W' : null,
        g.canWriteWithoutResponse ? 'WNR' : null,
        g.canNotify ? 'N' : null,
      ]
        .filter(Boolean)
        .join(',');
      lines.push(`${g.serviceUuid} / ${g.characteristicUuid} [${flags}]`);
    }
    lines.push(`--- READ VALUES (${this.readValues.length}) ---`);
    for (const rv of this.readValues) {
      lines.push(`${rv}`);
    }
    lines.push(`--- RX / ALERT LOGS (${this.rxLogs.length}) ---`);
    for (const l of this.rxLogs.slice(0, 20)) {
      lines.push(`[${l.direction.toUpperCase()}] ${l.message}`);
    }
    lines.push(`--- RECENT LOGS (${this.logs.length}) ---`);
    for (const l of this.logs.slice(0, 30)) {
      lines.push(`[${l.direction.toUpperCase()}] ${l.message}`);
    }
    return lines.join('\n');
  }

  setPreferredProtocol(proto) {
    this.selectedProtocol = proto;
    localStorage.setItem('toto_protocol', proto);
    if (proto !== 'auto' && proto !== 'custom') {
      this.activeProtocol = proto;
    }
    this._notify();
  }

  setRakshakGuard(enabled) {
    this.rakshakGuardEnabled = enabled;
    localStorage.setItem('toto_rakshak', enabled ? '1' : '0');
    if (enabled) {
      this.userRequestedLock = false;
      this._addLog(
        'sys',
        'Rakshak Anti-Lock Guard ARMED: auto-restoring Discharge MOS if cut externally.',
      );
    } else {
      this._addLog('sys', 'Rakshak Anti-Lock Guard disarmed.');
    }
    this._notify();
  }

  async connectViaWebBluetooth(customServiceUuid = '') {
    if (!this.isWebBluetoothSupported) {
      const msg =
        'Web Bluetooth is not supported in this browser. Open this site in Chrome or Edge (Android/Windows/macOS) over HTTPS.';
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return false;
    }

    const extraServices = [];
    const trimmed = customServiceUuid.trim().toLowerCase();
    if (trimmed) {
      extraServices.push(/^[0-9a-f]{4}$/.test(trimmed) ? parseInt(trimmed, 16) : trimmed);
    }

    let device;
    try {
      device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: [...OPTIONAL_BLE_SERVICES, ...extraServices],
      });
    } catch (e) {
      if (e && e.name === 'NotFoundError') return false; // User cancelled picker
      const msg = `Bluetooth picker failed: ${e}`;
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return false;
    }

    await this.disconnect();
    this.connectionState = 'connecting';
    const devName = device.name || `BLE (${device.id})`;
    this._device = device;
    this._setStatus(`Connecting to ${devName}...`);
    this._addLog('sys', `Connecting to ${devName} [${device.id}]`);
    this._notify();

    try {
      let server = null;
      let lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (attempt > 1) {
            this._setStatus(`Retrying connection (${attempt}/3) to ${devName}...`);
            this._addLog('sys', `Retry connect #${attempt} for ${device.id}...`);
            try {
              if (device.gatt && device.gatt.connected) device.gatt.disconnect();
            } catch (_) {}
            await sleep(600);
          }
          server = await device.gatt.connect();
          break;
        } catch (err) {
          lastErr = err;
          this._addLog('alert', `Connect attempt ${attempt} failed: ${err}`);
        }
      }
      if (!server) throw lastErr || new Error('GATT connect failed');

      this._server = server;
      device.addEventListener('gattserverdisconnected', this._onDisconnectedBound);

      await sleep(200);
      const services = await server.getPrimaryServices();
      const serviceChars = [];
      this.discoveredCharacteristics = [];
      this.readValues = [];
      this._allWriteChars = [];
      const notifyCandidates = [];
      const readCandidates = [];

      for (const s of services) {
        let chars = [];
        try {
          chars = await s.getCharacteristics();
        } catch (_) {
          continue;
        }
        serviceChars.push({ service: s, chars });
        for (const c of chars) {
          const canRead = !!c.properties.read;
          const canWrite = !!c.properties.write;
          const canWnr = !!c.properties.writeWithoutResponse;
          const canNotify = !!(c.properties.notify || c.properties.indicate);
          if (canRead) readCandidates.push(c);
          if (canWrite || canWnr) this._allWriteChars.push(c);
          if (canNotify) notifyCandidates.push(c);
          this.discoveredCharacteristics.push({
            serviceUuid: s.uuid.toLowerCase(),
            characteristicUuid: c.uuid.toLowerCase(),
            canRead,
            canWrite,
            canWriteWithoutResponse: canWnr,
            canNotify,
          });
        }
      }

      for (const rc of readCandidates) {
        try {
          const dv = await rc.readValue();
          const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
          const hex = formatHex(bytes);
          const ascii = Array.from(bytes, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
          const line = `${rc.uuid.slice(0, 8)}: [${hex}] "${ascii}"`;
          this.readValues.push(line);
          this._addLog('sys', `READ ${line}`);
        } catch (_) {}
      }

      const detected = this._bindProtocolFromServices(serviceChars, devName);
      this.hasReceivedTelemetry = false;

      if (!detected) {
        for (const { chars } of serviceChars) {
          const n = chars.find((c) => c.properties.notify || c.properties.indicate);
          const w = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
          if (n && w) {
            this._notifyChar = n;
            this._writeChar = w;
            break;
          }
        }
        if (!this._writeChar && this._allWriteChars.length) {
          this._writeChar = this._allWriteChars[0];
        }
        if (!this._notifyChar && notifyCandidates.length) {
          this._notifyChar = notifyCandidates[0];
        }

        for (const nc of notifyCandidates) {
          await this._subscribeCharacteristic(nc);
        }

        this.connectionState = 'connected';
        this.activeProtocol = 'custom';
        this.telemetry = createEmptyTelemetry('custom', devName, device.id);
        this._setStatus(
          this._writeChar
            ? 'Connected (Custom UUID) — probing BMS protocol...'
            : 'Connected, but no writable GATT characteristic found.',
        );
        this._addLog(
          'alert',
          'Non-standard GATT UUIDs; bound fallback TX/RX and probing JBD/Daly/JK.',
        );
        this._notify();
        if (this._writeChar) await this._probeAllProtocols();
        return true;
      }

      this.activeProtocol = detected;
      this.codecs[detected]?.reset();
      if (this._notifyChar) {
        await this._subscribeCharacteristic(this._notifyChar);
      }

      this.connectionState = 'connected';
      this.telemetry = createEmptyTelemetry(detected, devName, device.id);
      this._setStatus(`Connected (${PROTOCOL_LABELS[detected]})`);
      this._addLog('sys', `Bound ${PROTOCOL_LABELS[detected]} on ${devName}`);
      this._notify();

      await this.pollOnce();
      if (detected === 'jbd') {
        try {
          await this._writeRaw(JbdBmsCodec.buildReadHardwareVersion());
        } catch (_) {}
      }
      this._startPolling();

      clearTimeout(this._probeTimer);
      if (this.selectedProtocol === 'auto') {
        this._probeTimer = setTimeout(() => {
          if (this.connectionState === 'connected' && !this.hasReceivedTelemetry) {
            this._probeAllProtocols();
          }
        }, 900);
      }
      return true;
    } catch (e) {
      this._addLog('alert', `Connection failed: ${e}`);
      await this.disconnect();
      const msg = `Connection failed: ${e}`;
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return false;
    }
  }

  _bindProtocolFromServices(serviceChars, devName) {
    const lower = devName.toLowerCase();
    let hint = 'auto';
    if (lower.includes('xiaoxiang') || lower.includes('jbd')) hint = 'jbd';
    else if (lower.startsWith('dl-') || lower.includes('daly')) hint = 'daly';
    else if (lower.startsWith('jk-') || lower.includes('jikong')) hint = 'jk';

    const candidates = [];
    if (this.selectedProtocol !== 'auto' && this.selectedProtocol !== 'custom') {
      candidates.push(this.selectedProtocol);
    }
    if (hint !== 'auto' && !candidates.includes(hint)) candidates.push(hint);
    for (const p of ['jbd', 'daly', 'jk']) {
      if (!candidates.includes(p)) candidates.push(p);
    }

    for (const proto of candidates) {
      const codec = this.codecs[proto];
      if (!codec) continue;
      for (const { service, chars } of serviceChars) {
        if (!service.uuid.toLowerCase().includes(codec.serviceUuidShort)) continue;
        let notifyC = null;
        let writeC = null;
        for (const c of chars) {
          const cu = c.uuid.toLowerCase();
          if (cu.includes(codec.notifyUuidShort) && (c.properties.notify || c.properties.indicate)) {
            notifyC = c;
          }
          if (cu.includes(codec.writeUuidShort) && (c.properties.write || c.properties.writeWithoutResponse)) {
            writeC = c;
          }
        }
        if (notifyC && writeC) {
          this._notifyChar = notifyC;
          this._writeChar = writeC;
          return proto;
        }
      }
    }
    return null;
  }

  async _subscribeCharacteristic(char) {
    try {
      const handler = (ev) => {
        const dv = ev.target.value;
        if (!dv) return;
        const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
        this._onBleData(Array.from(bytes));
      };
      char.addEventListener('characteristicvaluechanged', handler);
      this._notifyListeners.push({ char, handler });
      await char.startNotifications();
    } catch (e) {
      this._addLog('alert', `Notify subscribe failed (${char.uuid}): ${e}`);
    }
  }

  _handleUnexpectedDisconnect() {
    if (this.connectionState === 'connected') {
      this._addLog('alert', 'BMS disconnected unexpectedly.');
      this._cleanupBleHandles();
      this.connectionState = 'disconnected';
      this._setStatus('Disconnected from BMS');
      this._notify();
    }
  }

  _onBleData(data) {
    this._addLog('rx', formatHex(data));
    if (this.activeProtocol === 'custom' || !this.hasReceivedTelemetry) {
      const order = [];
      if (this.codecs[this.activeProtocol]) order.push(this.activeProtocol);
      for (const p of ['jbd', 'daly', 'jk']) {
        if (!order.includes(p)) order.push(p);
      }
      for (const proto of order) {
        const codec = this.codecs[proto];
        const next = codec.feedBytes(data, this.telemetry);
        if (next) {
          if (this.activeProtocol !== proto) {
            this.activeProtocol = proto;
            this._addLog('sys', `Auto-detected ${PROTOCOL_LABELS[proto]} from live RX response.`);
            this._setStatus(`Connected (${PROTOCOL_LABELS[proto]})`);
            this._startPolling();
          }
          this.hasReceivedTelemetry = true;
          this._applyTelemetryUpdate(next);
          return;
        }
      }
      return;
    }

    const codec = this.codecs[this.activeProtocol];
    if (!codec) return;
    const next = codec.feedBytes(data, this.telemetry);
    if (next) {
      this.hasReceivedTelemetry = true;
      this._applyTelemetryUpdate(next);
    }
  }

  _applyTelemetryUpdate(next) {
    const wasUnlocked = this.telemetry.dischargeMosOn;
    const profile = detectBatteryProfile(next, next.deviceName);
    this.batteryProfile = profile;

    const enriched = {
      ...next,
      chemistryType: profile.chemistry,
      seriesCount: profile.seriesCount,
      modelName: next.modelName || profile.modelLabel,
    };
    this.telemetry = enriched;

    if (!this._autoConfiguredFromBattery && profile.recommended) {
      this._autoConfiguredFromBattery = true;
      this.settings = {
        ...this.settings,
        ...profile.recommended,
        nominalCapacityAh: enriched.nominalAh > 0 ? enriched.nominalAh : this.settings.nominalCapacityAh,
      };
      this._addLog(
        'sys',
        `Auto-detected ${profile.seriesLabel} ${profile.chemistry} (${profile.nominalVoltageLabel}) — synced protection presets.`,
      );
    }

    let guardTriggered = false;
    if (this.rakshakGuardEnabled && !this.userRequestedLock && wasUnlocked && !enriched.dischargeMosOn) {
      guardTriggered = true;
      this.blockedLockAttempts++;
      this.lastLockAlertAt = new Date();
      this._addLog('alert', 'UNAUTHORIZED LOCK DETECTED! Auto-unlocking Discharge MOS...');
      this.statusMessage = 'Blocked unauthorized lock! Restoring vehicle power...';
      this.unlockVehicle(true);
    }

    if (!guardTriggered && !this.isWritingCommand && this.connectionState === 'connected') {
      const pLabel = PROTOCOL_LABELS[enriched.protocol] || enriched.protocol;
      this.statusMessage = enriched.dischargeMosOn
        ? `Live (${pLabel}) • UNLOCKED (Drive ON)`
        : `Live (${pLabel}) • LOCKED (Drive OFF)`;
    }
    this._notify();
  }

  async _probeAllProtocols(force = false) {
    if (this.connectionState !== 'connected' || !this._writeChar) return;
    if (!force && this.hasReceivedTelemetry) return;
    clearInterval(this._pollTimer);
    this.isWritingCommand = true;
    this._addLog('sys', 'Running deep BMS probe (JBD/PIN/Padded/Daly/JK/Modbus/Pace)...');
    const pad20 = (arr) => {
      const out = new Array(20).fill(0);
      for (let i = 0; i < arr.length && i < 20; i++) out[i] = arr[i];
      return out;
    };
    const probes = [
      ['JBD 0x05', JbdBmsCodec.buildFrame(false, 0x05)],
      ['JBD 0x03', JbdBmsCodec.buildReadBasicInfo()],
      ['JBD 0x03 pad20', pad20(JbdBmsCodec.buildReadBasicInfo())],
      ['JBD PIN 123456', JbdBmsCodec.buildFrame(true, 0x06, [0x31, 0x32, 0x33, 0x34, 0x35, 0x36])],
      ['JBD PIN 000000', JbdBmsCodec.buildFrame(true, 0x06, [0x30, 0x30, 0x30, 0x30, 0x30, 0x30])],
      ['Daly 0x80', DalyBmsCodec.buildFrame(0x90, [], 0x80)],
      ['Daly 0x40', DalyBmsCodec.buildFrame(0x90, [], 0x40)],
      ['JK 0x97', JkBmsCodec.buildWriteRegisterFrame(0x97)],
      ['JK 0x96', JkBmsCodec.buildWriteRegisterFrame(0x96)],
      ['Modbus 0x03', [0x01, 0x03, 0x00, 0x00, 0x00, 0x10, 0x44, 0x06]],
      ['Modbus 0x04', [0x01, 0x04, 0x00, 0x00, 0x00, 0x10, 0xf1, 0xc6]],
      ['Pace ASCII', Array.from('~25014642E00201FD30\r', (c) => c.charCodeAt(0))],
    ];
    try {
      for (const [label, f] of probes) {
        if (!force && (this.hasReceivedTelemetry || this.connectionState !== 'connected')) break;
        try {
          await this._writeRaw(f);
          await sleep(280);
          if (this._notifyChar && this._notifyChar.properties.read) {
            await this._enqueueGatt(async () => {
              try {
                const dv = await this._notifyChar.readValue();
                const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
                if (bytes.some((b) => b !== 0)) {
                  const hex = formatHex(bytes);
                  this._addLog('rx', `READ(${label}): ${hex}`);
                  this._onBleData(Array.from(bytes));
                }
              } catch (_) {}
            });
          }
        } catch (e) {
          this._addLog('alert', `Probe ${label} err: ${e}`);
        }
      }
    } finally {
      this.isWritingCommand = false;
      this._startPolling();
    }
    if (force) {
      this._setRawError(
        this.hasReceivedTelemetry
          ? 'Probe succeeded — telemetry received!'
          : 'Deep probe finished with 0 RX bytes from BMS.',
      );
    }
    this._notify();
  }

  async sendJbdPin(pinStr) {
    const clean = String(pinStr || '').trim();
    if (!clean) return;
    const bytes = Array.from(clean, (ch) => ch.charCodeAt(0) & 0xff);
    this._addLog('sys', `Sending JBD PIN (${clean.length} chars) + polling 0x03...`);
    try {
      await this._writeRaw(JbdBmsCodec.buildFrame(true, 0x06, bytes));
      await sleep(200);
      await this._writeRaw(JbdBmsCodec.buildReadBasicInfo());
      await sleep(250);
    } catch (e) {
      this._setRawError(`PIN send failed: ${e}`);
    }
    this._notify();
  }

  _startPolling() {
    clearInterval(this._pollTimer);
    this._pollTimer = setInterval(() => this.pollOnce(), this.pollIntervalMs);
  }

  setPollInterval(ms) {
    this.pollIntervalMs = Math.max(800, Math.min(10000, ms));
    if (this.connectionState === 'connected') this._startPolling();
    this._addLog('sys', `Polling interval set to ${this.pollIntervalMs}ms`);
    this._notify();
  }

  async pollOnce() {
    if (this.connectionState !== 'connected' || this._isPolling || this.isWritingCommand) return;
    const codec = this.codecs[this.activeProtocol];
    if (!codec || !this._writeChar) return;
    this._isPolling = true;
    try {
      for (const cmd of codec.buildPollCommands()) {
        if (this.isWritingCommand || this.connectionState !== 'connected') break;
        await this._writeRaw(cmd);
        await sleep(220);
      }
    } catch (_) {
    } finally {
      this._isPolling = false;
    }
  }

  async _waitAndPollOnce() {
    for (let i = 0; i < 6 && this._isPolling; i++) await sleep(100);
    await this.pollOnce();
  }

  _enqueueGatt(fn) {
    const run = this._gattQueue.then(fn, fn);
    this._gattQueue = run.catch(() => {});
    return run;
  }

  async _writeRaw(bytes, target = null) {
    const c = target || this._writeChar;
    if (!c) return;
    return this._enqueueGatt(async () => {
      this._addLog('tx', formatHex(bytes));
      const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const preferNoResp = !!c.properties.writeWithoutResponse && !c.properties.write;

      const doWrite = async (noResp) => {
        if (noResp && typeof c.writeValueWithoutResponse === 'function') {
          await c.writeValueWithoutResponse(data);
        } else if (typeof c.writeValueWithResponse === 'function') {
          await c.writeValueWithResponse(data);
        } else {
          await c.writeValue(data);
        }
      };

      try {
        await doWrite(preferNoResp);
      } catch (e) {
        if (c.properties.write && c.properties.writeWithoutResponse) {
          await doWrite(!preferNoResp);
        } else {
          throw e;
        }
      }
      await sleep(80);
    });
  }

  async sendCustomHex(serviceUuid, charUuid, bytes) {
    if (this.isDemo) {
      this._addLog('tx', `[DEMO] ${formatHex(bytes)}`);
      this._notify();
      return;
    }
    const target = this._allWriteChars.find(
      (c) =>
        c.service.uuid.toLowerCase() === serviceUuid.toLowerCase() &&
        c.uuid.toLowerCase() === charUuid.toLowerCase(),
    );
    if (!target) {
      const msg = `Characteristic ${charUuid} not found.`;
      this._addLog('alert', msg);
      this._setRawError(msg);
      this._notify();
      return;
    }
    try {
      this._addLog('tx', `[${charUuid.slice(0, 8)}] ${formatHex(bytes)}`);
      await this._writeRaw(bytes, target);
      this._setStatus('Raw command sent — refreshing battery state...');
      await sleep(250);
      await this._waitAndPollOnce();
    } catch (e) {
      const msg = `Custom hex write failed: ${e}`;
      this._addLog('alert', msg);
      this._setRawError(msg);
    }
    this._notify();
  }

  async setBalancerSwitch(on) {
    this.settings.balancerEnabled = on;
    if (this.isDemo) {
      this.telemetry.balancerOn = on;
      this._addLog('sys', `Demo Balancer -> ${on ? 'ON' : 'OFF'}`);
      this._notify();
      return;
    }
    if (this.activeProtocol === 'jk') {
      await this.setJkSwitch(0x1f, 'Balancer', on);
    } else {
      this.telemetry.balancerOn = on;
      this._setStatus(
        `Balancer preference saved (${PROTOCOL_LABELS[this.activeProtocol]} balances automatically by voltage).`,
      );
      this._notify();
    }
  }

  async setJkSwitch(register, label, on) {
    this._addLog('sys', `${label} -> ${on ? 'ON' : 'OFF'}`);
    if (register === 0x1f) {
      this.settings.balancerEnabled = on;
      this.telemetry.balancerOn = on;
    } else if (register === 0x27) this.settings.heatingEnabled = on;
    else if (register === 0x28) this.settings.disableTempSensor = on;
    else if (register === 0x2b) this.settings.displayAlwaysOn = on;
    else if (register === 0x2c) this.settings.smartSleepEnabled = on;

    if (this.isDemo) {
      this._notify();
      return;
    }
    if (this.activeProtocol !== 'jk' || !this._writeChar) {
      const msg = `Register 0x${register.toString(16)} requires JK BMS.`;
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }
    try {
      await this._writeRaw(JkBmsCodec.buildSetSwitch(register, on));
    } catch (e) {
      this._addLog('alert', `${label} write failed: ${e}`);
      this._setStatus(`${label} write failed: ${e}`);
      this._setRawError(`${label} write failed: ${e}`);
    }
    this._notify();
  }

  async calibrateSoc(targetSocPercent) {
    const clamped = Math.max(0, Math.min(100, targetSocPercent));
    this._addLog('sys', `SOC Calibration -> ${clamped.toFixed(1)}%`);
    if (this.isDemo) {
      this.telemetry.socPercent = Math.round(clamped);
      this.telemetry.remainingAh = (this.settings.nominalCapacityAh * clamped) / 100.0;
      this._setStatus(`Demo SoC calibrated to ${clamped.toFixed(0)}%`);
      this._notify();
      return;
    }
    if (this.activeProtocol === 'daly' && this._writeChar) {
      try {
        await this._writeRaw(DalyBmsCodec.buildSetSocFrame(clamped));
        this._setStatus(`Sent Daly 0x21 SOC calibration (${clamped.toFixed(1)}%)`);
      } catch (e) {
        this._setRawError(`SOC calibration failed: ${e}`);
      }
    } else {
      this._setStatus('Direct BLE SOC calibration is supported on Daly BMS (0x21).');
    }
    this._notify();
  }

  async applyBmsSettings(next) {
    this.settings = { ...next };
    this._addLog(
      'sys',
      `Applying BMS settings: OVP=${next.cellOvpMv}mV, UVP=${next.cellUvpMv}mV, Bal=${next.balanceStartMv}mV, Cap=${next.nominalCapacityAh}Ah`,
    );
    if (this.isDemo) {
      this.telemetry.nominalAh = next.nominalCapacityAh;
      this.telemetry.balancerOn = next.balancerEnabled;
      this._setStatus('Applied settings in Demo Mode');
      this._notify();
      return;
    }
    if (!this._writeChar) {
      this._setStatus('Connect to a BMS before writing settings.');
      this._notify();
      return;
    }
    try {
      let frames;
      if (this.activeProtocol === 'jbd') {
        frames = JbdBmsCodec.buildApplySettingsSequence(next);
      } else if (this.activeProtocol === 'jk') {
        frames = JkBmsCodec.buildApplySettingsSequence(next);
      } else {
        this._setStatus('EEPROM threshold writes are supported for JBD & JK.');
        this._notify();
        return;
      }
      for (const f of frames) {
        await this._writeRaw(f);
        await sleep(140);
      }
      this._setStatus(`Updated ${PROTOCOL_LABELS[this.activeProtocol]} settings successfully.`);
      await this._waitAndPollOnce();
    } catch (e) {
      this._addLog('alert', `Settings write failed: ${e}`);
      this._setStatus(`Settings write error: ${e}`);
      this._setRawError(`Settings write error: ${e}`);
    }
    this._notify();
  }

  async unlockVehicle(fromGuard = false) {
    this.userRequestedLock = false;
    await this.setMosStates(true, true, fromGuard ? 'Rakshak Auto-Unlock' : 'User Unlock Vehicle');
    if (
      !this.isDemo &&
      this.connectionState === 'connected' &&
      this.activeProtocol === 'jbd' &&
      !this.telemetry.dischargeMosOn &&
      this._writeChar
    ) {
      this._addLog('sys', 'JBD still locked; sending EEPROM-wrapped strong unlock sequence...');
      try {
        for (const cmd of JbdBmsCodec.buildStrongUnlockSequence()) {
          await this._writeRaw(cmd);
          await sleep(140);
        }
        await sleep(300);
        await this._waitAndPollOnce();
      } catch (e) {
        this._addLog('alert', `JBD strong unlock failed: ${e}`);
        this._setRawError(`JBD strong unlock failed: ${e}`);
        this._notify();
      }
    }
    if (!fromGuard && !this.isDemo && this.connectionState === 'connected' && !this.telemetry.dischargeMosOn) {
      this._setRawError('Unlock command sent, but Discharge MOS is still OFF (locked).');
      this._notify();
    }
  }

  async lockVehicle() {
    this.userRequestedLock = true;
    await this.setMosStates(this.telemetry.chargeMosOn, false, 'User Immobilize / Lock Vehicle');
  }

  async setChargeMos(on) {
    await this.setMosStates(on, this.telemetry.dischargeMosOn, on ? 'Enable Charge MOS' : 'Disable Charge MOS');
  }

  async setDischargeMos(on) {
    this.userRequestedLock = !on;
    await this.setMosStates(this.telemetry.chargeMosOn, on, on ? 'Enable Discharge MOS' : 'Disable Discharge MOS');
  }

  async setMosStates(chargeOn, dischargeOn, reason) {
    this._addLog('sys', `${reason} -> CHG=${chargeOn ? 'ON' : 'OFF'}, DIS=${dischargeOn ? 'ON' : 'OFF'}`);
    if (this.isDemo) {
      this._demoChargeOn = chargeOn;
      this._demoDischargeOn = dischargeOn;
      this.telemetry = {
        ...this.telemetry,
        chargeMosOn: chargeOn,
        dischargeMosOn: dischargeOn,
        lastUpdated: new Date(),
      };
      this._setStatus(
        dischargeOn ? 'Vehicle UNLOCKED (Discharge MOS ON)' : 'Vehicle LOCKED (Discharge MOS OFF)',
      );
      this._notify();
      return;
    }

    const codec = this.codecs[this.activeProtocol];
    if (!codec || !this._writeChar) {
      if (this.activeProtocol === 'custom' && this._allWriteChars.length) {
        await this.forceUnlockAllProtocols();
        return;
      }
      this._setStatus('Connect to a BMS first.');
      this._notify();
      return;
    }

    this.isWritingCommand = true;
    this._setStatus(
      dischargeOn ? 'Sending Unlock command...' : 'Sending Lock command...',
    );
    try {
      const cmds = codec.buildSetMosCommands(chargeOn, dischargeOn);
      for (const cmd of cmds) {
        await this._writeRaw(cmd);
        await sleep(150);
      }
      this._setStatus('Command sent — reading live battery state...');
      await sleep(250);
      await this._waitAndPollOnce();
      if (!this.isDemo && this.telemetry.dischargeMosOn !== dischargeOn) {
        await sleep(450);
        await this._waitAndPollOnce();
      }
    } catch (e) {
      this._addLog('alert', `MOS command failed: ${e}`);
      this._setStatus(`Command error: ${e}`);
      this._setRawError(`MOS command failed: ${e}`);
    } finally {
      this.isWritingCommand = false;
      this._notify();
    }
  }

  async forceUnlockAllProtocols() {
    if (this.isDemo) {
      await this.unlockVehicle();
      return;
    }
    if (this.connectionState !== 'connected') {
      this._setStatus('Connect to a BMS first.');
      this._notify();
      return;
    }
    const targets = this._writeChar ? [this._writeChar] : this._allWriteChars;
    if (!targets.length) {
      const msg = 'No writable GATT characteristic found on this device.';
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }

    this.userRequestedLock = false;
    this.isWritingCommand = true;
    this._setStatus('Sending Force Unlock across all BMS protocols...');
    this._notify();

    const frames = [
      ...JbdBmsCodec.buildStrongUnlockSequence(),
      DalyBmsCodec.buildFrame(0xda, [0x01], 0x80),
      DalyBmsCodec.buildFrame(0xd9, [0x01], 0x80),
      DalyBmsCodec.buildFrame(0xda, [0x01], 0x40),
      DalyBmsCodec.buildFrame(0xd9, [0x01], 0x40),
      JkBmsCodec.buildWriteRegisterFrame(0x1d, 1, 4),
      JkBmsCodec.buildWriteRegisterFrame(0x1e, 1, 4),
    ];

    try {
      for (const ch of targets) {
        for (const f of frames) {
          try {
            await this._writeRaw(f, ch);
          } catch (_) {}
          await sleep(90);
        }
      }
      await sleep(300);
      await this._waitAndPollOnce();
      if (this.telemetry.dischargeMosOn) {
        this._setStatus('Vehicle UNLOCKED (Discharge MOS ON)');
      } else if (this.telemetry.activeProtections.length) {
        const msg = `BMS active fault blocking unlock: ${this.telemetry.activeProtections.join(', ')}`;
        this._setStatus(msg);
        this._setRawError(msg);
      } else {
        this._setStatus('Force unlock sent — check Logs tab for BMS reply.');
        this._setRawError('Force unlock sent across all protocols, but Discharge MOS stayed OFF.');
      }
    } finally {
      this.isWritingCommand = false;
      this._notify();
    }
  }

  startDemoMode(protocol = 'jbd') {
    this.disconnect();
    this.activeProtocol = protocol === 'auto' || protocol === 'custom' ? 'jbd' : protocol;
    this.connectionState = 'demoMode';
    this._demoChargeOn = true;
    this._demoDischargeOn = false;
    this.userRequestedLock = false;
    this.blockedLockAttempts = 0;

    this._updateDemoTelemetry();
    this._setStatus(`Demo Mode active (${PROTOCOL_LABELS[this.activeProtocol]}) — Battery starts LOCKED`);
    this._addLog('sys', 'Started Toto 51.2V 100Ah LFP Simulator (Discharge MOS starts OFF / Locked).');
    this._demoTimer = setInterval(() => this._updateDemoTelemetry(), 2000);
    this._notify();
  }

  simulateStrangerLockAttack() {
    if (!this.isDemo) return;
    this._demoDischargeOn = false;
    this._addLog('rx', 'SIMULATED ATTACK: External BLE device wrote Discharge OFF!');
    this._applyTelemetryUpdate({
      ...this.telemetry,
      dischargeMosOn: false,
      currentA: 0.0,
      lastUpdated: new Date(),
    });
  }

  _updateDemoTelemetry() {
    const baseCells = Array.from({ length: 16 }, (_, i) => {
      const jitter = (Math.random() - 0.5) * 0.006;
      return Number((3.318 + (i % 3) * 0.003 + jitter).toFixed(3));
    });
    const totalV = baseCells.reduce((s, v) => s + v, 0);
    const currentA = this._demoDischargeOn ? -Number((18.5 + Math.random() * 6).toFixed(1)) : 0.0;
    this.telemetry = {
      protocol: this.activeProtocol,
      deviceName: 'TOTO-LFP-51V100Ah (Demo)',
      deviceId: 'DE:MO:51:20:16:S0',
      totalVoltageV: Number(totalV.toFixed(2)),
      currentA,
      socPercent: 76,
      remainingAh: 76.4,
      nominalAh: 100.0,
      cycleCount: 142,
      chargeMosOn: this._demoChargeOn,
      dischargeMosOn: this._demoDischargeOn,
      balancerOn: true,
      cellVoltagesV: baseCells,
      temperaturesC: [32.4, 34.1, 33.0],
      protectionFlags: 0,
      activeProtections: [],
      firmwareVersion: 'v2.4-SIM',
      lastUpdated: new Date(),
    };
    this._notify();
  }

  async disconnect() {
    clearInterval(this._pollTimer);
    this._pollTimer = null;
    clearTimeout(this._probeTimer);
    this._probeTimer = null;
    clearInterval(this._demoTimer);
    this._demoTimer = null;
    this._cleanupBleHandles();
    try {
      if (this._device) {
        this._device.removeEventListener('gattserverdisconnected', this._onDisconnectedBound);
        if (this._device.gatt && this._device.gatt.connected) {
          this._device.gatt.disconnect();
        }
      }
    } catch (_) {}
    this._device = null;
    this._server = null;
    this.connectionState = 'disconnected';
    this.hasReceivedTelemetry = false;
    this.isWritingCommand = false;
    this.batteryProfile = null;
    this._autoConfiguredFromBattery = false;
    this.discoveredCharacteristics = [];
    this._allWriteChars = [];
    this.telemetry = createEmptyTelemetry();
    this._setStatus('Disconnected');
    this._notify();
  }

  _cleanupBleHandles() {
    for (const { char, handler } of this._notifyListeners) {
      try {
        char.removeEventListener('characteristicvaluechanged', handler);
      } catch (_) {}
    }
    this._notifyListeners = [];
    this._writeChar = null;
    this._notifyChar = null;
  }
}
