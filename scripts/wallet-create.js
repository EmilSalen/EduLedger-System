/* EduLedger — one-time development wallet creation (MAIN process).
   Run: npm run wallet:create
   Generates the wallet, encrypts the key with Electron safeStorage, shows
   the mnemonic ONCE in a native dialog. The mnemonic is never logged, never
   written to any file, and never sent over IPC. */

const { app, dialog } = require('electron');
const safeStorage = require('electron').safeStorage;
const store = require('../src/main/blockchain/wallet-store');

app.whenReady().then(async () => {
  try {
    const result = store.createWallet({ ethers: require('ethers'), safeStorage });
    /* One-time backup display. dialog.showMessageBox is main-process
       controlled; renderer involvement is zero. */
    await dialog.showMessageBox({
      type: 'warning',
      title: 'EduLedger development wallet created',
      message: `Development wallet created (development-only, encrypted with OS encryption).\n\nAddress:\n${result.address}`,
      detail:
        'Write this recovery phrase down NOW. It is shown exactly once and never stored in any file.\n\n' +
        `${result.mnemonic}\n\n` +
        'This wallet is for EduLedger development only. Never use the future school authority wallet for development.',
      buttons: ['I wrote it down'],
      noLink: true,
    });
    console.log(`wallet created: ${result.address} -> ${result.file}`);
  } catch (err) {
    /* err.message is a label (wallet-store never embeds secrets in errors) */
    dialog.showErrorBox('EduLedger wallet creation failed', err.message);
    console.error('wallet creation failed:', err.message);
    app.exitCode = 1;
  } finally {
    app.quit();
  }
});
