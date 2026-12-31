import { EventEmitter } from 'node:events';
import { ServerConfiguration } from './Message.js';
import ProtocolMT90 from './Protocol_MT90.js';
import ProtocolP99G from './Protocol_P99G.js';

export const ProtocolConfig = {
  MT90: {
    name: 'MT90',
    port: 1, // tracker_baseport + 1
    ProtocolClass: ProtocolMT90,
  },
  P99G: {
    name: 'P99G',
    port: 2, // tracker_baseport + 2
    ProtocolClass: ProtocolP99G,
  },
};

export class Tracker extends EventEmitter {
  #rxBuffer = Buffer.alloc(0);

  constructor(proto, conn, opts) {
    super();

    const protocolEntry = ProtocolConfig[proto];
    if (!protocolEntry) {
      throw new Error(`Unknown protocol: ${proto}`);
    }

    this.imei = null;
    this.connection = conn;
    this.protocol = new protocolEntry.ProtocolClass();

    this.config = new ServerConfiguration(opts);
    this.config.initialized = false;

    this.#setupListeners();
  }

  disconnect() {
    if (!this.connection.destroyed) {
      this.connection.destroy();
    }
  }

  #setupListeners() {
    const keepAlive = this.protocol.TCP_KEEP_ALIVE;
    if (keepAlive?.enabled) {
      this.connection.setKeepAlive(true, keepAlive.initialDelay ?? 60_000);
    }

    this.connection.on('data', (chunk) => this.#handleData(chunk));

    this.connection.on('close', () => {
      this.emit('disconnect');
    });

    const timeoutSec = this.protocol.SOCKET_TIMEOUT ?? this.config.timeout;
    if (timeoutSec > 0) {
      this.connection.setTimeout(timeoutSec * 1000, () => {
        this.emit('timeout');
        this.disconnect();
      });
    }

  }

  #handleData(chunk) {
    // Eingehende Chunks anhängen, um TCP-Fragmentierung abzufangen
    this.#rxBuffer = Buffer.concat([this.#rxBuffer, chunk]);

    let offset = 0;
    let idx;

    while ((idx = this.#rxBuffer.indexOf(this.protocol.EOL, offset)) !== -1) {
      const bufMessage = this.#rxBuffer.subarray(offset, idx);
      offset = idx + this.protocol.EOL.length; // '\r\n' komplett überspringen (2 Bytes)

      if (bufMessage.length < 2) continue;

      this.#processMessage(bufMessage);
    }

    // Verarbeitete Bytes aus dem Puffer entfernen, unvollständige Reste behalten
    this.#rxBuffer = this.#rxBuffer.subarray(offset);
  }

  #processMessage(bufMessage) {
    const message = this.protocol.parseMessage(bufMessage);
    if (!message) {
      this.emit('error', new Error('Error parsing message'), bufMessage);
      return;
    }

    this.emit('packet.in', message.raw);

    if (!this.imei && message.imei) {
      this.imei = message.imei;
      this.emit('connect', this.imei);
    }

    this.emit('message', message);

    const { COMMAND, EVENT } = this.protocol;

    switch (message.command) {
      case COMMAND.REQ_LOGIN:
        this.#sendCommand(COMMAND.RES_LOGIN);
        break;

      case COMMAND.REQ_HEARTBEAT:
        this.#sendCommand(COMMAND.RES_HEARTBEAT);
        break;

      case COMMAND.AUTOMATIC_EVENT_REPORT:
        this.emit('position', this.protocol.parsePosition(message.raw));
        break;
    }

    if (!this.config.initialized) {
      this.#sendCommand(COMMAND.SET_GSM_MODE, { mode: 0 }); // A73,0: Normalmodus (kein Deep-Sleep)
      this.#sendCommand(COMMAND.SET_HEARTBEAT_INTERVAL, {
        interval: this.config.heartbeat_interval,
      });
      this.#sendCommand(COMMAND.SET_TRACK_BY_TIME_INTERVAL, {
        interval: this.config.tracking_interval,
      });
      this.config.initialized = true;
    }

    if (message.event === EVENT.ALARM_LOW_BATTERY) {
      this.#sendCommand(COMMAND.SET_GSM_MODE, { mode: 2 }); // A73,2: Deep-Sleep bei schwachem Akku
    }


    if (message.event === EVENT.ALARM_LOW_BATTERY) {
      this.#sendCommand(COMMAND.SET_GSM_MODE);
    }
  }

  #sendCommand(command, payload = null) {
    const res = this.protocol.prepare(this.imei, command, payload);
    if (res) {
      this.emit('packet.out', res.raw);
      this.protocol.send(this.connection, res);
    }
  }
}
