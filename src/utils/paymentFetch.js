// 金流 API 專用 fetch：設了 PAYMENT_PROXY_URL（形如 http://帳號:密碼@固定IP:8888）就經「固定 IP 轉送主機」呼叫，
// 讓 LINE Pay／街口看到的來源 IP 固定（對方要求 IP 白名單）；沒設就直連（行為與原本相同）。
// 只用在「我方主動呼叫金流商 API」的請求；金流商打進來的 callback 不經過這裡。
const { fetch: undiciFetch, ProxyAgent } = require('undici');

let agent = null;
let agentUrl = null;

function getAgent() {
  const url = process.env.PAYMENT_PROXY_URL;
  if (!url) return null;
  if (!agent || agentUrl !== url) {
    agent = new ProxyAgent({ uri: url, requestTls: { timeout: 15000 } });
    agentUrl = url;
  }
  return agent;
}

async function paymentFetch(url, options = {}) {
  const a = getAgent();
  if (!a) return fetch(url, options);                       // 未設定：原本的直連
  return undiciFetch(url, { ...options, dispatcher: a });    // 經轉送主機（CONNECT 隧道，TLS 仍是端對端）
}

module.exports = { paymentFetch, isProxyEnabled: () => !!process.env.PAYMENT_PROXY_URL };
