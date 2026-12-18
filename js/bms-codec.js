// JBD / Daly / JK Smart BMS codecs ported 1:1 from Flutter toto-bms

export function formatHex(bytes) {
  return Array.from(bytes, (b) => (b & 0xff).toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

export function parseHexString(input) {
  const cleaned = input.replace(/[^0-9a-fA-F]/g, '');
  if (!cleaned || cleaned.length % 2 !== 0) return null;
  const out = [];
  for (let i = 0; i < cleaned.length; i += 2) {
    out.push(parseInt(cleaned.slice(i, i + 2), 16));
  }
  return new Uint8Array(out);
}

export const PROTOCOL_LABELS = {
  auto: 'Auto Detect',
  jbd: 'JBD / Xiaoxiang',
  daly: 'Daly Smart BMS',
  jk: 'JK / Jikong BMS',
  custom: 'Custom UART BLE',
};

export function createEmptyTelemetry(protocol = 'auto', deviceName = 'Not Connected', deviceId = '') {
  return {
    protocol,
    deviceName,
    deviceId,
    totalVoltageV: 0,
    currentA: 0,
    socPercent: 0,
    remainingAh: 0,
    nominalAh: 0,
    cycleCount: 0,
    chargeMosOn: false,
    dischargeMosOn: false,
    balancerOn: null,
    cellVoltagesV: [],
    temperaturesC: [],
    protectionFlags: 0,
    activeProtections: [],
    firmwareVersion: null,
    modelName: null,
    chemistryType: null,
    seriesCount: null,
    lastUpdated: null,
  };
}

export function detectBatteryProfile(t, fallbackName = '') {
  const cells = t.cellVoltagesV || [];
  const count = cells.length;
  const avgCell = count ? cells.reduce((a, b) => a + b, 0) / count : 0;
  const maxCell = count ? Math.max(...cells) : 0;

  let chemistry = 'Unknown';
  let nominalPerCell = 3.2;
  let recommended = null;

  if (count > 0) {
    if (maxCell > 3.68 || avgCell >= 3.72) {
      chemistry = 'Li-ion NMC';
      nominalPerCell = 3.7;
      recommended = {
        cellOvpMv: 4200,
        cellOvprMv: 4100,
        cellUvpMv: 2800,
        cellUvprMv: 3000,
        balanceStartMv: 3900,
        balanceDeltaMv: 25,
        cellCount: count,
      };
    } else if (avgCell >= 2.65) {
      chemistry = 'LiFePO4 (LFP)';
      nominalPerCell = 3.2;
      recommended = {
        cellOvpMv: 3650,
        cellOvprMv: 3500,
        cellUvpMv: 2650,
        cellUvprMv: 2900,
        balanceStartMv: 3400,
        balanceDeltaMv: 20,
        cellCount: count,
      };
    } else if (avgCell > 1.5) {
      chemistry = 'LTO';
      nominalPerCell = 2.4;
      recommended = {
        cellOvpMv: 2800,
        cellOvprMv: 2700,
        cellUvpMv: 1600,
        cellUvprMv: 1800,
        balanceStartMv: 2500,
        balanceDeltaMv: 20,
        cellCount: count,
      };
    }
  } else if (t.totalVoltageV > 10) {
    if (t.totalVoltageV >= 46 && t.totalVoltageV <= 58.4) {
      chemistry = 'LiFePO4 (LFP) ~51.2V';
    } else if (t.totalVoltageV > 58.4 && t.totalVoltageV <= 67.2) {
      chemistry = 'Li-ion NMC ~60V';
    } else if (t.totalVoltageV > 67.2) {
      chemistry = 'LiFePO4 / NMC ~72V';
    }
  }

  const seriesLabel = count ? `${count}S` : '';
  const nomV = count ? `${(count * nominalPerCell).toFixed(1)}V` : '';
  const modelLabel =
    t.modelName ||
    t.deviceName ||
    fallbackName ||
    'Unknown BMS';

  return {
    modelLabel,
    chemistry,
    seriesCount: count || null,
    seriesLabel,
    nominalVoltageLabel: nomV,
    recommended,
  };
}

export function createDefaultSettings() {
  return {
    cellOvpMv: 3650,
    cellOvprMv: 3500,
    cellUvpMv: 2650,
    cellUvprMv: 2900,
    balanceStartMv: 3400,
    balanceDeltaMv: 20,
    maxChargeCurrentA: 50,
    maxDischargeCurrentA: 100,
    nominalCapacityAh: 100,
    cellCount: 16,
    balancerEnabled: true,
    heatingEnabled: false,
    disableTempSensor: false,
    displayAlwaysOn: false,
    smartSleepEnabled: true,
  };
}

// Hard limits used to reject a settings write before anything reaches the BMS.
export const SETTINGS_LIMITS = {
  cellOvpMv: { min: 3000, max: 4300, label: 'Max Cell' },
  cellOvprMv: { min: 2500, max: 4200, label: 'Charge Resume' },
  cellUvpMv: { min: 1500, max: 3500, label: 'Min Cell' },
  cellUvprMv: { min: 1800, max: 3800, label: 'Drive Resume' },
  balanceStartMv: { min: 2500, max: 4200, label: 'Balance Start' },
  balanceDeltaMv: { min: 5, max: 500, label: 'Balance Delta' },
  maxChargeCurrentA: { min: 1, max: 500, label: 'Max Charge Current' },
  maxDischargeCurrentA: { min: 1, max: 1000, label: 'Max Discharge Current' },
  nominalCapacityAh: { min: 1, max: 1000, label: 'Capacity' },
  cellCount: { min: 1, max: 32, label: 'Cell Count' },
};

// Explain what a raw incoming buffer actually is, for the log and the diagnostic
// report. This never produces telemetry: it only describes the bytes the device
// sent, so a report can carry evidence instead of a guess.
export function explainIncomingFrame(bytes) {
  const arr = Array.from(bytes || []).map((b) => b & 0xff);
  const n = arr.length;
  const hx = (b) => (b & 0xff).toString(16).padStart(2, '0').toUpperCase();

  let end = n;
  while (end > 0 && arr[end - 1] === 0) end -= 1;
  const body = arr.slice(0, end);
  const pad = n - end;

  if (!body.length) return `${n} bytes, all zero (empty frame)`;
  const shown = formatHex(body) + (pad ? ` + ${pad} zero byte${pad === 1 ? '' : 's'}` : '');

  if (arr[0] === 0xdd && n >= 7) {
    const cmd = arr[1];
    const status = arr[2];
    const len = arr[3];
    const standardEnd = 4 + len + 3;
    const checksum = (arr[4 + len] << 8) | arr[5 + len];
    let sum = status + len;
    for (let i = 0; i < len; i++) sum += arr[4 + i];
    const expected = (0x10000 - sum) & 0xffff;

    if (standardEnd <= n && arr[standardEnd - 1] === 0x77) {
      const ok = checksum === expected;
      return `${shown} — JBD frame, cmd 0x${hx(cmd)}, status 0x${hx(status)}, ${len} data bytes, checksum ${ok ? 'ok' : 'BAD'}`;
    }
    const variantEnd = standardEnd + 1;
    if (variantEnd <= n && arr[variantEnd - 1] === 0x77 && checksum === expected) {
      return `${shown} — JBD-style reply, cmd 0x${hx(cmd)}, status 0x${hx(status)}, ${len} data bytes, but with one extra byte before the 0x77 end marker`;
    }
    const at = standardEnd - 1 < n ? `0x${hx(arr[standardEnd - 1])}` : 'past the end of the frame';
    return `${shown} — starts with 0xDD but is not a valid JBD frame (a ${len}-byte JBD reply would end at byte ${standardEnd - 1}, which is ${at})`;
  }

  if (arr[0] === 0xa5) return `${shown} — 0xA5 frame (Daly-style), not decoded`;
  if (arr[0] === 0x55 && arr[1] === 0xaa) return `${shown} — 0x55AA frame (JK-style), not decoded`;
  return `${shown} — not a frame from JBD, Daly or JK`;
}

export function validateSettings(s) {
  const errors = [];
  for (const [key, limit] of Object.entries(SETTINGS_LIMITS)) {
    const v = Number(s[key]);
    if (!Number.isFinite(v)) {
      errors.push(`${limit.label} must be a number`);
      continue;
    }
    if (v < limit.min || v > limit.max) {
      errors.push(`${limit.label} must be between ${limit.min} and ${limit.max}`);
    }
  }
  if (!errors.length) {
    if (!(s.cellUvpMv < s.cellUvprMv)) errors.push('Min Cell must be lower than Drive Resume');
    if (!(s.cellUvprMv < s.cellOvprMv)) errors.push('Drive Resume must be lower than Charge Resume');
    if (!(s.cellOvprMv < s.cellOvpMv)) errors.push('Charge Resume must be lower than Max Cell');
    if (!(s.balanceStartMv > s.cellUvprMv && s.balanceStartMv < s.cellOvpMv)) {
      errors.push('Balance Start must sit between Drive Resume and Max Cell');
    }
  }
  return errors;
}

export class JbdBmsCodec {
  constructor() {
    this.protocolType = 'jbd';
    this.serviceUuidShort = 'ff00';
    this.notifyUuidShort = 'ff01';
    this.writeUuidShort = 'ff02';
    this._buffer = [];
    this.variantFrames = 0;
  }

  static computeChecksum(cmd, length, data) {
    let sum = (cmd & 0xff) + (length & 0xff);
    for (const b of data) sum += b & 0xff;
    return (0x10000 - sum) & 0xffff;
  }

  static buildFrame(isWrite, cmd, data = []) {
    const len = data.length & 0xff;
    const chk = JbdBmsCodec.computeChecksum(cmd, len, data);
    return [
      0xdd,
      isWrite ? 0x5a : 0xa5,
      cmd & 0xff,
      len,
      ...data.map((e) => e & 0xff),
      (chk >> 8) & 0xff,
      chk & 0xff,
      0x77,
    ];
  }

  static buildReadBasicInfo() {
    return JbdBmsCodec.buildFrame(false, 0x03);
  }

  // A real JBD frame starts with 0xDD and ends with 0x77. Anything else must not
  // be written to a characteristic whose service is the JBD ff00 service.
  static looksLikeFrame(bytes) {
    if (!bytes || bytes.length < 7) return false;
    const arr = Array.from(bytes);
    return (arr[0] & 0xff) === 0xdd && (arr[arr.length - 1] & 0xff) === 0x77;
  }

  static buildReadCellVoltages() {
    return JbdBmsCodec.buildFrame(false, 0x04);
  }

  static buildReadHardwareVersion() {
    return JbdBmsCodec.buildFrame(false, 0x05);
  }

  static buildEnterEepromMode() {
    return JbdBmsCodec.buildFrame(true, 0x00, [0x56, 0x78]);
  }

  static buildSaveAndExitEepromMode() {
    return JbdBmsCodec.buildFrame(true, 0x01, [0x00, 0x00]);
  }

  static buildWriteUint16Param(register, value) {
    return JbdBmsCodec.buildFrame(true, register, [(value >> 8) & 0xff, value & 0xff]);
  }

  static buildApplySettingsSequence(s) {
    return [
      JbdBmsCodec.buildEnterEepromMode(),
      JbdBmsCodec.buildWriteUint16Param(0x10, Math.round(s.nominalCapacityAh * 100)),
      JbdBmsCodec.buildWriteUint16Param(0x20, s.cellOvpMv),
      JbdBmsCodec.buildWriteUint16Param(0x22, s.cellOvprMv),
      JbdBmsCodec.buildWriteUint16Param(0x24, s.cellUvpMv),
      JbdBmsCodec.buildWriteUint16Param(0x26, s.cellUvprMv),
      JbdBmsCodec.buildWriteUint16Param(0x28, s.balanceStartMv),
      JbdBmsCodec.buildWriteUint16Param(0x29, s.balanceDeltaMv),
      JbdBmsCodec.buildSaveAndExitEepromMode(),
    ];
  }

  static buildMosControl(chargeOn, dischargeOn) {
    let mask = 0x00;
    if (!chargeOn) mask |= 0x01;
    if (!dischargeOn) mask |= 0x02;
    return JbdBmsCodec.buildFrame(true, 0xe1, [0x00, mask]);
  }

  static buildStrongUnlockSequence() {
    return [
      JbdBmsCodec.buildMosControl(true, true),
      JbdBmsCodec.buildEnterEepromMode(),
      JbdBmsCodec.buildMosControl(true, true),
      JbdBmsCodec.buildSaveAndExitEepromMode(),
      JbdBmsCodec.buildMosControl(true, true),
    ];
  }

  buildPollCommands() {
    return [JbdBmsCodec.buildReadBasicInfo(), JbdBmsCodec.buildReadCellVoltages()];
  }

  buildSetMosCommands(chargeOn, dischargeOn) {
    return [JbdBmsCodec.buildMosControl(chargeOn, dischargeOn)];
  }

  reset() {
    this._buffer = [];
  }

  feedBytes(chunk, current) {
    for (const b of chunk) this._buffer.push(b & 0xff);
    if (this._buffer.length > 1024) {
      this._buffer.splice(0, this._buffer.length - 256);
    }

    let updated = null;
    while (this._buffer.length >= 7) {
      const startIdx = this._buffer.indexOf(0xdd);
      if (startIdx < 0) {
        this._buffer = [];
        break;
      }
      if (startIdx > 0) this._buffer.splice(0, startIdx);
      if (this._buffer.length < 7) break;

      const cmd = this._buffer[1];
      const status = this._buffer[2];
      const payloadLen = this._buffer[3];
      const frameLen = 4 + payloadLen + 3;
      if (frameLen > 256) {
        this._buffer.shift();
        continue;
      }
      if (this._buffer.length < frameLen) break;

      // Standard framing ends with 0x77 at frameLen - 1. Some JBD-compatible
      // units put one extra byte before the end marker: a real battery answered
      // a 0x01 write with DD 01 00 00 00 00 00 77. Accept that shape as well,
      // but only when the checksum still matches.
      let actualLen = frameLen;
      if (this._buffer[frameLen - 1] !== 0x77) {
        const variantLen = frameLen + 1;
        if (this._buffer.length < variantLen) break;
        if (this._buffer[variantLen - 1] !== 0x77) {
          this._buffer.shift();
          continue;
        }
        actualLen = variantLen;
        this.variantFrames += 1;
      }

      const frame = this._buffer.splice(0, actualLen);
      if (status !== 0x00) continue;

      const payload = frame.slice(4, 4 + payloadLen);
      let sum = status + payloadLen;
      for (const b of payload) sum += b;
      const expectedChk = (0x10000 - sum) & 0xffff;
      const actualChk = (frame[4 + payloadLen] << 8) | frame[4 + payloadLen + 1];
      if (expectedChk !== actualChk) continue;

      if (cmd === 0x03) {
        updated = this._parseBasicInfo(payload, updated || current);
      } else if (cmd === 0x04) {
        updated = this._parseCellVoltages(payload, updated || current);
      } else if (cmd === 0x05) {
        const model = String.fromCharCode(...payload.filter((b) => b >= 32 && b < 127)).trim();
        if (model) {
          updated = {
            ...(updated || current),
            protocol: 'jbd',
            modelName: model,
            lastUpdated: new Date(),
          };
        }
      }
    }
    return updated;
  }

  _parseBasicInfo(p, base) {
    if (p.length < 23) return base;
    const view = new DataView(new Uint8Array(p).buffer);
    const totalV = view.getUint16(0, false) * 0.01;
    const currentA = view.getInt16(2, false) * 0.01;
    const remAh = view.getUint16(4, false) * 0.01;
    const nomAh = view.getUint16(6, false) * 0.01;
    const cycles = view.getUint16(8, false);
    const prot = view.getUint16(16, false);
    const swVer = p[18];
    const soc = Math.max(0, Math.min(100, p[19]));
    const mos = p[20];
    const chargeMosOn = (mos & 0x01) !== 0;
    const dischargeMosOn = (mos & 0x02) !== 0;
    const ntcCount = p[22];

    const temps = [];
    for (let i = 0; i < ntcCount; i++) {
      const offset = 23 + i * 2;
      if (offset + 1 < p.length) {
        const raw = view.getUint16(offset, false);
        const celsius = (raw - 2731) / 10.0;
        if (celsius > -60 && celsius < 150) {
          temps.push(Number(celsius.toFixed(1)));
        }
      }
    }

    return {
      ...base,
      protocol: 'jbd',
      totalVoltageV: totalV,
      currentA,
      remainingAh: remAh,
      nominalAh: nomAh,
      cycleCount: cycles,
      protectionFlags: prot,
      activeProtections: this._decodeProtectionFlags(prot),
      firmwareVersion: `v${(swVer >> 4) & 0xf}.${swVer & 0xf}`,
      socPercent: soc,
      chargeMosOn,
      dischargeMosOn,
      temperaturesC: temps,
      lastUpdated: new Date(),
    };
  }

  _parseCellVoltages(p, base) {
    const cells = [];
    const view = new DataView(new Uint8Array(p).buffer);
    for (let i = 0; i + 1 < p.length; i += 2) {
      const mv = view.getUint16(i, false);
      if (mv > 500 && mv < 6000) cells.push(mv / 1000.0);
    }
    return {
      ...base,
      protocol: 'jbd',
      cellVoltagesV: cells,
      lastUpdated: new Date(),
    };
  }

  _decodeProtectionFlags(flags) {
    const names = {
      0: 'Cell Overvoltage',
      1: 'Cell Undervoltage',
      2: 'Pack Overvoltage',
      3: 'Pack Undervoltage',
      4: 'Charge Overtemp',
      5: 'Charge Undertemp',
      6: 'Discharge Overtemp',
      7: 'Discharge Undertemp',
      8: 'Charge Overcurrent',
      9: 'Discharge Overcurrent',
      10: 'Short Circuit',
      11: 'Front-End IC Error',
      12: 'Software MOS Lock',
    };
    const active = [];
    for (const [bit, label] of Object.entries(names)) {
      if ((flags & (1 << Number(bit))) !== 0) active.push(label);
    }
    return active;
  }
}

export class DalyBmsCodec {
  constructor() {
    this.protocolType = 'daly';
    this.serviceUuidShort = 'fff0';
    this.notifyUuidShort = 'fff1';
    this.writeUuidShort = 'fff2';
    this._buffer = [];
    this._cellCount = 16;
    this._cellChunks = new Map();
  }

  static buildFrame(cmd, payload = [], hostAddr = 0x40) {
    const frame = new Array(13).fill(0);
    frame[0] = 0xa5;
    frame[1] = hostAddr & 0xff;
    frame[2] = cmd & 0xff;
    frame[3] = 0x08;
    for (let i = 0; i < 8 && i < payload.length; i++) {
      frame[4 + i] = payload[i] & 0xff;
    }
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += frame[i];
    frame[12] = sum & 0xff;
    return frame;
  }

  static buildSetSocFrame(socPercent, now = new Date()) {
    const clamped = Math.max(0, Math.min(100, socPercent));
    const socScaled = Math.round(clamped * 10);
    return DalyBmsCodec.buildFrame(0x21, [
      Math.max(0, Math.min(99, now.getFullYear() - 2000)),
      now.getMonth() + 1,
      now.getDate(),
      now.getHours(),
      now.getMinutes(),
      now.getSeconds(),
      (socScaled >> 8) & 0xff,
      socScaled & 0xff,
    ]);
  }

  buildPollCommands() {
    return [
      DalyBmsCodec.buildFrame(0x90, [], 0x80),
      DalyBmsCodec.buildFrame(0x93, [], 0x80),
      DalyBmsCodec.buildFrame(0x94, [], 0x80),
      DalyBmsCodec.buildFrame(0x95, [], 0x80),
      DalyBmsCodec.buildFrame(0x90, [], 0x40),
      DalyBmsCodec.buildFrame(0x93, [], 0x40),
    ];
  }

  buildSetMosCommands(chargeOn, dischargeOn) {
    return [
      DalyBmsCodec.buildFrame(0xda, [chargeOn ? 0x01 : 0x00], 0x80),
      DalyBmsCodec.buildFrame(0xd9, [dischargeOn ? 0x01 : 0x00], 0x80),
      DalyBmsCodec.buildFrame(0xda, [chargeOn ? 0x01 : 0x00], 0x40),
      DalyBmsCodec.buildFrame(0xd9, [dischargeOn ? 0x01 : 0x00], 0x40),
    ];
  }

  reset() {
    this._buffer = [];
    this._cellChunks.clear();
  }

  feedBytes(chunk, current) {
    for (const b of chunk) this._buffer.push(b & 0xff);
    if (this._buffer.length > 1024) {
      this._buffer.splice(0, this._buffer.length - 260);
    }

    let updated = null;
    while (this._buffer.length >= 13) {
      const idx = this._buffer.indexOf(0xa5);
      if (idx < 0) {
        this._buffer = [];
        break;
      }
      if (idx > 0) this._buffer.splice(0, idx);
      if (this._buffer.length < 13) break;

      const frame = this._buffer.slice(0, 13);
      let sum = 0;
      for (let i = 0; i < 12; i++) sum += frame[i];
      if ((sum & 0xff) !== frame[12] || frame[3] !== 0x08) {
        this._buffer.shift();
        continue;
      }
      this._buffer.splice(0, 13);

      const cmd = frame[2];
      const data = frame.slice(4, 12);
      const view = new DataView(new Uint8Array(data).buffer);
      const working = updated || current;

      if (cmd === 0x90) {
        const totalV = view.getUint16(0, false) * 0.1;
        const rawCurrent = view.getUint16(4, false);
        const currentA = (rawCurrent - 30000) * 0.1;
        const soc = Math.max(0, Math.min(100, Math.round(view.getUint16(6, false) * 0.1)));
        updated = {
          ...working,
          protocol: 'daly',
          totalVoltageV: totalV,
          currentA,
          socPercent: soc,
          lastUpdated: new Date(),
        };
      } else if (cmd === 0x93) {
        const chgOn = data[1] === 0x01;
        const disOn = data[2] === 0x01;
        const remMah = view.getUint32(4, false);
        updated = {
          ...working,
          protocol: 'daly',
          chargeMosOn: chgOn,
          dischargeMosOn: disOn,
          remainingAh: remMah / 1000.0,
          lastUpdated: new Date(),
        };
      } else if (cmd === 0x94) {
        if (data[0] > 0 && data[0] <= 32) this._cellCount = data[0];
      } else if (cmd === 0x95) {
        const frameNo = data[0];
        if (frameNo >= 1 && frameNo <= 12) {
          const cells = [];
          for (let i = 0; i < 3; i++) {
            const mv = view.getUint16(1 + i * 2, false);
            if (mv > 500 && mv < 6000) cells.push(mv / 1000.0);
          }
          this._cellChunks.set(frameNo, cells);
          const assembled = [];
          const totalFrames = Math.ceil(this._cellCount / 3);
          for (let f = 1; f <= totalFrames; f++) {
            const part = this._cellChunks.get(f);
            if (part) assembled.push(...part);
          }
          if (assembled.length > 0) {
            updated = {
              ...working,
              protocol: 'daly',
              cellVoltagesV: assembled.slice(0, this._cellCount),
              lastUpdated: new Date(),
            };
          }
        }
      }
    }
    return updated;
  }
}

export class JkBmsCodec {
  constructor() {
    this.protocolType = 'jk';
    this.serviceUuidShort = 'ffe0';
    this.notifyUuidShort = 'ffe1';
    this.writeUuidShort = 'ffe1';
    this._buffer = [];
  }

  static buildWriteRegisterFrame(register, value = 0, length = 0) {
    const frame = new Array(20).fill(0);
    frame[0] = 0xaa;
    frame[1] = 0x55;
    frame[2] = 0x90;
    frame[3] = 0xeb;
    frame[4] = register & 0xff;
    frame[5] = length & 0xff;
    frame[6] = value & 0xff;
    frame[7] = (value >> 8) & 0xff;
    frame[8] = (value >> 16) & 0xff;
    frame[9] = (value >> 24) & 0xff;
    let sum = 0;
    for (let i = 0; i < 19; i++) sum += frame[i];
    frame[19] = sum & 0xff;
    return frame;
  }

  static buildSetSwitch(register, on) {
    return JkBmsCodec.buildWriteRegisterFrame(register, on ? 1 : 0, 4);
  }

  static buildApplySettingsSequence(s) {
    return [
      JkBmsCodec.buildWriteRegisterFrame(0x02, s.cellUvpMv, 4),
      JkBmsCodec.buildWriteRegisterFrame(0x03, s.cellUvprMv, 4),
      JkBmsCodec.buildWriteRegisterFrame(0x04, s.cellOvpMv, 4),
      JkBmsCodec.buildWriteRegisterFrame(0x05, s.cellOvprMv, 4),
      JkBmsCodec.buildWriteRegisterFrame(0x06, s.balanceStartMv, 4),
      JkBmsCodec.buildWriteRegisterFrame(0x0a, Math.round(s.maxChargeCurrentA * 1000), 4),
      JkBmsCodec.buildWriteRegisterFrame(0x0d, Math.round(s.maxDischargeCurrentA * 1000), 4),
      JkBmsCodec.buildWriteRegisterFrame(0x1c, s.cellCount, 4),
      JkBmsCodec.buildWriteRegisterFrame(0x20, Math.round(s.nominalCapacityAh * 1000), 4),
      JkBmsCodec.buildSetSwitch(0x1f, s.balancerEnabled),
      JkBmsCodec.buildSetSwitch(0x27, s.heatingEnabled),
      JkBmsCodec.buildSetSwitch(0x28, s.disableTempSensor),
      JkBmsCodec.buildSetSwitch(0x2b, s.displayAlwaysOn),
      JkBmsCodec.buildSetSwitch(0x2c, s.smartSleepEnabled),
    ];
  }

  buildPollCommands() {
    return [
      JkBmsCodec.buildWriteRegisterFrame(0x97),
      JkBmsCodec.buildWriteRegisterFrame(0x96),
    ];
  }

  buildSetMosCommands(chargeOn, dischargeOn) {
    return [
      JkBmsCodec.buildWriteRegisterFrame(0x1d, chargeOn ? 1 : 0, 4),
      JkBmsCodec.buildWriteRegisterFrame(0x1e, dischargeOn ? 1 : 0, 4),
    ];
  }

  reset() {
    this._buffer = [];
  }

  _findPreamble(buf) {
    for (let i = 0; i <= buf.length - 4; i++) {
      if (buf[i] === 0x55 && buf[i + 1] === 0xaa && buf[i + 2] === 0xeb && buf[i + 3] === 0x90) {
        return i;
      }
    }
    return -1;
  }

  feedBytes(chunk, current) {
    for (const b of chunk) this._buffer.push(b & 0xff);
    if (this._buffer.length > 2048) {
      this._buffer.splice(0, this._buffer.length - 600);
    }

    let updated = null;
    while (this._buffer.length >= 300) {
      const start = this._findPreamble(this._buffer);
      if (start < 0) {
        if (this._buffer.length > 3) this._buffer.splice(0, this._buffer.length - 3);
        break;
      }
      if (start > 0) this._buffer.splice(0, start);
      if (this._buffer.length < 300) break;

      const frame = this._buffer.slice(0, 300);
      let sum = 0;
      for (let i = 0; i < 299; i++) sum += frame[i];
      if ((sum & 0xff) !== frame[299]) {
        this._buffer.shift();
        continue;
      }
      this._buffer.splice(0, 300);

      if (frame[4] === 0x02) {
        updated = this._parseJk02CellInfo(frame, updated || current);
      }
    }
    return updated;
  }

  _parseJk02CellInfo(f, base) {
    const view = new DataView(new Uint8Array(f).buffer);
    const cells = [];
    for (let i = 0; i < 32; i++) {
      const mv = view.getUint16(6 + i * 2, true);
      if (mv > 500 && mv < 6000) cells.push(mv / 1000.0);
    }
    return {
      ...base,
      protocol: 'jk',
      totalVoltageV: view.getUint32(150, true) * 0.001,
      currentA: view.getInt32(158, true) * 0.001,
      socPercent: Math.max(0, Math.min(100, f[173])),
      remainingAh: view.getUint32(174, true) * 0.001,
      nominalAh: view.getUint32(178, true) * 0.001,
      cycleCount: view.getUint32(182, true),
      chargeMosOn: f[198] !== 0,
      dischargeMosOn: f[199] !== 0,
      cellVoltagesV: cells,
      lastUpdated: new Date(),
    };
  }
}
