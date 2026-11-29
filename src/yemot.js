// Reads a Yemot personal softphone link and extracts the SIP login (user, ha1, realm).
// The link is a secret: anyone holding it can use the line. Keep it in env vars only.
const https = require('https');

function proxyAgent() {
  const p = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!p) return undefined;
  const { HttpsProxyAgent } = require('https-proxy-agent');
  return new HttpsProxyAgent(p);
}

function extractKey(link) {
  const m = String(link || '').match(/EncryptedData=([^&\s]+)/);
  if (m) return decodeURIComponent(m[1]);
  return String(link || '').trim();
}

function fetchText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { agent: proxyAgent(), timeout: 15000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => (body += c));
      res.on('end', () => resolve(body));
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('timeout')); });
  });
}

async function resolveLink(link) {
  const key = extractKey(link);
  if (!/^[A-Za-z0-9+/=_-]{20,3000}$/.test(key)) throw new Error('YEMOT_LINK is not a valid Yemot softphone link');
  const url = 'https://www.call2all.co.il/ym/softphone.php?runMode=local&type=Encrypted&EncryptedData=' + encodeURIComponent(key);
  const html = await fetchText(url);
  const user = (html.match(/uri:\s*'sip:([^@']+)@/) || [])[1];
  const ha1 = (html.match(/^\s*ha1:\s*'([a-f0-9]{32})'/m) || [])[1];
  const realm = (html.match(/realm:\s*'([^']+)'/) || [])[1] || 'sip.yemot.co.il.wss';
  if (!user || !ha1) throw new Error('Could not read SIP details from the Yemot link (expired or wrong link?)');
  return { user, ha1, realm };
}

module.exports = { resolveLink, proxyAgent };
