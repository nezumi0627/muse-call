// Host the Muse Call devtunnel from Node (same recipe as tunnely/host.js).
// Requires: devtunnel CLI logged in, tunnel created, mitm header-fixing
// layer on 127.0.0.1:8080. See README.md in this directory.
const { execFileSync } = require('child_process');
const { TunnelRelayTunnelHost } = require('@microsoft/dev-tunnels-connections');
const { TunnelManagementHttpClient } = require('@microsoft/dev-tunnels-management');
const { HttpsProxyAgent } = require('https-proxy-agent');

const DT = process.env.HOME + '/workspace/tools-bin/devtunnel/devtunnel';
const NAME = process.env.MUSE_CALL_TUNNEL || 'muse-call'; // e.g. 'muse-call-nezumi0627'
const PORT = Number(process.env.MUSE_CALL_PORT || 8787);

function freshHostToken() {
  const out = execFileSync(DT, ['token', NAME, '--scopes', 'host', '-j'], { encoding: 'utf8' });
  return JSON.parse(out).token;
}

async function main() {
  const token = freshHostToken();
  console.log('got host token, len', token.length);
  const mitmAgent = new HttpsProxyAgent('http://127.0.0.1:8080');
  const mgmt = new TunnelManagementHttpClient(
    'Muse Call Host/1.0',
    '2023-09-27-preview',
    async () => `tunnel ${token}`,
    undefined,
    mitmAgent,
  );
  const tunnel = {
    tunnelId: NAME,
    name: NAME,
    clusterId: 'usw3',
    accessTokens: { host: token },
    endpoints: [
      {
        connectionMode: 'TunnelRelay',
        hostRelayUri: `wss://usw3-data.rel.tunnels.api.visualstudio.com/api/v1/Host/Connect/${NAME}`,
        clientRelayUri: `wss://usw3-data.rel.tunnels.api.visualstudio.com/api/v1/Client/Connect/${NAME}`,
      },
    ],
    ports: [{ portNumber: PORT, protocol: 'http' }],
  };
  const host = new TunnelRelayTunnelHost(mgmt);
  host.connectionStatusChanged((e) => console.log('status:', e.status, e.detail || ''));
  host.retryingTunnelConnection((e) => console.log('retrying:', e.detail || e.errorMessage || ''));
  await host.connect(tunnel, { httpAgent: mitmAgent });
  console.log('HOST CONNECTED — tunnel is being hosted');
}

main().catch((e) => {
  console.error('FATAL', e && e.message ? e.message : e);
  process.exit(1);
});
