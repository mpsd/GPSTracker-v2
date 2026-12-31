import { EventEmitter } from 'node:events';
import net from 'node:net';

import { ServerConfiguration } from './Message.js';
import { ProtocolConfig, Tracker } from './Tracker.js';

export default class Server extends EventEmitter {
  constructor(opts) {
    super();

    this.config = new ServerConfiguration(opts);
    this.trackers = new Set();
    this.activeByImei = new Map();
    this.tcpServers = new Map();

    this.#startServers();
  }

  #startServers() {
    for (const [protoKey, protoConfig] of Object.entries(ProtocolConfig)) {
      const port = this.config.tracker_baseport + protoConfig.port;

      const tcpServer = net.createServer((connection) => {
        this.#handleConnection(protoKey, connection);
      });

      tcpServer.on('error', (err) => {
        this.emit('error', err, null, null);
      });

      tcpServer.listen(port, () => {
        this.emit('listen', protoConfig.name, tcpServer.address().port);
      });

      this.tcpServers.set(protoKey, tcpServer);
    }
  }

  #handleConnection(protoKey, connection) {
    const tracker = new Tracker(protoKey, connection, this.config);
    this.trackers.add(tracker);

    // Socket-Fehler (z. B. ECONNRESET) abfangen, damit der Prozess nicht abstürzt
    connection.on('error', (err) => {
      this.emit('error', err, null, tracker);
    });

    // Alte Zombie-Verbindung derselben IMEI sofort schließen
    tracker.on('connect', (imei) => {
      const existingTracker = this.activeByImei.get(imei);

      if (existingTracker && existingTracker !== tracker) {
        console.debug(`[${imei}] Alte TCP-Verbindung wird wegen Reconnect getrennt.`);
        existingTracker.disconnect();
      }

      this.activeByImei.set(imei, tracker);
      this.emit('connect', imei, tracker);
    });

    tracker.on('message', (message) => this.emit('message', message, tracker));
    tracker.on('position', (pos) => this.emit('position', pos, tracker));
    tracker.on('packet.in', (packet) => this.emit('packet.in', packet, tracker));
    tracker.on('packet.out', (packet) => this.emit('packet.out', packet, tracker));
    tracker.on('error', (err, data) => this.emit('error', err, data, tracker));
    tracker.on('timeout', () => this.emit('timeout', tracker));

    tracker.on('disconnect', () => {
      this.trackers.delete(tracker);

      // Nur löschen, wenn kein neuerer Socket die IMEI bereits übernommen hat
      if (tracker.imei && this.activeByImei.get(tracker.imei) === tracker) {
        this.activeByImei.delete(tracker.imei);
      }

      this.emit('disconnect', tracker);
    });
  }

  /**
   * Schließt alle TCP-Listener und aktiven Tracker-Verbindungen sauber
   */
  async close() {
    for (const tracker of this.trackers) {
      tracker.disconnect();
    }
    this.trackers.clear();
    this.activeByImei.clear();

    const closePromises = [...this.tcpServers.values()].map(
      (srv) => new Promise((resolve) => srv.close(resolve))
    );
    await Promise.all(closePromises);
    this.tcpServers.clear();
  }
}

