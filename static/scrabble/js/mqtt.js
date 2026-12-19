// Minimal, zero-dependency MQTT 3.1.1 binary packet codec & WebSocket client

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const MQTT_PACKET = Object.freeze({
  CONNECT: 1,
  CONNACK: 2,
  PUBLISH: 3,
  SUBSCRIBE: 8,
  SUBACK: 9,
  PINGREQ: 12,
  PINGRESP: 13,
  DISCONNECT: 14,
});

export function encodeRemainingLength(length) {
  const out = [];
  let x = length;
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encodedByte |= 128;
    out.push(encodedByte);
  } while (x > 0);
  return out;
}

export function decodeRemainingLength(bytes, offset) {
  let multiplier = 1;
  let value = 0;
  let pos = offset;
  let encodedByte;

  do {
    if (pos >= bytes.length) return null; // Incomplete packet
    encodedByte = bytes[pos++];
    value += (encodedByte & 127) * multiplier;
    if (multiplier > 128 * 128 * 128) {
      throw new Error('Malformed MQTT remaining length');
    }
    multiplier *= 128;
  } while ((encodedByte & 128) !== 0);

  return { value, bytesRead: pos - offset };
}

function encodeUtf8Field(str) {
  const bytes = encoder.encode(str);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function concatBytes(arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

export function encodeConnect({ clientId, keepAlive = 30 }) {
  const protoName = encodeUtf8Field('MQTT');
  const varHeader = concatBytes([
    protoName,
    new Uint8Array([
      0x04, // Protocol Level 4 (MQTT 3.1.1)
      0x02, // Clean Session flag
      (keepAlive >> 8) & 0xff,
      keepAlive & 0xff,
    ]),
  ]);
  const payload = encodeUtf8Field(clientId);
  const remaining = encodeRemainingLength(varHeader.length + payload.length);
  return concatBytes([
    new Uint8Array([0x10, ...remaining]),
    varHeader,
    payload,
  ]);
}

export function encodeSubscribe(packetId, topic) {
  const varHeader = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicField = encodeUtf8Field(topic);
  const qos = new Uint8Array([0x00]); // QoS 0
  const remaining = encodeRemainingLength(varHeader.length + topicField.length + qos.length);
  return concatBytes([
    new Uint8Array([0x82, ...remaining]),
    varHeader,
    topicField,
    qos,
  ]);
}

export function encodePublish(topic, payloadBytes) {
  const topicField = encodeUtf8Field(topic);
  const body = payloadBytes instanceof Uint8Array
    ? payloadBytes
    : encoder.encode(String(payloadBytes));
  const remaining = encodeRemainingLength(topicField.length + body.length);
  return concatBytes([
    new Uint8Array([0x30, ...remaining]),
    topicField,
    body,
  ]);
}

export function encodePingReq() {
  return new Uint8Array([0xc0, 0x00]);
}

export function encodeDisconnect() {
  return new Uint8Array([0xe0, 0x00]);
}

/**
 * Decode zero or more complete MQTT packets from a byte buffer.
 * Returns { packets, remainder }.
 */
export function decodePackets(buffer) {
  const packets = [];
  let offset = 0;

  while (offset < buffer.length) {
    if (offset + 2 > buffer.length) break;
    const header = buffer[offset];
    const type = (header >> 4) & 0x0f;
    const flags = header & 0x0f;

    const rem = decodeRemainingLength(buffer, offset + 1);
    if (!rem) break;

    const bodyStart = offset + 1 + rem.bytesRead;
    const packetEnd = bodyStart + rem.value;
    if (packetEnd > buffer.length) break;

    const body = buffer.subarray(bodyStart, packetEnd);

    if (type === MQTT_PACKET.CONNACK) {
      packets.push({
        type,
        flags,
        sessionPresent: (body[0] & 0x01) !== 0,
        returnCode: body[1],
      });
    } else if (type === MQTT_PACKET.PUBLISH) {
      const topicLen = (body[0] << 8) | body[1];
      const topic = decoder.decode(body.subarray(2, 2 + topicLen));
      const qos = (flags >> 1) & 0x03;
      const payloadOffset = 2 + topicLen + (qos > 0 ? 2 : 0);
      packets.push({
        type,
        flags,
        qos,
        topic,
        payload: body.slice(payloadOffset),
      });
    } else if (type === MQTT_PACKET.SUBACK) {
      packets.push({
        type,
        flags,
        packetId: (body[0] << 8) | body[1],
        grantedQos: body[2],
      });
    } else {
      packets.push({ type, flags });
    }

    offset = packetEnd;
  }

  return {
    packets,
    remainder: buffer.slice(offset),
  };
}

/**
 * Lightweight MQTT 3.1.1 client over WebSocket (WSS).
 */
export class MqttWsClient {
  constructor(url, { clientId, topic, onConnect, onMessage, onClose }) {
    this.url = url;
    this.clientId = clientId;
    this.topic = topic;
    this.onConnect = onConnect;
    this.onMessage = onMessage;
    this.onClose = onClose;

    this.ws = null;
    this.connected = false;
    this.closed = false;
    this.buffer = new Uint8Array(0);
    this.pingTimer = null;
    this.connectTimeout = null;
    this.packetId = 1;
  }

  connect() {
    if (this.closed) return;
    try {
      this.ws = new WebSocket(this.url, 'mqtt');
      this.ws.binaryType = 'arraybuffer';
    } catch {
      this._handleClose();
      return;
    }

    this.connectTimeout = setTimeout(() => {
      if (!this.connected && !this.closed) {
        this.close();
      }
    }, 6500);

    this.ws.onopen = () => {
      if (this.closed) return;
      this._sendRaw(encodeConnect({ clientId: this.clientId, keepAlive: 30 }));
    };

    this.ws.onmessage = (evt) => {
      if (this.closed || !(evt.data instanceof ArrayBuffer)) return;
      const chunk = new Uint8Array(evt.data);
      this.buffer = concatBytes([this.buffer, chunk]);

      let decoded;
      try {
        decoded = decodePackets(this.buffer);
      } catch {
        this.close();
        return;
      }
      this.buffer = decoded.remainder;

      for (const pkt of decoded.packets) {
        if (pkt.type === MQTT_PACKET.CONNACK) {
          clearTimeout(this.connectTimeout);
          this.connectTimeout = null;
          if (pkt.returnCode === 0) {
            this.connected = true;
            this._sendRaw(encodeSubscribe(this.packetId++, this.topic));
            this.pingTimer = setInterval(() => {
              if (this.connected && !this.closed) {
                this._sendRaw(encodePingReq());
              }
            }, 20000);
            this.onConnect?.(this);
          } else {
            this.close();
          }
        } else if (pkt.type === MQTT_PACKET.PUBLISH) {
          this.onMessage?.(pkt.topic, pkt.payload);
        }
      }
    };

    this.ws.onerror = () => {
      this._handleClose();
    };

    this.ws.onclose = () => {
      this._handleClose();
    };
  }

  publish(topic, payloadBytes) {
    if (!this.connected || this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this._sendRaw(encodePublish(topic, payloadBytes));
    return true;
  }

  _sendRaw(bytes) {
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(bytes);
      }
    } catch {
      // Ignore transient send error; onclose handles cleanup
    }
  }

  _handleClose() {
    if (this.closed) return;
    const wasConnected = this.connected;
    this.connected = false;
    this.closed = true;
    if (this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.onClose?.(this, wasConnected);
  }

  close() {
    if (this.closed) return;
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this._sendRaw(encodeDisconnect());
    }
    const ws = this.ws;
    this._handleClose();
    try {
      ws?.close();
    } catch {
      // Ignore
    }
  }
}
