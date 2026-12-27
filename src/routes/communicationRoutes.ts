import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { z } from 'zod';
import { verifyAdmin, verifyToken, type AuthenticatedRequest } from '../services/auth.ts';
import { db } from '../models/db.ts';
import { isEmailConfigured } from '../services/email.ts';
import { createRateLimiter } from '../middleware/rateLimit.ts';
import { createAndPushNotification, notifyAllAdmins } from '../services/notifications.ts';
import { emitToAdmins, emitToUser, emitToUsers, isUserOnline } from '../services/realtime.ts';
import type {
  AttachmentDoc,
  ConversationDoc,
  MessageDoc,
  SupportReplyDoc,
  SupportTicketCategory,
  SupportTicketDoc,
  SupportTicketPriority,
  SupportTicketStatus,
  UserDoc,
} from '../models/types.ts';
import {
  detectImageExtension,
  ensureStorageDirs,
  formatByteSize,
  generateId,
  PRIVATE_UPLOAD_DIR,
  resolveConfinedPath,
} from '../services/utils.ts';

export const communicationRouter = express.Router();

const MAX_IMAGE_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_FILE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_MESSAGE = 3;

const ALLOWED_FILE_MIMES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const IMAGE_MIMES: Record<'.jpg' | '.png' | '.webp', string> = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_ATTACHMENT_BYTES,
    files: MAX_ATTACHMENTS_PER_MESSAGE,
  },
});

const messageLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  message: 'Too many messages sent in a short time. Please slow down briefly.',
});

const ticketLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Too many support requests created. Please try again in a few minutes.',
});

function hasPdfMagic(buffer: Buffer): boolean {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

function hasZipMagic(buffer: Buffer): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07)
  );
}

function saveValidatedAttachment(
  file: Express.Multer.File,
  uploaderId: string
): { attachment?: AttachmentDoc; error?: string } {
  const buffer = file.buffer;
  if (!buffer || buffer.length === 0) {
    return { error: `Attachment "${file.originalname}" is empty.` };
  }

  const safeName = path.basename(file.originalname || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const rawExt = path.extname(safeName).toLowerCase();

  // Check raster image magic bytes first (PNG, JPEG, WebP)
  const detectedImgExt = detectImageExtension(buffer);
  if (detectedImgExt) {
    if (buffer.length > MAX_IMAGE_ATTACHMENT_BYTES) {
      return { error: `Image "${safeName}" exceeds the 5 MB limit.` };
    }
    ensureStorageDirs();
    const storageKey = `att_${crypto.randomBytes(16).toString('hex')}${detectedImgExt}`;
    const target = resolveConfinedPath(PRIVATE_UPLOAD_DIR, storageKey);
    if (!target) return { error: 'Unable to store attachment securely.' };
    fs.writeFileSync(target, buffer);
    return {
      attachment: {
        id: generateId('att'),
        storageKey,
        originalName: safeName,
        kind: 'image',
        mimeType: IMAGE_MIMES[detectedImgExt],
        sizeBytes: buffer.length,
        sizeLabel: formatByteSize(buffer.length),
        uploadedBy: uploaderId,
        createdAt: new Date().toISOString(),
      },
    };
  }

  // Explicitly allow only safe non-executable document/archive extensions
  const mime = ALLOWED_FILE_MIMES[rawExt];
  if (!mime) {
    return {
      error: `Unsupported file type for "${safeName}". Allowed: PNG, JPG, WebP images (5 MB) and PDF, ZIP, TXT, MD, CSV, JSON files (10 MB).`,
    };
  }
  if (rawExt === '.pdf' && !hasPdfMagic(buffer)) {
    return { error: `File "${safeName}" does not appear to be a valid PDF document.` };
  }
  if (rawExt === '.zip' && !hasZipMagic(buffer)) {
    return { error: `File "${safeName}" does not appear to be a valid ZIP archive.` };
  }

  ensureStorageDirs();
  const storageKey = `att_${crypto.randomBytes(16).toString('hex')}${rawExt}`;
  const target = resolveConfinedPath(PRIVATE_UPLOAD_DIR, storageKey);
  if (!target) return { error: 'Unable to store attachment securely.' };
  fs.writeFileSync(target, buffer);

  return {
    attachment: {
      id: generateId('att'),
      storageKey,
      originalName: safeName,
      kind: 'file',
      mimeType: mime,
      sizeBytes: buffer.length,
      sizeLabel: formatByteSize(buffer.length),
      uploadedBy: uploaderId,
      createdAt: new Date().toISOString(),
    },
  };
}

function sanitizeAttachment(att: AttachmentDoc, scope: 'messages' | 'support') {
  return {
    id: att.id,
    originalName: att.originalName,
    kind: att.kind,
    mimeType: att.mimeType,
    sizeBytes: att.sizeBytes,
    sizeLabel: att.sizeLabel,
    url: `/api/${scope}/attachments/${encodeURIComponent(att.id)}`,
    createdAt: att.createdAt,
  };
}

function sanitizeMessage(msg: MessageDoc) {
  return {
    id: msg.id,
    senderId: msg.senderId,
    senderName: msg.senderName,
    senderRole: msg.senderRole,
    text: msg.text,
    attachments: msg.attachments.map((a) => sanitizeAttachment(a, 'messages')),
    createdAt: msg.createdAt,
  };
}

function countUnreadInConversation(conv: ConversationDoc, userId: string): number {
  const lastRead = conv.lastReadAt?.[userId] || '';
  return conv.messages.filter((m) => m.senderId !== userId && (!lastRead || m.createdAt > lastRead)).length;
}

function sanitizeConversationSummary(conv: ConversationDoc, viewerId: string, userMap: Map<string, UserDoc>) {
  const otherId = conv.participantIds.find((id) => id !== viewerId) || viewerId;
  const other = userMap.get(otherId);
  const lastMsg = conv.messages[conv.messages.length - 1] || null;
  return {
    id: conv.id,
    buyerId: conv.buyerId,
    sellerId: conv.sellerId,
    productId: conv.productId || '',
    productName: conv.productName || '',
    productThumbnail: conv.productThumbnail || '',
    otherUser: {
      id: otherId,
      name: other?.storeName || other?.name || 'Marketplace User',
      role: other?.role || 'buyer',
      photo: other?.photo || '',
      isVerifiedSeller: Boolean(other?.isVerifiedSeller),
      online: isUserOnline(otherId),
    },
    unreadCount: countUnreadInConversation(conv, viewerId),
    lastMessage: lastMsg
      ? {
          id: lastMsg.id,
          senderId: lastMsg.senderId,
          text: lastMsg.text || (lastMsg.attachments.length > 0 ? `Sent ${lastMsg.attachments.length} attachment(s)` : ''),
          createdAt: lastMsg.createdAt,
        }
      : null,
    lastMessageAt: conv.lastMessageAt,
    createdAt: conv.createdAt,
  };
}

function sanitizeSupportReply(msg: SupportReplyDoc) {
  return {
    id: msg.id,
    senderId: msg.senderId,
    senderName: msg.senderName,
    senderRole: msg.senderRole,
    text: msg.text,
    attachments: msg.attachments.map((a) => sanitizeAttachment(a, 'support')),
    createdAt: msg.createdAt,
  };
}

function countUnreadInTicket(ticket: SupportTicketDoc, isAdmin: boolean): number {
  const lastRead = isAdmin ? ticket.lastReadByAdminAt : ticket.lastReadByUserAt;
  return ticket.messages.filter((m) => {
    const fromOtherSide = isAdmin ? m.senderRole !== 'admin' : m.senderRole === 'admin';
    return fromOtherSide && (!lastRead || m.createdAt > lastRead);
  }).length;
}

function sanitizeSupportTicket(ticket: SupportTicketDoc, isAdmin: boolean, includeMessages = false) {
  const lastMsg = ticket.messages[ticket.messages.length - 1] || null;
  return {
    id: ticket.id,
    ticketNumber: ticket.ticketNumber,
    userId: ticket.userId,
    userName: ticket.userName,
    userEmail: isAdmin ? ticket.userEmail : undefined,
    userRole: ticket.userRole,
    subject: ticket.subject,
    category: ticket.category,
    priority: ticket.priority,
    status: ticket.status,
    unreadCount: countUnreadInTicket(ticket, isAdmin),
    userOnline: isAdmin ? isUserOnline(ticket.userId) : undefined,
    messageCount: ticket.messages.length,
    lastMessage: lastMsg
      ? {
          id: lastMsg.id,
          senderName: lastMsg.senderName,
          senderRole: lastMsg.senderRole,
          text: lastMsg.text || (lastMsg.attachments.length > 0 ? `Sent ${lastMsg.attachments.length} attachment(s)` : ''),
          createdAt: lastMsg.createdAt,
        }
      : null,
    ...(includeMessages ? { messages: ticket.messages.map(sanitizeSupportReply) } : {}),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}

function streamPrivateAttachment(res: express.Response, att: AttachmentDoc): void {
  const filePath = resolveConfinedPath(PRIVATE_UPLOAD_DIR, att.storageKey);
  if (!filePath || !fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Attachment file is no longer available.' });
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Type', att.mimeType);
  const disposition = att.kind === 'image' ? 'inline' : 'attachment';
  res.setHeader('Content-Disposition', `${disposition}; filename="${att.originalName.replace(/"/g, '')}"`);
  fs.createReadStream(filePath).pipe(res);
}

// Parse optional multipart uploads while still supporting JSON requests cleanly
function maybeMultipart(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (req.is('multipart/form-data')) {
    attachmentUpload.array('files', MAX_ATTACHMENTS_PER_MESSAGE)(req, res, next);
    return;
  }
  next();
}

function cleanupSavedAttachments(attachments: AttachmentDoc[]): void {
  for (const att of attachments) {
    const filePath = resolveConfinedPath(PRIVATE_UPLOAD_DIR, att.storageKey);
    if (filePath && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore
      }
    }
  }
}

// ---- Summary Badges ----
communicationRouter.get('/communication/summary', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    const [conversations, notifications, tickets] = await Promise.all([
      db.listConversationsForUser(user._id),
      db.listNotificationsForUser(user._id, 200),
      db.listSupportTickets(user.role === 'admin' ? undefined : { userId: user._id }),
    ]);

    const unreadMessages = conversations.reduce((sum, c) => sum + countUnreadInConversation(c, user._id), 0);
    const unreadNotifications = notifications.filter((n) => !n.read).length;
    const unreadSupport = tickets.reduce((sum, t) => sum + countUnreadInTicket(t, user.role === 'admin'), 0);

    res.json({
      unreadMessages,
      unreadNotifications,
      unreadSupport,
      emailConfigured: isEmailConfigured(),
    });
  } catch (err) {
    next(err);
  }
});

// ---- Buyer-Seller Real-Time Messaging ----

communicationRouter.get('/messages/conversations', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    const [conversations, userMap] = await Promise.all([
      db.listConversationsForUser(user._id),
      db.getUserMap(),
    ]);
    const items = conversations.map((c) => sanitizeConversationSummary(c, user._id, userMap));
    const unreadTotal = items.reduce((sum, c) => sum + c.unreadCount, 0);
    res.json({ conversations: items, unreadTotal });
  } catch (err) {
    next(err);
  }
});

const startConvSchema = z.object({
  sellerId: z.string().trim().min(1),
  productId: z.string().trim().optional(),
  initialMessage: z.string().trim().max(2000).optional(),
});

communicationRouter.post('/messages/conversations', verifyToken, messageLimiter, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = startConvSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid conversation request.' });
      return;
    }

    const user = req.user!;
    const seller = await db.findUserById(parsed.data.sellerId);
    if (!seller || seller.status !== 'active') {
      res.status(404).json({ error: 'Recipient account not found or unavailable.' });
      return;
    }
    if (seller._id === user._id) {
      res.status(400).json({ error: 'You cannot start a conversation with yourself.' });
      return;
    }
    if (seller.role !== 'seller' && user.role !== 'seller') {
      res.status(400).json({ error: 'Direct marketplace messaging is between buyers and sellers.' });
      return;
    }

    let productCtx: { id: string; name: string; thumbnail: string } | undefined;
    if (parsed.data.productId) {
      const prod = await db.findProductById(parsed.data.productId);
      if (prod && prod.status === 'approved' && (prod.sellerId === seller._id || prod.sellerId === user._id)) {
        productCtx = { id: prod._id, name: prod.name, thumbnail: prod.thumbnail };
      }
    }

    const buyerId = seller.role === 'seller' ? user._id : seller._id;
    const sellerId = seller.role === 'seller' ? seller._id : user._id;

    let conv = await db.findConversationBetween(buyerId, sellerId, productCtx?.id);
    const now = new Date().toISOString();
    let isNew = false;

    if (!conv) {
      isNew = true;
      conv = {
        id: generateId('cnv'),
        participantIds: [buyerId, sellerId],
        buyerId,
        sellerId,
        ...(productCtx
          ? {
              productId: productCtx.id,
              productName: productCtx.name,
              productThumbnail: productCtx.thumbnail,
            }
          : {}),
        messages: [],
        lastReadAt: { [user._id]: now },
        lastMessageAt: now,
        createdAt: now,
        updatedAt: now,
      };
      await db.createConversation(conv);
    }

    if (parsed.data.initialMessage && parsed.data.initialMessage.trim()) {
      const msg: MessageDoc = {
        id: generateId('msg'),
        senderId: user._id,
        senderName: user.storeName || user.name,
        senderRole: user.role,
        text: parsed.data.initialMessage.trim(),
        attachments: [],
        createdAt: now,
      };
      conv = (await db.appendMessageToConversation(conv.id, msg)) || conv;

      const userMap = await db.getUserMap();
      emitToUsers(conv.participantIds, 'message:new', {
        conversationId: conv.id,
        message: sanitizeMessage(msg),
      });
      for (const pid of conv.participantIds) {
        emitToUser(pid, 'conversation:updated', {
          conversation: sanitizeConversationSummary(conv, pid, userMap),
        });
      }

      const recipientId = conv.participantIds.find((id) => id !== user._id);
      if (recipientId) {
        const recipient = await db.findUserById(recipientId);
        const link =
          recipient?.role === 'seller'
            ? `/dashboard/seller/messages?c=${encodeURIComponent(conv.id)}`
            : `/dashboard/buyer/messages?c=${encodeURIComponent(conv.id)}`;
        void createAndPushNotification({
          userId: recipientId,
          type: 'message',
          title: `New message from ${user.storeName || user.name}`,
          body: msg.text.slice(0, 140),
          link,
          sendEmail: !isUserOnline(recipientId),
        }).catch(() => {});
      }
    }

    const userMap = await db.getUserMap();
    res.status(isNew ? 201 : 200).json({
      conversation: sanitizeConversationSummary(conv, user._id, userMap),
      messages: conv.messages.map(sanitizeMessage),
    });
  } catch (err) {
    next(err);
  }
});

communicationRouter.get('/messages/conversations/:id', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const conv = await db.findConversationById(req.params.id);
    if (!conv) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    if (!conv.participantIds.includes(req.user!._id)) {
      res.status(403).json({ error: 'You do not have access to this private conversation.' });
      return;
    }
    const updated = (await db.markConversationRead(conv.id, req.user!._id)) || conv;
    const userMap = await db.getUserMap();
    emitToUsers(updated.participantIds, 'conversation:read', {
      conversationId: updated.id,
      userId: req.user!._id,
      readAt: updated.lastReadAt[req.user!._id],
    });
    res.json({
      conversation: sanitizeConversationSummary(updated, req.user!._id, userMap),
      messages: updated.messages.map(sanitizeMessage),
    });
  } catch (err) {
    next(err);
  }
});

communicationRouter.post(
  '/messages/conversations/:id/messages',
  verifyToken,
  messageLimiter,
  maybeMultipart,
  async (req: AuthenticatedRequest, res, next) => {
    const savedAttachments: AttachmentDoc[] = [];
    try {
      const conv = await db.findConversationById(req.params.id);
      if (!conv) {
        res.status(404).json({ error: 'Conversation not found.' });
        return;
      }
      if (!conv.participantIds.includes(req.user!._id)) {
        res.status(403).json({ error: 'You cannot send messages in this private conversation.' });
        return;
      }

      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (rawText.length > 2000) {
        res.status(400).json({ error: 'Message text cannot exceed 2000 characters.' });
        return;
      }

      const files = Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
      if (!rawText && files.length === 0) {
        res.status(400).json({ error: 'Enter a message or attach an allowed file.' });
        return;
      }

      for (const file of files) {
        const result = saveValidatedAttachment(file, req.user!._id);
        if (result.error || !result.attachment) {
          cleanupSavedAttachments(savedAttachments);
          res.status(400).json({ error: result.error || 'Invalid attachment.' });
          return;
        }
        savedAttachments.push(result.attachment);
      }

      const now = new Date().toISOString();
      const message: MessageDoc = {
        id: generateId('msg'),
        senderId: req.user!._id,
        senderName: req.user!.storeName || req.user!.name,
        senderRole: req.user!.role,
        text: rawText,
        attachments: savedAttachments,
        createdAt: now,
      };

      const updated = (await db.appendMessageToConversation(conv.id, message))!;
      const userMap = await db.getUserMap();
      const sanitizedMsg = sanitizeMessage(message);

      emitToUsers(updated.participantIds, 'message:new', {
        conversationId: updated.id,
        message: sanitizedMsg,
      });
      for (const pid of updated.participantIds) {
        emitToUser(pid, 'conversation:updated', {
          conversation: sanitizeConversationSummary(updated, pid, userMap),
        });
      }

      const recipientId = updated.participantIds.find((id) => id !== req.user!._id);
      if (recipientId) {
        const recipient = await db.findUserById(recipientId);
        const link =
          recipient?.role === 'seller'
            ? `/dashboard/seller/messages?c=${encodeURIComponent(updated.id)}`
            : `/dashboard/buyer/messages?c=${encodeURIComponent(updated.id)}`;
        void createAndPushNotification({
          userId: recipientId,
          type: 'message',
          title: `New message from ${req.user!.storeName || req.user!.name}`,
          body: rawText ? rawText.slice(0, 140) : `Sent ${savedAttachments.length} attachment(s)`,
          link,
          sendEmail: !isUserOnline(recipientId),
        }).catch(() => {});
      }

      res.status(201).json({
        message: sanitizedMsg,
        conversation: sanitizeConversationSummary(updated, req.user!._id, userMap),
      });
    } catch (err) {
      cleanupSavedAttachments(savedAttachments);
      next(err);
    }
  }
);

communicationRouter.post('/messages/conversations/:id/read', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const conv = await db.findConversationById(req.params.id);
    if (!conv) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    if (!conv.participantIds.includes(req.user!._id)) {
      res.status(403).json({ error: 'You do not have access to this conversation.' });
      return;
    }
    const updated = (await db.markConversationRead(conv.id, req.user!._id))!;
    emitToUsers(updated.participantIds, 'conversation:read', {
      conversationId: updated.id,
      userId: req.user!._id,
      readAt: updated.lastReadAt[req.user!._id],
    });
    res.json({ ok: true, readAt: updated.lastReadAt[req.user!._id] });
  } catch (err) {
    next(err);
  }
});

communicationRouter.get('/messages/attachments/:attachmentId', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const found = await db.findMessageAttachment(req.params.attachmentId);
    if (!found) {
      res.status(404).json({ error: 'Attachment not found.' });
      return;
    }
    if (!found.conversation.participantIds.includes(req.user!._id)) {
      res.status(403).json({ error: 'Only conversation participants can access this attachment.' });
      return;
    }
    streamPrivateAttachment(res, found.attachment);
  } catch (err) {
    next(err);
  }
});

// ---- Notification Center ----

communicationRouter.get('/notifications', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));
    const [notifications, allForUser] = await Promise.all([
      db.listNotificationsForUser(req.user!._id, limit),
      db.listNotificationsForUser(req.user!._id, 200),
    ]);
    const unreadCount = allForUser.filter((n) => !n.read).length;
    res.json({ notifications, unreadCount, emailConfigured: isEmailConfigured() });
  } catch (err) {
    next(err);
  }
});

communicationRouter.patch('/notifications/:id/read', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const updated = await db.markNotificationRead(req.params.id, req.user!._id);
    if (!updated) {
      res.status(404).json({ error: 'Notification not found.' });
      return;
    }
    emitToUser(req.user!._id, 'notification:read', { id: updated.id });
    res.json({ notification: updated });
  } catch (err) {
    next(err);
  }
});

communicationRouter.post('/notifications/read-all', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const updatedCount = await db.markAllNotificationsRead(req.user!._id);
    emitToUser(req.user!._id, 'notification:read_all', { count: updatedCount });
    res.json({ ok: true, updatedCount });
  } catch (err) {
    next(err);
  }
});

// ---- Support Ticket System ----

const createTicketSchema = z.object({
  subject: z.string().trim().min(4, 'Subject must be at least 4 characters.').max(140),
  category: z.enum(['order', 'payment', 'product', 'account', 'seller', 'other']).default('other'),
  priority: z.enum(['low', 'normal', 'high']).default('normal'),
  message: z.string().trim().min(8, 'Please describe your issue in at least 8 characters.').max(2500),
});

communicationRouter.get('/support/tickets', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const isAdmin = req.user!.role === 'admin';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status : undefined;
    const tickets = await db.listSupportTickets(
      isAdmin ? { status: statusFilter } : { userId: req.user!._id, status: statusFilter }
    );
    res.json({
      tickets: tickets.map((t) => sanitizeSupportTicket(t, isAdmin, false)),
      unreadTotal: tickets.reduce((s, t) => s + countUnreadInTicket(t, isAdmin), 0),
    });
  } catch (err) {
    next(err);
  }
});

communicationRouter.post(
  '/support/tickets',
  verifyToken,
  ticketLimiter,
  maybeMultipart,
  async (req: AuthenticatedRequest, res, next) => {
    const savedAttachments: AttachmentDoc[] = [];
    try {
      const parsed = createTicketSchema.safeParse({
        subject: req.body?.subject,
        category: req.body?.category || 'other',
        priority: req.body?.priority || 'normal',
        message: req.body?.message,
      });
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid support ticket details.' });
        return;
      }

      const files = Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
      for (const file of files) {
        const result = saveValidatedAttachment(file, req.user!._id);
        if (result.error || !result.attachment) {
          cleanupSavedAttachments(savedAttachments);
          res.status(400).json({ error: result.error || 'Invalid attachment.' });
          return;
        }
        savedAttachments.push(result.attachment);
      }

      const now = new Date().toISOString();
      const firstReply: SupportReplyDoc = {
        id: generateId('srp'),
        senderId: req.user!._id,
        senderName: req.user!.name,
        senderRole: req.user!.role,
        text: parsed.data.message,
        attachments: savedAttachments,
        createdAt: now,
      };

      const ticket: SupportTicketDoc = {
        id: generateId('tkt'),
        ticketNumber: `SUP-${Math.floor(100000 + crypto.randomInt(900000))}`,
        userId: req.user!._id,
        userName: req.user!.name,
        userEmail: req.user!.email,
        userRole: req.user!.role,
        subject: parsed.data.subject,
        category: parsed.data.category as SupportTicketCategory,
        priority: parsed.data.priority as SupportTicketPriority,
        status: 'open',
        messages: [firstReply],
        lastReadByUserAt: now,
        lastReadByAdminAt: '',
        createdAt: now,
        updatedAt: now,
      };

      await db.createSupportTicket(ticket);

      emitToAdmins('support:created', { ticket: sanitizeSupportTicket(ticket, true, false) });
      void notifyAllAdmins({
        type: 'support',
        title: `New support ticket ${ticket.ticketNumber}`,
        body: `${req.user!.name}: ${ticket.subject}`,
        link: `/dashboard/admin/support?t=${encodeURIComponent(ticket.id)}`,
        sendEmail: true,
      }).catch(() => {});

      res.status(201).json({
        ticket: sanitizeSupportTicket(ticket, req.user!.role === 'admin', true),
      });
    } catch (err) {
      cleanupSavedAttachments(savedAttachments);
      next(err);
    }
  }
);

communicationRouter.get('/support/tickets/:id', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const ticket = await db.findSupportTicketById(req.params.id);
    if (!ticket) {
      res.status(404).json({ error: 'Support ticket not found.' });
      return;
    }
    const isAdmin = req.user!.role === 'admin';
    if (!isAdmin && ticket.userId !== req.user!._id) {
      res.status(403).json({ error: 'You do not have permission to view this support conversation.' });
      return;
    }
    const now = new Date().toISOString();
    const updated =
      (await db.updateSupportTicket(
        ticket.id,
        isAdmin ? { lastReadByAdminAt: now } : { lastReadByUserAt: now }
      )) || ticket;

    res.json({ ticket: sanitizeSupportTicket(updated, isAdmin, true) });
  } catch (err) {
    next(err);
  }
});

communicationRouter.post(
  '/support/tickets/:id/replies',
  verifyToken,
  messageLimiter,
  maybeMultipart,
  async (req: AuthenticatedRequest, res, next) => {
    const savedAttachments: AttachmentDoc[] = [];
    try {
      const ticket = await db.findSupportTicketById(req.params.id);
      if (!ticket) {
        res.status(404).json({ error: 'Support ticket not found.' });
        return;
      }
      const isAdmin = req.user!.role === 'admin';
      if (!isAdmin && ticket.userId !== req.user!._id) {
        res.status(403).json({ error: 'You cannot reply to this private support ticket.' });
        return;
      }

      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (rawText.length > 2500) {
        res.status(400).json({ error: 'Reply cannot exceed 2500 characters.' });
        return;
      }

      const files = Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
      if (!rawText && files.length === 0) {
        res.status(400).json({ error: 'Write a reply or attach an allowed file.' });
        return;
      }

      for (const file of files) {
        const result = saveValidatedAttachment(file, req.user!._id);
        if (result.error || !result.attachment) {
          cleanupSavedAttachments(savedAttachments);
          res.status(400).json({ error: result.error || 'Invalid attachment.' });
          return;
        }
        savedAttachments.push(result.attachment);
      }

      const reply: SupportReplyDoc = {
        id: generateId('srp'),
        senderId: req.user!._id,
        senderName: isAdmin ? `${req.user!.name} (Support)` : req.user!.name,
        senderRole: req.user!.role,
        text: rawText,
        attachments: savedAttachments,
        createdAt: new Date().toISOString(),
      };

      const updated = (await db.appendSupportReply(ticket.id, reply, isAdmin))!;
      const sanitizedReply = sanitizeSupportReply(reply);

      emitToUser(updated.userId, 'support:reply', {
        ticketId: updated.id,
        reply: sanitizedReply,
        status: updated.status,
      });
      emitToAdmins('support:reply', {
        ticketId: updated.id,
        reply: sanitizedReply,
        status: updated.status,
      });

      if (isAdmin) {
        const link =
          updated.userRole === 'seller'
            ? `/dashboard/seller/support?t=${encodeURIComponent(updated.id)}`
            : `/dashboard/buyer/support?t=${encodeURIComponent(updated.id)}`;
        void createAndPushNotification({
          userId: updated.userId,
          type: 'support',
          title: `Support reply on ${updated.ticketNumber}`,
          body: rawText ? rawText.slice(0, 140) : `Admin attached ${savedAttachments.length} file(s)`,
          link,
          sendEmail: true,
        }).catch(() => {});
      } else {
        void notifyAllAdmins({
          type: 'support',
          title: `User replied on ${updated.ticketNumber}`,
          body: `${req.user!.name}: ${rawText ? rawText.slice(0, 120) : 'Sent attachment(s)'}`,
          link: `/dashboard/admin/support?t=${encodeURIComponent(updated.id)}`,
          sendEmail: false,
        }).catch(() => {});
      }

      res.status(201).json({
        reply: sanitizedReply,
        ticket: sanitizeSupportTicket(updated, isAdmin, true),
      });
    } catch (err) {
      cleanupSavedAttachments(savedAttachments);
      next(err);
    }
  }
);

communicationRouter.patch('/support/tickets/:id/status', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = z
      .object({
        status: z.enum(['open', 'in_progress', 'resolved', 'closed']),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid ticket status.' });
      return;
    }

    const ticket = await db.findSupportTicketById(req.params.id);
    if (!ticket) {
      res.status(404).json({ error: 'Support ticket not found.' });
      return;
    }

    const isAdmin = req.user!.role === 'admin';
    if (!isAdmin && ticket.userId !== req.user!._id) {
      res.status(403).json({ error: 'Not authorized to update this ticket.' });
      return;
    }
    if (!isAdmin && parsed.data.status !== 'closed' && parsed.data.status !== 'open') {
      res.status(403).json({ error: 'Only admins can mark tickets in progress or resolved.' });
      return;
    }

    const now = new Date().toISOString();
    const updated = (await db.updateSupportTicket(ticket.id, {
      status: parsed.data.status as SupportTicketStatus,
      updatedAt: now,
    }))!;

    emitToUser(updated.userId, 'support:status', { ticketId: updated.id, status: updated.status });
    emitToAdmins('support:status', { ticketId: updated.id, status: updated.status });

    if (isAdmin) {
      const link =
        updated.userRole === 'seller'
          ? `/dashboard/seller/support?t=${encodeURIComponent(updated.id)}`
          : `/dashboard/buyer/support?t=${encodeURIComponent(updated.id)}`;
      void createAndPushNotification({
        userId: updated.userId,
        type: 'support',
        title: `Ticket ${updated.ticketNumber} marked ${updated.status.replace('_', ' ')}`,
        body: `Your support request "${updated.subject}" status changed to ${updated.status.replace('_', ' ')}.`,
        link,
        sendEmail: updated.status === 'resolved',
      }).catch(() => {});
    }

    res.json({ ticket: sanitizeSupportTicket(updated, isAdmin, true) });
  } catch (err) {
    next(err);
  }
});

communicationRouter.get('/support/attachments/:attachmentId', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const found = await db.findSupportAttachment(req.params.attachmentId);
    if (!found) {
      res.status(404).json({ error: 'Attachment not found.' });
      return;
    }
    const isAdmin = req.user!.role === 'admin';
    if (!isAdmin && found.ticket.userId !== req.user!._id) {
      res.status(403).json({ error: 'Only the ticket owner or an administrator can access this attachment.' });
      return;
    }
    streamPrivateAttachment(res, found.attachment);
  } catch (err) {
    next(err);
  }
});

// ---- Admin Email Notification Logs ----
communicationRouter.get('/admin/email-logs', verifyToken, verifyAdmin, async (_req, res, next) => {
  try {
    const logs = await db.listEmailLogs(100);
    res.json({
      configured: isEmailConfigured(),
      provider: isEmailConfigured() ? 'resend' : 'none',
      logs,
    });
  } catch (err) {
    next(err);
  }
});
