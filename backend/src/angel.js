const { SmartAPI, WebSocketV2 } = require('smartapi-javascript');
const { authenticator } = require('otplib');

// Logs in with client code + PIN + a fresh TOTP. Tokens expire daily, so call again each morning.
async function login() {
  const api = new SmartAPI({ api_key: process.env.ANGEL_API_KEY });
  const totp = authenticator.generate(process.env.ANGEL_TOTP_SECRET);
  const res = await api.generateSession(
    process.env.ANGEL_CLIENT_CODE,
    process.env.ANGEL_PIN,
    totp
  );
  if (!res || !res.status) {
    throw new Error('Angel One login failed: ' + (res && res.message));
  }
  return {
    api,
    jwtToken: res.data.jwtToken,
    feedToken: res.data.feedToken,
    refreshToken: res.data.refreshToken,
  };
}

// Opens the live market-data WebSocket. exchangeType: 1 = NSE cash, 2 = NSE F&O.
// mode: 1 = LTP, 2 = Quote, 3 = SnapQuote (includes open interest).
async function createFeed(session, onTick) {
  const ws = new WebSocketV2({
    jwttoken: session.jwtToken,
    apikey: process.env.ANGEL_API_KEY,
    clientcode: process.env.ANGEL_CLIENT_CODE,
    feedtype: session.feedToken,
  });

  await ws.connect();
  ws.on('tick', onTick);

  const send = (action, exchangeType, tokens, mode) =>
    ws.fetchData({
      correlationID: 'chain-' + Date.now(),
      action, // 1 = subscribe, 0 = unsubscribe
      mode,
      exchangeType,
      tokens,
    });

  return {
    subscribe: (exchangeType, tokens, mode) => send(1, exchangeType, tokens, mode),
    unsubscribe: (exchangeType, tokens, mode) => send(0, exchangeType, tokens, mode),
  };
}

module.exports = { login, createFeed };
