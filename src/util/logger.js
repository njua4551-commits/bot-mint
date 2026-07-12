/**
 * Logger dual: consola coloreada + broadcast por SSE (Server-Sent Events)
 * ----------------------------------------------------------------------
 * `emit(msg, level)` envía logs al panel visual EN VIVO por /api/stream.
 * También los imprime en la consola del server con chalk.
 */

'use strict';

const chalk = require('chalk');

const subscribers = new Set();

function short(addr) {
  return addr ? `${addr.slice(0, 6)}...${addr.slice(-4)}` : 'unknown';
}

function colorFor(level) {
  switch (level) {
    case 'ok': return chalk.green;
    case 'err': return chalk.red;
    case 'warn': return chalk.yellow;
    case 'info': return chalk.cyan;
    case 'dim': return chalk.gray;
    default: return chalk.white;
  }
}

function emit(msg, level = 'plain') {
  const ts = new Date().toISOString();
  const line = { ts, level, msg };
  // Consola
  const color = colorFor(level);
  console.log(color(`[${new Date().toLocaleTimeString()}] ${msg}`));
  // Panel
  const payload = `event: log\ndata: ${JSON.stringify(line)}\n\n`;
  for (const res of subscribers) {
    try { res.write(payload); } catch (_) {}
  }
}

function addSubscriber(res) {
  subscribers.add(res);
  res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
}

function removeSubscriber(res) {
  subscribers.delete(res);
}

function broadcast(event, payload) {
  const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of subscribers) {
    try { res.write(data); } catch (_) {}
  }
}

module.exports = { emit, short, addSubscriber, removeSubscriber, broadcast };
