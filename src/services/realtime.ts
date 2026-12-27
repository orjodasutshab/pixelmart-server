import type http from 'node:http';
import { URL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { getAllowedOriginHosts } from '../config/env.js';
import { AUTH_COOKIE_NAME, verifySessionToken } from './auth.js';
import { db } from '../models/db.js';
import type { UserRole } from '../models/types.js';

interface AuthenticatedSocket extends WebSocket {
  userId: string;
  userRole: UserRole;
  isAlive: boolean;
}

const clientsByUser = new Map<string, Set<AuthenticatedSocket>>();
let wss: WebSocketServer | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isOriginAllowed(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin || typeof origin !== 'string') return true; // Non-browser clients
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const reqHost =
      typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : req.headers.host || '';
    return getAllowedOriginHosts(reqHost || undefined).has(originHost);
  } catch {
    return false;
  }
}

function extractUpgradeToken(req: http.IncomingMessage, parsedUrl: URL): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const queryToken = parsedUrl.searchParams.get('token')?.trim();
  if (queryToken) return queryToken;
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[AUTH_COOKIE_NAME]?.trim();
  if (cookieToken) return cookieToken;
  return null;
}

function safeSend(socket: WebSocket, payload: string): void {
  if (socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(payload);
    } catch {
      // Ignore send errors on closing sockets
    }
  }
}

export function isUserOnline(userId: string): boolean {
  const set = clientsByUser.get(userId);
  return Boolean(set && set.size > 0);
}

export function getOnlineUserIds(): string[] {
  return Array.from(clientsByUser.keys()).filter((id) => isUserOnline(id));
}

export function emitToUser(userId: string, event: string, data: unknown): void {
  const set = clientsByUser.get(userId);
  if (!set || set.size === 0) return;
  const payload = JSON.stringify({ event, data, ts: new Date().toISOString() });
  for (const sock of set) {
    safeSend(sock, payload);
  }
}

export function emitToUsers(userIds: Iterable<string>, event: string, data: unknown): void {
  const unique = new Set(userIds);
  const payload = JSON.stringify({ event, data, ts: new Date().toISOString() });
  for (const userId of unique) {
    const set = clientsByUser.get(userId);
    if (!set || set.size === 0) continue;
    for (const sock of set) {
      safeSend(sock, payload);
    }
  }
}

export function emitToAdmins(event: string, data: unknown): void {
  const payload = JSON.stringify({ event, data, ts: new Date().toISOString() });
  for (const set of clientsByUser.values()) {
    for (const sock of set) {
      if (sock.userRole === 'admin') {
        safeSend(sock, payload);
      }
    }
  }
}

function broadcastPresence(userId: string, online: boolean): void {
  const payload = JSON.stringify({
    event: 'presence:update',
    data: { userId, online },
    ts: new Date().toISOString(),
  });
  for (const set of clientsByUser.values()) {
    for (const sock of set) {
      safeSend(sock, payload);
    }
  }
}

export function attachRealtimeServer(server: http.Server): void {
  if (wss) return;
  wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      try {
        const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        if (parsedUrl.pathname !== '/ws') {
          return; // Let other upgrade handlers (e.g., Vite) handle non-/ws paths
        }

        if (!isOriginAllowed(req)) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }

        const token = extractUpgradeToken(req, parsedUrl);
        if (!token) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        const payload = await verifySessionToken(token);
        if (!payload) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        const user = await db.findUserById(payload.sub);
        if (
          !user ||
          user.status !== 'active' ||
          (payload.ver ?? 0) !== (user.tokenVersion ?? 0) ||
          payload.role !== user.role
        ) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        wss!.handleUpgrade(req, socket, head, (ws) => {
          const authWs = ws as AuthenticatedSocket;
          authWs.userId = user._id;
          authWs.userRole = user.role;
          authWs.isAlive = true;
          wss!.emit('connection', authWs, req);
        });
      } catch {
        socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
        socket.destroy();
      }
    })();
  });

  wss.on('connection', (rawWs) => {
    const ws = rawWs as AuthenticatedSocket;
    const wasOnline = isUserOnline(ws.userId);
    let set = clientsByUser.get(ws.userId);
    if (!set) {
      set = new Set();
      clientsByUser.set(ws.userId, set);
    }
    set.add(ws);

    safeSend(
      ws,
      JSON.stringify({
        event: 'connected',
        data: { userId: ws.userId, onlineUserIds: getOnlineUserIds() },
        ts: new Date().toISOString(),
      })
    );

    if (!wasOnline) {
      broadcastPresence(ws.userId, true);
    }

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as { type?: string; userIds?: unknown };
        if (msg.type === 'ping') {
          safeSend(ws, JSON.stringify({ event: 'pong', ts: new Date().toISOString() }));
        } else if (msg.type === 'presence:query' && Array.isArray(msg.userIds)) {
          const map: Record<string, boolean> = {};
          for (const id of msg.userIds.slice(0, 50)) {
            if (typeof id === 'string') map[id] = isUserOnline(id);
          }
          safeSend(ws, JSON.stringify({ event: 'presence:snapshot', data: { map }, ts: new Date().toISOString() }));
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    ws.on('close', () => {
      const userSockets = clientsByUser.get(ws.userId);
      if (userSockets) {
        userSockets.delete(ws);
        if (userSockets.size === 0) {
          clientsByUser.delete(ws.userId);
          broadcastPresence(ws.userId, false);
        }
      }
    });

    ws.on('error', () => {
      // Handled by close
    });
  });

  heartbeatTimer = setInterval(() => {
    if (!wss) return;
    for (const set of clientsByUser.values()) {
      for (const ws of set) {
        if (!ws.isAlive) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }
  }, 25000);
  heartbeatTimer.unref();
}

export function closeRealtimeServer(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (wss) {
    for (const set of clientsByUser.values()) {
      for (const ws of set) {
        try {
          ws.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
    }
    clientsByUser.clear();
    wss.close();
    wss = null;
  }
}
