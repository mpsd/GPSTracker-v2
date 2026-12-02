import { Message, Position } from './Message.js';
import ProtocolMT90, { COMMAND as BASE_COMMAND, EVENT as BASE_EVENT } from './Protocol_MT90.js';

export const COMMAND = Object.freeze({
  ...BASE_COMMAND,
  AUTOMATIC_EVENT_REPORT: 'CCE', // Binäres Meitrack-v2-Paket
});

export const EVENT = Object.freeze({
  ...BASE_EVENT,
  REPORT_REAL_TIME_LOCATION_QUERY: '34',
});

// Konstante für Epoche 01.01.2000 00:00:00 UTC in Millisekunden
const EPOCH_2000_MS = Date.UTC(2000, 0, 1, 0, 0, 0);

// Parameter-IDs für 4-Byte-Werte, die negativ sein können (Lat/Lon)
const SIGNED_4BYTE_IDS = new Set([0x02, 0x03]);
// Parameter-IDs für 2-Byte-Werte, die negativ sein können (Altitude)
const SIGNED_2BYTE_IDS = new Set([0x0b]);

export default class ProtocolP99G extends ProtocolMT90 {
  NAME = 'P99G';
  COMMAND = COMMAND;
  EVENT = EVENT;

  /**
   * Berechnet die Checksumme direkt auf einem Buffer (sicher für Binärdaten)
   */
  calculateBufferChecksum(buf) {
    let sum = 0;
    for (const byte of buf) {
      sum = (sum + byte) & 0xff;
    }
    return sum.toString(16).toUpperCase().padStart(2, '0');
  }

  parseMessage(bufMsg) {
    // '*' ist ASCII 0x2A; von hinten suchen, falls 0x2A im Binär-Payload vorkommt
    const starIdx = bufMsg.lastIndexOf(0x2a);
    if (starIdx === -1 || bufMsg.length < starIdx + 3) {
      console.warn('No valid checksum delimiter received > ignoring ...');
      return null;
    }

    const expectedChecksum = this.calculateBufferChecksum(bufMsg.subarray(0, starIdx + 1));
    const receivedChecksum = bufMsg.subarray(starIdx + 1, starIdx + 3).toString('ascii').toUpperCase();

    if (expectedChecksum !== receivedChecksum) {
      console.warn(`Checksum ${expectedChecksum} !== ${receivedChecksum} > ignoring ...`);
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
      hdop: rawHdop / 100, // z.B. 0x03E7 (999) -> 9.99 (oder je nach Firmware direkt anpassen)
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
   * Dekodiert das binäre CCE-Datenpaket sicher mit Längenprüfungen
   */
  #parsePayload(buf) {
    // 4B Cache + 2B PkgCount + 2B PkgLen + 2B PkgId + 1B Num1Byte = min. 11 Bytes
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
