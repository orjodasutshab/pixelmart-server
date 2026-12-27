export type UserRole = 'buyer' | 'seller' | 'admin';
export type AccountStatus = 'active' | 'blocked';
export type ProductStatus = 'pending' | 'approved' | 'rejected' | 'archived';
export type ApplicationStatus = 'pending' | 'approved' | 'rejected';
export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'cancelled' | 'refunded';
export type OrderStatus = 'pending' | 'completed' | 'failed' | 'cancelled' | 'refunded';
export type PaymentRecordStatus = 'pending' | 'verified' | 'failed' | 'cancelled' | 'refunded';
export type RefundRequestStatus = 'pending' | 'approved' | 'rejected';

export interface SellerApplicationDoc {
  storeName: string;
  storeDescription: string;
  portfolioUrl: string;
  specialty: string;
  status: ApplicationStatus;
  submittedAt: string;
  reviewedAt?: string;
  rejectionReason?: string;
}

export interface SellerVerificationDoc {
  status: ApplicationStatus;
  website: string;
  businessNote: string;
  submittedAt: string;
  reviewedAt?: string;
  rejectionReason?: string;
}

export interface RecentlyViewedDoc {
  productId: string;
  viewedAt: string;
}

export interface RewardTransactionDoc {
  id: string;
  type:
    | 'referral_referrer'
    | 'referral_referee'
    | 'purchase_earn'
    | 'order_redeem'
    | 'order_refund_clawback'
    | 'order_refund_restore';
  points: number;
  description: string;
  referenceId: string;
  createdAt: string;
}

export interface ReferralRecordDoc {
  id: string;
  referrerUserId: string;
  referrerName: string;
  referrerEmail: string;
  refereeUserId: string;
  refereeName: string;
  refereeEmail: string;
  code: string;
  status: 'pending' | 'rewarded' | 'blocked_duplicate' | 'revoked';
  orderId?: string;
  referrerPoints: number;
  refereePoints: number;
  createdAt: string;
  rewardedAt?: string;
  note?: string;
}

export interface UserDoc {
  _id: string;
  name: string;
  email: string;
  passwordHash: string | null;
  role: UserRole;
  status: AccountStatus;
  photo: string;
  phone: string;
  bio: string;
  storeName?: string;
  storeDescription?: string;
  isVerifiedSeller: boolean;
  sellerApplication: SellerApplicationDoc | null;
  verification: SellerVerificationDoc | null;
  wishlist: string[];
  recentlyViewed?: RecentlyViewedDoc[];
  referralCode?: string;
  referredByUserId?: string;
  referredByCode?: string;
  rewardPoints?: number;
  rewardHistory?: RewardTransactionDoc[];
  tokenVersion?: number;
  authProvider?: 'password' | 'google' | 'both';
  googleId?: string;
  emailVerified?: boolean;
  lastLoginAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CouponDoc {
  id: string;
  code: string;
  type: 'percent' | 'fixed';
  value: number;
  minOrder: number;
  maxUses: number;
  perUserLimit?: number;
  description?: string;
  usedBy: string[];
  usedByEmails?: string[];
  expiresAt: string;
  active: boolean;
  createdAt: string;
}

export interface AdminActivityLogDoc {
  id: string;
  adminId: string;
  adminName: string;
  adminEmail: string;
  action: string;
  targetType:
    | 'user'
    | 'seller_application'
    | 'verification'
    | 'product'
    | 'review'
    | 'category'
    | 'coupon'
    | 'refund'
    | 'referral'
    | 'system';
  targetId: string;
  summary: string;
  metadata?: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export type NotificationType =
  | 'order_status'
  | 'product_approval'
  | 'product_update'
  | 'seller_application'
  | 'reward'
  | 'message'
  | 'support'
  | 'system';

export type SupportTicketStatus = 'open' | 'in_progress' | 'resolved' | 'closed';
export type SupportTicketPriority = 'low' | 'normal' | 'high';
export type SupportTicketCategory = 'order' | 'payment' | 'product' | 'account' | 'seller' | 'other';

export interface AttachmentDoc {
  id: string;
  storageKey: string;
  originalName: string;
  kind: 'image' | 'file';
  mimeType: string;
  sizeBytes: number;
  sizeLabel: string;
  uploadedBy: string;
  createdAt: string;
}

export interface MessageDoc {
  id: string;
  senderId: string;
  senderName: string;
  senderRole: UserRole;
  text: string;
  attachments: AttachmentDoc[];
  createdAt: string;
}

export interface ConversationDoc {
  id: string;
  participantIds: [string, string];
  buyerId: string;
  sellerId: string;
  productId?: string;
  productName?: string;
  productThumbnail?: string;
  messages: MessageDoc[];
  lastReadAt: Record<string, string>;
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationDoc {
  id: string;
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  link?: string;
  read: boolean;
  emailStatus?: 'sent' | 'skipped_unconfigured' | 'failed';
  createdAt: string;
}

export interface SupportReplyDoc {
  id: string;
  senderId: string;
  senderName: string;
  senderRole: UserRole;
  text: string;
  attachments: AttachmentDoc[];
  createdAt: string;
}

export interface SupportTicketDoc {
  id: string;
  ticketNumber: string;
  userId: string;
  userName: string;
  userEmail: string;
  userRole: UserRole;
  subject: string;
  category: SupportTicketCategory;
  priority: SupportTicketPriority;
  status: SupportTicketStatus;
  messages: SupportReplyDoc[];
  lastReadByUserAt: string;
  lastReadByAdminAt: string;
  assignedAdminId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface EmailNotificationDoc {
  id: string;
  toEmail: string;
  toUserId?: string;
  subject: string;
  category: NotificationType;
  status: 'sent' | 'skipped_unconfigured' | 'failed';
  provider: 'resend' | 'none';
  providerMessageId?: string;
  error?: string;
  createdAt: string;
}

export interface CategoryDoc {
  _id: string;
  name: string;
  slug: string;
  description: string;
  active: boolean;
  isConfig?: boolean;
  coupons?: CouponDoc[];
  activityLogs?: AdminActivityLogDoc[];
  conversations?: ConversationDoc[];
  notifications?: NotificationDoc[];
  supportTickets?: SupportTicketDoc[];
  emailLogs?: EmailNotificationDoc[];
  referrals?: ReferralRecordDoc[];
  createdAt: string;
}

export interface ProductUpdateNoteDoc {
  version: string;
  note: string;
  updatedAt: string;
}

export interface ProductDoc {
  _id: string;
  sellerId: string;
  name: string;
  slug: string;
  categoryId: string;
  categoryName: string;
  shortDescription: string;
  fullDescription: string;
  thumbnail: string;
  previewImages: string[];
  price: number;
  discountPrice: number | null;
  tags: string[];
  fileType: string;
  fileSize: string;
  storageKey: string;
  originalFileName: string;
  pendingFile?: {
    storageKey: string;
    originalFileName: string;
    fileSize: string;
    fileType: string;
    uploadedAt: string;
  } | null;
  status: ProductStatus;
  rejectionReason?: string;
  isFeatured: boolean;
  featuredUntil?: string | null;
  totalSales: number;
  ratingAvg: number;
  ratingCount: number;
  version: string;
  updateNotes: ProductUpdateNoteDoc[];
  createdAt: string;
  updatedAt: string;
}

export interface DownloadHistoryEntryDoc {
  version: string;
  downloadedAt: string;
}

export interface OrderItemDoc {
  productId: string;
  productName: string;
  thumbnail: string;
  sellerId: string;
  sellerName: string;
  fileType: string;
  fileSize: string;
  purchasedVersion: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  commission: number;
  netEarnings: number;
  downloadCount: number;
  lastDownloadedAt?: string;
  downloadHistory?: DownloadHistoryEntryDoc[];
}

export interface RefundRequestDoc {
  status: RefundRequestStatus;
  reason: string;
  requestedAmount: number;
  requestedAt: string;
  reviewedAt?: string;
  reviewedBy?: string;
  adminNote?: string;
  refundReference?: string;
}

export interface OrderDoc {
  _id: string;
  orderNumber: string;
  invoiceNumber?: string;
  buyerId: string;
  buyerName: string;
  buyerEmail: string;
  items: OrderItemDoc[];
  subtotal: number;
  couponCode: string | null;
  discountAmount: number;
  pointsRedeemed?: number;
  pointsDiscountAmount?: number;
  pointsEarned?: number;
  totalAmount: number;
  paymentStatus: PaymentStatus;
  orderStatus: OrderStatus;
  paymentGateway: 'stripe' | 'sandbox';
  transactionId?: string;
  idempotencyKey?: string;
  paidAt?: string;
  refundedAt?: string;
  refundRequest?: RefundRequestDoc | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentDoc {
  _id: string;
  transactionId: string;
  orderId: string;
  orderNumber: string;
  buyerId: string;
  buyerEmail: string;
  gateway: 'stripe' | 'sandbox';
  gatewaySessionId: string;
  gatewayPaymentIntentId?: string;
  stripeRefundId?: string;
  idempotencyKey?: string;
  amount: number;
  refundedAmount?: number;
  currency: string;
  status: PaymentRecordStatus;
  validationDetails: {
    method: string;
    reference: string;
    mode: 'live' | 'test' | 'sandbox';
    note: string;
  };
  processedWebhookEvents?: string[];
  validatedAt?: string;
  refundedAt?: string;
  createdAt: string;
}

export interface ReviewDoc {
  _id: string;
  productId: string;
  productName: string;
  sellerId: string;
  buyerId: string;
  buyerName: string;
  buyerPhoto: string;
  orderId: string;
  rating: number;
  comment: string;
  verifiedPurchase: boolean;
  moderationStatus: 'active' | 'removed';
  moderationReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SixCollectionStore {
  users: UserDoc[];
  categories: CategoryDoc[];
  products: ProductDoc[];
  orders: OrderDoc[];
  payments: PaymentDoc[];
  reviews: ReviewDoc[];
}

export interface ProductQueryParams {
  q?: string;
  category?: string;
  tag?: string;
  featured?: boolean;
  minPrice?: number;
  maxPrice?: number;
  rating?: number;
  fileType?: string;
  sort?: 'price_asc' | 'price_desc' | 'recent' | 'popular' | 'rating_desc';
  page?: number;
  pageSize?: number;
}
