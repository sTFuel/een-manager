import fs from 'fs/promises';
import path from 'path';
import { getNodeDataDir, getKeystoreRelativePath } from '../config';

export function getKeystorePath(nodeName: string): string {
  const nodeDataDir = getNodeDataDir(nodeName);
  const keystoreRelativePath = getKeystoreRelativePath();
  return path.join(nodeDataDir, keystoreRelativePath);
}

// Keystore files are named after the wallet address, without the 0x prefix.
// The case differs between tools, so match both.
const KEYSTORE_FILE_PATTERN = /^[a-fA-F0-9]{40}$/;

export class KeystoreConflictError extends Error {}

async function listKeystoreFiles(nodeName: string): Promise<string[]> {
  const files = await fs.readdir(getKeystorePath(nodeName));
  return files.filter(file => KEYSTORE_FILE_PATTERN.test(file)).sort();
}

export async function readKeystore(nodeName: string): Promise<Buffer> {
  const keystoreDir = getKeystorePath(nodeName);
  
  try {
    const keystoreFiles = await listKeystoreFiles(nodeName);
    
    if (keystoreFiles.length === 0) {
      throw new Error(`Keystore not found for node ${nodeName}. Expected keystore file in: ${keystoreDir}`);
    }
    
    if (keystoreFiles.length > 1) {
      // Multiple keystore files found, use the first one but warn
      console.warn(
        `Multiple keystore files found for node ${nodeName}, using: ${keystoreFiles[0]}`
      );
    }
    
    return await fs.readFile(path.join(keystoreDir, keystoreFiles[0]));
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new Error(
        `Keystore directory not found for node ${nodeName}: ${keystoreDir}`
      );
    }
    throw new Error(`Failed to read keystore: ${error.message}`);
  }
}

/**
 * Wallet address of a keystore, lowercase and without 0x. It becomes a file
 * name, so anything that is not a plain address is rejected.
 */
export function parseKeystoreAddress(keystore: any): string {
  const address = typeof keystore?.address === 'string'
    ? keystore.address.toLowerCase().replace(/^0x/, '')
    : '';
  if (!KEYSTORE_FILE_PATTERN.test(address)) {
    throw new Error('Keystore JSON does not contain a valid address field');
  }
  return address;
}

export async function writeKeystoreFromJSON(nodeName: string, keystore: object): Promise<void> {
  const address = parseKeystoreAddress(keystore);
  const keystoreDir = getKeystorePath(nodeName);
  await fs.mkdir(keystoreDir, { recursive: true });

  // A second key in the folder would make it unclear which wallet the node uses
  const existing = await listKeystoreFiles(nodeName);
  if (existing.some(file => file.toLowerCase() !== address)) {
    throw new KeystoreConflictError(
      `The data folder of node ${nodeName} already holds a keystore for another wallet`
    );
  }

  const fileName = existing[0] ?? address;
  await fs.writeFile(path.join(keystoreDir, fileName), JSON.stringify(keystore, null, 2), 'utf-8');
}

/**
 * Get the wallet address from the keystore file for a node
 * This reads the keystore file and extracts the address from the filename or JSON content
 */
export async function getKeystoreAddress(nodeName: string): Promise<string> {
  const keystoreDir = getKeystorePath(nodeName);
  
  try {
    const keystoreFiles = await listKeystoreFiles(nodeName);
    
    if (keystoreFiles.length === 0) {
      throw new Error(`Keystore not found for node ${nodeName}`);
    }
    
    // The filename is the address (no 0x prefix)
    const address = keystoreFiles[0].toLowerCase();
    
    // Verify by reading the keystore and checking the address field
    try {
      const keystoreFilePath = path.join(keystoreDir, keystoreFiles[0]);
      const keystoreData = await fs.readFile(keystoreFilePath, 'utf-8');
      const keystoreJson = JSON.parse(keystoreData);
      
      // Verify the address in the JSON matches the filename
      const jsonAddress = keystoreJson.address?.toLowerCase().replace('0x', '') || '';
      if (jsonAddress && jsonAddress !== address) {
        console.warn(
          `Address mismatch for node ${nodeName}: filename=${address}, json=${jsonAddress}`
        );
      }
    } catch (error) {
      // If we can't parse the JSON, that's okay - we'll use the filename
      console.warn(`Could not verify address from keystore JSON for node ${nodeName}`);
    }
    
    // Return with 0x prefix for consistency
    return `0x${address}`;
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new Error(`Keystore directory not found for node ${nodeName}: ${keystoreDir}`);
    }
    throw new Error(`Failed to get keystore address: ${error.message}`);
  }
}

export async function ensureNodeDataDir(nodeName: string): Promise<void> {
  const nodeDataDir = getNodeDataDir(nodeName);
  const keystoreDir = getKeystorePath(nodeName);
  
  // Ensure both the node data directory and keystore directory structure exist
  // This is important so the container can write the keystore when it starts
  await fs.mkdir(nodeDataDir, { recursive: true });
  await fs.mkdir(keystoreDir, { recursive: true });
}

