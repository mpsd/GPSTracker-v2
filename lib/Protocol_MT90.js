import crypto from 'node:crypto';
import { Message, Position } from './Message.js';

export const COMMAND = Object.freeze({
  // Incoming
  REQ_LOGIN: 'LOGIN_REQUEST',
  REQ_HEARTBEAT: 'HEARTBEAT_REQUEST',
  AUTOMATIC_EVENT_REPORT: 'AAA',

  // Outgoing
  RES_LOGIN: null,
  RES_HEARTBEAT: null,
  REAL_TIME_LOCATION_QUERY: 'A10',
  SET_HEARTBEAT_INTERVAL: 'A11',
  SET_TRACK_BY_TIME_INTERVAL: 'A12',
  SET_GSM_MODE: null,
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
  REPORT_BY_TIME_INTERVAL: '35',
});

// Reverse-Lookup-Maps für schnelles Nachschlagen
const COMMAND_NAMES = new Map(
  Object.entries(COMMAND)
    .filter(([, code]) => code !== null)
    .map(([name, code]) => [code, name])
);

const EVENT_NAMES = new Map(
  Object.entries(EVENT).map(([name, code]) => [code, name])
);

export default class ProtocolMT90 {
  NAME = 'MT90';
  EOL = '\r\n';
  SOCKET_TIMEOUT = 900; // Sekunden (15 Min.) bis zum harten Trennen bei Inaktivität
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
   * Berechnet die 2-stellige Hex-Checksumme (Summe aller Bytes bis inkl. '*' modulo 256)
   */
  calculateChecksum(asciiString) {
    let sum = 0;
    for (const byte of Buffer.from(asciiString, 'ascii')) {
      sum = (sum + byte) & 0xff;
    }
    return sum.toString(16).toUpperCase().padStart(2, '0');
  }

  /**
   * Parst eine eingehende Tracker-Nachricht
   * Format: $$<Data identifier><Data length>,<IMEI>,<Command type>,<Command><*Checksum>
   */
  parseMessage(bufMsg) {
    const rawStr = bufMsg.toString('ascii');
    const starIdx = rawStr.lastIndexOf('*');

    if (starIdx === -1 || rawStr.length < starIdx + 3) {
      console.debug('No valid checksum delimiter received > ignoring ...');
      return null;
    }

    const payloadWithStar = rawStr.slice(0, starIdx + 1);
    const receivedChecksum = rawStr.slice(starIdx + 1, starIdx + 3).toUpperCase();
    const expectedChecksum = this.calculateChecksum(payloadWithStar);

    if (expectedChecksum !== receivedChecksum) {
      console.debug(`Checksum ${expectedChecksum} !== ${receivedChecksum} > ignoring ...`);
      return null;
    }

    // Payload ohne Checksumme in CSV-Felder zerlegen
    const parts = rawStr.slice(0, starIdx).split(',');
    if (parts.length < 4) return null;

    const [, imei, command, eventOrStatus] = parts;

    return new Message({
      raw: bufMsg,
      imei,
      command,
      commandText: this.getCommandByCode(command),
      event: eventOrStatus,
      eventText: this.getEventByCode(eventOrStatus),
      data: bufMsg,
    });
  }

  /**
   * Parst Positionsdaten aus einem AAA-Event-Report
   */
  parsePosition(bufData) {
    const parts = bufData.toString('ascii').split(',');
    const ts = parts[6]; // Format: yymmddHHMMSS

    const utcDate = new Date(
      Date.UTC(
        2000 + Number.parseInt(ts.slice(0, 2), 10),
        Number.parseInt(ts.slice(2, 4), 10) - 1,
        Number.parseInt(ts.slice(4, 6), 10),
        Number.parseInt(ts.slice(6, 8), 10),
        Number.parseInt(ts.slice(8, 10), 10),
        Number.parseInt(ts.slice(10, 12), 10)
      )
    );

    const speedKmh = Number.parseFloat(parts[10]) || 0;

    return new Position({
      raw: bufData,
      lat: Number.parseFloat(parts[4]),
      lng: Number.parseFloat(parts[5]),
      date: utcDate,
      ele: Number.parseInt(parts[13], 10),
      hdop: Number.parseFloat(parts[12]),
      fix: parts[7] === 'A',
      speed: {
        knots: Math.round(speedKmh / 1.852),
        kmh: Math.round(speedKmh),
        mph: Math.round(speedKmh / 1.609344),
      },
      imei: parts[1],
      eventText: this.getEventByCode(parts[3]),
    });
  }

  /**
   * Erstellt einen ausgehenden GPRS-Befehl
   * Format: @@<Data identifier><Data length>,<IMEI>,<Command type>[,<Command>]<*Checksum>\r\n
   */
  prepare(imei, cmd, data = null) {
    if (!cmd) return null;

    let param = null;

    switch (cmd) {
      case COMMAND.SET_HEARTBEAT_INTERVAL: {
        // Einheit im Protokoll (A11): Minuten (1-65535)
        const minutes = Math.floor(Number(data?.interval) / 60);
        param = Math.max(1, minutes);
        break;
      }
      case COMMAND.SET_TRACK_BY_TIME_INTERVAL: {
        // Einheit im Protokoll (A12): 10-Sekunden-Schritte (1-65535)
        const units = Math.floor(Number(data?.interval) / 10);
        param = Math.max(1, units);
        break;
      }
      case COMMAND.REAL_TIME_LOCATION_QUERY:
        // A10 hat laut Spezifikation keinen Parameter
        param = null;
        break;
    }

    // Body ab dem ersten Komma bis inklusive '*'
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
}
