import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

import express from 'express';
import pg from 'pg';
import { Server as SocketIOServer } from 'socket.io';

import devicesConfig from './config/devices.json' with { type: 'json' };
import Server from './lib/Server.js';
import { Position } from './lib/Message.js';


// console.debug() handler
if (process.env.DEBUG === 'true') {
  const originalDebug = console.debug;

  console.debug = (...args) => {
    // 1. Zeitstempel
    const timestamp = new Date().toLocaleTimeString('de-DE', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      fractionalSecondDigits: 3
    });

    // 2. Stack-Zeile des Aufrufers holen
    const stackLines = new Error().stack.split('\n');
    const callerLine = stackLines[2] || '';

    // 3. Funktionsnamen extrahieren
    const funcMatch = callerLine.match(/at (?:async )?([^\s(]+) \(/);
    const funcName = funcMatch ? funcMatch[1] : 'global';

    // 4. Dateipfad (inkl. file:///) und Zeilennummer extrahieren
    const locationMatch = callerLine.match(/\(?([^()\s]+):(\d+):\d+\)?$/);
    let locationInfo = 'unbekannt';

    if (locationMatch) {
      const fileName = path.basename(locationMatch[1]);
      const lineNumber = locationMatch[2];
      locationInfo = `${fileName}:${lineNumber}`;
    }

    // 5. Ausgabe zusammensetzen
    originalDebug(`[${timestamp}] [${funcName} -> ${locationInfo}]`, ...args);
  };
} else {
  console.debug = () => {};
}



const { Pool } = pg;

// 1. Geräte & aktive Positionen
const devices = new Map(Object.entries(devicesConfig));
const lastPositions = new Map();

// Mehrbenutzer-Map aus OT_HTTP_USERS ("user1:pass1,user2:pass2") laden
const otUsers = new Map(
  (process.env.OT_HTTP_USERS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.includes(':'))
    .map((entry) => {
      const idx = entry.indexOf(':');
      return [entry.slice(0, idx), entry.slice(idx + 1)];
    })
);

// 2. PostgreSQL Connection Pool
const gpxdb = new Pool({
  host: process.env.DB_HOST ?? 'localhost',
  user: process.env.DB_USER ?? 'anonym',
  password: process.env.DB_PASSWORD ?? 'anonym',
  database: process.env.DB_NAME ?? 'anonym',
  port: Number(process.env.DB_PORT) || 5432,
  ssl: { rejectUnauthorized: false },
});

gpxdb.on('error', (err) => console.error('gpxdb error =>', err.stack));

// 3. HTTPS & Socket.IO Setup (Port 5003)
const httpsOptions = {
  key: fs.readFileSync(path.join(import.meta.dirname, 'certs', 'privkey.pem')),
  cert: fs.readFileSync(path.join(import.meta.dirname, 'certs', 'fullchain.pem')),
};

const httpsServer = https.createServer(httpsOptions);
const ios = new SocketIOServer(httpsServer, {
  cors: {
    origin: 'https://gpstracker.visionminds.eu',
    methods: ['GET', 'POST'],
    allowedHeaders: ['content-type'],
  },
});

httpsServer.on('error', (err) => console.error('https error =>', err.stack));
ios.on('error', (err) => console.error('ios error =>', err.stack));

function getActiveTrackers() {
  const cutoffMs = Date.now() - 3600 * 1000;
  const active = [];

  for (const [imei, position] of lastPositions.entries()) {
    if (position.date.getTime() > cutoffMs) {
      active.push({
        imei,
        name: devices.get(imei)?.name ?? imei,
        position,
      });
    } else {
      lastPositions.delete(imei);
    }
  }
  return active;
}

ios.on('connection', (socket) => {
  console.debug('socket.io webclient connected (https):', socket.handshake.address);
  socket.emit('status', getActiveTrackers());
});

httpsServer.listen(5003, () => {
  console.log('Listening for socket.io webclients on port (https): 5003');
});

// 4. Zentrale Positionsverarbeitung (TCP, Tasker & OwnTracks)
// Hilfsfunktion: Meter-Offset (Ost/Nord) in WGS84-Grad umrechnen
function applyOffsetCalibration(position, device) {
  const offset = device?.offset_m;
  if (!offset) return;

  const eastMeters = Number(offset.east) || 0;
  const northMeters = Number(offset.north) || 0;
  if (eastMeters === 0 && northMeters === 0) return;

  const earthRadiusMeters = 6_378_137;
  const dLat = (northMeters / earthRadiusMeters) * (180 / Math.PI);
  const dLon =
    (eastMeters / (earthRadiusMeters * Math.cos((position.lat * Math.PI) / 180))) *
    (180 / Math.PI);

  position.lat = Number((position.lat + dLat).toFixed(6));
  position.lng = Number((position.lng + dLon).toFixed(6));
}

async function processPosition(position, { extensions = null } = {}) {
  if (!position?.fix) return;

  const device = devices.get(position.imei);
  applyOffsetCalibration(position, device); 

  const dataPackageId = device?.id_datapackage ?? 592;
  const timestampSec = Math.floor(position.date.getTime() / 1000);

  try {
    await gpxdb.query({
      text: `INSERT INTO trkpts("desc", "lat", "lon", "time", "timeint", "ele", "id_datapackage", "extensions")
             VALUES ($1::text, $2::real, $3::real, $4, $5::bigint, $6::real, $7::bigint, $8::text)`,
      values: [
        position.imei,
        position.lat,
        position.lng,
        position.date.toISOString(),
        timestampSec,
        position.ele,
        dataPackageId,
        extensions,
      ],
    });
  } catch (err) {
    console.error('DB insert error =>', err);
  }

  const previous = lastPositions.get(position.imei);
  if (!previous || position.date > previous.date) {
    position.raw = null;
    position.eventText = 'online';
    lastPositions.set(position.imei, position);

    ios.emit('position', position);
  }
}

// 5. TCP Tracker Server (Port 5005 + x)
const trackerServer = new Server({
  heartbeat_interval: 300,
  tracking_interval: 30,  // 30s -> wird als A12,3 an den P99G gesendet
  tracker_baseport: 5005,
});

trackerServer.on('error', (err, data, tracker) => {
  console.error('server error =>', err, { data, imei: tracker?.imei });
});

trackerServer.on('listen', (proto, port) => {
  console.log(`Listening for ${proto} on port ${port}`);
});

trackerServer.on('position', async (position) => {
  await processPosition(position);
});

trackerServer.on('packet.out', (packet, tracker) => {
  console.debug(`[TX -> ${tracker.protocol.NAME} | ${tracker.imei}]`, packet.trim());
});

trackerServer.on('message', (message, tracker) => {
  if (message.command !== tracker.protocol.COMMAND.AUTOMATIC_EVENT_REPORT) {
    console.debug(
      `[RX <- ${tracker.protocol.NAME} | ${message.imei}] cmd=${message.command} (${message.commandText}) status=${message.event}`
    );
  }
});

const maintenanceTimer = setInterval(() => {
  ios.emit('status', getActiveTrackers());
}, 30_000);

// 6. HTTPS POST Endpoints auf Port 5004 (OwnTracks & Tasker)
// Erzeugt das OwnTracks-JSON-Array mit aktiven Freunden (inkl. P99G/Tasker/OwnTracks)
function buildOwnTracksFriendsResponse(excludeIdentifier) {
  const activeTrackers = getActiveTrackers();
  const payload = [];

  for (const tracker of activeTrackers) {
    // Das anfragende Gerät selbst nicht als eigenen Freund zurückgeben
    if (tracker.imei === excludeIdentifier) continue;

    const deviceCfg = devices.get(tracker.imei);
    const displayName = deviceCfg?.name ?? tracker.imei;

    // Topic im Format "owntracks/<user>/<device>" sicherstellen
    const topic = tracker.imei.includes('/')
      ? `owntracks/${tracker.imei}`
      : `owntracks/tracker/${tracker.imei}`;

    // 2-stellige Tracker-ID (tid) ermitteln
    const rawTid =
      deviceCfg?.tid ?? String(displayName).replace(/[^a-zA-Z0-9]/g, '').slice(0, 2);
    const tid = (rawTid || 'TR').toUpperCase().slice(0, 2);

    const pos = tracker.position;

    // 1. Positions-Objekt (_type: "location")
    payload.push({
      _type: 'location',
      topic,
      tid,
      lat: pos.lat,
      lon: pos.lng,
      tst: Math.floor(pos.date.getTime() / 1000),
      alt: Math.round(pos.ele || 0),
      vel: Math.round(pos.speed?.kmh || 0),
      cog: Math.round(pos.bearing || 0),
      ...(pos.hdop > 0 ? { acc: Math.round(pos.hdop) } : {}),
    });

    // 2. Namenskarte (_type: "card") für Klarnamen in der OwnTracks-Freundesliste
    payload.push({
      _type: 'card',
      topic,
      tid,
      name: displayName,
    });
  }

  return payload;
}


function authenticateBasicUser(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Basic ')) return null;

  const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
  const separatorIdx = decoded.indexOf(':');
  if (separatorIdx === -1) return null;

  const username = decoded.slice(0, separatorIdx);
  const password = decoded.slice(separatorIdx + 1);
  const expectedPassword = otUsers.get(username);

  if (!expectedPassword) return null;

  const passBuf = Buffer.from(password);
  const expectedBuf = Buffer.from(expectedPassword);

  if (passBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(passBuf, expectedBuf)) return null;

  return username;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return { raw, data: JSON.parse(raw) };
}

// Endpunkt A: OwnTracks HTTP (POST /pub oder /owntracks) mit Multi-User Basic Auth
async function handleOwnTracksPost(req, res, reqUrl) {
  const authUser = authenticateBasicUser(req);
  if (!authUser) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="OwnTracks"',
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  // Aktuelle Geräte-ID schon vorab aus Header/Query bestimmen (für leere Payloads)
  const fallbackDeviceId =
    req.headers['x-limit-d'] ?? reqUrl.searchParams.get('d') ?? 'default';
  let currentIdentifier = `${authUser}/${fallbackDeviceId}`;

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();

  // OwnTracks sendet laut Spezifikation einen leeren Body, wenn ein Freund gelöscht wird
  if (raw.length > 0) {
    const data = JSON.parse(raw);

    const deviceId =
      req.headers['x-limit-d'] ??
      reqUrl.searchParams.get('d') ??
      data.tid ??
      'default';

    currentIdentifier =
      typeof data.topic === 'string' && data.topic.length > 0
        ? data.topic.replace(/^owntracks\//, '')
        : `${authUser}/${deviceId}`;

    if (data?._type === 'location' || data?._type === 'transition') {
      const lat = Number(data.lat);
      const lng = Number(data.lon);
      const hasFix = Number.isFinite(lat) && Number.isFinite(lng);
      const speedKmh = Number(data.vel) || 0;

      const position = new Position({
        raw,
        imei: currentIdentifier,
        lat: hasFix ? lat : -1.0,
        lng: hasFix ? lng : -1.0,
        fix: hasFix,
        date: Number.isFinite(Number(data.tst)) ? new Date(Number(data.tst) * 1000) : new Date(),
        ele: Math.round(Number(data.alt) || 0),
        bearing: Number(data.cog) || 0,
        hdop: Number(data.acc) || 0,
        speed: {
          knots: Math.round(speedKmh / 1.852),
          kmh: Math.round(speedKmh),
          mph: Math.round(speedKmh / 1.609344),
        },
        eventText: 'online',
      });

      await processPosition(position, { extensions: raw });
    }
  }

  // Aktive Freunde als JSON-Array an die OwnTracks-App zurückgeben
  const friendsPayload = buildOwnTracksFriendsResponse(currentIdentifier);
  const responseBody = JSON.stringify(friendsPayload);

  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(responseBody),
  });
  res.end(responseBody);
}

// Endpunkt B: Bisheriger Tasker HTTPS-POST (POST / oder POST /tasker)
async function handleTaskerPost(req, res) {
  const { raw, data } = await readJsonBody(req);

  const position = new Position({
    raw,
    imei: data.imei,
    lat: Number(data.lat),
    lng: Number(data.lng),
    fix: true,
    date: new Date(Number(data.times) * 1000),
    ele: Math.round(Number(data.ele) || 0),
    eventText: 'online',
  });

  await processPosition(position, { extensions: raw });

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('OK');
}

// Gemeinsamer HTTPS-Listener auf Port 5004
const httpsTracker = https.createServer(httpsOptions, async (req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  const reqUrl = new URL(req.url, `https://${req.headers.host || 'localhost'}`);

  try {
    if (reqUrl.pathname === '/pub' || reqUrl.pathname === '/owntracks') {
      await handleOwnTracksPost(req, res, reqUrl);
    } else if (reqUrl.pathname === '/' || reqUrl.pathname === '/tasker') {
      await handleTaskerPost(req, res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  } catch (err) {
    console.error(`httpsTracker error (${reqUrl.pathname}) =>`, err);
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
  }
});

httpsTracker.on('error', (err) => console.error('httpsTracker error =>', err.stack));
httpsTracker.listen(5004, () => {
  console.log('Listening on port (https) 5004: OwnTracks (/pub) & Tasker (/)');
});

// 7. Express Static Webinterface (Port 5001)
const webapp = express();
webapp.use('/', express.static(path.join(import.meta.dirname, 'www')));
const webappServer = webapp.listen(5001, () => {
  console.log('Static webinterface started on port (http): 5001');
});

// 8. Graceful Shutdown (SIGINT / SIGTERM)
let isShuttingDown = false;

const closeHttpServer = (srv) =>
  new Promise((resolve) => {
    if (!srv.listening) return resolve();
    srv.close(() => resolve());
  });

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\nReceived ${signal}. Starting graceful shutdown...`);
  clearInterval(maintenanceTimer);

  const forceExitTimer = setTimeout(() => {
    console.error('Graceful shutdown timed out. Forcing exit.');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  try {
    await trackerServer.close();
    console.log('Tracker TCP servers closed.');

    await new Promise((resolve) => ios.close(() => resolve()));
    await Promise.all([
      closeHttpServer(httpsServer),
      closeHttpServer(httpsTracker),
      closeHttpServer(webappServer),
    ]);
    console.log('HTTP/HTTPS & Socket.IO servers closed.');

    await gpxdb.end();
    console.log('PostgreSQL pool closed.');

    process.exit(0);
  } catch (err) {
    console.error('Error during shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
