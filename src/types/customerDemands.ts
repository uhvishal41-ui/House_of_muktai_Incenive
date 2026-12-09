export type CustomerDemandRole =
  | 'Admin'
  | 'CRM'
  | 'Purchase_Manager'
  | 'Branch_Manager';

export type DemandSection =
  | 'Menswear'
  | 'Ladieswear'
  | 'Kidswear'
  | 'Hosiery'
  | 'Handloom'
  | 'Footwear'
  | 'Jewellery';

export type DemandMainStatus =
  | 'Pending Review'
  | 'Under Process'
  | 'Ready at Branch'
  | 'Closed / Purchased'
  | 'Cancelled';

export type DemandSubStage =
  | ''
  | 'Vendor Sourcing'
  | 'Photo Shared for Customer Approval'
  | 'Order Placed with Vendor'
  | 'Stock Received at HO'
  | 'Dispatched to Branch';

export interface DemandActivityEntry {
  updatedBy: string;
  updatedByUid: string;
  role: CustomerDemandRole;
  stage: string;
  remark: string;
  timestamp: string;
}

export interface CustomerRequirement {
  docId: string;
  ticketNumber: string; // e.g., REQ-1001
  monthKey: string; // YYYY-MM (IST) for Blaze-friendly month-scoped queries
  customerName: string;
  customerMobile: string; // Strictly 10 digits
  branchId: string;
  branchName: string;
  section: DemandSection;
  productTitle: string;
  productDescription: string; // Color, Size, Fabric/Design
  expectedDeliveryDate: string; // YYYY-MM-DD
  referenceImageDataUrl?: string;
  status: DemandMainStatus;
  subStage: DemandSubStage;
  vendorExpectedArrivalDate?: string; // Required when subStage === 'Order Placed with Vendor'
  dispatchCourierNote?: string; // Required when subStage === 'Dispatched to Branch'
  branchAlertUnread?: boolean; // Set true on Dispatched to Branch, cleared on Ready at Branch
  approvalPhotos?: string[]; // 1-3 compressed market/approval option photos
  activityLog: DemandActivityEntry[];
  createdByUid: string;
  createdByName: string;
  createdByRole: 'Admin' | 'CRM';
  createdAt: string; // ISO-8601
  lastActivityAt: string; // ISO-8601 (drives 48h SLA check)
  updatedAt: string; // ISO-8601
  closedAt?: string;
}

export interface CustomerDemandRoleAssignment {
  authUid: string;
  displayName: string;
  emailOrLoginId: string;
  authEmail?: string;
  accountType?: 'DEDICATED_DEMANDS' | 'LINKED_STAFF';
  role: 'CRM' | 'Purchase_Manager' | 'Branch_Manager';
  assignedSection?: DemandSection | '';
  assignedBranchId?: string;
  assignedBranchName?: string;
  active: boolean;
  updatedByEmail: string;
  updatedAt: string;
}

export interface EffectiveDemandRoleContext {
  role: CustomerDemandRole;
  assignedSection?: DemandSection;
  assignedBranchId?: string;
  assignedBranchName?: string;
  actorName: string;
  actorUid: string;
  canSwitchPreview: boolean;
}

export interface DemandSlaInfo {
  isDelayed: boolean;
  elapsedHours: number;
  overdueHours: number;
  label: string;
}

export interface DemandSmartGroup {
  groupId: string;
  section: DemandSection;
  groupTitle: string;
  matchedKeywords: string[];
  tickets: CustomerRequirement[];
  branchNames: string[];
  totalCount: number;
}

export interface DemandKpiSummary {
  totalOpen: number;
  underProcess: number;
  readyAtBranch: number;
  slaDelayed: number;
  closedThisMonth: number;
}
