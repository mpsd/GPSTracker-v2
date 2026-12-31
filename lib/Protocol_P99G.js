import crypto from 'node:crypto';
import { Message, Position } from './Message.js';

export const COMMAND = Object.freeze({
  // Incoming
  REQ_LOGIN: 'LOGIN_REQUEST',
  REQ_HEARTBEAT: 'HEARTBEAT_REQUEST',
  AUTOMATIC_EVENT_REPORT: 'CCE', // Binäres Meitrack-v2-Paket

  // Outgoing
  RES_LOGIN: null,
  RES_HEARTBEAT: null,
  REAL_TIME_LOCATION_QUERY: 'A10',
  SET_HEARTBEAT_INTERVAL: 'A11',
  SET_TRACK_BY_TIME_INTERVAL: 'A12',
  SET_GSM_MODE: 'A73',
});

export const EVENT = Object.freeze({
  ALARM_SOS: '1',
  ALARM_LOW_BATTERY: '17',
  STATUS_GPS_SIGNAL_LOSE: '24',
  STATUS_GPS_SIGNAL_RECOVERY: '25',
  STATUS_ENTER_SLEEP: '26',
  STATUS_EXIT_SLEEP: '27',
  STATUS_POWER_ON: '29',
  REPORT_HEARTBEAT: '31',
  REPORT_DIRECTION_CHANGE: '32',
  REPORT_BY_DISTANCE: '33',
  REPORT_REAL_TIME_LOCATION_QUERY: '34',
  REPORT_BY_TIME_INTERVAL: '35',
});

const COMMAND_NAMES = new Map(
  Object.entries(COMMAND)
    .filter(([, code]) => code !== null)
    .map(([name, code]) => [code, name])
);

const EVENT_NAMES = new Map(
  Object.entries(EVENT).map(([name, code]) => [code, name])
);

// Konstante für Epoche 01.01.2000 00:00:00 UTC in Millisekunden
const EPOCH_2000_MS = Date.UTC(2000, 0, 1, 0, 0, 0);

// Parameter-IDs für vorzeichenbehaftete Werte (Lat/Lon & Altitude)
const SIGNED_4BYTE_IDS = new Set([0x02, 0x03]);
const SIGNED_2BYTE_IDS = new Set([0x0b]);

export default class ProtocolP99G {
  NAME = 'P99G';
  EOL = '\r\n';
  SOCKET_TIMEOUT = 750; // Sekunden (12,5 Min.) bis zum harten Trennen bei Inaktivität
  TCP_KEEP_ALIVE = {
    enabled: true,
    initialDelay: 60_000, // 60s nach letztem Paket erste TCP-Probe senden
  };
  COMMAND = COMMAND;
  EVENT = EVENT;

  getCommandByCode(code) {
    return COMMAND_NAMES.get(code) ?? 'UNKNOWN_COMMAND';
  }

  getEventByCode(code) {
    return EVENT_NAMES.get(code) ?? 'UNKNOWN_EVENT';
  }

  /**
   * Berechnet die 2-stellige Hex-Checksumme direkt auf einem Buffer (sicher für Binärdaten)
   */
  calculateBufferChecksum(buf) {
    let sum = 0;
    for (const byte of buf) {
      sum = (sum + byte) & 0xff;
    }
    return sum.toString(16).toUpperCase().padStart(2, '0');
  }

  /**
   * Berechnet die 2-stellige Hex-Checksumme für ausgehende ASCII-Befehle
   */
  calculateChecksum(asciiString) {
    return this.calculateBufferChecksum(Buffer.from(asciiString, 'ascii'));
  }

  /**
   * Parst eingehende binäre CCE-Pakete sowie ASCII-Bestätigungen (z. B. A12,OK / A73,OK)
   */
  parseMessage(bufMsg) {
    // '*' ist ASCII 0x2A; von hinten suchen, falls 0x2A im Binär-Payload vorkommt
    const starIdx = bufMsg.lastIndexOf(0x2a);
    if (starIdx === -1 || bufMsg.length < starIdx + 3) {
      console.debug('No valid checksum delimiter received > ignoring ...');
      return null;
    }

    const expectedChecksum = this.calculateBufferChecksum(bufMsg.subarray(0, starIdx + 1));
    const receivedChecksum = bufMsg.subarray(starIdx + 1, starIdx + 3).toString('ascii').toUpperCase();

    if (expectedChecksum !== receivedChecksum) {
      console.debug(`Checksum ${expectedChecksum} !== ${receivedChecksum} > ignoring ...`);
      return null;
    }

    // Header-Felder ($$<id><len>,<imei>,<cmd>,) per Komma (0x2C) suchen
    const comma1 = bufMsg.indexOf(0x2c);
    const comma2 = bufMsg.indexOf(0x2c, comma1 + 1);
    const comma3 = bufMsg.indexOf(0x2c, comma2 + 1);

    if (comma1 === -1 || comma2 === -1 || comma3 === -1 || comma3 >= starIdx) {
      return null;
    }

    const imei = bufMsg.subarray(comma1 + 1, comma2).toString('ascii');
    const command = bufMsg.subarray(comma2 + 1, comma3).toString('ascii');
    const bufPayload = bufMsg.subarray(comma3 + 1, starIdx);

    // ASCII-Antworten auf Konfigurationsbefehle (z. B. A12,OK oder A73,OK)
    if (command !== COMMAND.AUTOMATIC_EVENT_REPORT) {
      const asciiStatus = bufPayload.toString('ascii');
      return new Message({
        raw: bufMsg,
        imei,
        command,
        commandText: this.getCommandByCode(command),
        event: asciiStatus,
        eventText: asciiStatus,
        data: bufMsg,
      });
    }

    // Binäres CCE-Datenpaket dekodieren
    const params = this.#parsePayload(bufPayload);
    const eventCode = params?.has(0x01) ? String(params.get(0x01)) : 'unknown';

    return new Message({
      raw: bufMsg,
      imei,
      command,
      commandText: this.getCommandByCode(command),
      event: eventCode,
      eventText: eventCode === 'unknown' ? 'unknown' : this.getEventByCode(eventCode),
      data: bufMsg,
    });
  }

  /**
   * Parst Positionsdaten aus einem binären CCE-Event-Report
   */
  parsePosition(bufData) {
    const comma1 = bufData.indexOf(0x2c);
    const comma2 = bufData.indexOf(0x2c, comma1 + 1);
    const comma3 = bufData.indexOf(0x2c, comma2 + 1);
    const starIdx = bufData.lastIndexOf(0x2a);

    const imei = bufData.subarray(comma1 + 1, comma2).toString('ascii');
    const bufPayload = bufData.subarray(comma3 + 1, starIdx);
    const params = this.#parsePayload(bufPayload);

    if (!params) {
      return null;
    }

    const secondsSince2000 = params.get(0x04) ?? 0;
    const utcDate = new Date(EPOCH_2000_MS + secondsSince2000 * 1000);
    const speedKmh = params.get(0x08) ?? 0;
    const rawHdop = params.get(0x0a) ?? 0;

    return new Position({
      raw: bufData,
      lat: (params.get(0x02) ?? 0) / 1_000_000,
      lng: (params.get(0x03) ?? 0) / 1_000_000,
      date: utcDate,
      ele: params.get(0x0b) ?? 0,
      hdop: rawHdop / 100,
      fix: params.get(0x05) === 1,
      speed: {
        knots: Math.round(speedKmh / 1.852),
        kmh: speedKmh,
        mph: Math.round(speedKmh / 1.609344),
      },
      imei,
      eventText: this.getEventByCode(String(params.get(0x01) ?? '')),
    });
  }

  /**
   * Erstellt einen ausgehenden GPRS-Befehl
   * Format: @@<Data identifier><Data length>,<IMEI>,<Command type>[,<Param>]*<Checksum>\r\n
   */
  prepare(imei, cmd, data = null) {
    if (!cmd || !imei) return null;

    let param = null;

    switch (cmd) {
      case COMMAND.SET_HEARTBEAT_INTERVAL: {
        // Einheit im Protokoll (A11): Minuten (1-65535)
        const minutes = Math.floor(Number(data?.interval) / 60);
        param = Math.max(1, minutes);
        break;
      }
      case COMMAND.SET_TRACK_BY_TIME_INTERVAL: {
        // Einheit im Protokoll (A12): 10-Sekunden-Schritte (30s -> 3)
        const units = Math.floor(Number(data?.interval) / 10);
        param = Math.max(1, units);
        break;
      }
      case COMMAND.SET_GSM_MODE: {
        // A73: 0 = Normalmodus (kein Deep-Sleep), 1 = Sleep, 2 = Deep-Sleep
        param = Number.isInteger(data?.mode) ? data.mode : 0;
        break;
      }
      case COMMAND.REAL_TIME_LOCATION_QUERY:
        param = null;
        break;
    }

    const commandPart = param !== null ? `${cmd},${param}` : cmd;
    const body = `,${imei},${commandPart}*`;

    // Data length = Länge von ',' bis inklusive '\r\n' (body + 2 Bytes Checksum + 2 Bytes \r\n)
    const dataLength = body.length + 4;
    const dataIdentifier = String.fromCharCode(crypto.randomInt(65, 123)); // 'A' (0x41) bis 'z' (0x7A)

    const unsignedPacket = `@@${dataIdentifier}${dataLength}${body}`;
    const checksum = this.calculateChecksum(unsignedPacket);
    const raw = `${unsignedPacket}${checksum}${this.EOL}`;

    return new Message({
      raw,
      imei,
      command: cmd,
      commandText: this.getCommandByCode(cmd),
      event: null,
      eventText: null,
      data,
    });
  }

  send(clientConn, msg) {
    clientConn.write(Buffer.from(msg.raw, 'ascii'));
  }

  /**
   * Dekodiert das binäre CCE-Datenpaket sicher mit Längenprüfungen
   */
  #parsePayload(buf) {
    if (buf.length < 11) return null;

    const params = new Map();
    let offset = 10;

    // 1. 1-Byte Parameter
    const num1Byte = buf.readUInt8(offset++);
    if (buf.length < offset + num1Byte * 2 + 1) return null;

    for (let i = 0; i < num1Byte; i++) {
      const id = buf.readUInt8(offset);
      const val = buf.readUInt8(offset + 1);
      params.set(id, val);
      offset += 2;
    }

    // 2. 2-Byte Parameter (Little Endian)
    const num2Byte = buf.readUInt8(offset++);
    if (buf.length < offset + num2Byte * 3 + 1) return null;

    for (let i = 0; i < num2Byte; i++) {
      const id = buf.readUInt8(offset);
      const val = SIGNED_2BYTE_IDS.has(id)
        ? buf.readInt16LE(offset + 1)
        : buf.readUInt16LE(offset + 1);
      params.set(id, val);
      offset += 3;
    }

    // 3. 4-Byte Parameter (Little Endian)
    const num4Byte = buf.readUInt8(offset++);
    if (buf.length < offset + num4Byte * 5) return null;

    for (let i = 0; i < num4Byte; i++) {
      const id = buf.readUInt8(offset);
      const val = SIGNED_4BYTE_IDS.has(id)
        ? buf.readInt32LE(offset + 1)
        : buf.readUInt32LE(offset + 1);
      params.set(id, val);
      offset += 5;
    }

    return params;
  }
}

