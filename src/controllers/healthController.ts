import type { Request, Response } from 'express';
import { db } from '../models/db.ts';

export function getHealth(_req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'pixelmart-server',
    dbMode: db.getMode(),
  });
}

export function getServiceRoot(_req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    service: 'pixelmart-server',
    status: 'running',
    health: '/api/health',
    apiBase: '/api',
    websocket: '/ws',
  });
}
