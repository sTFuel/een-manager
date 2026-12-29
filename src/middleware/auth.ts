import { Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { config } from '../config';

const hash = (value: string) => createHash('sha256').update(value).digest();

export function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  const apiKey = req.headers['x-api-key'];

  if (!apiKey) {
    res.status(401).json({ error: 'Missing API key' });
    return;
  }

  if (typeof apiKey !== 'string' || !timingSafeEqual(hash(apiKey), hash(config.apiKey))) {
    res.status(401).json({ error: 'Invalid API key' });
    return;
  }

  next();
}

