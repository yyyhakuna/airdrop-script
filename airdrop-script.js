import mammoth from 'mammoth';
import { ethers } from 'ethers';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Configuration
const RPC_URL = 'https://bsc-dataseed.binance.org/';
const PRIVATE_KEY =
  '0x5ba9c0e200b64000516d8ea7c97197cce4f3d4ff0af3f1713ba346dddd91437f';
const TOKEN_ADDRESS = '0xa2acb896360eeea14bac71462884bd976ecf7777';
const AMOUNT_TO_SEND = '18.8';
const DOCX_PATH = path.join(__dirname, '../token_holders.docx');
const PROCESSED_PATH = path.join(__dirname, '../processed_addresses.json');

// Tuning for Rate Limits
const BATCH_SIZE = 10; // Process 10 addresses at a time
const BATCH_DELAY_MS = 2000; // Wait 2 seconds between batches
const TX_DELAY_MS = 100; // Wait 0.1 seconds between transactions within a batch
const MAX_RETRIES = 5; // Max retries for failed transactions

// Minimal ERC20 ABI
const ABI = [
  'function transfer(address to, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address owner) view returns (uint256)',
];

// Helper to chunk array
function chunkArray(array, size) {
  const chunked = [];
  for (let i = 0; i < array.length; i += size) {
    chunked.push(array.slice(i, i + size));
  }
  return chunked;
}

// Sleep helper
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Persistence Helper
function loadProcessed() {
  if (fs.existsSync(PROCESSED_PATH)) {
    try {
      return JSON.parse(fs.readFileSync(PROCESSED_PATH, 'utf8'));
    } catch (e) {
      console.error('Error reading processed file, starting fresh.', e);
      return [];
    }
  }
  return [];
}

function saveProcessed(processedList) {
  fs.writeFileSync(PROCESSED_PATH, JSON.stringify(processedList, null, 2));
}

function appendProcessed(newAddress) {
  const current = loadProcessed();
  if (!current.includes(newAddress)) {
    current.push(newAddress);
    saveProcessed(current);
  }
}

async function sendWithRetry(
  contract,
  toAddress,
  amountWei,
  nonce,
  attempt = 1,
) {
  try {
    const tx = await contract.transfer(toAddress, amountWei, { nonce });
    return { success: true, hash: tx.hash };
  } catch (error) {
    if (attempt <= MAX_RETRIES) {
      const msg = error.message || '';
      const isRateLimit = msg.includes('429') || msg.includes('compute units');
      const isNonceError =
        msg.includes('NONCE_EXPIRED') ||
        msg.includes('replacement transaction underpriced') ||
        msg.includes('nonce too low');

      if (isNonceError) {
        // Special case: Nonce error means we shouldn't just retry with same nonce.
        // We return specific error so main loop can handle it.
        return { success: false, error: 'NONCE_ERROR' };
      }

      const delay = isRateLimit ? 5000 * attempt : 2000 * attempt;

      console.warn(
        `    ⚠️  Error sending to ${toAddress} (Nonce ${nonce}). Retrying in ${delay}ms... (Attempt ${attempt}/${MAX_RETRIES})`,
      );

      await sleep(delay);
      return sendWithRetry(contract, toAddress, amountWei, nonce, attempt + 1);
    } else {
      return { success: false, error: error.message };
    }
  }
}

async function main() {
  console.log('Starting airdrop script with persistence & retry logic...');

  // 1. Read and parse DOCX
  console.log(`Reading file from: ${DOCX_PATH}`);
  let addresses = [];
  try {
    const result = await mammoth.extractRawText({ path: DOCX_PATH });
    const text = result.value;
    const regex = /0x[a-fA-F0-9]{40}/g;
    const matches = text.match(regex);

    if (matches) {
      addresses = [...new Set(matches)];
      addresses = addresses.filter(
        addr => addr.toLowerCase() !== TOKEN_ADDRESS.toLowerCase(),
      );
    }

    console.log(`Found ${addresses.length} unique addresses in DOCX.`);

    // Force fix processed file if it's too small (assuming first 40 were done)
    // Only do this if we are just starting out (file exists but has < 40 entries)
    // Adjust 40 to conservative estimate.
    let processed = loadProcessed();
    if (processed.length < 40 && addresses.length > 40) {
      console.log(
        'Detecting likely missing history. Marking first 40 addresses as processed to avoid duplicates...',
      );
      const alreadySent = addresses.slice(0, 40);
      // Merge with existing to be safe
      const merged = [...new Set([...processed, ...alreadySent])];
      saveProcessed(merged);
      processed = merged;
    }

    if (addresses.length === 0) {
      console.error('No addresses found in the file.');
      return;
    }
  } catch (error) {
    console.error('Error reading DOCX file:', error);
    return;
  }

  // 2. Filter Processed
  const processed = loadProcessed();
  addresses = addresses.filter(addr => !processed.includes(addr));
  console.log(`Skipped ${processed.length} already processed addresses.`);
  console.log(`Remaining to process: ${addresses.length}`);

  if (addresses.length === 0) {
    console.log('All addresses have been processed! Exiting.');
    return;
  }

  // 3. Setup Provider and Wallet
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet = new ethers.Wallet(PRIVATE_KEY, provider);
  console.log(`Wallet address: ${wallet.address}`);

  // 4. Setup Contract
  const contract = new ethers.Contract(TOKEN_ADDRESS, ABI, wallet);

  // 5. Get Decimals & Balance
  let decimals = 18n;
  try {
    const decimalsVal = await contract.decimals();
    decimals = BigInt(decimalsVal);
    console.log(`Token decimals: ${decimals}`);
  } catch (error) {
    console.warn('Could not fetch decimals, defaulting to 18.');
  }

  const amountWei = ethers.parseUnits(AMOUNT_TO_SEND, decimals);

  // 6. Perform Airdrop
  console.log('Starting transfers...');
  console.log(
    `Batch size: ${BATCH_SIZE} | Tx Delay: ${TX_DELAY_MS}ms | Batch Delay: ${BATCH_DELAY_MS}ms`,
  );

  let successCount = 0;
  let failCount = 0;

  const batches = chunkArray(addresses, BATCH_SIZE);
  console.log(`Total batches: ${batches.length}`);

  // Global nonce tracker
  // Use 'pending' to account for txs in mempool
  let currentNonce = await wallet.getNonce('pending');
  console.log(`Initial Global Nonce: ${currentNonce}`);

  for (let b = 0; b < batches.length; b++) {
    const currentBatch = batches[b];
    console.log(
      `\nProcessing Batch ${b + 1}/${batches.length} (${currentBatch.length} addresses)...`,
    );

    try {
      // Process sequentially within batch
      for (let i = 0; i < currentBatch.length; i++) {
        const toAddress = currentBatch[i];

        // Use global nonce
        const nonce = currentNonce;

        // Send
        const result = await sendWithRetry(
          contract,
          toAddress,
          amountWei,
          nonce,
        );

        if (result.success) {
          console.log(
            `    ✅ [${i + 1}/${currentBatch.length}] Sent to ${toAddress} (Nonce: ${nonce}, Tx: ${result.hash})`,
          );
          appendProcessed(toAddress);
          successCount++;
          currentNonce++; // Increment only on success/attempt
        } else if (result.error === 'NONCE_ERROR') {
          console.warn(
            `    ⚠️  Nonce Error at ${nonce}. Refetching nonce from network...`,
          );
          // Refetch nonce
          await sleep(2000);
          currentNonce = await wallet.getNonce('pending');
          console.log(`    🔄  New Nonce: ${currentNonce}`);

          // Retry this address with new nonce
          i--; // Decrement i to retry this index in next loop iteration
          continue;
        } else {
          console.error(
            `    ❌ [${i + 1}/${currentBatch.length}] FAILED ${toAddress}: ${result.error}`,
          );
          failCount++;
          // If failed for other reasons (revert?), we might still need to increment nonce if it was mined but failed?
          // But sendWithRetry catches execution errors. If it wasn't sent, nonce isn't used.
          // If it was sent but reverted, nonce IS used.
          // For safety, if we don't know if it consumed a nonce, refetching is safest.
          // But usually send error means it didn't get to mempool.
          // Let's NOT increment nonce on hard failure, but refetch to be safe?
          // Or just keep going?
          // Let's assume hard failure means network error -> nonce not used.
        }

        // Small delay
        if (i < currentBatch.length - 1) await sleep(TX_DELAY_MS);
      }

      // Batch delay
      if (b < batches.length - 1) {
        await sleep(BATCH_DELAY_MS);
      }
    } catch (batchError) {
      console.error(`CRITICAL ERROR IN BATCH ${b + 1}:`, batchError);
      failCount += currentBatch.length;
    }
  }

  console.log('--------------------------------------------------');
  console.log(`Airdrop Completed.`);
  console.log(`Success: ${successCount}`);
  console.log(`Failed: ${failCount}`);
}

main().catch(console.error);
