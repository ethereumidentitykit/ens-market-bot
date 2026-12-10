const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const { Wallet, getBytes } = require('ethers');
const { SiweMessage } = require('siwe');

for (const mode of ['single injected wallet', 'announced wallets', 'legacy provider list']) {
  test(`Connect Wallet signs with the selected provider: ${mode}`, async () => {
    const location = new URL('http://localhost:3000');
    const wallet = Wallet.createRandom();
    const nonce = 'localtest123';
    const calls = [];
    const other = { request() { throw new Error('Not connected'); } };
    const window = Object.assign(new EventTarget(), { location });
    const ethereum = {
      isMetaMask: true,
      async request({ method, params }) {
        assert.equal(this, ethereum);
        window.ethereum = other; // Another extension can replace the global mid-login.
        calls.push(method);
        if (method === 'eth_requestAccounts') return [wallet.address.toLowerCase()];
        if (method === 'eth_chainId') return '0xaa36a7';
        assert.equal(method, 'personal_sign');
        assert.equal(params[1], wallet.address);
        return wallet.signMessage(getBytes(params[0]));
      },
    };
    if (mode === 'announced wallets') {
      window.ethereum = other;
      window.addEventListener('eip6963:requestProvider', () => {
        for (const [id, name, provider] of [['1', 'Other wallet', other], ['2', 'MetaMask', ethereum]]) {
          const detail = Object.freeze({ info: { uuid: id, name }, provider });
          window.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), { detail }));
        }
      });
    } else {
      window.ethereum = mode === 'legacy provider list' ? { ...other, providers: [other, ethereum] } : ethereum;
    }

    async function fetch(url, options) {
      const { pathname, searchParams } = new URL(url, location);
      calls.push(pathname);
      assert.equal(options.credentials, 'include');
      if (pathname === '/api/siwe/me') return Response.json({ authenticated: false });
      if (pathname === '/api/siwe/nonce') {
        assert.equal(searchParams.get('address'), wallet.address.toLowerCase());
        return Response.json({ nonce, address: wallet.address });
      }
      assert.equal(pathname, '/api/siwe/verify');
      const { message, signature } = JSON.parse(options.body);
      const siwe = new SiweMessage(message);
      assert.equal(siwe.uri, location.origin);
      assert.equal(siwe.chainId, 11155111);
      const { success } = await siwe.verify({ signature, nonce, domain: location.host });
      return Response.json({ success });
    }
    const code = readFileSync(require.resolve('../public/js/dashboard.js'), 'utf8');
    const dashboard = vm.runInNewContext(code + '\ndashboard()', {
      window, Event, fetch, TextEncoder, URLSearchParams, console,
    });
    dashboard.loadDashboardData = async () => { calls.push('dashboard'); };
    await dashboard.init();
    assert.equal(dashboard.isAuthenticated, false);
    if (mode === 'announced wallets') window.dispatchEvent(new Event('eip6963:requestProvider'));
    assert.equal(dashboard.walletOptions.length, mode === 'single injected wallet' ? 1 : 2);
    const choice = dashboard.walletOptions.find(wallet => wallet.name === 'MetaMask').id;
    await Promise.all([dashboard.connectWallet(choice), dashboard.connectWallet(choice)]);
    assert.equal(dashboard.isAuthenticated, true, dashboard.authError);
    assert.deepEqual(calls, [
      '/api/siwe/me', 'eth_requestAccounts', 'eth_chainId', '/api/siwe/nonce',
      'personal_sign', '/api/siwe/verify', 'dashboard',
    ]);
  });
}
