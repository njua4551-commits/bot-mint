const {randomBytes, timingSafeEqual} = require('node:crypto');
const secret = () => randomBytes(32).toString('hex');

exports.protectPanel = (app, host, port) => {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Panel local: elegí loopback y un puerto válido.');
  }
  const token = process.env.PANEL_TOKEN || secret();
  if (!/^[\x21-\x7e]{32,256}$/.test(token)) throw new Error('PANEL_TOKEN: usá 32–256 caracteres ASCII sin espacios.');
  const expected = Buffer.from(`Bearer ${token}`);
  const tickets = new Map();
  app.use((req, res, next) => {
    const authority = req.headers.host;
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
        ![ `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}` ].includes(authority) ||
        (req.headers.origin !== undefined && req.headers.origin !== `http://${authority}`)) {
      return res.sendStatus(403);
    }
    res.set('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'");
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control','no-store');
    const auth = Buffer.from(req.headers.authorization || '');
    if (auth.length === expected.length && timingSafeEqual(auth, expected)) return next();
    // EventSource cannot supply headers. Redeem a short-lived single-use ticket.
    if (req.method === 'GET' && req.path === '/stream') {
      const expiry = tickets.get(req.query.ticket);
      if (expiry && tickets.delete(req.query.ticket) && expiry > Date.now()) return next();
    }
    res.status(401).json({ok:false, error:'Token requerido. Recargá el panel.'});
  });
  app.post('/api/stream-ticket', (_req, res) => {
    const ticket = secret();
    tickets.set(ticket, Date.now()+15000);
    setTimeout(() => tickets.delete(ticket), 15000).unref();
    res.json({ticket});
  });
  return token;
};
