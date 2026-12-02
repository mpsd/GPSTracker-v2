export class Message {
  constructor({
    raw = '',
    imei = '',
    command = '',
    commandText = '',
    event = '',
    eventText = '',
    data = '',
  } = {}) {
    this.raw = raw;
    this.imei = imei;
    this.command = command;
    this.commandText = commandText;
    this.event = event;
    this.eventText = eventText;
    this.data = data;
  }
}

export class Position {
  constructor({
    raw = '',
    provider = 'GPS',
    lat = -1.0,
    lng = -1.0,
    date = new Date(),
    fix = false,
    speed = {},
    ele = 0,
    bearing = 0,
    hdop = 0.0,
    imei = '',
    eventText = '',
  } = {}) {
    this.raw = raw;
    this.provider = provider;
    this.lat = lat;
    this.lng = lng;
    this.date = date;
    this.fix = fix;
    this.speed = {
      knots: 0.0,
      kmh: 0,
      mph: 0,
      ...speed,
    };
    this.ele = ele;
    this.bearing = bearing;
    this.hdop = hdop;
    this.imei = imei;
    this.eventText = eventText;
  }
}

export class ServerConfiguration {
  constructor({
    timeout = 120,
    heartbeat_interval = 60,
    tracking_interval = 10,
    tracker_baseport = 5005,
  } = {}) {
    this.timeout = timeout;
    this.heartbeat_interval = heartbeat_interval;
    this.tracking_interval = tracking_interval;
    this.tracker_baseport = tracker_baseport;
  }
}
