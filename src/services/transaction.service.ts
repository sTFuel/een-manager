/// <reference path="../types/thetajs.d.ts" />
import axios from 'axios';
import { config } from '../config';
import { readKeystore } from './keystore.service';
import * as thetajs from '@thetalabs/theta-js';
const { transactions } = thetajs;
const { StakeRewardDistributionTransaction } = transactions;

const MINIMUM_TFUEL_BALANCE = 0.3; // Minimum TFuel required (0.3 TFuel)
const RPC_TIMEOUT_MS = 15000;

interface RPCResponse {
  jsonrpc: string;
  result?: string | any;
  error?: {
    code: number;
    message: string;
  };
  id: number;
}

interface AccountResult {
  sequence?: string | number;
  coins?: {
    thetawei?: string;
    tfuelwei?: string;
  };
  [key: string]: any;
}

async function getAccount(address: string): Promise<AccountResult> {
  const response = await axios.post<RPCResponse>(
    config.thetaRpcUrl,
    {
      jsonrpc: '2.0',
      method: 'theta.GetAccount',
      params: [{ address }],
      id: 1,
    },
    { timeout: RPC_TIMEOUT_MS }
  );

  if (response.data.error) {
    throw new Error(`RPC error: ${response.data.error.message}`);
  }
  if (!response.data.result) {
    throw new Error('No account result from RPC');
  }
  return response.data.result as AccountResult;
}

/**
 * Execute StakeRewardDistributionTransaction for a node
 */
export async function executeStakeRewardDistribution(
  nodeName: string,
  rewardWallet: string,
  splitFee: number
): Promise<string> {
  // Validate splitFee
  if (splitFee < 0 || splitFee > 1000) {
    throw new Error('splitFee must be between 0 and 1000');
  }

  // Validate rewardWallet address format
  if (!/^0x[a-fA-F0-9]{40}$/.test(rewardWallet)) {
    throw new Error('Invalid rewardWallet address format');
  }

  // Load keystore file
  const keystoreBuffer = await readKeystore(nodeName);

  // Decrypt keystore using password from config
  let wallet: thetajs.Wallet;
  try {
    wallet = await thetajs.Wallet.fromEncryptedJson(keystoreBuffer.toString("utf8"), config.password);
  } catch (error: any) {
    throw new Error(`Failed to decrypt keystore: ${error.message}`);
  }

  const nodeAddress = wallet.getAddress();
  const privateKey = wallet.privateKey;

  // Balance and sequence come from the same account lookup. If it fails, stop:
  // signing with a guessed sequence only produces a transaction that is rejected.
  let account: AccountResult;
  try {
    account = await getAccount(nodeAddress);
  } catch (error: any) {
    throw new Error(`Failed to load account ${nodeAddress} from ${config.thetaRpcUrl}: ${error.message}`);
  }

  // 1 TFuel = 10^18 wei
  const balance = Number(BigInt(account.coins?.tfuelwei || '0')) / 1e18;
  if (balance < MINIMUM_TFUEL_BALANCE) {
    throw new Error(
      `Insufficient TFuel balance. Required: ${MINIMUM_TFUEL_BALANCE} TFuel, Current: ${balance.toFixed(6)} TFuel`
    );
  }

  const sequence = Number(account.sequence || 0) + 1;

  // Create transaction
  const tx = new StakeRewardDistributionTransaction({
    holder: nodeAddress,
    beneficiary: rewardWallet,
    splitBasisPoint: splitFee,
    sequence,
  });

  // Sign transaction
  const chainID = config.thetaChainId.toString();
  const signature = transactions.sign(chainID, tx, privateKey);

  // Serialize
  const rawBytes = transactions.serialize(tx, signature);
  const rawBytesHex = rawBytes.startsWith('0x') ? rawBytes : '0x' + rawBytes;

  // Broadcast (correct RPC)
  const response = await fetch(config.thetaRpcUrl, {
    method: 'POST',
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'theta.BroadcastRawTransaction',
      params: [rawBytesHex]   // <-- correct
    })
  });

  const result = await response.json() as RPCResponse;
  if (result.error) {
    throw new Error(result.error.message || 'RPC error');
  }
  
  return result.result;
}

