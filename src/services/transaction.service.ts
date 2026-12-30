/// <reference path="../types/thetajs.d.ts" />
import axios from 'axios';
import { config } from '../config';
import { readKeystore } from './keystore.service';
import * as thetajs from '@thetalabs/theta-js';
const { transactions } = thetajs;
const { StakeRewardDistributionTransaction } = transactions;

const MINIMUM_TFUEL_WEI = 300000000000000000n; // The transaction fee, 0.3 TFuel
const RPC_TIMEOUT_MS = 15000;
// The node only answers a broadcast once the transaction is in a finalized block.
// Stay below the 60 seconds that the sTFuel backend waits for this service.
const BROADCAST_TIMEOUT_MS = 50000;
const STAKE_REWARD_DISTRIBUTION_TX_TYPE = 11;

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

export interface BroadcastResult {
  hash: string;
  [key: string]: any;
}

export function createStakeRewardDistributionTx(
  holder: string,
  beneficiary: string,
  splitBasisPoint: number,
  sequence: number
): thetajs.transactions.StakeRewardDistributionTransaction {
  const tx = new StakeRewardDistributionTransaction({ holder, beneficiary, splitBasisPoint, sequence });
  // theta-js (up to 0.0.87) returns the type of DepositStakeV2 here, which nodes can't decode
  tx.getType = () => STAKE_REWARD_DISTRIBUTION_TX_TYPE;
  return tx;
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
): Promise<BroadcastResult> {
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

  const balance = BigInt(account.coins?.tfuelwei || '0');
  if (balance < MINIMUM_TFUEL_WEI) {
    throw new Error(
      `Insufficient TFuel balance. Required: 0.3 TFuel, Current: ${(Number(balance) / 1e18).toFixed(6)} TFuel`
    );
  }

  const sequence = Number(account.sequence || 0) + 1;

  const tx = createStakeRewardDistributionTx(nodeAddress, rewardWallet, splitFee, sequence);

  // Native transactions are signed for the chain's name ('mainnet' or 'testnet'), not its number
  const signature = transactions.sign(config.network, tx, privateKey);
  const rawTx = transactions.serialize(tx, signature);

  let response;
  try {
    response = await axios.post<RPCResponse>(
      config.thetaRpcUrl,
      {
        jsonrpc: '2.0',
        method: 'theta.BroadcastRawTransaction',
        params: [{ tx_bytes: rawTx }],
        id: 1,
      },
      { timeout: BROADCAST_TIMEOUT_MS }
    );
  } catch (error: any) {
    throw new Error(
      `No confirmation for the transaction of ${nodeAddress}: ${error.message}. ` +
        'It may still go through, so check the address in the Theta explorer before trying again.'
    );
  }

  if (response.data.error) {
    throw new Error(response.data.error.message || 'RPC error');
  }
  return response.data.result as BroadcastResult;
}
