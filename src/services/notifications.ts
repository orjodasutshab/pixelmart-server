import { db } from '../models/db.js';
import { sendEmailNotification } from './email.js';
import { emitToUser } from './realtime.js';
import type { NotificationDoc, NotificationType } from '../models/types.js';
import { generateId } from './utils.js';

export async function createAndPushNotification(options: {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  link?: string;
  sendEmail?: boolean;
  emailSubject?: string;
}): Promise<NotificationDoc> {
  const now = new Date().toISOString();
  let emailStatus: NotificationDoc['emailStatus'] | undefined;

  if (options.sendEmail) {
    const recipient = await db.findUserById(options.userId);
    if (recipient?.email) {
      const log = await sendEmailNotification({
        toEmail: recipient.email,
        toUserId: recipient._id,
        subject: options.emailSubject || options.title,
        body: options.body,
        category: options.type,
        link: options.link,
      });
      emailStatus = log.status;
    }
  }

  const notif: NotificationDoc = {
    id: generateId('ntf'),
    userId: options.userId,
    type: options.type,
    title: options.title.slice(0, 120),
    body: options.body.slice(0, 360),
    link: options.link,
    read: false,
    ...(emailStatus ? { emailStatus } : {}),
    createdAt: now,
  };

  await db.appendNotification(notif);
  emitToUser(options.userId, 'notification:new', { notification: notif });
  return notif;
}

export async function notifyAllAdmins(options: {
  type: NotificationType;
  title: string;
  body: string;
  link?: string;
  sendEmail?: boolean;
}): Promise<void> {
  const users = await db.listUsers();
  const admins = users.filter((u) => u.role === 'admin' && u.status === 'active');
  await Promise.all(
    admins.map((admin) =>
      createAndPushNotification({
        userId: admin._id,
        type: options.type,
        title: options.title,
        body: options.body,
        link: options.link,
        sendEmail: options.sendEmail,
      })
    )
  );
}
