import fs from 'fs/promises';
import path from 'path';
import { NodeMetadata, NodesMetadata } from '../types';
import { getMetadataPath, getHostPorts, config } from '../config';

const METADATA_FILE = getMetadataPath();

async function ensureDataDir(): Promise<void> {
  const dir = path.dirname(METADATA_FILE);
  try {
    await fs.access(dir);
  } catch {
    await fs.mkdir(dir, { recursive: true });
  }
}

async function readMetadata(): Promise<NodesMetadata> {
  try {
    await ensureDataDir();
    const data = await fs.readFile(METADATA_FILE, 'utf-8');
    return JSON.parse(data);
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      // File doesn't exist, return default
      return {
        nodes: [],
        nextPort: config.basePort,
      };
    }
    throw error;
  }
}

async function writeMetadata(metadata: NodesMetadata): Promise<void> {
  await ensureDataDir();
  // Write to a temp file and rename, so a crash can't leave a truncated nodes.json
  const tempFile = `${METADATA_FILE}.tmp`;
  await fs.writeFile(tempFile, JSON.stringify(metadata, null, 2), 'utf-8');
  await fs.rename(tempFile, METADATA_FILE);
}

// Every change reads, modifies and writes the whole file, so changes run one at
// a time. Otherwise two simultaneous requests overwrite each other.
let pendingChange: Promise<unknown> = Promise.resolve();

function changeMetadata<T>(change: (metadata: NodesMetadata) => T): Promise<T> {
  const result = pendingChange.then(async () => {
    const metadata = await readMetadata();
    const value = change(metadata);
    await writeMetadata(metadata);
    return value;
  });
  pendingChange = result.catch(() => undefined);
  return result;
}

export class NodeExistsError extends Error {
  constructor(name: string) {
    super(`Node ${name} already exists`);
  }
}

/**
 * First port from nextPort on whose three host ports are all unused. Each node
 * also takes port - 2000 and port + 47, so consecutive main ports collide after
 * 47 nodes.
 */
function findFreePort(metadata: NodesMetadata): number {
  const used = new Set(metadata.nodes.flatMap(n => getHostPorts(n.port)));
  let port = metadata.nextPort || config.basePort;
  while (getHostPorts(port).some(p => used.has(p))) {
    port++;
  }
  return port;
}

export async function getAllNodes(): Promise<NodeMetadata[]> {
  const metadata = await readMetadata();
  return metadata.nodes;
}

export async function getNode(name: string): Promise<NodeMetadata | null> {
  const nodes = await getAllNodes();
  return nodes.find(n => n.name === name) || null;
}

export async function createNode(name: string, keystorePath: string): Promise<NodeMetadata> {
  return changeMetadata(metadata => {
    if (metadata.nodes.some(n => n.name === name)) {
      throw new NodeExistsError(name);
    }

    const port = findFreePort(metadata);
    metadata.nextPort = port + 1;

    const now = new Date().toISOString();
    const node: NodeMetadata = {
      name,
      port,
      status: 'stopped',
      keystorePath,
      createdAt: now,
      updatedAt: now,
    };

    metadata.nodes.push(node);
    return node;
  });
}

export async function updateNode(name: string, updates: Partial<NodeMetadata>): Promise<NodeMetadata> {
  return changeMetadata(metadata => {
    const nodeIndex = metadata.nodes.findIndex(n => n.name === name);
    if (nodeIndex === -1) {
      throw new Error(`Node ${name} not found`);
    }

    metadata.nodes[nodeIndex] = {
      ...metadata.nodes[nodeIndex],
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    return metadata.nodes[nodeIndex];
  });
}

export async function deleteNode(name: string): Promise<void> {
  await changeMetadata(metadata => {
    metadata.nodes = metadata.nodes.filter(n => n.name !== name);
  });
}
