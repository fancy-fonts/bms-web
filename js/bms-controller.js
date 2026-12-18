import {
  DalyBmsCodec,
  JbdBmsCodec,
  JkBmsCodec,
  PROTOCOL_LABELS,
  createDefaultSettings,
  createEmptyTelemetry,
  detectBatteryProfile,
  explainIncomingFrame,
  formatHex,
  validateSettings,
} from './bms-codec.js?v=20261217f';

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
    this._hwVersionRequested = false;
    this.emptyFrameCount = 0;
    this.noDataReason = null;
    this.lastFrameAt = null;
    this.telemetryTimeoutMs = 3500;
    this._telemetryTimer = null;
    this._bootstrapReads = 0;
    this.deviceAnswers = false;
    this.ackFrames = 0;
    this.unparsedFrames = 0;
    this.detecting = false;
    this.detectedAckProtocol = null;
    this._detectCandidate = null;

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
      `EmptyFrames: ${this.emptyFrameCount} | LastValidFrame: ${this.lastFrameAt ? this.lastFrameAt.toLocaleTimeString() : 'never'}`,
    );
    if (this.noDataReason) lines.push(`NoData: ${this.noDataReason}`);
    lines.push(
      `DeviceAnswers: ${this.deviceAnswers} | FramedReplies: ${this.ackFrames} | UnrecognisedFrames: ${this.unparsedFrames} | JbdVariantFrames: ${this.codecs.jbd.variantFrames}`,
    );
    lines.push(
      `DetectedProtocol: ${this.detectedAckProtocol ? `${PROTOCOL_LABELS[this.detectedAckProtocol]} (acknowledges, no data)` : PROTOCOL_LABELS[this.activeProtocol] || this.activeProtocol} | Saved: ${this.recallProtocolForDevice() || 'none'} | Detecting: ${this.detecting}`,
    );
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

      const isManual =
        this.selectedProtocol !== 'auto' && this.codecs[this.selectedProtocol]
          ? this.selectedProtocol
          : null;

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
      }

      let subscribed = false;
      if (this._notifyChar) {
        subscribed = await this._subscribeCharacteristic(this._notifyChar);
      }

      this.connectionState = 'connected';
      this.activeProtocol = isManual || 'custom';
      this.telemetry = createEmptyTelemetry(this.activeProtocol, devName, device.id);
      this.hasReceivedTelemetry = false;
      this.emptyFrameCount = 0;
      this.noDataReason = null;
      this.lastFrameAt = null;
      this._bootstrapReads = 0;
      this.deviceAnswers = false;
      this.ackFrames = 0;
      this.unparsedFrames = 0;
      this.detectedAckProtocol = null;

      if (!subscribed) {
        this._markNoData(
          `Connected to ${devName}, but notifications could not be enabled${
            this._notifyChar ? ` on ${this._notifyChar.uuid.slice(0, 8)}` : ''
          }. No commands were sent.`,
        );
        return true;
      }
      if (!this._writeChar) {
        this._markNoData(
          'Connected, but this device has no writable GATT characteristic, so no BMS protocol can be tried. Nothing was sent.',
        );
        return true;
      }

      this._addLog(
        'sys',
        `Connected to ${devName}${
          detected ? ` (GATT services match ${PROTOCOL_LABELS[detected]})` : ' (non-standard GATT UUIDs)'
        }.`,
      );

      const saved = isManual ? null : this.recallProtocolForDevice();
      if (isManual) {
        this.activeProtocol = isManual;
        this.rememberProtocolForDevice(isManual);
        this._addLog('sys', `Protocol chosen manually: ${PROTOCOL_LABELS[isManual]}. Detection skipped.`);
        this._setStatus(`Connected (${PROTOCOL_LABELS[isManual]}) — waiting for first frame...`);
        this._notify();
        this._armTelemetryWatchdog();
        await this.pollOnce();
        this._startPolling();
        return true;
      }
      if (saved && this.codecs[saved]) {
        this.activeProtocol = saved;
        this._addLog(
          'sys',
          `Saved protocol for this device: ${PROTOCOL_LABELS[saved]}. Detection skipped, use Re-detect to try again.`,
        );
        this._setStatus(`Connected (${PROTOCOL_LABELS[saved]}) — waiting for first frame...`);
        this._notify();
        this._armTelemetryWatchdog();
        await this.pollOnce();
        this._startPolling();
        return true;
      }

      await this._runDetection(this._detectionOrder(detected));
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

  // ---- Protocol detection -------------------------------------------------
  // One protocol at a time, read requests only, stop at the first protocol that
  // answers with a valid frame. Nothing here changes battery state.

  _protocolStorageKey() {
    const id = (this._device && this._device.id) || '';
    const name = (this.telemetry && this.telemetry.deviceName) || '';
    const key = (id || name || 'unknown').replace(/[^a-zA-Z0-9:_-]/g, '_');
    return `toto_proto_${key}`;
  }

  recallProtocolForDevice() {
    try {
      const v = localStorage.getItem(this._protocolStorageKey());
      return this.codecs[v] ? v : null;
    } catch (_) {
      return null;
    }
  }

  rememberProtocolForDevice(proto) {
    try {
      localStorage.setItem(this._protocolStorageKey(), proto);
    } catch (_) {}
  }

  forgetProtocolForDevice() {
    try {
      localStorage.removeItem(this._protocolStorageKey());
    } catch (_) {}
  }

  _detectReadFrame(proto) {
    if (proto === 'jbd') return JbdBmsCodec.buildReadBasicInfo();
    if (proto === 'daly') return DalyBmsCodec.buildFrame(0x90, [], 0x80);
    // JK reads with a zero-length register request, the same frame the poll loop uses.
    return JkBmsCodec.buildWriteRegisterFrame(0x97);
  }

  _detectionOrder(hint) {
    const order = [];
    if (this.selectedProtocol !== 'auto' && this.codecs[this.selectedProtocol]) {
      order.push(this.selectedProtocol);
    }
    const remembered = this.recallProtocolForDevice();
    if (remembered && !order.includes(remembered)) order.push(remembered);
    if (hint && this.codecs[hint] && !order.includes(hint)) order.push(hint);
    for (const p of ['jbd', 'daly', 'jk']) {
      if (!order.includes(p)) order.push(p);
    }
    return order;
  }

  async _waitForValidFrame(ms) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.hasReceivedTelemetry) return true;
      await sleep(80);
    }
    return this.hasReceivedTelemetry;
  }

  async _probeOneProtocol(proto, waitMs) {
    const codec = this.codecs[proto];
    if (!codec) return { proto, data: false, framed: false };
    codec.reset();
    this._detectCandidate = proto;
    this.hasReceivedTelemetry = false;
    this.deviceAnswers = false;
    this.ackFrames = 0;
    this.unparsedFrames = 0;
    this.emptyFrameCount = 0;
    this._addLog('sys', `Detect: one ${PROTOCOL_LABELS[proto]} read request (read-only).`);
    this._setStatus(`Detecting BMS protocol: ${PROTOCOL_LABELS[proto]}...`);
    this._notify();
    try {
      await this._writeRaw(this._detectReadFrame(proto));
    } catch (e) {
      this._addLog('alert', `Detect write error (${PROTOCOL_LABELS[proto]}): ${e}`);
    }
    const data = await this._waitForValidFrame(waitMs);
    const framed = this.deviceAnswers || this.ackFrames > 0;
    this._detectCandidate = null;
    return { proto, data, framed };
  }

  async _runDetection(order, opts = {}) {
    const waitMs = opts.waitMs || 1250;
    this.detecting = true;
    clearInterval(this._pollTimer);
    this._pollTimer = null;
    clearTimeout(this._telemetryTimer);
    const tried = [];
    let winner = null;
    let ackOnly = null;
    try {
      for (const proto of order) {
        if (this.connectionState !== 'connected') break;
        const r = await this._probeOneProtocol(proto, waitMs);
        tried.push(r);
        if (r.data) {
          winner = proto;
          break;
        }
        if (r.framed && !ackOnly) ackOnly = proto;
      }
    } finally {
      this.detecting = false;
    }

    const summary = tried
      .map((t) => `${PROTOCOL_LABELS[t.proto]}: ${t.data ? 'data' : t.framed ? 'ack only' : 'no reply'}`)
      .join(' | ');
    this._addLog('sys', `Detect result: ${summary}`);

    if (winner) {
      this.activeProtocol = winner;
      this.telemetry = { ...this.telemetry, protocol: winner };
      this.codecs[winner].reset();
      this.hasReceivedTelemetry = false;
      this.deviceAnswers = false;
      this.ackFrames = 0;
      this.detectedAckProtocol = null;
      if (opts.remember !== false) this.rememberProtocolForDevice(winner);
      this._setStatus(`Detected ${PROTOCOL_LABELS[winner]} — reading battery data`);
      this._addLog('sys', `${PROTOCOL_LABELS[winner]} selected and saved for this device.`);
      this._notify();
      this._armTelemetryWatchdog();
      await this.pollOnce();
      this._startPolling();
      return { winner, ackOnly: null, tried };
    }

    if (ackOnly) {
      this.activeProtocol = ackOnly;
      this.telemetry = { ...this.telemetry, protocol: ackOnly };
      this.detectedAckProtocol = ackOnly;
      this.deviceAnswers = true;
      if (opts.remember !== false) this.rememberProtocolForDevice(ackOnly);
      this._markNoData(
        `Detected ${PROTOCOL_LABELS[ackOnly]}: the battery answers commands but sends no battery data. No lock, unlock or settings command was sent.`,
      );
      return { winner: null, ackOnly, tried };
    }

    this.activeProtocol = 'custom';
    this.detectedAckProtocol = null;
    this._markNoData('No BMS protocol answered the read requests. Nothing was written to the device.');
    return { winner: null, ackOnly: null, tried };
  }

  async redetectProtocol() {
    if (this.isDemo) return;
    if (this.connectionState !== 'connected' || !this._writeChar) {
      this._setStatus('Connect to a BMS first.');
      this._notify();
      return;
    }
    this.forgetProtocolForDevice();
    this._addLog('sys', 'Re-detect requested: clearing the saved protocol for this device.');
    await this._runDetection(this._detectionOrder(null));
    this._notify();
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
      this._addLog('sys', `Notifications ON for ${char.uuid.slice(0, 8)}`);
      return true;
    } catch (e) {
      this._addLog('alert', `Notify subscribe failed (${char.uuid}): ${e}`);
      return false;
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
    if (!Array.isArray(data) || !data.length) return;
    this._addLog('rx', formatHex(data));

    // Zeros carry no data on their own, but a single notification can still be one
    // slice of a larger frame, so the bytes go to the codecs either way.
    const allZero = data.every((b) => (b & 0xff) === 0);
    if (allZero) {
      this.emptyFrameCount++;
      if (this.emptyFrameCount === 1) {
        this._addLog('alert', 'Device is notifying empty frames (all zero bytes). That carries no data.');
      }
    }

    const order = [];
    if (this._detectCandidate && this.codecs[this._detectCandidate]) {
      // During detection only the protocol being tried may decode the bytes.
      order.push(this._detectCandidate);
    } else if (this.codecs[this.activeProtocol]) order.push(this.activeProtocol);
    // Until the first valid frame arrives, also try the other codecs. Parsing is
    // read-only, and it is how a mis-bound device gets identified. Nothing is
    // written here, so this is not a protocol spray.
    if (!this._detectCandidate && (!this.hasReceivedTelemetry || this.activeProtocol === 'custom')) {
      for (const p of ['jbd', 'daly', 'jk']) {
        if (!order.includes(p)) order.push(p);
      }
    }

    for (const proto of order) {
      const codec = this.codecs[proto];
      if (!codec) continue;
      const next = codec.feedBytes(data, this.telemetry);
      if (!next) continue;
      if (this.activeProtocol !== proto) {
        this.activeProtocol = proto;
        this._addLog('sys', `Auto-detected ${PROTOCOL_LABELS[proto]} from live RX response.`);
      }
      this._onFirstValidFrame();
      this._applyTelemetryUpdate(next);
      return;
    }

    if (allZero) return;

    // Nothing decoded into telemetry. Record what the device actually sent so the
    // log and the diagnostic report carry evidence instead of a guess.
    const framed = data[0] === 0xdd || data[0] === 0xa5 || (data[0] === 0x55 && data[1] === 0xaa);
    if (framed) {
      this.deviceAnswers = true;
      this.ackFrames += 1;
    } else {
      this.unparsedFrames += 1;
    }
    if (this.ackFrames + this.unparsedFrames <= 8) {
      this._addLog('sys', explainIncomingFrame(data));
    }
  }

  _onFirstValidFrame() {
    if (!this.hasReceivedTelemetry) {
      clearTimeout(this._telemetryTimer);
      this.noDataReason = null;
      this._bootstrapReads = 0;
      this._addLog('sys', `Valid ${PROTOCOL_LABELS[this.activeProtocol]} frame received.`);
      this._setStatus(`Connected (${PROTOCOL_LABELS[this.activeProtocol]})`);
      if (!this.detecting) this._startPolling();
      this._requestHardwareVersion();
    }
    this.hasReceivedTelemetry = true;
    this.lastFrameAt = new Date();
  }

  _noDataMessage() {
    if (this.deviceAnswers) {
      return 'Battery is answering but sends no battery data: every reply so far is a command acknowledgement with no data. No lock, unlock or settings command was sent.';
    }
    if (this.emptyFrameCount > 0) {
      return 'Device connected but no data: it is sending only empty (all-zero) frames. Nothing was sent to it.';
    }
    return 'Device connected but no data: no frame came back. Nothing was sent to it.';
  }

  // Read-only: ask a JBD BMS for its hardware/model string once per connection.
  _requestHardwareVersion() {
    if (this._hwVersionRequested || this.activeProtocol !== 'jbd' || !this._writeChar) return;
    this._hwVersionRequested = true;
    this._writeRaw(JbdBmsCodec.buildReadHardwareVersion()).catch((e) => {
      this._addLog('alert', `Hardware version read failed: ${e}`);
    });
  }

  _armTelemetryWatchdog(ms = this.telemetryTimeoutMs) {
    clearTimeout(this._telemetryTimer);
    this._telemetryTimer = setTimeout(() => {
      if (this.connectionState === 'connected' && !this.hasReceivedTelemetry) {
        this._markNoData(this._noDataMessage());
      }
    }, ms);
  }

  _markNoData(reason) {
    clearInterval(this._pollTimer);
    this._pollTimer = null;
    this.noDataReason = reason;
    this._setStatus(reason);
    this._addLog('alert', reason);
    this._notify();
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

  // Read-only re-probe. Sends only this device's own protocol read requests, and
  // nothing at all when the protocol could not be identified from the GATT map.
  async probeBoundProtocol(force = false) {
    if (this.connectionState !== 'connected') {
      this._setStatus('Connect to a BMS first.');
      this._notify();
      return;
    }
    if (!force && this.hasReceivedTelemetry) return;

    const proto = this.activeProtocol;
    const codec = this.codecs[proto];
    if (!codec) {
      const msg =
        "This device's BMS protocol is not identified from its GATT services, so no probe frames were sent. Pick your BMS type in the protocol list, or send the right frames yourself from the Raw Hex console.";
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }
    if (!this._writeChar) {
      const msg = 'No writable GATT characteristic found on this device.';
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }

    // Every frame below is a read request for the bound protocol. Nothing here
    // changes BMS state, and no other protocol's frames are sent.
    const frames =
      proto === 'jbd'
        ? [JbdBmsCodec.buildReadBasicInfo(), JbdBmsCodec.buildReadCellVoltages()]
        : proto === 'daly'
          ? [DalyBmsCodec.buildFrame(0x90, [], 0x80), DalyBmsCodec.buildFrame(0x93, [], 0x80)]
          : [JkBmsCodec.buildWriteRegisterFrame(0x97), JkBmsCodec.buildWriteRegisterFrame(0x96)];

    clearInterval(this._pollTimer);
    this._pollTimer = null;
    this.isWritingCommand = true;
    this._addLog('sys', `Read-only re-probe: sending ${PROTOCOL_LABELS[proto]} read requests only (no writes).`);
    this._notify();
    try {
      for (const f of frames) {
        if (this.connectionState !== 'connected') break;
        try {
          await this._writeRaw(f);
        } catch (e) {
          this._addLog('alert', `Probe write error: ${e}`);
        }
        await sleep(320);
      }
      await sleep(500);
    } finally {
      this.isWritingCommand = false;
    }

    if (this.hasReceivedTelemetry) {
      this._setStatus(`Read-only re-probe: data received (${PROTOCOL_LABELS[this.activeProtocol]}).`);
      this._startPolling();
    } else {
      this._markNoData(this._noDataMessage());
    }
    this._notify();
  }

  async sendJbdPin(pinStr) {
    const clean = String(pinStr || '').trim();
    if (!clean) return;
    if (this.activeProtocol !== 'jbd' || !this._writeChar) {
      const msg = 'A JBD PIN is a JBD-only command. Nothing was sent: this device is not bound to the JBD protocol.';
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._notify();
      return;
    }
    const bytes = Array.from(clean, (ch) => ch.charCodeAt(0) & 0xff);
    if (!this.hasReceivedTelemetry) {
      this._addLog(
        'alert',
        'No data has been received from this BMS yet. Sending a PIN is a write to the device.',
      );
    }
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
    if (!this.hasReceivedTelemetry) {
      // Read requests may bootstrap the link, but stop after a few rounds instead
      // of talking to a device that never answers.
      if (this._bootstrapReads >= 3) return;
      this._bootstrapReads += 1;
    }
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
    if (target && target.service.uuid.toLowerCase().includes('ff00') && !JbdBmsCodec.looksLikeFrame(bytes)) {
      const msg =
        'Blocked: this characteristic belongs to the JBD service (ff00) and that frame is not a JBD frame (0xDD ... 0x77). Nothing was sent. Pick the characteristic that matches your BMS protocol.';
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._notify();
      return;
    }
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
    if (this.isDemo) {
      this.settings.balancerEnabled = on;
      this.telemetry.balancerOn = on;
      this._addLog('sys', `Demo Balancer -> ${on ? 'ON' : 'OFF'}`);
      this._notify();
      return;
    }
    if (this.activeProtocol === 'jk' && this._writeChar) {
      await this.setJkSwitch(0x1f, 'Balancer', on);
      return;
    }
    const msg = `Auto cell balance is a JK-only register. Nothing was written to this ${
      PROTOCOL_LABELS[this.activeProtocol] || this.activeProtocol
    } BMS, so the switch stays as the battery reports it.`;
    this._addLog('alert', msg);
    this._setStatus(msg);
    this._notify();
  }

  async setJkSwitch(register, label, on) {
    this._addLog('sys', `${label} -> ${on ? 'ON' : 'OFF'}`);

    if (!this.isDemo && (this.activeProtocol !== 'jk' || !this._writeChar)) {
      const msg = `${label} is a JK-only register (0x${register.toString(16)}). Nothing was written to this ${
        PROTOCOL_LABELS[this.activeProtocol] || this.activeProtocol
      } BMS.`;
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }
    if (!this.isDemo && !this.hasReceivedTelemetry) {
      const msg = `${label} was not sent: no data from the battery yet.`;
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }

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
    const clamped = Math.max(0, Math.min(100, Number(targetSocPercent)));
    if (!Number.isFinite(clamped)) {
      this._setStatus('SOC calibration needs a target between 0 and 100.');
      this._notify();
      return;
    }
    this._addLog('sys', `SOC Calibration -> ${clamped.toFixed(1)}%`);
    if (this.isDemo) {
      this.telemetry.socPercent = Math.round(clamped);
      this.telemetry.remainingAh = (this.settings.nominalCapacityAh * clamped) / 100.0;
      this._setStatus(`Demo SoC calibrated to ${clamped.toFixed(0)}%`);
      this._notify();
      return;
    }
    if (this.connectionState !== 'connected' || !this._writeChar) {
      this._setStatus('Connect to a BMS first.');
      this._notify();
      return;
    }
    if (!this.hasReceivedTelemetry) {
      const msg = 'No data from the battery, so the SOC calibration frame was not sent.';
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._notify();
      return;
    }
    if (this.activeProtocol === 'daly') {
      try {
        await this._writeRaw(DalyBmsCodec.buildSetSocFrame(clamped));
        this._setStatus(`Sent Daly 0x21 SOC calibration (${clamped.toFixed(1)}%)`);
      } catch (e) {
        this._setRawError(`SOC calibration failed: ${e}`);
      }
    } else {
      const msg = `SOC calibration over BLE is only implemented for Daly (0x21). Nothing was sent to this ${
        PROTOCOL_LABELS[this.activeProtocol] || this.activeProtocol
      } BMS.`;
      this._addLog('alert', msg);
      this._setStatus(msg);
    }
    this._notify();
  }

  async applyBmsSettings(next) {
    const errors = validateSettings(next);
    if (errors.length) {
      const msg = `Settings not applied: ${errors.join('; ')}.`;
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }

    if (!this.isDemo) {
      if (this.connectionState !== 'connected' || !this._writeChar) {
        this._setStatus('Connect to a BMS before writing settings.');
        this._notify();
        return;
      }
      if (!this.hasReceivedTelemetry) {
        const msg =
          'No data from the battery, so no settings were written. The app will not write EEPROM until the battery is answering.';
        this._addLog('alert', msg);
        this._setStatus(msg);
        this._setRawError(msg);
        this._notify();
        return;
      }
      if (this.activeProtocol !== 'jbd' && this.activeProtocol !== 'jk') {
        const msg = `EEPROM threshold writes are only implemented for JBD and JK. Nothing was written to this ${
          PROTOCOL_LABELS[this.activeProtocol] || this.activeProtocol
        } BMS.`;
        this._addLog('alert', msg);
        this._setStatus(msg);
        this._setRawError(msg);
        this._notify();
        return;
      }
    }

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
    try {
      const frames =
        this.activeProtocol === 'jbd'
          ? JbdBmsCodec.buildApplySettingsSequence(next)
          : JkBmsCodec.buildApplySettingsSequence(next);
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

    if (!this.isDemo && this.connectionState === 'connected' && !this.hasReceivedTelemetry) {
      const msg =
        'Device connected but no data. Unlock was NOT sent: the app cannot confirm this battery is reachable.';
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }

    await this.setMosStates(true, true, fromGuard ? 'Rakshak Auto-Unlock' : 'User Unlock Vehicle');
    if (!this.hasReceivedTelemetry) return; // setMosStates refused and explained why

    if (
      !this.isDemo &&
      this.connectionState === 'connected' &&
      this.activeProtocol === 'jbd' &&
      !this.telemetry.dischargeMosOn &&
      this._writeChar
    ) {
      this._addLog('sys', 'JBD still reports locked; sending EEPROM-wrapped strong unlock sequence...');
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

    if (!fromGuard && !this.isDemo && this.connectionState === 'connected') {
      if (this.telemetry.dischargeMosOn) {
        this._setStatus('Vehicle UNLOCKED (Discharge MOS ON)');
      } else {
        this._setRawError(
          'Unlock frames were sent, but the BMS still reports Discharge MOS OFF. The battery is not unlocking — check the Logs tab for its replies.',
        );
      }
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

    if (this.connectionState !== 'connected') {
      this._setStatus('Connect to a BMS first.');
      this._notify();
      return;
    }

    if (!this.hasReceivedTelemetry) {
      const msg =
        'No data from the battery, so no lock or unlock command was sent. The app will not change MOS state until the battery is answering.';
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }

    const codec = this.codecs[this.activeProtocol];
    if (!codec || !this._writeChar) {
      const msg =
        this.activeProtocol === 'custom'
          ? "This device's BMS protocol is not identified, so no lock or unlock command was sent. Pick your BMS type in the protocol list, or send the frames yourself from the Raw Hex console."
          : `MOS switching is not supported for ${PROTOCOL_LABELS[this.activeProtocol] || this.activeProtocol}. Nothing was sent.`;
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._setRawError(msg);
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

  // Force unlock, scoped to the protocol this device actually speaks. Never sends
  // another protocol's frames to a characteristic bound to JBD/Daly/JK.
  async forceUnlockBoundProtocol() {
    if (this.isDemo) {
      await this.unlockVehicle();
      return;
    }
    if (this.connectionState !== 'connected') {
      this._setStatus('Connect to a BMS first.');
      this._notify();
      return;
    }
    if (!this.hasReceivedTelemetry) {
      const msg =
        'No data from the battery, so no unlock frames were sent. Force unlock needs a working telemetry link first.';
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }
    const proto = this.activeProtocol;
    const codec = this.codecs[proto];
    if (!codec || !this._writeChar) {
      const msg = this._allWriteChars.length
        ? "This device's BMS protocol is not identified, so no unlock frames were sent. Pick your BMS type in the protocol list, or use the Raw Hex console with the right frames."
        : 'No writable GATT characteristic found on this device.';
      this._addLog('alert', msg);
      this._setStatus(msg);
      this._setRawError(msg);
      this._notify();
      return;
    }

    const frames =
      proto === 'jbd'
        ? JbdBmsCodec.buildStrongUnlockSequence()
        : proto === 'daly'
          ? [
              DalyBmsCodec.buildFrame(0xda, [0x01], 0x80),
              DalyBmsCodec.buildFrame(0xd9, [0x01], 0x80),
              DalyBmsCodec.buildFrame(0xda, [0x01], 0x40),
              DalyBmsCodec.buildFrame(0xd9, [0x01], 0x40),
            ]
          : [JkBmsCodec.buildWriteRegisterFrame(0x1d, 1, 4), JkBmsCodec.buildWriteRegisterFrame(0x1e, 1, 4)];

    this.userRequestedLock = false;
    this.isWritingCommand = true;
    this._setStatus(`Sending force unlock for ${PROTOCOL_LABELS[proto]}...`);
    this._notify();

    try {
      for (const f of frames) {
        try {
          await this._writeRaw(f);
        } catch (e) {
          this._addLog('alert', `Force unlock write error: ${e}`);
        }
        await sleep(90);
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
        const msg = `Force unlock frames sent to the ${PROTOCOL_LABELS[proto]} BMS, but it still reports Discharge MOS OFF.`;
        this._setStatus(msg);
        this._setRawError(msg);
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
    clearTimeout(this._telemetryTimer);
    this._telemetryTimer = null;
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
    this.emptyFrameCount = 0;
    this.noDataReason = null;
    this.lastFrameAt = null;
    this._bootstrapReads = 0;
    this.deviceAnswers = false;
    this.ackFrames = 0;
    this.unparsedFrames = 0;
    this.isWritingCommand = false;
    this.batteryProfile = null;
    this._autoConfiguredFromBattery = false;
    this._hwVersionRequested = false;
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
