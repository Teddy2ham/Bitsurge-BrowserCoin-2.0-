import QRCode from 'qrcode';
import { Node, formatAmount, parseAmount } from '../node.js';
import { hasWallet, loadOrCreateWallet, exportWalletJson, importWalletJson, saveWallet } from '../storage/wallet.js';
import { fromPrivateKey, generateKeyPair, type KeyPair } from '../crypto/keys.js';
import { hexToBytes, bytesToHex } from '../util/binary.js';
import { TxKind } from '../chain/transaction.js';
import {
  getAccount,
  getPendingFees,
  getPendingShards,
  getPendingSurge,
  getShards,
} from '../chain/state.js';
import {
  DISCORD_URL,
  GITBOOK_URL,
  POOL_COMMITMENT_SECONDS,
  SHARD,
  SURGE,
} from './tokenomics.js';
import { previewRedeem, spotPriceWhole } from './vault.js';
import {
  formatFeePct,
  formatRotationCountdown,
  poolDisplayName,
  poolFeeBps,
  preferredPoolId,
  secondsUntilPreferredPoolRotation,
} from './pools.js';
import {
  detectNotifyEvents,
  fetchEmailSubscription,
  loadNotifyPrefs,
  removeEmailSubscription,
  requestPushPermission,
  saveEmailSubscription,
  saveNotifyPrefs,
  showPush,
  snapshotForNotify,
  type NotifySnapshot,
} from './notifications.js';
import './app.css';

const USERNAME_KEY = 'bitsurge:username';
const ONBOARDED_KEY = 'bitsurge:onboarded';

type View = 'landing' | 'dashboard' | 'pools' | 'validator' | 'vault';

let node: Node | null = null;
let view: View = 'landing';
let chatOpen = false;
let chatRoom = 0;
let drawerOpen = false;
let heartbeatTimer: number | null = null;
let countdownTimer: number | null = null;
let notifySnap: NotifySnapshot | null = null;

function username(): string {
  return localStorage.getItem(USERNAME_KEY) ?? '';
}
function setLocalUsername(name: string): void {
  localStorage.setItem(USERNAME_KEY, name);
}
function defaultUsername(): string {
  return `Anonymous${Math.floor(1000 + Math.random() * 9000)}`;
}
function shortAddr(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}
function fmtTime(ts: number): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}
function surge(n: bigint): string {
  return formatAmount(n);
}
function shards(n: bigint): string {
  const whole = n / SHARD;
  const frac = n % SHARD;
  const f = frac.toString().padStart(8, '0').replace(/0+$/, '');
  return f ? `${whole}.${f}` : `${whole}`;
}

function ensureNode(): Node {
  if (node) return node;
  node = new Node();
  void node.start();
  node.onChain(() => {
    watchNotifications();
    render();
  });
  node.onWallet(() => {
    notifySnap = null;
    render();
  });
  node.onSync(() => render());
  return node;
}

function chainTimestamp(): number {
  if (!node) return Math.floor(Date.now() / 1000);
  return node.chain.tip.block.header.timestamp;
}

function watchNotifications(): void {
  if (!node) return;
  const prefs = loadNotifyPrefs();
  const next = snapshotForNotify(
    node.chain.tipState,
    node.wallet.address,
    chainTimestamp(),
    node.chain.height,
  );
  const events = detectNotifyEvents(notifySnap, next, prefs);
  notifySnap = next;
  if (!prefs.push) return;
  for (const event of events) showPush(event.title, event.body);
}

function startCountdownTicker(): void {
  if (countdownTimer) return;
  countdownTimer = window.setInterval(() => {
    if (view === 'pools') render();
  }, 30_000);
}

function startMining(): void {
  const n = ensureNode();
  const tryStart = () => {
    if (n.getSyncStatus().syncing) {
      n.dismissSyncOverlay();
      setTimeout(tryStart, 800);
      return;
    }
    n.miner.start();
    submitHeartbeat();
    if (heartbeatTimer) window.clearInterval(heartbeatTimer);
    heartbeatTimer = window.setInterval(submitHeartbeat, 45_000);
  };
  tryStart();
}

function submitHeartbeat(): void {
  if (!node) return;
  const pool = node.chain.tipState.pools.get(node.wallet.address);
  const hps = BigInt(Math.max(1, Math.floor(node.miner.getStatus().hashesPerSecond)));
  node.submitAction({
    kind: TxKind.Heartbeat,
    amount: 0n,
    poolId: pool?.poolId ?? 0,
    fee: 0n,
    hashrate: hps,
    shares: 1,
  });
}

function networkStats(): { hashrate: string; users: string; avg: string } {
  if (!node) return { hashrate: '0 MH/S', users: '0', avg: '0 MH/S' };
  const users = Math.max(node.chain.tipState.accounts.size, node.chain.tipState.heartbeats.size, 1);
  const hps = node.miner.getStatus().hashesPerSecond;
  const net = Math.max(hps * users, hps);
  const mh = (n: number) => n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(2)} MH/S`
    : `${n.toFixed(2)} H/S`;
  return { hashrate: mh(net), users: String(users), avg: mh(users ? net / users : 0) };
}

function validatorStats(): { locked: string; validators: string; fees: string } {
  if (!node) return { locked: '0', validators: '0', fees: '0 BITSURGE' };
  const locked = node.chain.tipState.validators.reduce((s, v) => s + v.amount, 0n);
  return {
    locked: surge(locked),
    validators: String(node.chain.tipState.validators.length),
    fees: `${surge(node.chain.tipState.totalFeesRewarded)} BITSURGE`,
  };
}

function statsBar(kind: 'mining' | 'validator' = 'mining'): string {
  if (kind === 'validator') {
    const s = validatorStats();
    return `<div class="stats-bar">
      <div class="stat">TOTAL BITSURGE LOCKED: <b>${s.locked}</b></div>
      <div class="stat">TOTAL VALIDATORS: <b>${s.validators}</b></div>
      <div class="stat">TOTAL FEES REWARDED: <b>${s.fees}</b></div>
    </div>`;
  }
  const s = networkStats();
  return `<div class="stats-bar">
    <div class="stat">TOTAL NETWORK HASHRATE: <b>${s.hashrate}</b></div>
    <div class="stat">TOTAL USERS: <b>${s.users}</b></div>
    <div class="stat">AVERAGE HASHRATE PER USER: <b>${s.avg}</b></div>
  </div>`;
}

function brandLockup(): string {
  return `<div class="brand-lockup">
    <img class="icon" src="/bitsurge/logo-icon.png" alt="BitSurge" />
    <img class="word" src="/bitsurge/wordmark.png" alt="BitSurge" />
  </div>`;
}

function footLinks(): string {
  return `<div class="foot-links">
    <a href="${GITBOOK_URL}" target="_blank" rel="noopener noreferrer" aria-label="GitBook">GitBook</a>
    <a href="${DISCORD_URL}" target="_blank" rel="noopener noreferrer" aria-label="Discord">Discord</a>
  </div>`;
}

function landingHtml(): string {
  const ready = hasWallet() && !!username();
  return `<div class="landing">
    <div class="landing-top">
      ${brandLockup()}
      ${statsBar()}
    </div>
    <h1>WHAT IS BITSURGE?</h1>
    <p>BitSurge is an advanced re-imagining of Bitcoin on a faster time scale with a modified concensis algorithm called simulated proof of work (SPoW)</p>
    <p>SPoW mining runs in your browser. Connect the built-in BitSurge wallet, set a permanent username, and start mining immediately.</p>
    <h2>HOW TO ACCESS SPOW MINING?</h2>
    <p>Connect or create a wallet to start solo mining. No purchase is required. Your wallet is ready as soon as it is created or imported.</p>
    <p>Users are set to solo mining automatically upon joining and can only join 1 pool on the same wallet. Please note that users would only see the chat room for the pool they've joined. If a user is on solo mining, they would only see the network chat room.</p>
    <div class="pass-card">
      <div>
        <h2>${ready ? 'YOUR WALLET IS READY' : 'START MINING'}</h2>
        <div class="sub">${ready ? 'Enter the dashboard to mine BitSurge and BitShards.' : 'Create or import the built-in Ed25519 wallet. No mining pass is required.'}</div>
      </div>
      <button class="btn-orange" data-act="${ready ? 'enter' : 'connect'}">${ready ? 'ENTER DASHBOARD' : 'CONNECT WALLET'}</button>
    </div>
    <h2>HOW ARE THE BLOCK REWARDS ISSUED?</h2>
    <p>The block rewards are issued via a claim system whereby winners whether solo mining or pool mining will see pending block rewards of BitSurge to claim on their dashboard. Active miners also earn BitShards, which can be burned in the Vault for BitSurge.</p>
    ${footLinks()}
  </div>`;
}

function sidebarHtml(): string {
  const name = username() || 'USERNAME';
  const addr = node ? shortAddr(node.wallet.address) : 'CONNECT WALLET';
  return `<aside class="sidebar ${drawerOpen ? 'open' : ''}">
    ${brandLockup()}
    <div class="welcome">WELCOME, ${name.toUpperCase()}!</div>
    <button class="btn-outline" data-act="wallet">${node ? addr : 'CONNECT WALLET'}</button>
    <button class="nav-pill ${view === 'dashboard' ? 'active' : ''}" data-nav="dashboard">DASHBOARD</button>
    <button class="nav-pill ${view === 'pools' ? 'active' : ''}" data-nav="pools">POOLS</button>
    <button class="nav-pill ${view === 'validator' ? 'active' : ''}" data-nav="validator">VALIDATOR</button>
    <button class="nav-pill ${view === 'vault' ? 'active' : ''}" data-nav="vault">VAULT</button>
    <div class="spacer"></div>
    ${footLinks()}
  </aside>`;
}

function dashboardHtml(): string {
  const n = node!;
  const st = n.chain.tipState;
  const addr = n.wallet.address;
  const pool = st.pools.get(addr);
  const hist = st.history.get(addr) ?? { solo: 0n, pool1: 0n, pool2: 0n };
  const pendingS = getPendingSurge(st, addr);
  const pendingH = getPendingShards(st, addr);
  const hps = n.miner.getStatus().hashesPerSecond;
  const minerOn = n.miner.getStatus().running;
  const sync = n.getSyncStatus();
  const mode = pool ? `Pool ${pool.poolId}` : 'Solo';
  const status = sync.syncing
    ? `syncing chain (${mode})`
    : `${minerOn ? 'mining' : 'idle'} (${mode})`;
  const syncNote = sync.syncing
    ? `<p class="gas-line">Syncing chain${sync.targetHeight > 0 ? ` ${sync.localHeight}/${sync.targetHeight}` : ''}. Mining starts when the local chain catches up.</p>`
    : '';
  return `<h1 class="page-title">STATS OVERVIEW</h1>
    ${syncNote}
    <div class="cards">
      <section class="card">
        <h3>CURRENT POOL/REWARDS STATUS</h3>
        <p>User status: ${status}</p>
        <p>Shares in current pool: ${pool ? pool.shares : '—'}</p>
        <p>Current rewards won by user: ${surge(hist.solo + hist.pool1 + hist.pool2)}</p>
        <p>Pool Join date: ${pool ? fmtTime(pool.joinTime) : '—'}</p>
      </section>
      <section class="card">
        <h3>USER MINING STATS:</h3>
        <p>SPow hashrate: ${hps.toFixed(2)} h/s</p>
        <p>BitSurge balance: ${surge(getAccount(st, addr).balance)}</p>
        <p>BitShards balance: ${shards(getShards(st, addr))}</p>
        <p>Pending BitSurge: <span class="orange">${surge(pendingS)}</span></p>
        <p>Pending BitShards: <span class="orange">${shards(pendingH)}</span></p>
      </section>
      <section class="card">
        <h3>PENDING REWARDS</h3>
        <p class="orange">${surge(pendingS)} BitSurge · ${shards(pendingH)} BitShards</p>
        <button class="btn-orange claim-btn" data-act="claim-rewards">CLAIM REWARDS</button>
        <p class="note">Note: Your Pending Rewards are safe! They won't reset or disappear; you can claim them anytime.</p>
        <p class="gas-line">${pendingS === 0n && pendingH > 0n
          ? 'BitShards-only claims are gas-free. After claiming, redeem BitShards in the Vault; if your wallet balance is below the gas fee, gas is deducted from the Vault payout.'
          : `Live dynamic gas fee: ${surge(n.currentGasFee())} BitSurge. If your spendable balance is 0, the claim fee is paid from pending BitSurge.`}</p>
      </section>
      <section class="card">
        <h3>TOTAL REWARDS HISTORY</h3>
        <p>Solo mining: ${surge(hist.solo)}</p>
        <p>Pool 1: ${surge(hist.pool1)}</p>
        <p>Pool 2: ${surge(hist.pool2)}</p>
        <p>Total rewards won by user: ${surge(hist.solo + hist.pool1 + hist.pool2)}</p>
      </section>
    </div>`;
}

function poolRow(id: 1 | 2): string {
  const n = node!;
  const members = [...n.chain.tipState.pools.entries()].filter(([, m]) => m.poolId === id);
  const mine = n.chain.tipState.pools.get(n.wallet.address);
  const active = mine?.poolId === id;
  const users = members.length;
  const hashes = members.reduce((s, [addr]) => s + (n.chain.tipState.heartbeats.get(addr) ? 1 : 0), 0);
  const wins = [...n.chain.tipState.history.values()].reduce((s, h) => s + (id === 1 ? h.pool1 : h.pool2), 0n);
  const ts = chainTimestamp();
  const preferred = preferredPoolId(ts) === id;
  const feeLabel = formatFeePct(poolFeeBps(id, ts));
  const name = id === 1 ? `POOL 1 · ${poolDisplayName(1).toUpperCase()}` : `POOL ${id}`;
  return `<div class="pool-row ${active ? 'active' : ''}">
    <div>${name}${active ? ' (ACTIVE)' : ''}${preferred ? ` <span class="preferred-badge">PREFERRED · ${feeLabel} FEE</span>` : ` <span class="fee-label">${feeLabel} FEE</span>`}</div>
    <div><span class="pool-k">Total Users:</span> ${users}</div>
    <div><span class="pool-k">Total Pool Hashrate:</span> ${hashes} SHARES</div>
    <div><span class="pool-k">Average Hashrate per User:</span> ${users ? (hashes / users).toFixed(1) : '0'} / USER</div>
    <div><span class="pool-k">Pool Win:</span> ${surge(wins)}</div>
    <button class="${active ? 'btn-outline' : 'btn-outline'}" data-act="${active ? 'leave-pool' : 'join-pool'}" data-pool="${id}">${active ? 'Leave Pool?' : 'Join Pool?'}</button>
  </div>`;
}

function poolsHtml(): string {
  const ts = chainTimestamp();
  const preferred = preferredPoolId(ts);
  const nextId = preferred === 1 ? 2 : 1;
  const countdown = formatRotationCountdown(secondsUntilPreferredPoolRotation(ts));
  return `<h1 class="page-title">EXPLORE TOP MINING POOLS</h1>
    <div class="preferred-banner">
      <h3>PREFERRED POOL: ${poolDisplayName(preferred).toUpperCase()}</h3>
      <p>75% fee discount · ${formatFeePct(poolFeeBps(preferred, ts))} pool fee (standard ${formatFeePct(poolFeeBps(nextId, ts))})</p>
      <p>Next rotation: ${poolDisplayName(nextId)} in ${countdown}</p>
      <p>Pool block rewards pay a ${formatFeePct(poolFeeBps(nextId, ts))} pool/dev fee, or ${formatFeePct(poolFeeBps(preferred, ts))} while that pool is preferred. Joining or leaving a pool is gas-free. The 30-day pool commitment is the lock-in.</p>
    </div>
    <p class="pool-scroll-hint">Please scroll to see The full data of each pool to the right of the screen</p>
    <div class="pool-table">
      <div class="pool-head">
        <div>POOL #</div><div>Total Users:</div><div>Total Pool Hashrate:</div><div>Average Hashrate per User:</div><div>Pool Win %:</div><div></div>
      </div>
      ${poolRow(1)}
      ${poolRow(2)}
    </div>`;
}

function validatorHtml(): string {
  const n = node!;
  const bal = getAccount(n.chain.tipState, n.wallet.address).balance;
  const rows = n.chain.tipState.validators.map((v) =>
    `<tr><td>${surge(v.amount)}</td><td>${v.days} DAYS</td><td>${fmtTime(v.unlockTime)}</td></tr>`
  ).join('') || `<tr><td colspan="3">No active validators yet.</td></tr>`;
  return `<h1 class="page-title">BECOME A VALIDATOR!</h1>
    <p>This helps secure the network and alleviates sell pressure while mechanically rewarding Fees to all Validators who choose this mode!</p>
    <p>You can still mine for additional rewards while Validating with locked up previously won rewards or BitSurge tokens you buy!</p>
    <div class="validator-grid">
      <div>
        <section class="card">
          <h3>LOCK YOUR BITSURGE</h3>
          <div class="field-row"><span>BitSurge amount:</span><span>BALANCE: ${surge(bal)}</span></div>
          <div class="amount-box"><input data-val-amount type="number" min="0" step="0.01" value="0" /><button class="max-pill" data-act="val-max">MAX</button></div>
          <div>Lock Period:</div>
          <select class="lock-period" data-val-days>
            <option value="30">30 DAYS · 1.0x</option>
            <option value="60">60 DAYS · 1.5x</option>
            <option value="90">90 DAYS · 2.0x</option>
          </select>
          <p class="note">Fee shares use effectiveWeight = lockedAmount × multiplier (30d 1.0x, 60d 1.5x, 90d 2.0x).</p>
          <button class="btn-orange claim-btn" data-act="start-validating">Start Validating</button>
          <p class="gas-line">Network gas fee: ${surge(n.currentGasFee())} BitSurge</p>
        </section>
        <section class="card" style="margin-top:18px">
          <h3>PENDING EARNED FEES: <span class="orange">${surge(getPendingFees(n.chain.tipState, n.wallet.address))} BITSURGE</span></h3>
          <p class="note">Note: Your pending earned fees are safe! They won't reset or disappear; you can claim them anytime.</p>
          <button class="btn-orange claim-btn" data-act="claim-fees">Claim Earned Fees</button>
        </section>
      </div>
      <section class="card">
        <h3>ACTIVE VALIDATORS</h3>
        <table class="val-table"><thead><tr><th>BitSurge Locked</th><th>Lock Period</th><th>Unlock Date</th></tr></thead><tbody>${rows}</tbody></table>
        <p class="note">Note: Your locked BitSurge tokens will automatically be sent back to your wallet on the mentioned unlock dates for each.</p>
      </section>
    </div>`;
}

function vaultHtml(): string {
  const n = node!;
  const vault = n.chain.tipState.vault;
  const myShards = getShards(n.chain.tipState, n.wallet.address);
  return `<h1 class="page-title">BITSURGE VAULT</h1>
    <p>BitShards are the uncapped mining reward. Burn them here against the constant-product Vault. The reserve started at 4,500 BitSurge and rises as 30% of network gas fees are added. Live dynamic gas fee: ${surge(n.currentGasFee())} BitSurge.</p>
    <div class="vault-grid">
      <section class="card">
        <h3>VAULT RESERVE</h3>
        <p>Vault BitSurge Reserve remaining: <span class="orange">${surge(vault.reserve)}</span></p>
        <p>Total BitShards Burned: ${shards(vault.shardsBurned)}</p>
        <p>Current Spot Price: ${spotPriceWhole(vault).toFixed(4)} BitShards per 1 BitSurge</p>
        <p>Your BitShards: ${shards(myShards)}</p>
      </section>
      <section class="card">
        <h3>REDEEM BITSHARDS</h3>
        <div class="amount-box"><input data-vault-amount type="number" min="0" step="0.01" value="0" /><button class="max-pill" data-act="vault-max">MAX</button></div>
        <p data-vault-preview>Enter an amount to preview the BitSurge payout and price impact.</p>
        <button class="btn-orange claim-btn" data-act="redeem-vault">REDEEM BITSHARDS</button>
        <p class="gas-line" data-vault-gas>Network gas fee: ${surge(n.currentGasFee())} BitSurge. If your wallet balance is below the gas fee, gas is deducted from the Vault payout.</p>
      </section>
    </div>`;
}

function chatHtml(): string {
  if (!chatOpen || !node) return '';
  const pool = node.chain.tipState.pools.get(node.wallet.address);
  const msgs = node.chain.tipState.chat.filter((m) => m.room === chatRoom || (chatRoom === 0 && m.kind === 'notification'));
  const body = msgs.map((m) => {
    if (m.kind === 'notification') {
      return `<div class="notif"><b>NOTIFICATION:</b> ${escapeHtml(m.text)} <span class="when">${fmtTime(m.timestamp)}</span></div>`;
    }
    const mine = m.from === node!.wallet.address;
    return `<div class="chat-msg ${mine ? 'me' : ''}"><div class="who">${escapeHtml(mine ? 'You' : m.username)} <span class="when">${fmtTime(m.timestamp)}</span></div><div>${escapeHtml(m.text)}</div></div>`;
  }).join('') || `<p class="muted">No messages yet. Send the first on-chain inscription.</p>`;
  return `<div class="chat-panel">
    <div class="chat-tabs">
      <button class="${chatRoom === 0 ? 'active' : ''}" data-chat-room="0">NETWORK CHAT</button>
      ${pool ? `<button class="${chatRoom === pool.poolId ? 'active' : ''}" data-chat-room="${pool.poolId}">POOL ${pool.poolId} CHAT</button>` : ''}
      <button class="close" data-act="chat-close">×</button>
    </div>
    <div class="chat-log">${body}</div>
    <div class="chat-input"><input data-chat-text placeholder="Type a message..." maxlength="280" /><button data-act="chat-send">➤</button></div>
    <div class="gas-line" style="padding:0 10px 8px">Gas: ${surge(node.currentGasFee())} BitSurge</div>
  </div>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function shellHtml(): string {
  const page = view === 'dashboard' ? dashboardHtml()
    : view === 'pools' ? poolsHtml()
    : view === 'validator' ? validatorHtml()
    : vaultHtml();
  const bar = view === 'validator' ? statsBar('validator') : statsBar('mining');
  return `<div class="shell">
    <div class="drawer-back ${drawerOpen ? 'show' : ''}" data-act="drawer-close"></div>
    ${sidebarHtml()}
    <div style="flex:1; min-width:0">
      <div class="mobile-header">
        <img class="icon" src="/bitsurge/logo-icon.png" alt="BitSurge" style="width:36px;height:36px" />
        <button class="mobile-chat-pill" data-act="chat-open">CHAT & MINE!</button>
        <button class="hamburger" data-act="drawer-open">☰</button>
      </div>
      <main class="main">
        ${bar}
        ${node ? `<p class="gas-line page-gas">Live dynamic gas fee: ${surge(node.currentGasFee())} BitSurge. Usage raises the fee; more active validators dampen spikes.</p>` : ''}
        ${page}
      </main>
    </div>
    <button class="chat-fab" data-act="chat-open">CHAT & MINE! 💬</button>
    ${chatHtml()}
  </div>`;
}

function focusedField(): { selector: string; start: number | null; end: number | null } | null {
  const el = document.activeElement;
  if (!(el instanceof HTMLInputElement)) return null;
  const selector = el.hasAttribute('data-vault-amount')
    ? '[data-vault-amount]'
    : el.hasAttribute('data-val-amount')
      ? '[data-val-amount]'
      : el.hasAttribute('data-chat-text')
        ? '[data-chat-text]'
        : null;
  if (!selector) return null;
  return { selector, start: el.selectionStart, end: el.selectionEnd };
}

function render(): void {
  const root = document.getElementById('app')!;
  const vaultAmount = document.querySelector<HTMLInputElement>('[data-vault-amount]')?.value;
  const valAmount = document.querySelector<HTMLInputElement>('[data-val-amount]')?.value;
  const chatText = document.querySelector<HTMLInputElement>('[data-chat-text]')?.value;
  const focus = focusedField();
  root.innerHTML = view === 'landing' ? landingHtml() : shellHtml();
  bind(root);
  const vaultInput = document.querySelector<HTMLInputElement>('[data-vault-amount]');
  if (vaultInput && vaultAmount !== undefined) vaultInput.value = vaultAmount;
  const valInput = document.querySelector<HTMLInputElement>('[data-val-amount]');
  if (valInput && valAmount !== undefined) valInput.value = valAmount;
  const chatInput = document.querySelector<HTMLInputElement>('[data-chat-text]');
  if (chatInput && chatText !== undefined) chatInput.value = chatText;
  if (focus) {
    const input = document.querySelector<HTMLInputElement>(focus.selector);
    if (input) {
      input.focus();
      if (focus.start !== null && focus.end !== null) {
        try { input.setSelectionRange(focus.start, focus.end); } catch { /* number inputs may not support selection */ }
      }
    }
  }
  updateVaultPreview();
}

function bind(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('[data-nav]').forEach((el) => {
    el.addEventListener('click', () => {
      view = el.dataset['nav'] as View;
      drawerOpen = false;
      render();
    });
  });
  root.querySelectorAll<HTMLElement>('[data-act]').forEach((el) => {
    el.addEventListener('click', () => handle(el.dataset['act']!, el));
  });
  root.querySelectorAll<HTMLElement>('[data-chat-room]').forEach((el) => {
    el.addEventListener('click', () => {
      chatRoom = Number(el.dataset['chatRoom']);
      render();
    });
  });
}

function notice(title: string, text: string): void {
  const back = modal(`
    <h2>${escapeHtml(title)}</h2>
    <p>${escapeHtml(text)}</p>
    <button class="btn-orange" data-m="ok">OK</button>
  `);
  back.querySelector('[data-m="ok"]')!.addEventListener('click', () => back.remove());
}

function modal(html: string): HTMLElement {
  const back = document.createElement('div');
  back.className = 'modal-back';
  back.innerHTML = `<div class="modal">${html}</div>`;
  document.body.appendChild(back);
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  return back;
}

function handle(act: string, el: HTMLElement): void {
  if (act === 'connect') return openConnect();
  if (act === 'enter') return enterDashboard();
  if (act === 'wallet') { void openWallet(); return; }
  if (act === 'drawer-open') { drawerOpen = true; render(); return; }
  if (act === 'drawer-close') { drawerOpen = false; render(); return; }
  if (act === 'chat-open') { chatOpen = true; render(); return; }
  if (act === 'chat-close') { chatOpen = false; render(); return; }
  if (act === 'chat-send') return sendChat();
  if (act === 'claim-rewards') return claim(TxKind.ClaimRewards);
  if (act === 'claim-fees') return claim(TxKind.ClaimFees);
  if (act === 'join-pool') return confirmJoin(Number(el.dataset['pool']));
  if (act === 'leave-pool') return confirmLeave(Number(el.dataset['pool']));
  if (act === 'val-max') {
    const input = document.querySelector<HTMLInputElement>('[data-val-amount]');
    if (input && node) input.value = formatAmount(getAccount(node.chain.tipState, node.wallet.address).balance);
    return;
  }
  if (act === 'start-validating') return confirmLock();
  if (act === 'vault-max') {
    const input = document.querySelector<HTMLInputElement>('[data-vault-amount]');
    if (input && node) input.value = shards(getShards(node.chain.tipState, node.wallet.address));
    updateVaultPreview();
    return;
  }
  if (act === 'redeem-vault') return redeemVault();
}

function openConnect(): void {
  const back = modal(`
    <h2>CONNECT WALLET</h2>
    <p>Create a new built-in Ed25519 wallet or import an existing BitSurge backup. No mining pass is required.</p>
    <div class="modal-actions">
      <button class="btn-orange" data-m="create">CREATE WALLET</button>
      <button class="btn-outline" data-m="import">IMPORT WALLET</button>
    </div>
    <p class="gas-line">You can also paste a 64-character private key below.</p>
    <input data-m-key placeholder="private key hex (optional)" />
    <input data-m-file type="file" accept="application/json,.json" />
  `);
  back.querySelector('[data-m="create"]')!.addEventListener('click', () => {
    const kp = hasWallet() ? loadOrCreateWallet() : generateKeyPair();
    saveWallet(kp);
    back.remove();
    afterWallet(kp);
  });
  back.querySelector('[data-m="import"]')!.addEventListener('click', async () => {
    try {
      const file = back.querySelector<HTMLInputElement>('[data-m-file]')!.files?.[0];
      const key = back.querySelector<HTMLInputElement>('[data-m-key]')!.value.trim();
      let kp: KeyPair;
      if (file) kp = importWalletJson(await file.text());
      else if (key) { kp = fromPrivateKey(hexToBytes(key)); saveWallet(kp); }
      else throw new Error('Choose a wallet file or paste a private key');
      back.remove();
      afterWallet(kp);
    } catch (e) {
      notice('WALLET ERROR', (e as Error).message);
    }
  });
}

function afterWallet(kp: KeyPair): void {
  const n = ensureNode();
  if (n.wallet.address !== kp.address) {
    saveWallet(kp);
    n.replaceWallet(kp);
  }
  if (!username()) openUsername();
  else {
    view = 'landing';
    render();
  }
}

function openUsername(): void {
  const suggested = defaultUsername();
  const back = modal(`
    <h2>SET A USERNAME TO PROCEED:</h2>
    <p>Set a username or proceed with the generated username:</p>
    <input data-uname value="${suggested}" maxlength="24" />
    <button class="btn-orange" data-m="set" style="width:100%">SET USERNAME</button>
    <p class="note">Note: You cannot change your username later. Choose wisely!</p>
  `);
  back.querySelector('[data-m="set"]')!.addEventListener('click', () => {
    const name = back.querySelector<HTMLInputElement>('[data-uname]')!.value.trim();
    if (!/^[A-Za-z0-9_]{3,24}$/.test(name)) {
      notice('USERNAME', 'Username must be 3-24 letters, numbers, or underscores.');
      return;
    }
    setLocalUsername(name);
    const n = ensureNode();
    n.submitAction({ kind: TxKind.Username, amount: 0n, message: name, fee: 0n });
    back.remove();
    view = 'landing';
    render();
  });
}

function enterDashboard(): void {
  if (!hasWallet()) return openConnect();
  if (!username()) return openUsername();
  localStorage.setItem(ONBOARDED_KEY, '1');
  ensureNode();
  view = 'dashboard';
  startMining();
  startCountdownTicker();
  watchNotifications();
  render();
}

async function openWallet(): Promise<void> {
  const n = ensureNode();
  const qr = await QRCode.toString(n.wallet.address, { type: 'svg', margin: 1, color: { dark: '#121212', light: '#ffffff' } });
  const prefs = loadNotifyPrefs();
  const remote = await fetchEmailSubscription(n.wallet.address);
  const emailValue = remote?.email || prefs.email;
  const back = modal(`
    <div class="wallet-modal">
      <h2>WALLET</h2>
      <p>Address</p>
      <input readonly value="${n.wallet.address}" />
      <div class="qr">${qr}</div>
      <p>Balance: ${surge(getAccount(n.chain.tipState, n.wallet.address).balance)} BitSurge</p>
      <p class="gas-line">Network gas fee: ${surge(n.currentGasFee())} BitSurge</p>
      <div class="modal-actions">
        <button class="btn-orange" data-m="send">SEND BITSURGE</button>
        <button class="btn-outline" data-m="backup">DOWNLOAD BACKUP</button>
      </div>
      <p style="margin-top:14px">Recovery key (keep private)</p>
      <textarea readonly rows="2">${bytesToHex(n.wallet.privateKey)}</textarea>
      <button class="btn-outline" data-m="import" style="width:100%">IMPORT / RESTORE WALLET</button>
      <div class="prefs">
        <h3>NOTIFICATIONS</h3>
        <label><input data-pref-push type="checkbox" ${prefs.push ? 'checked' : ''} /> Browser push notifications</label>
        <label><input data-pref-wins type="checkbox" ${prefs.events.wins ? 'checked' : ''} /> Block-reward wins</label>
        <label><input data-pref-pending type="checkbox" ${prefs.events.pending ? 'checked' : ''} /> Pending rewards and fees</label>
        <label><input data-pref-unlocks type="checkbox" ${prefs.events.unlocks ? 'checked' : ''} /> Validator unlocks</label>
        <label><input data-pref-rotations type="checkbox" ${prefs.events.rotations ? 'checked' : ''} /> Preferred-pool rotations</label>
        <p>Optional email alerts</p>
        <input data-pref-email type="email" placeholder="you@example.com" value="${escapeHtml(emailValue)}" />
        <div class="modal-actions">
          <button class="btn-orange" data-m="save-prefs">SAVE PREFERENCES</button>
          <button class="btn-outline" data-m="clear-email">REMOVE EMAIL</button>
        </div>
        <p class="gas-line" data-pref-status></p>
      </div>
    </div>
  `);
  back.querySelector('[data-m="backup"]')!.addEventListener('click', () => {
    const blob = new Blob([exportWalletJson(n.wallet)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `bitsurge-wallet-${n.wallet.address.slice(0, 8)}.json`;
    a.click();
  });
  back.querySelector('[data-m="import"]')!.addEventListener('click', () => { back.remove(); openConnect(); });
  back.querySelector('[data-m="send"]')!.addEventListener('click', () => { back.remove(); openSend(); });
  const status = back.querySelector<HTMLElement>('[data-pref-status]')!;
  back.querySelector('[data-m="save-prefs"]')!.addEventListener('click', async () => {
    const next = {
      push: back.querySelector<HTMLInputElement>('[data-pref-push]')!.checked,
      email: back.querySelector<HTMLInputElement>('[data-pref-email]')!.value.trim(),
      events: {
        wins: back.querySelector<HTMLInputElement>('[data-pref-wins]')!.checked,
        pending: back.querySelector<HTMLInputElement>('[data-pref-pending]')!.checked,
        unlocks: back.querySelector<HTMLInputElement>('[data-pref-unlocks]')!.checked,
        rotations: back.querySelector<HTMLInputElement>('[data-pref-rotations]')!.checked,
      },
    };
    if (next.push) {
      const perm = await requestPushPermission();
      if (perm !== 'granted') {
        next.push = false;
        status.textContent = perm === 'unsupported'
          ? 'This browser does not support push notifications.'
          : 'Browser notification permission was not granted.';
      }
    }
    saveNotifyPrefs(next);
    if (next.email) {
      const err = await saveEmailSubscription(n.wallet.address, next.email, next.events);
      status.textContent = err ?? 'Preferences saved.';
    } else {
      status.textContent = 'Preferences saved.';
    }
  });
  back.querySelector('[data-m="clear-email"]')!.addEventListener('click', async () => {
    const next = loadNotifyPrefs();
    next.email = '';
    saveNotifyPrefs(next);
    back.querySelector<HTMLInputElement>('[data-pref-email]')!.value = '';
    const err = await removeEmailSubscription(n.wallet.address);
    status.textContent = err ?? 'Email subscription removed.';
  });
}

function openSend(): void {
  const n = ensureNode();
  const back = modal(`
    <h2>SEND BITSURGE</h2>
    <input data-to placeholder="Recipient address (64 hex chars)" />
    <input data-amt placeholder="Amount" />
    <p class="gas-line">Network gas fee: ${surge(n.currentGasFee())} BitSurge</p>
    <div class="modal-actions">
      <button class="btn-orange" data-m="go">PROCEED</button>
      <button class="btn-outline" data-m="cancel">CANCEL</button>
    </div>
  `);
  back.querySelector('[data-m="cancel"]')!.addEventListener('click', () => back.remove());
  back.querySelector('[data-m="go"]')!.addEventListener('click', () => {
    const to = back.querySelector<HTMLInputElement>('[data-to]')!.value.trim();
    const amt = back.querySelector<HTMLInputElement>('[data-amt]')!.value.trim();
    const err = n.send(hexToBytes(to), amt, formatAmount(n.currentGasFee()));
    if (err) notice('SEND FAILED', err);
    else back.remove();
  });
}

function sendChat(): void {
  const input = document.querySelector<HTMLInputElement>('[data-chat-text]');
  const text = input?.value.trim() ?? '';
  if (!text || !node) return;
  const err = node.submitAction({ kind: TxKind.Chat, amount: 0n, room: chatRoom, message: text });
  if (err) notice('CHAT FAILED', err);
  else if (input) input.value = '';
}

function claim(kind: TxKind): void {
  if (!node) return;
  if (kind === TxKind.ClaimRewards) {
    const pendingS = getPendingSurge(node.chain.tipState, node.wallet.address);
    const pendingH = getPendingShards(node.chain.tipState, node.wallet.address);
    if (pendingS === 0n && pendingH === 0n) {
      notice('NOTHING TO CLAIM', 'Mine a block to earn pending BitSurge and BitShards, then claim them here.');
      return;
    }
  }
  if (kind === TxKind.ClaimFees && getPendingFees(node.chain.tipState, node.wallet.address) === 0n) {
    notice('NOTHING TO CLAIM', 'Validator fees accrue as pending until you claim them.');
    return;
  }
  const shardsOnly = kind === TxKind.ClaimRewards
    && getPendingSurge(node.chain.tipState, node.wallet.address) === 0n
    && getPendingShards(node.chain.tipState, node.wallet.address) > 0n;
  const err = node.submitAction({ kind, amount: 0n, ...(shardsOnly ? { fee: 0n } : {}) });
  if (err) notice('CLAIM FAILED', err);
}

function confirmJoin(poolId: number): void {
  if (!node) return;
  const current = node.chain.tipState.pools.get(node.wallet.address);
  if (current) {
    const back = modal(`
      <h2>JOINING POOL FAILED</h2>
      <p>You are currently mining in another pool, and need to leave before joining another pool!</p>
      <button class="btn-outline" data-m="cancel">CANCEL</button>
    `);
    back.querySelector('[data-m="cancel"]')!.addEventListener('click', () => back.remove());
    return;
  }
  const back = modal(`
    <h2>JOINING POOL ${poolId}</h2>
    <p>Disclaimer: Joining a Pool requires commitment for at least 30 days. Before you can leave to Solo mine or join another Pool!</p>
    <p class="gas-line">Joining a pool is gas-free. The 30-day commitment is the lock-in.</p>
    <div class="modal-actions">
      <button class="btn-outline" data-m="cancel">CANCEL</button>
      <button class="btn-orange" data-m="go">PROCEED</button>
    </div>
  `);
  back.querySelector('[data-m="cancel"]')!.addEventListener('click', () => back.remove());
  back.querySelector('[data-m="go"]')!.addEventListener('click', () => {
    const err = node!.submitAction({ kind: TxKind.PoolJoin, amount: 0n, poolId, fee: 0n });
    if (err) notice('JOINING POOL FAILED', err);
    back.remove();
  });
}

function confirmLeave(poolId: number): void {
  if (!node) return;
  const mem = node.chain.tipState.pools.get(node.wallet.address);
  if (!mem) return;
  const unlock = mem.joinTime + POOL_COMMITMENT_SECONDS;
  const now = Math.floor(Date.now() / 1000);
  if (now < unlock) {
    const back = modal(`
      <h2>LEAVING POOL ${poolId}</h2>
      <p>You joined this pool less than 30 days ago. Please wait until ${fmtTime(unlock)} (Your local time)</p>
      <div class="modal-actions">
        <button class="btn-outline" data-m="cancel">CANCEL</button>
        <button class="btn-orange" disabled>PROCEED</button>
      </div>
    `);
    back.querySelector('[data-m="cancel"]')!.addEventListener('click', () => back.remove());
    return;
  }
  const back = modal(`
    <h2>LEAVING POOL ${poolId}</h2>
    <div class="modal-actions">
      <button class="btn-outline" data-m="cancel">CANCEL</button>
      <button class="btn-orange" data-m="go">PROCEED</button>
    </div>
  `);
  back.querySelector('[data-m="cancel"]')!.addEventListener('click', () => back.remove());
  back.querySelector('[data-m="go"]')!.addEventListener('click', () => {
    const err = node!.submitAction({ kind: TxKind.PoolLeave, amount: 0n, fee: 0n });
    if (err) notice('LEAVING POOL FAILED', err);
    back.remove();
  });
}

function confirmLock(): void {
  if (!node) return;
  const amountStr = document.querySelector<HTMLInputElement>('[data-val-amount]')?.value ?? '0';
  const days = Number(document.querySelector<HTMLSelectElement>('[data-val-days]')?.value ?? 30);
  let amount: bigint;
  try { amount = parseAmount(amountStr); } catch (e) { notice('INVALID AMOUNT', (e as Error).message); return; }
  if (amount <= 0n) {
    notice('INVALID AMOUNT', 'Enter a BitSurge amount greater than 0 to start validating.');
    return;
  }
  const back = modal(`
    <h2>LOCKING BITSURGE: ${days} DAYS!</h2>
    <p>You are locking ${formatAmount(amount)} BitSurge tokens for ${days} days. Keep in mind you can have up to 5 validators per wallet only.</p>
    <p class="gas-line">Network gas fee: ${surge(node.currentGasFee())} BitSurge</p>
    <div class="modal-actions">
      <button class="btn-outline" data-m="cancel">CANCEL</button>
      <button class="btn-orange" data-m="go">PROCEED</button>
    </div>
  `);
  back.querySelector('[data-m="cancel"]')!.addEventListener('click', () => back.remove());
  back.querySelector('[data-m="go"]')!.addEventListener('click', () => {
    const err = node!.submitAction({ kind: TxKind.ValidatorLock, amount, lockDays: days });
    if (err) notice('LOCK FAILED', err);
    back.remove();
  });
}

function updateVaultPreview(): void {
  const input = document.querySelector<HTMLInputElement>('[data-vault-amount]');
  const out = document.querySelector<HTMLElement>('[data-vault-preview]');
  if (!input || !out || !node) return;
  try {
    const raw = input.value.trim() || '0';
    const [w, f = ''] = raw.split('.');
    const delta = BigInt(w || '0') * SHARD + BigInt((f + '00000000').slice(0, 8) || '0');
    const preview = previewRedeem(node.chain.tipState.vault, delta);
    const fee = node.currentGasFee();
    const fromPayout = node.vaultRedeemPaysGasFromPayout(delta);
    const net = fromPayout ? preview.payout - fee : preview.payout;
    out.textContent = fromPayout
      ? `Payout: ${surge(preview.payout)} BitSurge · Gas deducted from payout: ${surge(fee)} BitSurge · You receive: ${surge(net)} BitSurge · Price impact: ${(Number(preview.priceImpactBps) / 100).toFixed(2)}%`
      : `Payout: ${surge(preview.payout)} BitSurge · Price impact: ${(Number(preview.priceImpactBps) / 100).toFixed(2)}%`;
    const gasLine = document.querySelector<HTMLElement>('[data-vault-gas]');
    if (gasLine) {
      gasLine.textContent = fromPayout
        ? `Network gas fee: ${surge(fee)} BitSurge. Your wallet balance is below the gas fee, so gas will be deducted from the Vault payout.`
        : `Network gas fee: ${surge(fee)} BitSurge. If your wallet balance is below the gas fee, gas is deducted from the Vault payout.`;
    }
  } catch {
    out.textContent = 'Enter a valid BitShards amount.';
  }
  input.addEventListener('input', updateVaultPreview);
}

function redeemVault(): void {
  if (!node) return;
  const raw = document.querySelector<HTMLInputElement>('[data-vault-amount]')?.value ?? '0';
  const [w, f = ''] = raw.split('.');
  const amount = BigInt(w || '0') * SHARD + BigInt((f + '00000000').slice(0, 8) || '0');
  const fee = node.currentGasFee();
  const payout = previewRedeem(node.chain.tipState.vault, amount).payout;
  if (node.mySpendable() < fee && payout < fee) {
    notice('REDEEM FAILED', 'Vault payout is below the network gas fee. Redeem more BitShards so the payout can cover gas.');
    return;
  }
  const err = node.submitAction({ kind: TxKind.VaultRedeem, amount });
  if (err) notice('REDEEM FAILED', err === 'payout below gas fee' || err === 'insufficient balance'
    ? 'Vault payout is below the network gas fee, or the wallet cannot cover gas.'
    : err);
}

export function bootBitSurge(): void {
  if (localStorage.getItem(ONBOARDED_KEY) && hasWallet() && username()) {
    view = 'dashboard';
    ensureNode();
    startMining();
    startCountdownTicker();
    watchNotifications();
  }
  render();
}
