import express from "express";
import { ApolloServer, gql } from "apollo-server-express";
import cors from "cors";
import crypto from "crypto";
import { prisma } from "./lib/prisma.js";
import { isSameCafeBusinessDay, cafeBusinessDateYmd } from "./cafeBusinessDay.js";
import {
  isBarStationOrder,
  isKitchenStationOrder,
} from "./lib/cafeOrderStation.js";
import { unitCostAtSaleFromItems } from "./lib/cafeRecipe.js";
import {
  applyRecipeStockDecrementOnComplete,
  assertRecipeStationStockForOrder,
  creditStationIngredientStock,
  ensureStationIngredientStockSeeded,
  isRecipeStationKey,
} from "./lib/recipeStockDecrement.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { DateTimeResolver, GraphQLJSON } from "graphql-scalars";
import {
  allocateVoucherNumber,
  formatVoucherNumber,
  VOUCHER_TYPES,
} from "./lib/hotelVoucher.js";
import { requireRejectionReason } from "./lib/hotelRejection.js";
import {
  PENDING_STORE,
  assertStoreUser,
  matchesStoreOwner,
  assertPurchasePendingStore,
  assertPurchaseAuthorizedForManagerEdit,
  assertStockPendingStore,
  assertRegistrationPendingStore,
} from "./lib/storeDraftWorkflow.js";
import {
  isPurchaseRequestAuthorized,
  itemRegistrationInventoryWhere,
  itemRegistrationStoreReadWhere,
  isCompanyAuthorized,
  normalizeStockOutStatus,
  isStockOutPendingCC,
  isStockOutPendingFinance,
  isStockOutPendingManager,
  ITEM_REG_VOID,
  isItemRegistrationActive,
  isStoreInventoryQuantityAdjustment,
} from "./lib/hotelWorkflow.js";
import {
  daysBetweenCalendar,
  paidQuartersFromCreatedAt,
  parseModulesJson,
} from "./lib/subscriptionPricing.js";
import {
  calculateSignupPricing,
  resolveSignupPricing,
} from "./lib/pricingRules.js";
import {
  computeSubscriptionPeriodStatus,
  resolveLoginAccess,
  selfSignupAwaitingSetup,
  subscriptionAllowsFullSystemAccess,
  tenantBillingRowFromOwner,
  resolveBillingAnchor,
  computePaidUntilForOwner,
} from "./lib/tenantBilling.js";
import {
  computeSubscriptionPaidUntil,
  subscriptionRenewalAmountETB,
  subscriptionRenewalPaymentKind,
} from "./lib/subscriptionBillingPeriod.js";
import {
  applyCafeOrderModeChange,
  cafeModuleSelected,
  cafeOrderModeNoteLine,
  cafeOrderModeSnapshot,
  initialCafeOrderModeHistory,
  loadTenantCafeOrderMode,
  parseCafeOrderMode,
} from "./lib/cafeOrderMode.js";
import {
  listActiveSalesAgents,
  resolveActiveSalesAgentId,
} from "./lib/salesAgents.js";
import {
  MANAGEABLE_DEPARTMENTS,
  REGISTRATION_RECEIVED_BY_DEPARTMENTS,
  REQUESTED_BY_DEPARTMENTS,
  departmentLabel,
  fetchLeaderMap,
  migrateLegacyHouseKeepingDepartmentLeaders,
  normalizeDepartmentCode,
  registrationReceiptSnapshots,
  requestReceiptSnapshots,
  PURCHASE_REQUESTED_BY_DEPARTMENTS,
} from "./lib/departmentLeaders.js";
import {
  lodgingTypeDefsBlock,
  lodgingQueryFields,
  lodgingMutationFields,
  createLodgingResolvers,
  isRoomServiceTableNo,
  stayIdFromRoomServiceTableNo,
  removeRoomServiceOrderFromLodgingBill,
  syncLodgingBillForRoomServiceOrderUpdate,
  syncCafeOrderFulfillmentToBillLine,
} from "./lodgingGraphql.js";
import {
  hrTypeDefsBlock,
  hrQueryFields,
  hrMutationFields,
  createHrResolvers,
} from "./hrGraphql.js";
import {
  hrPhaseBTypeDefsBlock,
  hrPhaseBQueryFields,
  hrPhaseBMutationFields,
  createHrPhaseBResolvers,
} from "./hrPhaseBGraphql.js";
import {
  atsTypeDefsBlock,
  atsQueryFields,
  atsMutationFields,
  createAtsResolvers,
} from "./atsGraphql.js";
import {
  hrChatTypeDefsBlock,
  hrChatQueryFields,
  hrChatMutationFields,
  createHrChatResolvers,
} from "./hrChatGraphql.js";
import {
  crystalNameTypeDefsBlock,
  crystalNameQueryFields,
  crystalNameMutationFields,
  createCrystalNameResolvers,
} from "./crystalNameGraphql.js";
import {
  waiterOrderingTypeDefsBlock,
  waiterOrderingQueryFields,
  waiterOrderingMutationFields,
  createWaiterOrderingResolvers,
  normalizeWaiterPasskey,
  assertPasskeyAvailable,
} from "./waiterOrderingGraphql.js";
import {
  waiterPortalTypeDefsBlock,
  waiterPortalQueryFields,
  waiterPortalMutationFields,
  waiterPortalResolvers,
} from "./waiterPortalGraphql.js";
import {
  guestTypeDefs,
  guestQueryFields,
  guestMutationFields,
  guestResolvers,
} from "./guestGraphql.js";
import {
  employeeTypeDefs,
  employeeQueryFields,
  employeeMutationFields,
  employeeResolvers,
} from "./employeeGraphql.js";
import {
  empChatTypeDefs,
  empChatQueryFields,
  empChatMutationFields,
  createEmpChatResolvers,
} from "./employeeChatGraphql.js";
import { assertEmployee } from "./lib/employeeAuth.js";
import {
  ownerTypeDefsBlock,
  ownerQueryFields,
  ownerMutationFields,
} from "./ownerGraphql.js";
import { resolvers as ownerResolvers } from "./ownerResolvers.js";
import {
  apexTypeDefsBlock,
  apexQueryFields,
  apexMutationFields,
} from "./apexGraphql.js";
import { resolvers as apexResolvers } from "./apexResolvers.js";
import { ATS_ADMIN_TOKEN_KIND } from "./lib/auth.js";
import { listSalesAgents } from "./lib/apex/salesAgents.js";

const JWT_Secret = process.env.JWT_Secret;

async function loadEmployeeMe(_prisma, employeeId) {
  const row = await prisma.hr_employee.findUnique({ where: { id: employeeId } });
  if (!row) throw new Error("Employee not found");
  return row;
}

const empChatResolvers = createEmpChatResolvers({
  assertEmployee,
  loadMe: loadEmployeeMe,
});

/**
 * Default 1 day. Rejects bare small integers (e.g. JWT_EXPIRES_IN=1 → 1 second in jsonwebtoken).
 * Use explicit units: "1d", "24h", "86400" (seconds, min 1 hour).
 */
function resolveJwtExpiresIn() {
  const raw = process.env.JWT_EXPIRES_IN;
  if (raw == null || String(raw).trim() === "") return "1d";
  const s = String(raw).trim();
  if (/^\d+[smhdw]$/i.test(s)) return s;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n >= 86400) return n;
    console.warn(
      `[atrio] JWT_EXPIRES_IN="${s}" is shorter than 1 day; using "1d". Use "1d", "24h", or seconds >= 86400.`,
    );
    return "1d";
  }
  return s;
}

const JWT_EXPIRES_IN = resolveJwtExpiresIn();

if (!JWT_Secret || String(JWT_Secret).trim() === "") {
  console.error(
    "[atrio] JWT_Secret is missing — login tokens will fail verification. Set JWT_Secret in the environment.",
  );
}

function isVatEnabled(flag) {
  if (flag === true) return true;
  if (typeof flag === "string") {
    const v = flag.trim().toLowerCase();
    return v === "true" || v === "1" || v === "yes";
  }
  if (typeof flag === "number") return flag === 1;
  return false;
}

const INVENTORY_VAT_RATE = 0.15;

function computeInventoryVatETB(subtotal, purchaseWithVat) {
  if (!isVatEnabled(purchaseWithVat)) return 0;
  return Number(subtotal || 0) * INVENTORY_VAT_RATE;
}

function computeInventoryPaidAmountETB(amount, unitPrice, purchaseWithVat) {
  const qty = Number(amount) || 0;
  const price = Number(unitPrice) || 0;
  const subtotal = qty * price;
  if (!isVatEnabled(purchaseWithVat)) return subtotal;
  // VAT is 15% of the whole line subtotal (qty * price), not of a single unit price.
  return subtotal + subtotal * INVENTORY_VAT_RATE;
}

function computeInventoryTotalETB({ amount, unitPrice, purchaseWithVat }) {
  const qty = Number(amount) || 0;
  const price = Number(unitPrice) || 0;
  return computeInventoryPaidAmountETB(qty, price, purchaseWithVat);
}

/** Random tenant id when the business does not supply a 10-digit TIN (not guessable, URL-safe). */
function generateAutoTenantKey() {
  const slug = crypto.randomBytes(12).toString("base64url");
  return `TIN_${slug}`;
}

/**
 * Resolves tenant TIN for a **new** business (CreateAdmin).
 * Many `user` rows (staff) may share the same `tinNumber`; uniqueness is only
 * across businesses: no existing row may already use this tin for another org.
 * If the preferred value is not exactly 10 digits, assigns a random `TIN_*` string.
 */
async function allocateUniqueTinNumber(prismaClient, preferredTenDigitTin) {
  const tin = (preferredTenDigitTin || "").trim();
  if (/^\d{10}$/.test(tin)) {
    const taken = await prismaClient.user.findFirst({
      where: { tinNumber: tin },
    });
    if (taken) {
      throw new Error("This TIN is already registered to a business");
    }
    return tin;
  }
  for (let i = 0; i < 100; i++) {
    const key = generateAutoTenantKey();
    const taken = await prismaClient.user.findFirst({
      where: { tinNumber: key },
    });
    if (!taken) return key;
  }
  throw new Error("Could not allocate a unique business id");
}

const ROLE_REQUIRED_MODULE = {
  Kitchen: "Cafe and Restaurant",
  Barista: "Cafe and Restaurant",
  Cashier: "Cafe and Restaurant",
  Store: "Inventory",
  CostControl: "Financial Management",
  Finance: "Financial Management",
  HotelCashier: "Credit Management",
  Reception: "Room Management",
  CMLeader: "Cleaning and Maintenance",
  HR: "HR Module",
};

function tenantHasModule(modules, required) {
  if (!Array.isArray(modules) || modules.length === 0) return true;
  return modules.includes(required);
}

function roleAllowedForModules(role, modules, cafeOrderMode = "digital") {
  if (
    (role === "Kitchen" || role === "Barista" || role === "Chef" || role === "Bar") &&
    parseCafeOrderMode(cafeOrderMode) === "analog"
  ) {
    return false;
  }
  // Cashier and legacy HotelCashier are one role: café POS and/or corporate credit.
  if (role === "Cashier" || role === "HotelCashier") {
    return (
      tenantHasModule(modules, "Cafe and Restaurant") ||
      tenantHasModule(modules, "Credit Management")
    );
  }
  const required = ROLE_REQUIRED_MODULE[role];
  if (!required) return true;
  return tenantHasModule(modules, required);
}

const SUBSCRIPTION_WARNING_DAYS = 10;
const SUBSCRIPTION_GRACE_DAYS = 10;

function quarterlyFeeApplies(quarterlyFeeETB) {
  return Number(quarterlyFeeETB) > 0;
}

async function tenantTinFromUser(user) {
  if (user.tinNumber != null && String(user.tinNumber).trim() !== "") {
    return String(user.tinNumber).trim();
  }
  return String(user.HotelName).trim();
}

async function createPaymentSubmission(
  prismaClient,
  {
    tinNumber,
    paymentKind,
    amountETB,
    paymentChannel,
    transactionRef,
    submittedByUserId,
    quarterNumber,
  },
) {
  await prismaClient.tenant_payment_submission.updateMany({
    where: {
      tinNumber,
      paymentKind,
      status: "pending",
    },
    data: { status: "rejected" },
  });

  return prismaClient.tenant_payment_submission.create({
    data: {
      tinNumber,
      paymentKind,
      amountETB,
      paymentChannel: String(paymentChannel).trim(),
      transactionRef: String(transactionRef).trim(),
      submittedByUserId,
      quarterNumber: quarterNumber ?? null,
      status: "pending",
    },
  });
}

async function buildSignupRegistrationStatus(prismaClient, user) {
  const username = String(user.UserName || "").trim();
  const businessName = String(user.HotelName || "").trim() || username;
  const setupFeeETB = Number(user.setupFeeETB) || 0;
  const tin =
    user.tinNumber != null && String(user.tinNumber).trim() !== ""
      ? String(user.tinNumber).trim()
      : "";

  const base = {
    username,
    businessName,
    setupFeeETB,
    rejectionReason: null,
    paymentChannel: user.paymentChannel ? String(user.paymentChannel) : null,
    paymentTransactionRef: user.paymentTransactionRef
      ? String(user.paymentTransactionRef)
      : null,
    submittedAt: user.createdAt ?? null,
  };

  if (Boolean(user.setupFeeApproved) || setupFeeETB <= 0) {
    return { ...base, status: "approved" };
  }

  const latestSetup = tin
    ? await prismaClient.tenant_payment_submission.findFirst({
        where: { tinNumber: tin, paymentKind: "setup" },
        orderBy: { submittedAt: "desc" },
      })
    : null;

  if (latestSetup) {
    base.paymentChannel = latestSetup.paymentChannel
      ? String(latestSetup.paymentChannel)
      : base.paymentChannel;
    base.paymentTransactionRef = latestSetup.transactionRef
      ? String(latestSetup.transactionRef)
      : base.paymentTransactionRef;
    base.submittedAt = latestSetup.submittedAt ?? base.submittedAt;

    const paymentStatus = String(latestSetup.status || "").toLowerCase();
    if (paymentStatus === "approved") {
      return { ...base, status: "approved" };
    }
    if (paymentStatus === "rejected") {
      return {
        ...base,
        status: "rejected",
        rejectionReason: latestSetup.rejectionReason
          ? String(latestSetup.rejectionReason)
          : "Your setup payment was rejected. Please resubmit a corrected reference.",
      };
    }
    return { ...base, status: "pending" };
  }

  return { ...base, status: "pending" };
}

async function resolveTenantSubscription(prismaClient, user) {
  const tin =
    user.tinNumber != null && String(user.tinNumber).trim() !== ""
      ? String(user.tinNumber).trim()
      : "";

  // Admin/Manager already carry billing + modules — skip the extra owner lookup.
  const role = String(user.Role ?? "").trim();
  let owner = user;
  if (role !== "Admin" && role !== "Manager") {
    const orClauses = [{ id: user.id }];
    if (tin) orClauses.push({ tinNumber: tin });
    else if (user.HotelName) orClauses.push({ HotelName: user.HotelName });

    owner =
      (await prismaClient.user.findFirst({
        where: {
          OR: orClauses,
          Role: { in: ["Admin", "Manager"] },
        },
        orderBy: { id: "asc" },
      })) || user;
  }

  const row = owner;
  const billing = tenantBillingRowFromOwner(row);
  const tinForMode =
    row.tinNumber != null && String(row.tinNumber).trim() !== ""
      ? String(row.tinNumber).trim()
      : tin;
  const account = tinForMode
    ? await prismaClient.tenant_account.findUnique({
        where: { tinNumber: tinForMode },
        select: {
          cafeOrderMode: true,
          cafeOrderModeHistory: true,
          cashierCancelOrdersEnabled: true,
          receptionCmPortalEnabled: true,
          waiterOrderingEnabled: true,
          waiterPaymentApprovalEnabled: true,
          hrSoloManagerEnabled: true,
          hrBiometricsEnabled: true,
        },
      })
    : null;
  const modeSnap = cafeOrderModeSnapshot(account, row.createdAt);
  return {
    ...billing,
    modules: parseModulesJson(row.modules),
    ...modeSnap,
    cashierCancelOrdersEnabled: Boolean(account?.cashierCancelOrdersEnabled),
    receptionCmPortalEnabled: Boolean(account?.receptionCmPortalEnabled),
    waiterOrderingEnabled: Boolean(account?.waiterOrderingEnabled),
    waiterPaymentApprovalEnabled: Boolean(
      account?.waiterPaymentApprovalEnabled,
    ),
    hrSoloManagerEnabled: Boolean(account?.hrSoloManagerEnabled),
    hrBiometricsEnabled: Boolean(account?.hrBiometricsEnabled),
  };
}

function graphqlTenantSubscriptionSnapshot(
  subscription,
  pendingSetupSubmission = false,
) {
  return {
    modules: subscription.modules,
    setupFeeETB: Number(subscription.setupFeeETB) || 0,
    quarterlyFeeETB: Number(subscription.quarterlyFeeETB) || 0,
    setupFeeApproved: Boolean(subscription.setupFeeApproved),
    createdAt: subscription.createdAt ?? null,
    billingStartedAt: subscription.billingStartedAt ?? null,
    billingHold: Boolean(subscription.billingHold),
    isIllustrationTenant: Boolean(subscription.isIllustrationTenant),
    freeTrialEndsAt: subscription.freeTrialEndsAt ?? null,
    subscriptionPaidUntil: subscription.subscriptionPaidUntil ?? null,
    subscriptionPaymentApproved: Boolean(
      subscription.subscriptionPaymentApproved,
    ),
    paidQuartersCount: Number(subscription.paidQuartersCount) || 0,
    paymentTransactionRef: subscription.paymentTransactionRef ?? null,
    cafeOrderMode: subscription.cafeOrderMode ?? "digital",
    cafeOrderModeHistory: subscription.cafeOrderModeHistory ?? [],
    awaitingSelfSignupSetup: Boolean(
      selfSignupAwaitingSetup(subscription, pendingSetupSubmission),
    ),
    cashierCancelOrdersEnabled: Boolean(
      subscription.cashierCancelOrdersEnabled,
    ),
    receptionCmPortalEnabled: Boolean(subscription.receptionCmPortalEnabled),
    waiterOrderingEnabled: Boolean(subscription.waiterOrderingEnabled),
    waiterPaymentApprovalEnabled: Boolean(
      subscription.waiterPaymentApprovalEnabled,
    ),
    hrSoloManagerEnabled: Boolean(subscription.hrSoloManagerEnabled),
    hrBiometricsEnabled: Boolean(subscription.hrBiometricsEnabled),
  };
}

async function loadGraphqlTenantSubscription(prismaClient, user) {
  const subscription = await resolveTenantSubscription(prismaClient, user);
  const tinForBilling = await tenantTinFromUser(user);
  const pendingSetupSubmission = tinForBilling
    ? Boolean(
        await prismaClient.tenant_payment_submission.findFirst({
          where: {
            tinNumber: tinForBilling,
            paymentKind: "setup",
            status: "pending",
          },
          select: { id: true },
        }),
      )
    : false;
  return graphqlTenantSubscriptionSnapshot(
    subscription,
    pendingSetupSubmission,
  );
}

function attachSubscriptionFields(user, subscription, options = {}) {
  const { pendingSetupSubmission = false } = options;
  return {
    ...user,
    modules: subscription.modules,
    setupFeeETB: subscription.setupFeeETB,
    quarterlyFeeETB: subscription.quarterlyFeeETB,
    setupFeeApproved: subscription.setupFeeApproved,
    createdAt: subscription.createdAt,
    billingStartedAt: subscription.billingStartedAt,
    billingHold: subscription.billingHold,
    isIllustrationTenant: subscription.isIllustrationTenant,
    freeTrialEndsAt: subscription.freeTrialEndsAt,
    billingNotes: subscription.billingNotes,
    subscriptionPaidUntil: subscription.subscriptionPaidUntil,
    subscriptionPaymentApproved: subscription.subscriptionPaymentApproved,
    paidQuartersCount: subscription.paidQuartersCount,
    paymentTransactionRef: subscription.paymentTransactionRef ?? null,
    cafeOrderMode: subscription.cafeOrderMode ?? "digital",
    cafeOrderModeHistory: subscription.cafeOrderModeHistory ?? [],
    cashierCancelOrdersEnabled: Boolean(subscription.cashierCancelOrdersEnabled),
    receptionCmPortalEnabled: Boolean(subscription.receptionCmPortalEnabled),
    waiterOrderingEnabled: Boolean(subscription.waiterOrderingEnabled),
    waiterPaymentApprovalEnabled: Boolean(
      subscription.waiterPaymentApprovalEnabled,
    ),
    hrSoloManagerEnabled: Boolean(subscription.hrSoloManagerEnabled),
    hrBiometricsEnabled: Boolean(subscription.hrBiometricsEnabled),
    awaitingSelfSignupSetup: selfSignupAwaitingSetup(
      subscription,
      pendingSetupSubmission,
    ),
  };
}

/**
 * Value stored on Item/Order/… `HotelName` column.
 * JWT carries `tenantId` (tin or legacy tenant string); `HotelName` on JWT is display name only.
 */
function tenantScopeFromContext(ctx) {
  const u = ctx?.user;
  if (!u?.userId) return null;
  const tin = u.tinNumber != null ? String(u.tinNumber).trim() : "";
  if (tin) return tin;
  if (u.tenantId != null && String(u.tenantId).trim() !== "") {
    return String(u.tenantId).trim();
  }
  if (u.HotelName) return String(u.HotelName).trim();
  return null;
}

async function serviceCaptionForTableNo(tableNo, context) {
  const keys = tenantHotelKeysFromContext(context);
  if (keys.length === 0) return null;
  const tableWhere =
    keys.length === 1
      ? { tableNo: Number(tableNo), HotelName: keys[0] }
      : { tableNo: Number(tableNo), HotelName: { in: keys } };
  const row = await prisma.table.findFirst({
    where: tableWhere,
    select: { orderCaption: true },
  });
  const caption =
    row?.orderCaption != null ? String(row.orderCaption).trim() : "";
  return caption || null;
}

/**
 * Item/Order/… rows may still use legacy display strings in `HotelName` while the JWT
 * scopes by `tenantId` (TIN). Reads must OR-match so lists are not empty mid-migration.
 */
function tenantHotelReadWhere(ctx) {
  const u = ctx?.user;
  if (!u?.userId) return { HotelName: "__no_user__" };
  const list = collectTenantHotelKeysFromUser(u);
  if (list.length === 0) return { HotelName: "__no_scope__" };
  if (list.length === 1) return { HotelName: list[0] };
  return { OR: list.map((HotelName) => ({ HotelName })) };
}

/**
 * Registry tables (DepartmentLeader, CostControllerProfile) are written with
 * `tenantScopeFromContext` (TIN). Never OR the JWT display `HotelName` here —
 * shared brand names would leak another property's leaders (SaaS isolation).
 * Legacy tenants without a TIN fall back to display name only.
 */
function collectTenantRegistryKeysFromUser(u) {
  if (!u) return [];
  const keys = new Set();
  const add = (v) => {
    const s = String(v ?? "").trim();
    if (s) keys.add(s);
  };
  add(u.tinNumber);
  add(u.tenantId);
  if (keys.size === 0) {
    add(u.HotelName);
  }
  return [...keys];
}

function tenantRegistryReadWhere(ctx) {
  const u = ctx?.user;
  if (!u) return { HotelName: "__no_user__" };
  const list = collectTenantRegistryKeysFromUser(u);
  if (list.length === 0) return { HotelName: "__no_scope__" };
  if (list.length === 1) return { HotelName: list[0] };
  return { OR: list.map((HotelName) => ({ HotelName })) };
}

function tenantRegistryReadMatches(ctx, rowHotelName) {
  const row =
    rowHotelName != null && String(rowHotelName).trim() !== ""
      ? String(rowHotelName).trim()
      : "";
  if (!row) return false;
  return collectTenantRegistryKeysFromUser(ctx?.user).includes(row);
}

/**
 * Move this property's display-keyed DepartmentLeader rows onto the TIN key
 * when the display name is not shared with another tin-scoped tenant.
 */
async function remapDepartmentLeadersDisplayToTin(prisma, context) {
  const tin = tenantScopeFromContext(context);
  const display = String(context?.user?.HotelName ?? "").trim();
  if (!tin || !display || display === tin) return;

  const otherWithSameDisplay = await prisma.user.findFirst({
    where: {
      HotelName: display,
      Role: { in: ["Admin", "Manager"] },
      AND: [
        { tinNumber: { not: null } },
        { tinNumber: { not: "" } },
        { NOT: { tinNumber: tin } },
      ],
    },
    select: { id: true },
  });
  if (otherWithSameDisplay) {
    // Shared brand name — do not reassign; TIN-only reads keep tenants isolated.
    return;
  }

  const legacyRows = await prisma.departmentLeader.findMany({
    where: { HotelName: display },
  });
  for (const row of legacyRows) {
    const existing = await prisma.departmentLeader.findUnique({
      where: {
        HotelName_department: { HotelName: tin, department: row.department },
      },
    });
    if (existing) {
      await prisma.departmentLeader.delete({ where: { id: row.id } });
    } else {
      await prisma.departmentLeader.update({
        where: { id: row.id },
        data: { HotelName: tin },
      });
    }
  }
}

/**
 * Remap this property's inventory (and similar) rows from display HotelName → TIN
 * when the brand name is not shared with another tenant.
 */
async function remapModelHotelNameDisplayToTin(prisma, model, context) {
  const tin = tenantScopeFromContext(context);
  const display = String(context?.user?.HotelName ?? "").trim();
  if (!tin || !display || display === tin) return;
  if (!prisma[model]?.updateMany) return;

  const otherWithSameDisplay = await prisma.user.findFirst({
    where: {
      HotelName: display,
      Role: { in: ["Admin", "Manager"] },
      AND: [
        { tinNumber: { not: null } },
        { tinNumber: { not: "" } },
        { NOT: { tinNumber: tin } },
      ],
    },
    select: { id: true },
  });
  if (otherWithSameDisplay) return;

  await prisma[model].updateMany({
    where: { HotelName: display },
    data: { HotelName: tin },
  });
}

function tenantHotelKeysFromContext(ctx) {
  const where = tenantHotelReadWhere(ctx);
  if (where.HotelName) return [where.HotelName];
  if (where.OR) return where.OR.map((c) => c.HotelName).filter(Boolean);
  return [];
}

function isLodgingBusiness(ctx) {
  const bt = String(ctx?.user?.businessType ?? "").trim();
  return bt === "Hotel" || bt === "Resort" || bt === "Pension";
}

function tenantHotelReadMatches(ctx, rowHotelName) {
  const row =
    rowHotelName != null && String(rowHotelName).trim() !== ""
      ? String(rowHotelName).trim()
      : "";
  if (!row) return false;
  return collectTenantHotelKeysFromUser(ctx?.user).includes(row);
}

/** Filter `user` rows in the same organization. */
function sameOrganizationWhere(ctx) {
  const u = ctx?.user;
  if (!u?.userId) return { id: -1 };
  const t = u.tinNumber != null ? String(u.tinNumber).trim() : "";
  if (t) return { tinNumber: t };
  return { HotelName: u.HotelName };
}

const typeDefs = gql`
  scalar JSON
  scalar DateTime

  type User {
    id: Int!
    UserName: String!
    Password: String!
    HotelName: String!
    tinNumber: String
    businessType: String
    modules: JSON
    setupFeeETB: Int
    quarterlyFeeETB: Int
    paymentChannel: String
    paymentTransactionRef: String
    createdAt: DateTime
    subscriptionPaidUntil: DateTime
    subscriptionPaymentApproved: Boolean
    setupFeeApproved: Boolean
    paidQuartersCount: Int
    isIllustrationTenant: Boolean
    billingHold: Boolean
    billingStartedAt: DateTime
    freeTrialEndsAt: DateTime
    billingNotes: String
    awaitingSelfSignupSetup: Boolean
    Role: String!
    LogoUrl: String
    cafeOrderMode: String
    cafeOrderModeHistory: JSON
    cashierCancelOrdersEnabled: Boolean
    receptionCmPortalEnabled: Boolean
    waiterOrderingEnabled: Boolean
    waiterPaymentApprovalEnabled: Boolean
    hrSoloManagerEnabled: Boolean
    hrBiometricsEnabled: Boolean
  }

  type TenantPaymentSubmission {
    id: Int!
    tinNumber: String!
    paymentKind: String!
    amountETB: Int!
    paymentChannel: String!
    transactionRef: String!
    status: String!
    submittedAt: DateTime!
    approvedAt: DateTime
    quarterNumber: Int
  }

  type AuthPayload {
    token: String!
    user: User!
    accessMode: String!
    paymentKind: String
    receptionistId: Int
    receptionistName: String
  }

  type TenantFeedbackMessage {
    id: Int!
    threadId: Int!
    senderSide: String!
    tenantUserId: Int
    tenantUserName: String
    tenantRole: String
    apexMemberId: Int
    apexDisplayName: String
    body: String!
    imageUrl: String
    readByTenant: Boolean!
    readByApex: Boolean!
    createdAt: DateTime!
  }

  type TenantFeedbackInbox {
    threadId: Int!
    unreadFromApex: Int!
    messages: [TenantFeedbackMessage!]!
  }

  type TenantModuleChangeRequest {
    id: Int!
    tinNumber: String!
    status: String!
    requestedBySide: String!
    requestNote: String
    requestedModules: JSON
    createdAt: DateTime!
  }

  type TenantOrderModeChangeRequest {
    id: Int!
    tinNumber: String!
    status: String!
    requestedBySide: String!
    requestNote: String
    currentMode: String!
    requestedMode: String!
    createdAt: DateTime!
  }

  type TenantSubscriptionSnapshot {
    modules: JSON!
    setupFeeETB: Int!
    quarterlyFeeETB: Int!
    setupFeeApproved: Boolean!
    createdAt: DateTime
    billingStartedAt: DateTime
    billingHold: Boolean!
    isIllustrationTenant: Boolean!
    freeTrialEndsAt: DateTime
    subscriptionPaidUntil: DateTime
    subscriptionPaymentApproved: Boolean!
    paidQuartersCount: Int!
    paymentTransactionRef: String
    awaitingSelfSignupSetup: Boolean!
    cafeOrderMode: String!
    cafeOrderModeHistory: JSON!
    cashierCancelOrdersEnabled: Boolean!
    receptionCmPortalEnabled: Boolean!
    waiterOrderingEnabled: Boolean!
    waiterPaymentApprovalEnabled: Boolean!
    hrSoloManagerEnabled: Boolean!
    hrBiometricsEnabled: Boolean!
  }

  type Item {
    id: Int!
    name: String!
    price: Float!
    HotelName: String!
    category: String!
    type: String!
    imageUrl: String!
    showStationPrepQty: Boolean!
    isSuspended: Boolean!
    recipeJson: JSON
    createdAt: DateTime!
  }

  type cashouts {
    id: Int!
    items: JSON
    prices: JSON
    measuredBy: JSON
    requiredAmount: JSON
    totalCalc: Float!
    HotelName: String!
    createdAt: DateTime!
  }

  type Order {
    id: Int!
    title: String!
    imageUrl: String!
    tableNo: Int!
    HotelName: String!
    orderAmount: Int!
    category: String!
    type: String!
    """Selling unit price frozen at order time."""
    price: Float!
    """Ingredient cost per serving frozen at order time (null if no recipe)."""
    unitCostAtSale: Float
    waiterName: String!
    status: String
    payment: String
    withBank: Boolean
    telebirr: Boolean
    telebirrAmount: Float
    credit: Boolean
    credittorName: String
    creditAmount: Float
    bankTransferAmount: Float
    bankTipCashDeduction: Float
    serviceCaption: String
    cancelledBy: String
    orderRevisedAt: DateTime
    orderRevisionCount: Int
    waiterId: Int
    paymentApprovalRequestId: Int
    createdAt: DateTime!
  }

  input OrderInput {
    title: String!
    imageUrl: String!
    tableNo: Int!
    waiterName: String!
    orderAmount: Int!
    category: String!
    HotelName: String!
    type: String!
    price: Float!
    status: String
    credit: Boolean
    credittorName: String
    creditAmount: Float
    payment: String
    serviceCaption: String
    waiterId: Int
  }

  """One line in a multi-item purchase request (shared voucher per batch)."""
  input PurchaseRequestLineInput {
    itemName: String!
    quantity: Float!
    measuredBy: String!
    entranceDate: DateTime
    notes: String
    estimatedUnitPrice: Float
    supplierName: String
    supplierPhone: String
    category: String
    purchaseWithVat: Boolean
  }

  """One line in a multi-item registration (shared voucher per batch)."""
  input ItemRegistrationLineInput {
    name: String!
    imageUrl: String!
    category: String!
    amount: Float!
    measuredBy: String!
    unitPrice: Float!
    registrationDate: DateTime!
    expireDate: DateTime!
    supplierName: String!
    supplierPhone: String!
    Address: String!
    purchaseWithVat: Boolean
    supplierTinNumber: String
    paidAmount: Float!
    purchaseRequestId: Int
  }

  """One line in a multi-item stock movement batch (shared voucher per batch)."""
  input StockOutRequestLineInput {
    itemRegistrationId: Int!
    movementType: String!
    amount: Float!
    stakeHolderOrReason: String!
    movementDate: DateTime
  }

  type waiter {
    id: Int!
    name: String!
    HotelName: String!
    sex: String!
    age: Int!
    experience: Int!
    phoneNumber: String!
    """Globally unique 6-digit Atrio Waiter portal PIN (null = portal login disabled)."""
    passkey: String
    isActive: Boolean!
    price: JSON
    tablesServed: JSON
    payment: JSON
    incomeAt: JSON
    createdAt: DateTime!
  }

  ${waiterOrderingTypeDefsBlock}

  type table {
    id: Int!
    tableNo: Int!
    HotelName: String!
    status: [String]
    price: JSON
    payment: JSON
    incomeAt: JSON
    capacity: Int!
    orderCaption: String
    createdAt: DateTime!
  }

  type creditLevel {
    id: Int!
    level: String!
    requiredAmount: Float!
    timeInterval: Int!
    timeFrame: String!
    HotelName: String!
  }

  type pityCash {
    id: Int!
    amount: Float!
    startDate: DateTime!
    endDate: DateTime!
    HotelName: String!
  }

  type CreditRegistration {
    id: Int!
    name: String!
    imageUrl: String!
    sex: String!
    creditLevel: String!
    phoneNumber: String!
    amount: Float!
    timeInterval: Int!
    timeFrame: String!
    paidAmount: Float!
    registrationDate: DateTime!
    HotelName: String!
    registrantType: String!
    approvalStatus: String!
    companyTinNumber: String!
    affiliatedCompany: String!
    rejectionReason: String
    adminActorName: String
    adminAuthorizedAt: DateTime
  }

  type ItemRegistration {
    id: Int!
    name: String!
    imageUrl: String!
    category: String!
    amount: Float!
    measuredBy: String!
    unitPrice: Float!
    registrationDate: DateTime!
    expireDate: DateTime!
    supplierName: String!
    supplierPhone: String!
    Address: String!
    purchaseWithVat: Boolean!
    supplierTinNumber: String!
    paidAmount: Float!
    registeredAmount: Float!
    registeredValue: Float!
    statusBy: String
    HotelName: String!
    voucherNumber: Int
    voucherDisplay: String
    purchaseRequestId: Int
    approvalStatus: String!
    ccProfileId: Int
    ccActorName: String
    ccCheckedAt: DateTime
    financeActorName: String
    financeApprovedAt: DateTime
    managerActorName: String
    managerAuthorizedAt: DateTime
    rejectionReason: String
    pendingUnitPrice: Float
    unitPriceChangeStatus: String
    receivedByDepartment: String
    receivedByLeaderName: String
    financeDeptLeaderName: String
    gmDeptLeaderName: String
  }

  type ItemStatus {
    id: Int!
    name: String!
    imageUrl: String!
    category: String!
    amount: Float!
    measuredBy: String!
    unitPrice: Float!   
    actionDate: DateTime!
    supplierName: String!
    supplierPhone: String!   
    Address:       String!
    purchaseWithVat: Boolean!
    supplierTinNumber: String!
    paidAmount: Float!
    status: String!
    statusBy: String!
    HotelName: String!
    voucherNumber: Int
    voucherDisplay: String
    stockOutRequestId: Int
  }

  type StationIngredientStock {
    id: Int!
    HotelName: String!
    station: String!
    itemName: String!
    measuredBy: String!
    unitPrice: Float!
    amount: Float!
    createdAt: DateTime!
    updatedAt: DateTime!
  }

  type RecipeStockConsumption {
    id: Int!
    HotelName: String!
    orderId: Int!
    menuItemTitle: String!
    orderAmount: Int!
    station: String!
    ingredientName: String!
    amount: Float!
    measuredBy: String!
    unitPrice: Float!
    shortfallAmount: Float!
    completedBy: String!
    createdAt: DateTime!
  }

  type CostControllerProfile {
    id: Int!
    displayName: String!
    HotelName: String!
    createdAt: DateTime!
  }

    type DepartmentLeader {
      id: Int!
      department: String!
      leaderName: String!
      departmentLabel: String!
      HotelName: String!
      createdAt: DateTime!
      updatedAt: DateTime!
    }

    type TenantHotelContact {
      tinNumber: String!
      hotelPhone: String!
      hotelPhoneSecondary: String!
      hotelDisplayName: String!
    }

  type PurchaseRequest {
    id: Int!
    HotelName: String!
    itemName: String!
    quantity: Float!
    measuredBy: String!
    notes: String!
    estimatedUnitPrice: Float!
    supplierName: String!
    supplierPhone: String!
    category: String!
    purchaseWithVat: Boolean!
    status: String!
    storeUserName: String!
    voucherNumber: Int
    voucherDisplay: String
    ccProfileId: Int
    ccActorName: String
    ccApprovedAt: DateTime
    financeActorName: String
    financeApprovedAt: DateTime
    managerActorName: String
    managerAuthorizedAt: DateTime
    rejectionReason: String
    pendingUnitPrice: Float
    unitPriceChangeStatus: String
    requestedByDepartment: String
    requestedByLeaderName: String
    requestedByDepartmentLabel: String
    preparedByLeaderName: String
    financeDeptLeaderName: String
    gmDeptLeaderName: String
    entranceDate: DateTime!
    createdAt: DateTime!
  }

  type StockOutRequest {
    id: Int!
    HotelName: String!
    itemRegistrationId: Int!
    """Resolved from master inventory at read time (may be empty if the row was removed)."""
    itemName: String!
    """Unit price frozen when the movement was recorded (for receipts after stock is applied)."""
    unitPriceSnapshot: Float
    purchaseWithVatSnapshot: Boolean
    measuredBySnapshot: String
    movementType: String!
    amount: Float!
    stakeHolderOrReason: String!
    movementDate: DateTime
    status: String!
    voucherNumber: Int
    voucherDisplay: String
    requestedByUserName: String!
    ccProfileId: Int
    ccActorName: String
    ccCheckedAt: DateTime
    financeActorName: String
    financeApprovedAt: DateTime
    managerActorName: String
    managerAuthorizedAt: DateTime
    decidedAt: DateTime
    rejectionReason: String
    requestedByDepartment: String
    requestedByLeaderName: String
    requestedByDepartmentLabel: String
    preparedByLeaderName: String
    financeDeptLeaderName: String
    gmDeptLeaderName: String
    createdAt: DateTime!
  }

  """Archived kitchen/bar-received items fully stocked out (fresh bazaar)."""
  type FreshBazaar {
    id: Int!
    HotelName: String!
    itemRegistrationId: Int!
    stockOutRequestId: Int
    name: String!
    imageUrl: String!
    category: String!
    amount: Float!
    measuredBy: String!
    unitPrice: Float!
    purchaseWithVat: Boolean!
    paidAmount: Float!
    supplierName: String!
    supplierPhone: String!
    Address: String!
    supplierTinNumber: String!
    receivedByDepartment: String!
    registrationDate: DateTime
    archivedAt: DateTime!
  }

  type KitchenBarBeginning {
    id: Int!
    HotelName: String!
    station: String!
    itemName: String!
    amount: Float!
    measuredBy: String!
    monthPeriod: String!
    calendarDate: String!
    stockOutDay: Float!
    managementTakenDay: Float!
    invitationTakenDay: Float!
    """Null when legacy rows still derive sales from beginning − prior on hand."""
    salesDay: Float
    """NEUTRAL | SHORTAGE | OVERAGE — physical cross-check vs calculated on-hand."""
    countVariance: String!
    countVarianceAmount: Float!
    """When station is ROOM: KITCHEN or BAR source for reallocated sales."""
    roomSourceStation: String!
    closingOnHand: Float!
    notes: String!
    createdAt: DateTime!
  }

  type KitchenBarMonthlySnapshot {
    id: Int!
    HotelName: String!
    station: String!
    itemName: String!
    monthPeriod: String!
    """Inclusive calendar start (YYYY-MM-DD) for this roll-up; derived from monthPeriod."""
    periodFrom: String!
    """Inclusive calendar end (YYYY-MM-DD) for this roll-up; derived from monthPeriod."""
    periodTo: String!
    totalImpliedSales: Float!
    lastDayClosingOnHand: Float!
    """Sum of info-only shortage amounts across days in the range."""
    totalShortage: Float!
    """Sum of info-only overage amounts across days in the range."""
    totalOverage: Float!
    syncedAt: DateTime!
  }

  type HotelCorporateCreditTier {
    id: Int!
    HotelName: String!
    name: String!
    creditCeiling: Float!
    timeInterval: Int!
    timeFrame: String!
    sortOrder: Int!
    createdAt: DateTime!
  }

  type HotelCreditCompany {
    id: Int!
    HotelName: String!
    companyName: String!
    companyTinNumber: String!
    contactName: String!
    phoneNumber: String!
    email: String!
    payTiming: String!
    approvalStatus: String!
    managerActorName: String
    managerAuthorizedAt: DateTime
    rejectionReason: String
    creditLevel: String!
    creditLimit: Float!
    timeInterval: Int!
    timeFrame: String!
    hotelCorporateCreditTierId: Int
    allowedMenuJson: String!
    dealNotes: String!
    imageUrl: String!
    paidAmount: Float!
    createdAt: DateTime!
  }

  type HotelCreditParty {
    id: Int!
    HotelName: String!
    companyId: Int!
    displayName: String!
    phoneNumber: String!
    sex: String!
    notes: String!
    createdAt: DateTime!
  }

  type HotelCreditConsumption {
    id: Int!
    HotelName: String!
    companyId: Int!
    partyId: Int!
    linesJson: String!
    totalAmount: Float!
    occurredAt: DateTime!
    recordedBy: String!
  }

  ${lodgingTypeDefsBlock}

  ${hrTypeDefsBlock}
  ${hrPhaseBTypeDefsBlock}

  ${atsTypeDefsBlock}

  ${hrChatTypeDefsBlock}

  ${crystalNameTypeDefsBlock}

  type Query {
    users: [User!]!
    items: [Item!]!
    orders: [Order!]!
    "Orders created during the current café business day (Africa/Addis_Ababa)."
    todayOrders: [Order!]!
    me: User
    waiters: [waiter!]!
    tables: [table!]!
    cashouts: [cashouts!]!
    creditLevel: [creditLevel!]!
    pityCash: [pityCash!]!
    CreditRegistration: [CreditRegistration!]!
    ItemRegistration: [ItemRegistration!]!
    ItemStatus: [ItemStatus!]!
    stationIngredientStocks: [StationIngredientStock!]!
    recipeStockConsumptions(from: DateTime, to: DateTime): [RecipeStockConsumption!]!
    costControllerProfiles: [CostControllerProfile!]!
    departmentLeaders: [DepartmentLeader!]!
    tenantHotelContact: TenantHotelContact!
    purchaseRequests: [PurchaseRequest!]!
    stockOutRequests: [StockOutRequest!]!
    freshBazaarArchives: [FreshBazaar!]!
    kitchenBarBeginnings: [KitchenBarBeginning!]!
    kitchenBarRollupSnapshots(fromYmd: String!, toYmd: String!): [KitchenBarMonthlySnapshot!]!
    hotelCreditCompanies: [HotelCreditCompany!]!
    hotelCorporateCreditTiers: [HotelCorporateCreditTier!]!
    hotelCreditParties(companyId: Int!): [HotelCreditParty!]!
    hotelCreditConsumptions(from: DateTime!, to: DateTime!): [HotelCreditConsumption!]!
    tenantFeedbackInbox(limit: Int): TenantFeedbackInbox!
    """
    Live subscription snapshot for the signed-in tenant (modules + billing).
    Used to refresh client storage after Apex approves module changes.
    """
    tenantSubscription: TenantSubscriptionSnapshot!
    signupPricingPreview(businessType: String!, modules: JSON!): SignupPricingPreview!
    """
    Public: look up self-signup setup review status by username (no auth).
    Used so registrees keep seeing pending/approved/rejected after refresh.
    """
    signupRegistrationStatus(username: String!): SignupRegistrationStatus!
    """Public: active field sales people for optional signup attribution."""
    salesAgents(activeOnly: Boolean): [SalesAgent!]!
    ${lodgingQueryFields}
    ${hrQueryFields}
    ${hrPhaseBQueryFields}
    ${atsQueryFields}
    ${hrChatQueryFields}
    ${crystalNameQueryFields}
    ${waiterOrderingQueryFields}
    ${waiterPortalQueryFields}
    ${guestQueryFields}
    ${employeeQueryFields}
    ${empChatQueryFields}
    ${ownerQueryFields}
    ${apexQueryFields}
  }

  type SignupPricingPreview {
    setupFeeETB: Int!
    quarterlyFeeETB: Int!
    source: String!
  }

  type SalesAgent {
    id: Int!
    displayName: String!
    phone: String
    email: String
    city: String
    notes: String
    isActive: Boolean!
    createdAt: DateTime
    tenantCount: Int
  }

  type SignupRegistrationStatus {
    username: String!
    businessName: String!
    """pending | approved | rejected"""
    status: String!
    setupFeeETB: Int!
    rejectionReason: String
    paymentChannel: String
    paymentTransactionRef: String
    submittedAt: DateTime
  }

  type Mutation {
    Login(UserName: String!, Password: String!): AuthPayload!
    verifyAdminPassword(HotelName: String!, passwordInput: String!): Boolean
    UpdateAdminCredential(Password: String!): User!
    """Any signed-in user: change own password (requires current password)."""
    ChangeOwnPassword(currentPassword: String!, newPassword: String!): Boolean!
    CreateAdmin(
      UserName: String!
      Password: String!
      Role: String!
      HotelName: String!
      LogoUrl: String!
      tinNumber: String
      businessType: String
      modules: String
      setupFeeETB: Int
      quarterlyFeeETB: Int
      paymentChannel: String
      paymentTransactionRef: String
      cafeOrderMode: String
      salesAgentId: Int
    ): User!
    ApproveTenantQuarterPayment(tinNumber: String!): User!
    ApproveTenantSetupPayment(tinNumber: String!): User!
    ReleaseTenantBillingHold(tinNumber: String!): User!
    SubmitTenantPayment(
      paymentKind: String!
      paymentChannel: String!
      transactionRef: String!
    ): TenantPaymentSubmission!
    """
    Public: after Apex rejects a setup payment, registree can resubmit a new
    reference with username + password (no login token yet).
    """
    resubmitSignupSetupPayment(
      username: String!
      password: String!
      paymentChannel: String!
      transactionRef: String!
    ): SignupRegistrationStatus!
    sendTenantFeedbackMessage(body: String, imageUrl: String): TenantFeedbackMessage!
    markTenantFeedbackRead: Boolean!
    """
    Admin/Manager: request adding or removing subscribed modules.
    Creates a pending tenant_module_change_request for Apex review.
    """
    requestTenantModuleChange(
      changeType: String!
      modules: JSON!
      requestNote: String
      cafeOrderMode: String
    ): TenantModuleChangeRequest!
    """
    Admin/Manager: request switching café ordering between digital screens
    and USB thermal printer. Creates a pending request for Apex review.
    """
    requestTenantOrderModeChange(
      requestedMode: String!
      requestNote: String
    ): TenantOrderModeChangeRequest!
    """
    Manager/Admin: allow or revoke cashier permission to cancel unpaid live orders.
    Default off — only managers cancel unless explicitly enabled.
    """
    setCashierCancelOrdersEnabled(enabled: Boolean!): TenantSubscriptionSnapshot!
    """
    Manager/Admin: allow Reception to open the Cleaning & Maintenance portal.
    Default off — only CMLeader (and Manager/Admin) handle CM unless enabled.
    """
    setReceptionCmPortalEnabled(enabled: Boolean!): TenantSubscriptionSnapshot!
    ${waiterOrderingMutationFields}
    CreateCashout(
      items: JSON
      prices: JSON
      measuredBy: JSON
      requiredAmount: JSON
      totalCalc: Float!
    ): cashouts!
    """Admin/Manager: permanently remove a staff login (not owner accounts)."""
    DeleteCredential(UserName: String!): Boolean!
    CreateCredential(
      UserName: String!
      Password: String!
      Role: String!
      HotelName: String!
      LogoUrl: String
    ): User!
    CreateItem(
      name: String!
      price: Float!
      type: String!
      category: String!
      imageUrl: String!
      recipeJson: JSON
    ): Item!
    OrderCreation(
      title: String!
      imageUrl: String!
      tableNo: Int!
      waiterName: String!
      waiterId: Int
      orderAmount: Int!
      status: String
      payment: String
      category: String!
      type: String!
      price: Float!
      HotelName: String!
    ): Order!
    UpdatePayment(
      id: Int!
      payment: String
      withBank: Boolean
      telebirr: Boolean
      telebirrAmount: Float
      bankTransferAmount: Float
      bankTipCashDeduction: Float
    ): Order!
    UpdateCredit(id: Int!, credittorName: String, creditAmount: Float): Order!
    UpdatePityDeduction(id: Int!, amount: Float!): pityCash!
    UpdateCreditRegistrantDeduction(
      id: Int!
      amount: Float!
    ): CreditRegistration!
    DeleteItem(id: Int!): Item!
    UpdateItem(
      id: Int!
      name: String!
      category: String!
      price: Float!
      type: String!
      imageUrl: String!
      recipeJson: JSON
    ): Item!
    UpdateItemStationPrepQty(id: Int!, showStationPrepQty: Boolean!): Item!
    UpdateItemSuspension(id: Int!, isSuspended: Boolean!): Item!
    UpdateStatus(id: Int!, status: String): Order!
    UpdateLiveOrder(
      id: Int!
      tableNo: Int
      waiterName: String
      orderAmount: Int
      title: String
    ): Order!
    CreateWaiter(
      name: String!
      age: Int!
      sex: String!
      experience: Int!
      phoneNumber: String!
      HotelName: String!
      passkey: String
      isActive: Boolean
    ): waiter!
    CreateTable(
      tableNo: Int!
      capacity: Int!
      HotelName: String!
      orderCaption: String
    ): table!
    UpdatePaymentTable(id: Int!, payment: JSON!, price: JSON!, incomeAt: JSON!): table!
    UpdatePaymentWaiter(
      id: Int!
      payment: JSON!
      price: JSON!
      tablesServed: JSON!
      incomeAt: JSON!
    ): waiter!
    DeleteWaiter(id: Int!): waiter!
    DeleteTable(id: Int!): table!
    UpdateWaiter(
      id: Int!
      name: String!
      age: Int!
      sex: String!
      experience: Int!
      phoneNumber: String!
      passkey: String
      isActive: Boolean
    ): waiter!
    UpdateTable(
      id: Int!
      tableNo: Int!
      capacity: Int!
      orderCaption: String
    ): table!
    BatchOrderCreation(orders: [OrderInput!]!): [Order!]!
    CreateCreditLevel(
      level: String!
      requiredAmount: Float!
      timeInterval: Int!
      timeFrame: String!
      HotelName: String!
    ): creditLevel!
    CreatePityCash(
      amount: Float!
      startDate: DateTime!
      endDate: DateTime!
      HotelName: String!
    ): pityCash!
    CreditRegistration(
      name: String!
      imageUrl: String!
      sex: String!
      creditLevel: String!
      phoneNumber: String!
      amount: Float!
      timeInterval: Int!
      timeFrame: String!
      paidAmount: Float!
      registrationDate: DateTime!
      HotelName: String!
      registrantType: String
      companyTinNumber: String
      affiliatedCompany: String
    ): CreditRegistration!
    AuthorizeCreditRegistration(id: Int!): CreditRegistration!
    RejectCreditRegistration(id: Int!, reason: String): CreditRegistration!
    ItemRegistration(
      name: String!
      imageUrl: String!
      category: String!
      amount: Float!
      measuredBy: String!
      unitPrice: Float!
      registrationDate: DateTime!
      expireDate: DateTime!
      supplierName: String!
      supplierPhone: String!
      Address: String!
      purchaseWithVat: Boolean
      supplierTinNumber: String
      paidAmount: Float!
      HotelName: String!
      purchaseRequestId: Int
      """Reuse an already-allocated voucher (e.g. other lines in the same batch)."""
      voucherNumber: Int
    ): ItemRegistration!

    """Register multiple items at once — one voucher number for the whole batch."""
    createItemRegistrationsBatch(
      lines: [ItemRegistrationLineInput!]!
      receivedByDepartment: String!
      """When a department has multiple leaders, the selected accountable name."""
      receivedByLeaderName: String
    ): [ItemRegistration!]!

    submitItemRegistrationsToCostControl(ids: [Int!]!): [ItemRegistration!]!

    checkItemRegistrationCC(id: Int!, costControllerProfileId: Int!): ItemRegistration!
    checkItemRegistrationsCCBatch(ids: [Int!]!, costControllerProfileId: Int!): [ItemRegistration!]!
    rejectItemRegistrationCC(id: Int!, reason: String): ItemRegistration!
    rejectItemRegistrationsCCBatch(ids: [Int!]!, reason: String): [ItemRegistration!]!
    approveItemRegistrationFinance(id: Int!): ItemRegistration!
    approveItemRegistrationsFinanceBatch(ids: [Int!]!): [ItemRegistration!]!
    rejectItemRegistrationFinance(id: Int!, reason: String): ItemRegistration!
    rejectItemRegistrationsFinanceBatch(ids: [Int!]!, reason: String): [ItemRegistration!]!
    authorizeItemRegistrationManager(id: Int!): ItemRegistration!
    authorizeItemRegistrationsManagerBatch(ids: [Int!]!): [ItemRegistration!]!
    rejectItemRegistrationManager(id: Int!, reason: String): ItemRegistration!
    rejectItemRegistrationsManagerBatch(ids: [Int!]!, reason: String): [ItemRegistration!]!
    DeleteCreditLevel(id: Int!): creditLevel!
    DeletePityCash(id: Int!): pityCash!
    DeleteCreditRegistration(id: Int!): CreditRegistration!
    DeleteItemRegistration(id: Int!): ItemRegistration!
    UpdateCreditLevel(
      id: Int!
      level: String!
      requiredAmount: Float!
      timeInterval: Int!
      timeFrame: String!
    ): creditLevel!
    UpdatePityCash(
      id: Int!
      amount: Float!
      startDate: DateTime!
      endDate: DateTime!
    ): pityCash!
    UpdateCreditRegistration(
      id: Int!
      name: String!
      imageUrl: String!
      sex: String!
      creditLevel: String!
      phoneNumber: String!
      amount: Float!
      timeInterval: Int!
      timeFrame: String!
      paidAmount: Float!
      registrationDate: DateTime!
    ): CreditRegistration!
    UpdateItemRegistration(
      id: Int!
      name: String!
      imageUrl: String!
      category: String!
      amount: Float!
      measuredBy: String!
      unitPrice: Float!
      registrationDate: DateTime!
      expireDate: DateTime!
      supplierName: String!
      supplierPhone: String!
      Address: String!
      purchaseWithVat: Boolean
      supplierTinNumber: String
      paidAmount: Float!
    ): ItemRegistration!
    CreateItemStatus(name: String!
    imageUrl: String!
    category: String!
    amount: Float!
    measuredBy: String!
    unitPrice: Float!   
    actionDate: DateTime!
    supplierName: String!
    supplierPhone: String!   
    Address:       String!
    purchaseWithVat: Boolean
    supplierTinNumber: String
    paidAmount: Float!
    status: String!
    statusBy: String!
    HotelName: String!): ItemStatus!
    DeleteItemStatus(id: Int!): ItemStatus!

    createCostControllerProfile(displayName: String!): CostControllerProfile!
    deleteCostControllerProfile(id: Int!): Boolean!

    upsertDepartmentLeader(department: String!, leaderName: String!): DepartmentLeader!
    deleteDepartmentLeader(department: String!): Boolean!
    updateTenantHotelPhone(hotelPhone: String!, hotelPhoneSecondary: String): TenantHotelContact!

    createPurchaseRequest(
      itemName: String!
      quantity: Float!
      measuredBy: String!
      entranceDate: DateTime
      notes: String
      estimatedUnitPrice: Float
      supplierName: String
      supplierPhone: String
      category: String
      purchaseWithVat: Boolean
    ): PurchaseRequest!

    """Submit multiple purchase lines at once — one voucher number for the whole batch."""
    createPurchaseRequestsBatch(
      lines: [PurchaseRequestLineInput!]!
      requestedByDepartment: String!
      """When a department has multiple leaders, the selected accountable name."""
      requestedByLeaderName: String
    ): [PurchaseRequest!]!

    updatePurchaseRequestStoreDraft(
      id: Int!
      itemName: String
      quantity: Float
      measuredBy: String
      entranceDate: DateTime
      notes: String
      estimatedUnitPrice: Float
      supplierName: String
      supplierPhone: String
      category: String
      purchaseWithVat: Boolean
    ): PurchaseRequest!

    deletePurchaseRequestStoreDraft(id: Int!): Boolean!

  """Manager: edit a manager-authorized purchase request (same fields as store draft)."""
    updatePurchaseRequest(
      id: Int!
      itemName: String
      quantity: Float
      measuredBy: String
      entranceDate: DateTime
      notes: String
      estimatedUnitPrice: Float
      supplierName: String
      supplierPhone: String
      category: String
      purchaseWithVat: Boolean
    ): PurchaseRequest!

  """Manager: delete an authorized purchase request if no stock has been received against it."""
    deletePurchaseRequest(id: Int!): Boolean!

    submitPurchaseRequestsToCostControl(ids: [Int!]!): [PurchaseRequest!]!

    approvePurchaseRequestCC(id: Int!, costControllerProfileId: Int!): PurchaseRequest!
    approvePurchaseRequestsCCBatch(ids: [Int!]!, costControllerProfileId: Int!): [PurchaseRequest!]!
    rejectPurchaseRequestCC(id: Int!, reason: String): PurchaseRequest!
    rejectPurchaseRequestsCCBatch(ids: [Int!]!, reason: String): [PurchaseRequest!]!

    approvePurchaseRequestFinance(id: Int!): PurchaseRequest!
    approvePurchaseRequestsFinanceBatch(ids: [Int!]!): [PurchaseRequest!]!
    rejectPurchaseRequestFinance(id: Int!, reason: String): PurchaseRequest!
    rejectPurchaseRequestsFinanceBatch(ids: [Int!]!, reason: String): [PurchaseRequest!]!

    authorizePurchaseRequestManager(id: Int!): PurchaseRequest!
    rejectPurchaseRequestManager(id: Int!, reason: String): PurchaseRequest!

    submitPurchaseRequestUnitPriceChange(id: Int!, proposedUnitPrice: Float!): PurchaseRequest!
    checkPurchaseRequestUnitPriceCC(id: Int!, costControllerProfileId: Int!): PurchaseRequest!
    approvePurchaseRequestUnitPriceFinance(id: Int!): PurchaseRequest!
    authorizePurchaseRequestUnitPriceManager(id: Int!): PurchaseRequest!
    rejectPurchaseRequestUnitPrice(id: Int!, reason: String): PurchaseRequest!

    submitItemRegistrationUnitPriceChange(id: Int!, proposedUnitPrice: Float!): ItemRegistration!
    checkItemRegistrationUnitPriceCC(id: Int!, costControllerProfileId: Int!): ItemRegistration!
    approveItemRegistrationUnitPriceFinance(id: Int!): ItemRegistration!
    authorizeItemRegistrationUnitPriceManager(id: Int!): ItemRegistration!
    rejectItemRegistrationUnitPrice(id: Int!, reason: String): ItemRegistration!

    createStockOutRequest(
      itemRegistrationId: Int!
      movementType: String!
      amount: Float!
      stakeHolderOrReason: String!
      requestedByDepartment: String!
      """When a department has multiple leaders, the selected accountable name."""
      requestedByLeaderName: String
      movementDate: DateTime
    ): StockOutRequest!

    """Submit multiple stock movements at once — one voucher number for the whole batch."""
    createStockOutRequestsBatch(
      lines: [StockOutRequestLineInput!]!
      requestedByDepartment: String!
      """When a department has multiple leaders, the selected accountable name."""
      requestedByLeaderName: String
    ): [StockOutRequest!]!

    updateStockOutRequestStoreDraft(
      id: Int!
      movementType: String
      amount: Float
      stakeHolderOrReason: String
      movementDate: DateTime
    ): StockOutRequest!

    deleteStockOutRequestStoreDraft(id: Int!): Boolean!

    submitStockOutRequestsToCostControl(ids: [Int!]!): [StockOutRequest!]!

    checkStockOutRequestCC(id: Int!, costControllerProfileId: Int!): StockOutRequest!
    approveStockOutRequestsBatch(ids: [Int!]!, costControllerProfileId: Int!): [StockOutRequest!]!
    rejectStockOutRequestsBatch(ids: [Int!]!, reason: String): [StockOutRequest!]!
    approveStockOutRequestFinance(id: Int!): StockOutRequest!
    authorizeStockOutRequestManager(id: Int!): StockOutRequest!
    rejectStockOutRequest(id: Int!, reason: String): StockOutRequest!
    """@deprecated Use checkStockOutRequestCC"""
    approveStockOutRequest(id: Int!, costControllerProfileId: Int!): StockOutRequest!

    createKitchenBarBeginning(
      station: String!
      itemName: String!
      amount: Float!
      measuredBy: String!
      managementTakenDay: Float
      invitationTakenDay: Float
      salesDay: Float
      countVariance: String
      countVarianceAmount: Float
      roomSourceStation: String
      monthPeriod: String
      calendarDate: String!
      notes: String
    ): KitchenBarBeginning!

    updateKitchenBarBeginning(
      id: Int!
      station: String!
      itemName: String!
      amount: Float!
      measuredBy: String!
      managementTakenDay: Float
      invitationTakenDay: Float
      salesDay: Float
      countVariance: String
      countVarianceAmount: Float
      roomSourceStation: String
      monthPeriod: String
      calendarDate: String!
      notes: String
    ): KitchenBarBeginning!

    deleteKitchenBarBeginning(id: Int!): Boolean!

    syncKitchenBarRollup(fromYmd: String!, toYmd: String!): [KitchenBarMonthlySnapshot!]!

    createHotelCreditCompany(
      companyName: String!
      companyTinNumber: String
      contactName: String
      phoneNumber: String
      email: String
      payTiming: String
      hotelCorporateCreditTierId: Int!
      allowedMenuJson: String!
      dealNotes: String
      imageUrl: String
      creditLimit: Float
      paidAmount: Float
    ): HotelCreditCompany!

    updateHotelCreditCompany(
      id: Int!
      companyName: String!
      companyTinNumber: String
      contactName: String
      phoneNumber: String
      email: String
      payTiming: String
      hotelCorporateCreditTierId: Int
      allowedMenuJson: String!
      dealNotes: String
      imageUrl: String
      creditLimit: Float
      paidAmount: Float
    ): HotelCreditCompany!

    authorizeHotelCreditCompany(id: Int!): HotelCreditCompany!
    rejectHotelCreditCompany(id: Int!, reason: String): HotelCreditCompany!

    deleteHotelCreditCompany(id: Int!): Boolean!

    createHotelCreditParty(
      companyId: Int!
      displayName: String!
      phoneNumber: String
      sex: String
      notes: String
    ): HotelCreditParty!

    createHotelCreditConsumption(
      companyId: Int!
      partyId: Int
      guestName: String
      guestPhone: String
      linesJson: String!
      totalAmount: Float!
      occurredAt: DateTime
    ): HotelCreditConsumption!

    createHotelCorporateCreditTier(
      name: String!
      creditCeiling: Float!
      timeInterval: Int!
      timeFrame: String!
      sortOrder: Int
    ): HotelCorporateCreditTier!

    updateHotelCorporateCreditTier(
      id: Int!
      name: String!
      creditCeiling: Float!
      timeInterval: Int!
      timeFrame: String!
      sortOrder: Int
    ): HotelCorporateCreditTier!

    deleteHotelCorporateCreditTier(id: Int!): Boolean!

    ${lodgingMutationFields}
    ${hrMutationFields}
    ${hrPhaseBMutationFields}
    ${atsMutationFields}
    ${hrChatMutationFields}
    ${crystalNameMutationFields}
    ${waiterPortalMutationFields}
    ${guestMutationFields}
    ${employeeMutationFields}
    ${empChatMutationFields}
    ${ownerMutationFields}
    ${apexMutationFields}
  }

  ${waiterPortalTypeDefsBlock}
  ${guestTypeDefs}
  ${employeeTypeDefs}
  ${empChatTypeDefs}
  ${ownerTypeDefsBlock}
  ${apexTypeDefsBlock}
`;

const authenticate = (req) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return null;
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_Secret);
  } catch (err) {
    if (err?.name === "TokenExpiredError") {
      return { __authExpired: true };
    }
    return null;
  }
};

function clientIpFromReq(req) {
  const forwarded = req?.headers?.["x-forwarded-for"];
  if (Array.isArray(forwarded)) return String(forwarded[0] || "").trim() || "unknown";
  const first = String(forwarded || "")
    .split(",")[0]
    .trim();
  return first || req?.socket?.remoteAddress || "unknown";
}

function buildGraphqlContext(req) {
  const payload = authenticate(req);
  const authExpired = Boolean(payload?.__authExpired);
  const isStaff = Boolean(payload?.userId);
  const isAtsAdmin = payload?.kind === ATS_ADMIN_TOKEN_KIND;
  return {
    user: authExpired || isStaff || isAtsAdmin ? payload : null,
    waiter: !authExpired && payload?.waiterId ? payload : null,
    guest:
      !authExpired &&
      (payload?.role === "RoomGuest" || payload?.Role === "RoomGuest")
        ? payload
        : null,
    employee:
      !authExpired &&
      (payload?.role === "HrEmployee" || payload?.Role === "HrEmployee")
        ? payload
        : null,
    owner: !authExpired && payload?.kind === "owner" ? payload : null,
    apex: !authExpired && payload?.actorType === "apex" ? payload : null,
    authExpired,
    prisma,
    req,
    clientIp: clientIpFromReq(req),
  };
}

function assertAuthenticated(context) {
  if (context.user?.__authExpired || context.authExpired) {
    throw new Error("JWT expired");
  }
  if (!context.user?.userId) throw new Error("Not Authenticated");
}

function normalizeRoleName(role) {
  return String(role ?? "").trim();
}

function roleIsOneOf(user, allowedRoles) {
  const role = normalizeRoleName(user?.Role ?? user?.role).toLowerCase();
  return allowedRoles.some(
    (allowed) => normalizeRoleName(allowed).toLowerCase() === role,
  );
}

/** Digital: cashier+ can cancel any live line; kitchen/bar only their station.
 * Analog: manager/admin always; cashier only when the tenant opt-in is on.
 * Reception may cancel room-service (lodging F&B) tickets only.
 */
async function canCancelLiveOrder(user, order, prismaClient) {
  const tin =
    user.tinNumber != null && String(user.tinNumber).trim() !== ""
      ? String(user.tinNumber).trim()
      : String(order?.HotelName || user.HotelName || "").trim();
  const analog =
    tin && prismaClient
      ? (await loadTenantCafeOrderMode(prismaClient, tin)) === "analog"
      : false;

  if (!analog) {
    if (roleIsOneOf(user, ["Cashier", "HotelCashier", "Admin", "Manager"]))
      return true;
    if (
      isRoomServiceTableNo(order?.tableNo) &&
      roleIsOneOf(user, ["Reception", "Admin", "Manager"])
    ) {
      return true;
    }
    if (roleIsOneOf(user, ["Kitchen", "Chef"])) return isKitchenStationOrder(order);
    if (roleIsOneOf(user, ["Barista", "Bar"])) return isBarStationOrder(order);
    return false;
  }

  if (roleIsOneOf(user, ["Admin", "Manager"])) return true;
  if (roleIsOneOf(user, ["Cashier", "HotelCashier"])) {
    if (!tin) return false;
    const account = await prismaClient.tenant_account.findUnique({
      where: { tinNumber: tin },
      select: { cashierCancelOrdersEnabled: true },
    });
    return Boolean(account?.cashierCancelOrdersEnabled);
  }
  if (
    isRoomServiceTableNo(order?.tableNo) &&
    roleIsOneOf(user, ["Reception", "Admin", "Manager"])
  ) {
    return true;
  }
  return false;
}

/** Human-readable label stored on Order.cancelledBy when a line is removed. */
function cancelledByLabelFromUser(user) {
  if (roleIsOneOf(user, ["Cashier", "HotelCashier"])) return "Cashier";
  if (roleIsOneOf(user, ["Admin"])) return "Admin";
  if (roleIsOneOf(user, ["Manager"])) return "Manager";
  if (roleIsOneOf(user, ["Reception"])) return "Reception";
  if (roleIsOneOf(user, ["Kitchen", "Chef"])) return "Chef/Kitchen";
  if (roleIsOneOf(user, ["Barista", "Bar"])) return "Barista";
  return "Staff";
}

function canCompleteLiveOrder(user, order) {
  if (roleIsOneOf(user, ["Cashier", "HotelCashier", "Admin", "Manager"]))
    return true;
  if (roleIsOneOf(user, ["Kitchen", "Chef"])) return isKitchenStationOrder(order);
  if (roleIsOneOf(user, ["Barista", "Bar"])) return isBarStationOrder(order);
  return false;
}

async function loadAuthUserFromDb(ctx, prismaClient) {
  const userId = Number(ctx?.user?.userId ?? ctx?.user?.id);
  if (!Number.isFinite(userId) || userId <= 0) return null;
  return prismaClient.user.findUnique({
    where: { id: userId },
    select: { id: true, Role: true, HotelName: true, tinNumber: true },
  });
}

/** Every value that may appear on Order/Item `HotelName` for this session. */
function collectTenantHotelKeysFromUser(u) {
  if (!u) return [];
  if (Array.isArray(u.allTenantHotelKeys) && u.allTenantHotelKeys.length > 0) {
    return u.allTenantHotelKeys;
  }
  const keys = new Set();
  const add = (v) => {
    const s = String(v ?? "").trim();
    if (s) keys.add(s);
  };
  add(u.tenantId);
  add(u.tinNumber);
  add(u.HotelName);
  return [...keys];
}

/** Prefer DB role/tenant fields — JWT can be stale after credential edits. */
function enrichContextUser(ctx, dbUser) {
  if (!ctx?.user) return ctx;
  const user = { ...ctx.user };
  if (dbUser) {
    const tin =
      dbUser.tinNumber != null && String(dbUser.tinNumber).trim() !== ""
        ? String(dbUser.tinNumber).trim()
        : "";
    const disp = String(dbUser.HotelName ?? ctx.user.HotelName ?? "").trim();
    const jwtTid =
      ctx.user.tenantId != null && String(ctx.user.tenantId).trim() !== ""
        ? String(ctx.user.tenantId).trim()
        : "";
    const jwtTin =
      ctx.user.tinNumber != null && String(ctx.user.tinNumber).trim() !== ""
        ? String(ctx.user.tinNumber).trim()
        : "";
    user.Role = dbUser.Role ?? ctx.user.Role ?? ctx.user.role;
    user.HotelName = disp || ctx.user.HotelName;
    user.tinNumber = tin || jwtTin || ctx.user.tinNumber;
    user.tenantId = tin || jwtTid || jwtTin || disp;
  }
  user.allTenantHotelKeys = collectTenantHotelKeysFromUser(user);
  return { ...ctx, user };
}

function assertRole(context, allowed) {
  assertAuthenticated(context);
  if (!roleIsOneOf(context.user, allowed)) {
    throw new Error("Not authorized");
  }
}

/** Same tenant filter used by `orders` query — avoids update failing on legacy HotelName values. */
function tenantScopedRowWhere(ctx, extra = {}) {
  const keys = tenantHotelKeysFromContext(ctx);
  if (keys.length === 0) {
    return { ...extra, HotelName: "__no_scope__" };
  }
  if (keys.length === 1) {
    return { ...extra, HotelName: keys[0] };
  }
  return { ...extra, HotelName: { in: keys } };
}

/** Load DB user onto context so tenant scope matches login (JWT can be stale). */
async function loadAuthUserFromDbWithRetry(ctx, prismaClient) {
  let dbUser = await loadAuthUserFromDb(ctx, prismaClient);
  if (dbUser) return dbUser;
  await new Promise((resolve) => setTimeout(resolve, 100));
  return loadAuthUserFromDb(ctx, prismaClient);
}

/** Load DB user onto context so tenant scope matches login (JWT can be stale). */
async function resolveAuthContext(context, prismaClient) {
  if (!context?.user) return null;
  if (context.user.__authExpired) return null;
  const dbUser = await loadAuthUserFromDbWithRetry(context, prismaClient);
  return enrichContextUser(context, dbUser);
}

async function findTenantOrderById(ctx, prismaClient, id) {
  const orderId = Number(id);
  if (!Number.isFinite(orderId) || orderId <= 0) return null;
  const scope = tenantHotelReadWhere(ctx);
  if (
    scope.HotelName === "__no_user__" ||
    scope.HotelName === "__no_scope__"
  ) {
    return null;
  }
  const tenantClause = scope.OR
    ? { OR: scope.OR }
    : { HotelName: scope.HotelName };
  const order = await prismaClient.order.findFirst({
    where: {
      AND: [{ id: orderId }, tenantClause],
    },
  });
  if (order) return order;
  const row = await prismaClient.order.findUnique({
    where: { id: orderId },
  });
  if (!row) return null;
  return tenantHotelReadMatches(ctx, row.HotelName) ? row : null;
}

function assertAdminOrManager(context) {
  assertRole(context, ["Admin", "Manager"]);
}

async function getOrCreateFeedbackThread(context) {
  assertAdminOrManager(context);
  const tin = tenantScopeFromContext(context);
  if (!tin) throw new Error("Tenant scope missing");

  let thread = await prisma.tenant_feedback_thread.findUnique({
    where: { tinNumber: tin },
  });

  if (!thread) {
    thread = await prisma.tenant_feedback_thread.create({
      data: {
        tinNumber: tin,
        hotelDisplayName: String(context.user.HotelName || "").trim() || tin,
        businessType: context.user.businessType ?? null,
      },
    });
  }

  return thread;
}

function assertNotHotelStoreForCreditReports(context) {
  assertAuthenticated(context);
  const bt = String(context.user.businessType || "").trim();
  const lodging = bt === "Hotel" || bt === "Resort" || bt === "Pension";
  if (context.user.Role === "Store" && lodging) {
    throw new Error("Not authorized");
  }
}

function monthPeriodFromCalendarDate(calendarDate) {
  const s = String(calendarDate).trim();
  if (s.length < 7) throw new Error("calendarDate must be YYYY-MM-DD");
  return s.slice(0, 7);
}

const ROLLUP_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Normalize inclusive YYYY-MM-DD range; returns canonical storage key `from|to`. */
function normalizeRollupRangeYmd(fromYmd, toYmd) {
  let a = String(fromYmd || "").trim();
  let b = String(toYmd || "").trim();
  if (!ROLLUP_YMD_RE.test(a) || !ROLLUP_YMD_RE.test(b)) {
    throw new Error("fromYmd and toYmd must be YYYY-MM-DD");
  }
  if (a > b) {
    const t = a;
    a = b;
    b = t;
  }
  return { fromYmd: a, toYmd: b, rangeKey: `${a}|${b}` };
}

/** Derive display bounds from DB `monthPeriod`: range key `YYYY-MM-DD|YYYY-MM-DD` or legacy `YYYY-MM`. */
function periodBoundsFromSnapshotMonthPeriod(monthPeriod) {
  const s = String(monthPeriod || "").trim();
  const range = /^(\d{4}-\d{2}-\d{2})\|(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (range) return { from: range[1], to: range[2] };
  const ym = /^(\d{4}-\d{2})$/.exec(s);
  if (ym) {
    const y = Number(ym[1].slice(0, 4));
    const m = Number(ym[1].slice(5, 7));
    const last = new Date(y, m, 0);
    const ld = String(last.getDate()).padStart(2, "0");
    return { from: `${ym[1]}-01`, to: `${ym[1]}-${ld}` };
  }
  return { from: "", to: "" };
}

function hotelCreditWindowStart(timeInterval, timeFrame) {
  const d = new Date();
  const n = Math.max(1, Number(timeInterval) || 1);
  const tf = String(timeFrame || "Month").toLowerCase();
  if (
    tf === "day" ||
    tf === "days" ||
    tf === "daily"
  ) {
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - n);
  } else if (tf === "week" || tf === "weeks" || tf === "weekly") {
    d.setDate(d.getDate() - 7 * n);
  } else if (tf === "year" || tf === "years" || tf === "yearly") {
    d.setFullYear(d.getFullYear() - n);
  } else {
    d.setMonth(d.getMonth() - n);
  }
  return d;
}

/** Align store stakeholder text / legacy CHEF with canonical daily-count station keys. */
function normalizeKitchenBarStation(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (!s) return "OTHER";
  if (s === "chef" || s === "kitchen" || s === "chef (kitchen)") return "KITCHEN";
  if (s === "bar" || s === "barista") return "BAR";
  if (s === "room" || s === "rooms" || s === "in room" || s === "in-room") {
    return "ROOM";
  }
  if (s === "juicer") return "JUICER";
  if (s === "cleaning service" || s === "cleaning") return "CLEANING";
  if (s === "housekeeping") return "HOUSEKEEPING";
  if (s === "admin" || s === "management" || s === "manager") return "MANAGEMENT";
  if (s === "maintenance") return "MAINTENANCE";
  const up = String(raw ?? "").trim().toUpperCase();
  if (up === "CHEF" || up === "KITCHEN") return "KITCHEN";
  if (up === "BAR") return "BAR";
  if (up === "ROOM") return "ROOM";
  // Department destination labels from store (e.g. "Bar", "Kitchen").
  if (s.startsWith("kitchen")) return "KITCHEN";
  if (s.startsWith("bar")) return "BAR";
  return up.replace(/\s+/g, "_") || "OTHER";
}

function kitchenBarStationPrismaWhere(stationKey) {
  if (stationKey === "KITCHEN") {
    return {
      OR: [
        { station: "KITCHEN" },
        { station: "CHEF" },
        { station: "Kitchen" },
        { station: "Chef" },
        { station: "kitchen" },
        { station: "chef" },
      ],
    };
  }
  if (stationKey === "BAR") {
    return {
      OR: [
        { station: "BAR" },
        { station: "BARISTA" },
        { station: "Bar" },
        { station: "Barista" },
        { station: "bar" },
        { station: "barista" },
      ],
    };
  }
  return { station: stationKey };
}

function ymdUtcFromDate(d) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return "";
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Business day for a stock-out line: prefer store movementDate, else approval time.
 * Uses Africa/Addis_Ababa (same as café business day) so morning stock-outs in
 * Ethiopia are not shifted to the previous UTC calendar day.
 */
function stockOutBusinessYmd(reqRow) {
  const raw = reqRow?.movementDate || reqRow?.decidedAt;
  if (!raw) return "";
  return cafeBusinessDateYmd(raw);
}

function stockOutMatchesCalendarDay(reqRow, calendarDateYmd) {
  const cal = String(calendarDateYmd || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cal)) return false;
  const raw = reqRow?.movementDate || reqRow?.decidedAt;
  if (!raw) return false;
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return false;
  const addis = cafeBusinessDateYmd(dt);
  const utc = ymdUtcFromDate(dt);
  return addis === cal || utc === cal;
}

/** Previous day’s On Hand: prefer stored closing when set, else Beginning (BB) (legacy rows). */
function prevPhysicalLights(prevRow) {
  if (!prevRow) return null;
  const c = Number(prevRow.closingOnHand);
  if (Number.isFinite(c)) return c;
  return Number(prevRow.amount) || 0;
}

/**
 * Resolve sales for a day.
 * Prefer explicit salesDay when provided; otherwise legacy:
 * beginning today − prior On Hand (0 when no prior row).
 */
function resolveKitchenBarSalesDay(opening, prevRow, salesDay) {
  if (salesDay != null && salesDay !== "") {
    return round2(Number(salesDay) || 0);
  }
  const prevLights = prevPhysicalLights(prevRow);
  if (prevLights == null) return 0;
  return round2(Number(opening) - prevLights);
}

function computeClosingOnHand(
  opening,
  stockOutSum,
  managementTakenDay,
  prevRow,
  invitationTakenDay = 0,
  salesDay = null,
) {
  const salesToday = resolveKitchenBarSalesDay(opening, prevRow, salesDay);
  const mgmt = Number(managementTakenDay ?? 0);
  const invite = Number(invitationTakenDay ?? 0);
  return Number(opening) + Number(stockOutSum) - salesToday - mgmt - invite;
}

function normalizeCountVariance(raw) {
  const v = String(raw ?? "")
    .trim()
    .toUpperCase();
  if (v === "SHORTAGE" || v === "OVERAGE") return v;
  return "NEUTRAL";
}

function normalizeRoomSourceStation(raw, stationKey) {
  if (normalizeKitchenBarStation(stationKey) !== "ROOM") return "";
  const key = normalizeKitchenBarStation(raw);
  if (key === "KITCHEN" || key === "BAR") return key;
  return "";
}

/** Shortage/overage is info-only — does not change calculated closing On Hand. */

/**
 * Room uses kitchen/bar stock: register room sales and deduct the same qty
 * from the source station's sales that calendar day (reallocation).
 */
async function adjustSourceStationSales(
  client,
  hotelName,
  sourceStationKey,
  itemNameTrimmed,
  calendarDateYmd,
  deltaSales,
) {
  const delta = round2(Number(deltaSales) || 0);
  if (!delta || !sourceStationKey) return;
  const source = await client.kitchenBarBeginning.findFirst({
    where: {
      HotelName: hotelName,
      itemName: String(itemNameTrimmed).trim(),
      calendarDate: String(calendarDateYmd).trim(),
      ...kitchenBarStationPrismaWhere(sourceStationKey),
    },
  });
  if (!source) {
    throw new Error(
      `No ${sourceStationKey === "BAR" ? "Bar" : "Kitchen"} daily count for “${itemNameTrimmed}” on ${calendarDateYmd}. Count that station first, then register Room.`,
    );
  }
  const currentSales =
    source.salesDay != null && Number.isFinite(Number(source.salesDay))
      ? round2(Number(source.salesDay) || 0)
      : 0;
  const nextSales = round2(Math.max(0, currentSales + delta));
  const sum = await sumApprovedStockOutToStation(
    client,
    hotelName,
    sourceStationKey,
    itemNameTrimmed,
    calendarDateYmd,
  );
  const prev = await findPreviousKitchenBarRow(
    client,
    hotelName,
    sourceStationKey,
    itemNameTrimmed,
    calendarDateYmd,
  );
  const closing = round2(
    computeClosingOnHand(
      Number(source.amount),
      sum,
      Number(source.managementTakenDay ?? 0),
      prev,
      Number(source.invitationTakenDay ?? 0),
      nextSales,
    ),
  );
  await client.kitchenBarBeginning.update({
    where: { id: source.id },
    data: {
      salesDay: nextSales,
      stockOutDay: round2(sum),
      closingOnHand: closing,
    },
  });
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

async function findPreviousKitchenBarRow(
  client,
  hotelName,
  stationKey,
  itemNameTrimmed,
  calendarDateYmd,
) {
  const rows = await client.kitchenBarBeginning.findMany({
    where: {
      HotelName: hotelName,
      itemName: String(itemNameTrimmed).trim(),
      calendarDate: { lt: String(calendarDateYmd).trim() },
      ...kitchenBarStationPrismaWhere(stationKey),
    },
    orderBy: { calendarDate: "desc" },
    take: 1,
  });
  return rows[0] ?? null;
}

async function sumApprovedStockOutToStation(
  client,
  hotelName,
  stationKey,
  itemNameTrimmed,
  calendarDateYmd,
) {
  const cal = String(calendarDateYmd).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cal)) return 0;
  // ±1 day UTC window so East-Africa local midnights aren't excluded before match.
  const start = new Date(`${cal}T00:00:00.000Z`);
  start.setUTCDate(start.getUTCDate() - 1);
  const end = new Date(`${cal}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() + 2);
  const requests = await client.stockOutRequest.findMany({
    where: {
      HotelName: hotelName,
      movementType: "STOCK_OUT",
      status: "APPROVED",
      OR: [
        { decidedAt: { gte: start, lt: end } },
        { movementDate: { gte: start, lt: end } },
      ],
    },
  });
  if (requests.length === 0) return 0;
  const itemIds = [...new Set(requests.map((r) => r.itemRegistrationId))];
  const items = await client.itemRegistration.findMany({
    where: { id: { in: itemIds } },
    select: { id: true, name: true },
  });
  const idToName = new Map(
    items.map((i) => [i.id, String(i.name ?? "").trim()]),
  );
  const normItem = String(itemNameTrimmed).trim();
  let sum = 0;
  for (const r of requests) {
    if (!stockOutMatchesCalendarDay(r, cal)) continue;
    if (normalizeKitchenBarStation(r.stakeHolderOrReason) !== stationKey) {
      continue;
    }
    const reqItemName = String(
      idToName.get(r.itemRegistrationId) || r.itemNameSnapshot || "",
    ).toLowerCase();
    if (reqItemName !== normItem.toLowerCase()) {
      continue;
    }
    sum += Number(r.amount) || 0;
  }
  return sum;
}

async function refreshKitchenBarComputedFields(client, row) {
  const stationKey = normalizeKitchenBarStation(row.station);
  const item = String(row.itemName).trim();
  const cal = String(row.calendarDate).trim();
  const sum = await sumApprovedStockOutToStation(
    client,
    row.HotelName,
    stationKey,
    item,
    cal,
  );
  const prev = await findPreviousKitchenBarRow(
    client,
    row.HotelName,
    stationKey,
    item,
    cal,
  );
  const closing = round2(
    computeClosingOnHand(
      Number(row.amount),
      sum,
      Number(row.managementTakenDay ?? 0),
      prev,
      Number(row.invitationTakenDay ?? 0),
      row.salesDay,
    ),
  );
  return client.kitchenBarBeginning.update({
    where: { id: row.id },
    data: {
      station: stationKey,
      stockOutDay: round2(sum),
      closingOnHand: closing,
    },
  });
}

async function reconcileKitchenBarDailyRows(
  client,
  hotelName,
  itemNameTrimmed,
  stakeholderRaw,
  decidedAt,
) {
  const cal = ymdUtcFromDate(decidedAt);
  const stationKey = normalizeKitchenBarStation(stakeholderRaw);
  const rows = await client.kitchenBarBeginning.findMany({
    where: {
      HotelName: hotelName,
      itemName: String(itemNameTrimmed).trim(),
      calendarDate: cal,
      ...kitchenBarStationPrismaWhere(stationKey),
    },
  });
  for (const row of rows) {
    await refreshKitchenBarComputedFields(client, row);
  }
}

function withVoucherDisplay(row) {
  if (!row) return row;
  const n = row.voucherNumber;
  return {
    ...row,
    voucherDisplay:
      n != null && Number(n) > 0 ? formatVoucherNumber(n) : null,
  };
}

function uniquePositiveIds(ids) {
  return [...new Set((ids || []).map((id) => Math.floor(Number(id))).filter((id) => id > 0))];
}

/** One round-trip batch update — avoids Prisma interactive tx timeouts on large queues. */
async function batchUpdatePurchaseRequests(prisma, unique, whereExtra, data) {
  const result = await prisma.purchaseRequest.updateMany({
    where: { id: { in: unique }, ...whereExtra },
    data,
  });
  if (result.count !== unique.length) return null;
  return prisma.purchaseRequest.findMany({ where: { id: { in: unique } } });
}

async function batchUpdateStockOutRequests(prisma, unique, whereExtra, data) {
  const result = await prisma.stockOutRequest.updateMany({
    where: { id: { in: unique }, ...whereExtra },
    data,
  });
  if (result.count !== unique.length) return null;
  return prisma.stockOutRequest.findMany({ where: { id: { in: unique } } });
}

async function batchUpdateItemRegistrations(prisma, unique, whereExtra, data) {
  const result = await prisma.itemRegistration.updateMany({
    where: { id: { in: unique }, ...whereExtra },
    data,
  });
  if (result.count !== unique.length) return null;
  return prisma.itemRegistration.findMany({ where: { id: { in: unique } } });
}

/** Sequential creates inside one tx — parallel create arrays timeout on large serverless batches. */
const LARGE_BATCH_TRANSACTION_OPTS = { timeout: 60_000, maxWait: 15_000 };

async function allocateSharedVoucherForTenant(prisma, context, legacyType) {
  const tenant = tenantScopeFromContext(context);
  const { voucherNumber } = await allocateVoucherNumber(
    prisma,
    tenant,
    legacyType,
    tenantHotelKeysFromContext(context),
  );
  return { tenant, voucherNumber };
}

function assertMovableStockAmount(onHand, requested, reserved = 0) {
  const amt = Number(requested);
  if (!(amt > 0)) throw new Error("Amount must be positive");
  const available = Number(onHand) - Number(reserved || 0);
  if (amt > available) {
    throw new Error("Requested quantity exceeds stock on hand.");
  }
}

/** Pending store drafts already earmark stock — batch + single create must respect them. */
async function pendingStockOutAmountByRegistration(prisma, itemIds) {
  const ids = [...new Set((itemIds || []).map((id) => Math.floor(Number(id))).filter((id) => id > 0))];
  if (!ids.length) return new Map();
  const rows = await prisma.stockOutRequest.groupBy({
    by: ["itemRegistrationId"],
    where: {
      itemRegistrationId: { in: ids },
      status: PENDING_STORE,
    },
    _sum: { amount: true },
  });
  return new Map(
    rows.map((r) => [r.itemRegistrationId, Number(r._sum.amount || 0)]),
  );
}

/** Optional calendar day from store stock-movement forms (DateTime scalar). */
function parseMovementDateInput(value) {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new Error("Movement date is invalid");
  }
  return d;
}

function validateStockOutMovementLines(items, itemById, context, pendingByRegId) {
  const batchSumByRegId = new Map();
  for (const line of items) {
    const regId = Math.floor(Number(line.itemRegistrationId));
    const item = itemById.get(regId);
    if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
      throw new Error("Item not found");
    }
    const amt = Number(line.amount);
    const stakeText = String(line.stakeHolderOrReason ?? "").trim();
    const stakeKey = normalizeKitchenBarStation(stakeText);
    if (stakeKey === "MANAGEMENT") {
      throw new Error(
        "Management stock issue must be recorded from station daily count, not store stock-out.",
      );
    }
    const batchSum = (batchSumByRegId.get(regId) || 0) + amt;
    batchSumByRegId.set(regId, batchSum);
    const reserved = Number(pendingByRegId.get(regId) || 0);
    assertMovableStockAmount(item.amount, batchSum, reserved);
  }
}

/** Sequential interactive tx — avoids serverless timeouts from large parallel create batches. */
async function createStockOutRequestRowsInTransaction(
  prisma,
  items,
  itemById,
  tenant,
  voucherNumber,
  receiptSnap,
  storeUserName,
) {
  return prisma.$transaction(
    async (tx) => {
      const rows = [];
      for (const line of items) {
        const item = itemById.get(line.itemRegistrationId);
        rows.push(
          await tx.stockOutRequest.create({
            data: {
              HotelName: tenant,
              itemRegistrationId: line.itemRegistrationId,
              itemNameSnapshot: String(item?.name ?? "").trim(),
              movementType: String(line.movementType),
              amount: Number(line.amount),
              stakeHolderOrReason: String(line.stakeHolderOrReason ?? "").trim(),
              movementDate: parseMovementDateInput(line.movementDate),
              status: PENDING_STORE,
              voucherNumber,
              requestedByUserName: storeUserName,
              ...receiptSnap,
            },
          }),
        );
      }
      return rows;
    },
    LARGE_BATCH_TRANSACTION_OPTS,
  );
}

async function createPurchaseRequestRowsInTransaction(
  prisma,
  items,
  tenant,
  voucherNumber,
  receiptSnap,
  storeUserName,
) {
  return prisma.$transaction(
    async (tx) => {
      const rows = [];
      for (const line of items) {
        rows.push(
          await tx.purchaseRequest.create({
            data: {
              HotelName: tenant,
              itemName: String(line.itemName).trim(),
              quantity: line.quantity,
              measuredBy: line.measuredBy,
              entranceDate: line.entranceDate ?? new Date(),
              notes: line.notes ?? "",
              estimatedUnitPrice: line.estimatedUnitPrice ?? 0,
              supplierName: line.supplierName ?? "",
              supplierPhone: line.supplierPhone ?? "",
              category: line.category ?? "Others",
              purchaseWithVat: isVatEnabled(line.purchaseWithVat),
              status: PENDING_STORE,
              storeUserName,
              voucherNumber,
              ...receiptSnap,
            },
          }),
        );
      }
      return rows;
    },
    LARGE_BATCH_TRANSACTION_OPTS,
  );
}

async function createItemRegistrationRowsInTransaction(
  prisma,
  items,
  tenant,
  voucherNumber,
  receiptSnap,
  approvalStatus,
  storeUserName,
) {
  return prisma.$transaction(
    async (tx) => {
      const rows = [];
      for (const line of items) {
        rows.push(
          await tx.itemRegistration.create({
            data: {
              name: line.name,
              imageUrl: line.imageUrl,
              category: line.category,
              amount: line.amount,
              measuredBy: line.measuredBy,
              unitPrice: line.unitPrice,
              registrationDate: line.registrationDate,
              expireDate: line.expireDate,
              supplierName: line.supplierName,
              supplierPhone: line.supplierPhone,
              Address: line.Address,
              purchaseWithVat: isVatEnabled(line.purchaseWithVat),
              supplierTinNumber: String(line.supplierTinNumber ?? "").trim(),
              paidAmount: line.paidAmount,
              HotelName: tenant,
              voucherNumber,
              purchaseRequestId: line.purchaseRequestId ?? null,
              approvalStatus,
              statusBy:
                approvalStatus === PENDING_STORE
                  ? String(storeUserName ?? "").trim()
                  : undefined,
              ...receiptSnap,
            },
          }),
        );
      }
      return rows;
    },
    LARGE_BATCH_TRANSACTION_OPTS,
  );
}

/** Fresh bazaar: fully stocked out to Kitchen/Bar (or received by Kitchen/Bar). Staff is never fresh bazaar. */
function stockOutMovementDepartmentCode(reqRow) {
  const requested = normalizeDepartmentCode(
    String(reqRow.requestedByDepartment ?? "").trim(),
  );
  if (requested) return requested;
  const stake = String(reqRow.stakeHolderOrReason ?? "").trim().toLowerCase();
  if (!stake) return "";
  if (stake === "kitchen") return "KITCHEN";
  if (stake === "barista" || stake === "bar") return "BAR";
  if (stake === "staff") return "STAFF";
  return "";
}

function isStaffFreshBazaarExcluded(item, reqRow) {
  const name = String(item?.name ?? "").toLowerCase();
  if (/\(staff\)/.test(name)) return true;
  const dest = stockOutMovementDepartmentCode(reqRow);
  return dest === "STAFF";
}

function isFreshBazaarEligibleStockOut(item, reqRow) {
  if (String(reqRow.movementType) !== "STOCK_OUT") return false;
  if (isStaffFreshBazaarExcluded(item, reqRow)) return false;
  const dest = stockOutMovementDepartmentCode(reqRow);
  if (dest === "KITCHEN" || dest === "BAR") return true;
  const recv = normalizeDepartmentCode(String(item.receivedByDepartment ?? ""));
  return recv === "KITCHEN" || recv === "BAR";
}

async function archiveFreshBazaarOnFullKitchenStockOut(tx, item, reqRow) {
  if (!isFreshBazaarEligibleStockOut(item, reqRow)) return;
  // Current request is not APPROVED yet; remaining qty + prior approved = original registered.
  const prior = await tx.stockOutRequest.aggregate({
    where: {
      itemRegistrationId: item.id,
      status: "APPROVED",
      id: { not: reqRow.id },
    },
    _sum: { amount: true },
  });
  const registeredAmount =
    (Number(item.amount) || 0) + (Number(prior._sum.amount) || 0);
  const paidAmount = Number(item.paidAmount) || 0;
  const registrationDate =
    item.registrationDate != null ? new Date(item.registrationDate) : null;
  const recv = normalizeDepartmentCode(String(item.receivedByDepartment ?? ""));
  const dest = stockOutMovementDepartmentCode(reqRow);
  // Prefer receive dept when kitchen/bar; otherwise kitchen/bar destination (fresh bazaar path).
  const receivedByDepartment =
    recv === "KITCHEN" || recv === "BAR"
      ? recv
      : dest === "KITCHEN" || dest === "BAR"
        ? dest
        : recv || dest || "KITCHEN";
  await tx.freshBazaar.upsert({
    where: { itemRegistrationId: item.id },
    create: {
      HotelName: reqRow.HotelName,
      itemRegistrationId: item.id,
      stockOutRequestId: reqRow.id,
      name: item.name,
      imageUrl: String(item.imageUrl ?? "").trim(),
      category: String(item.category ?? "").trim(),
      amount: registeredAmount,
      measuredBy: item.measuredBy,
      unitPrice: Number(item.unitPrice) || 0,
      purchaseWithVat: isVatEnabled(item.purchaseWithVat),
      paidAmount,
      supplierName: item.supplierName,
      supplierPhone: item.supplierPhone,
      Address: item.Address,
      supplierTinNumber: String(item.supplierTinNumber ?? "").trim(),
      receivedByDepartment,
      registrationDate,
    },
    update: {
      stockOutRequestId: reqRow.id,
      amount: registeredAmount,
      unitPrice: Number(item.unitPrice) || 0,
      purchaseWithVat: isVatEnabled(item.purchaseWithVat),
      paidAmount,
      measuredBy: item.measuredBy,
      receivedByDepartment,
      registrationDate,
    },
  });
}

async function applyStockOutToInventory(tx, reqRow, actorName) {
  const item = await tx.itemRegistration.findUnique({
    where: { id: reqRow.itemRegistrationId },
  });
  if (!item || item.HotelName !== reqRow.HotelName) {
    throw new Error("Source stock row missing");
  }
  assertMovableStockAmount(item.amount, reqRow.amount);
  const newAmount = Number(item.amount) - Number(reqRow.amount);
  const statusLabel =
    reqRow.movementType === "STOCK_OUT"
      ? "Stock Out"
      : reqRow.movementType === "WASTAGE"
        ? "Wastage"
        : "Returned to Supplier";
  const decidedNow = new Date();
  const actionDate =
    reqRow.movementDate != null ? new Date(reqRow.movementDate) : decidedNow;
  await tx.itemStatus.create({
    data: {
      name: item.name,
      imageUrl: item.imageUrl,
      category: item.category,
      amount: reqRow.amount,
      measuredBy: item.measuredBy,
      unitPrice: item.unitPrice,
      actionDate,
      supplierName: item.supplierName,
      supplierPhone: item.supplierPhone,
      Address: item.Address,
      purchaseWithVat: isVatEnabled(item.purchaseWithVat),
      supplierTinNumber: String(item.supplierTinNumber ?? "").trim(),
      paidAmount: item.paidAmount,
      status: statusLabel,
      statusBy: actorName,
      HotelName: reqRow.HotelName,
      voucherNumber: reqRow.voucherNumber ?? null,
      stockOutRequestId: reqRow.id,
    },
  });
  if (newAmount === 0) {
    await archiveFreshBazaarOnFullKitchenStockOut(tx, item, reqRow);
    await tx.itemRegistration.delete({ where: { id: item.id } });
  } else {
    await tx.itemRegistration.update({
      where: { id: item.id },
      data: { amount: newAmount },
    });
  }
  if (reqRow.movementType === "STOCK_OUT") {
    const businessDay =
      reqRow.movementDate != null
        ? new Date(reqRow.movementDate)
        : decidedNow;
    await reconcileKitchenBarDailyRows(
      tx,
      reqRow.HotelName,
      String(item.name).trim(),
      reqRow.stakeHolderOrReason,
      businessDay,
    );
    const stationKey = normalizeKitchenBarStation(reqRow.stakeHolderOrReason);
    if (isRecipeStationKey(stationKey)) {
      await creditStationIngredientStock(tx, {
        hotelName: reqRow.HotelName,
        hotelKeys: [reqRow.HotelName],
        stationKey,
        itemName: String(item.name).trim(),
        amount: reqRow.amount,
        measuredBy: item.measuredBy,
        unitPrice: item.unitPrice,
        normalizeStation: normalizeKitchenBarStation,
      });
    }
  }
  return decidedNow;
}

async function enrichStockOutRequestsWithPricing(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const regIds = [...new Set(rows.map((r) => r.itemRegistrationId))];
  const [statuses, regs, freshArchives] = await Promise.all([
    prisma.itemStatus.findMany({
      where: { stockOutRequestId: { in: ids } },
      select: {
        stockOutRequestId: true,
        unitPrice: true,
        purchaseWithVat: true,
        measuredBy: true,
      },
    }),
    prisma.itemRegistration.findMany({
      where: { id: { in: regIds } },
      select: {
        id: true,
        unitPrice: true,
        purchaseWithVat: true,
        measuredBy: true,
      },
    }),
    prisma.freshBazaar.findMany({
      where: { itemRegistrationId: { in: regIds } },
      select: {
        itemRegistrationId: true,
        unitPrice: true,
        purchaseWithVat: true,
        measuredBy: true,
        name: true,
        imageUrl: true,
        category: true,
        supplierName: true,
        supplierPhone: true,
        Address: true,
        supplierTinNumber: true,
      },
    }),
  ]);
  const statusByReqId = new Map(
    statuses.map((s) => [s.stockOutRequestId, s]),
  );
  const regById = new Map(regs.map((r) => [r.id, r]));
  const freshByRegId = new Map(
    freshArchives.map((f) => [f.itemRegistrationId, f]),
  );
  return rows.map((row) => {
    const reg = regById.get(row.itemRegistrationId);
    const status = statusByReqId.get(row.id);
    let unitPriceSnapshot =
      row.unitPriceSnapshot != null ? Number(row.unitPriceSnapshot) : null;
    let purchaseWithVatSnapshot =
      row.purchaseWithVatSnapshot != null
        ? Boolean(row.purchaseWithVatSnapshot)
        : null;
    let measuredBySnapshot =
      row.measuredBySnapshot != null
        ? String(row.measuredBySnapshot).trim()
        : null;
    if (unitPriceSnapshot == null && reg) {
      unitPriceSnapshot = Number(reg.unitPrice) || 0;
      if (purchaseWithVatSnapshot == null) {
        purchaseWithVatSnapshot = isVatEnabled(reg.purchaseWithVat);
      }
      if (!measuredBySnapshot) {
        measuredBySnapshot = String(reg.measuredBy ?? "").trim() || "units";
      }
    }
    if (unitPriceSnapshot == null && status) {
      unitPriceSnapshot = Number(status.unitPrice) || 0;
      if (purchaseWithVatSnapshot == null) {
        purchaseWithVatSnapshot = isVatEnabled(status.purchaseWithVat);
      }
      if (!measuredBySnapshot) {
        measuredBySnapshot = String(status.measuredBy ?? "").trim() || "units";
      }
    }
    const fresh = freshByRegId.get(row.itemRegistrationId);
    if (unitPriceSnapshot == null && fresh) {
      unitPriceSnapshot = Number(fresh.unitPrice) || 0;
      if (purchaseWithVatSnapshot == null) {
        purchaseWithVatSnapshot = isVatEnabled(fresh.purchaseWithVat);
      }
      if (!measuredBySnapshot) {
        measuredBySnapshot = String(fresh.measuredBy ?? "").trim() || "units";
      }
    }
    if (unitPriceSnapshot == null) unitPriceSnapshot = 0;
    if (purchaseWithVatSnapshot == null) purchaseWithVatSnapshot = false;
    if (!measuredBySnapshot) measuredBySnapshot = "units";
    return {
      ...row,
      unitPriceSnapshot,
      purchaseWithVatSnapshot,
      measuredBySnapshot,
    };
  });
}

const lodgingResolvers = createLodgingResolvers({
  prisma,
  tenantScopeFromContext,
  tenantHotelReadWhere,
  tenantHotelReadMatches,
  assertRole,
  assertAdminOrManager,
  assertAuthenticated,
});

const hrResolvers = createHrResolvers({
  prisma,
  tenantScopeFromContext,
  tenantHotelReadWhere,
  tenantHotelReadMatches,
  assertRole,
  assertAdminOrManager,
  assertAuthenticated,
});

const hrPhaseBResolvers = createHrPhaseBResolvers({
  prisma,
  tenantScopeFromContext,
  assertRole,
  assertAdminOrManager,
  assertAuthenticated,
  tenantHotelReadMatches,
});

const atsResolvers = createAtsResolvers({
  prisma,
  tenantScopeFromContext,
  assertRole,
});

const hrChatResolvers = createHrChatResolvers({
  prisma,
  tenantScopeFromContext,
  tenantHotelReadWhere,
  tenantHotelReadMatches,
  assertRole,
  assertAdminOrManager,
  assertAuthenticated,
});

const crystalNameResolvers = createCrystalNameResolvers({
  prisma,
  assertAuthenticated,
  assertRole,
  tenantScopeFromContext,
});

const waiterOrderingResolvers = createWaiterOrderingResolvers({
  prisma,
  assertAdminOrManager,
  tenantScopeFromContext,
  tenantHotelReadMatches,
  resolveTenantSubscription,
  parseModulesJson,
  parseCafeOrderMode,
  initialCafeOrderModeHistory,
  loadGraphqlTenantSubscription,
  loadAuthUserFromDb,
  enrichContextUser,
  roleIsOneOf,
  loadTenantCafeOrderMode,
  isRoomServiceTableNo,
});

const resolvers = {
  JSON: GraphQLJSON,
  DateTime: DateTimeResolver,
  KitchenBarMonthlySnapshot: {
    periodFrom: (p) => periodBoundsFromSnapshotMonthPeriod(p.monthPeriod).from,
    periodTo: (p) => periodBoundsFromSnapshotMonthPeriod(p.monthPeriod).to,
  },
  HrPayslip: {
    ...(hrResolvers.HrPayslip || {}),
  },
  HrEmployee: {
    ...(hrResolvers.HrEmployee || {}),
  },
  HrLeaveRequest: {
    ...(hrResolvers.HrLeaveRequest || {}),
  },
  HrOtpResetRequest: {
    ...(hrResolvers.HrOtpResetRequest || {}),
  },
  HrManagerPendingAction: {
    ...(hrResolvers.HrManagerPendingAction || {}),
  },
  CrystalName: {
    ...(crystalNameResolvers.CrystalName || {}),
  },
  CrystalNameProposal: {
    ...(crystalNameResolvers.CrystalNameProposal || {}),
  },
  DepartmentLeader: {
    departmentLabel: (p) => departmentLabel(p.department),
  },
  PurchaseRequest: {
    voucherDisplay: (p) =>
      p.voucherNumber != null && Number(p.voucherNumber) > 0
        ? formatVoucherNumber(p.voucherNumber)
        : null,
    requestedByDepartmentLabel: (p) => departmentLabel(p.requestedByDepartment),
  },
  ItemRegistration: {
    voucherDisplay: (p) =>
      p.voucherNumber != null && Number(p.voucherNumber) > 0
        ? formatVoucherNumber(p.voucherNumber)
        : null,
  },
  ItemStatus: {
    voucherDisplay: (p) =>
      p.voucherNumber != null && Number(p.voucherNumber) > 0
        ? formatVoucherNumber(p.voucherNumber)
        : null,
  },
  StockOutRequest: {
    voucherDisplay: (p) =>
      p.voucherNumber != null && Number(p.voucherNumber) > 0
        ? formatVoucherNumber(p.voucherNumber)
        : null,
    requestedByDepartmentLabel: (p) => departmentLabel(p.requestedByDepartment),
    itemName: async (parent, _, { prisma }) => {
      const snap = String(parent.itemNameSnapshot ?? "").trim();
      if (snap) return snap;
      const reg = await prisma.itemRegistration.findUnique({
        where: { id: parent.itemRegistrationId },
      });
      return reg?.name != null && String(reg.name).trim() !== ""
        ? String(reg.name).trim()
        : "";
    },
  },
  Query: {
    ...lodgingResolvers.Query,
    ...hrResolvers.Query,
    ...hrPhaseBResolvers.Query,
    ...atsResolvers.Query,
    ...hrChatResolvers.Query,
    ...crystalNameResolvers.Query,
    ...waiterOrderingResolvers.Query,
    ...waiterPortalResolvers.Query,
    ...guestResolvers.Query,
    ...employeeResolvers.Query,
    ...empChatResolvers.Query,
    ...ownerResolvers.Query,
    ...apexResolvers.Query,
    users: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.user.findMany({
        where: sameOrganizationWhere(context),
      });
    },
    items: async (_, __, context) => {
      const authCtx = await resolveAuthContext(context, prisma);
      if (!authCtx) throw new Error("Not Authenticated");
      return await prisma.item.findMany({
        where: tenantHotelReadWhere(authCtx),
      });
    },
    orders: async (_, __, context) => {
      const authCtx = await resolveAuthContext(context, prisma);
      if (!authCtx) throw new Error("Not Authenticated");
      return await prisma.order.findMany({
        where: tenantHotelReadWhere(authCtx),
      });
    },
    todayOrders: async (_, __, context) => {
      const authCtx = await resolveAuthContext(context, prisma);
      if (!authCtx) throw new Error("Not Authenticated");
      // Midnight in Addis Ababa (UTC+3, no daylight saving).
      const ymd = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Africa/Addis_Ababa",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
      return await prisma.order.findMany({
        where: {
          AND: [
            tenantHotelReadWhere(authCtx),
            { createdAt: { gte: new Date(`${ymd}T00:00:00+03:00`) } },
          ],
        },
      });
    },
    me: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.user.findUnique({
        where: { id: context.user.userId },
        select: {
          id: true,
          UserName: true,
          Role: true,
          HotelName: true,
          LogoUrl: true,
          tinNumber: true,
        },
      });
    },
    waiters: async (_, __, context) => {
      const authCtx = await resolveAuthContext(context, prisma);
      if (!authCtx) throw new Error("Not Authenticated");
      return await prisma.waiter.findMany({
        where: tenantHotelReadWhere(authCtx),
      });
    },
    tables: async (_, __, context) => {
      const authCtx = await resolveAuthContext(context, prisma);
      if (!authCtx) throw new Error("Not Authenticated");
      return await prisma.table.findMany({
        where: tenantHotelReadWhere(authCtx),
      });
    },
    cashouts: async (_, __, context) => {
      if (!context.user) {
        throw new Error("Not Authenticated");
      }

      try {
        const whereClause = tenantHotelReadWhere(context);

        const results = await prisma.cashouts.findMany({
          where: whereClause,
        });

        return results;
      } catch (error) {
        throw error;
      }
    },
    creditLevel: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.creditLevel.findMany({
        where: tenantHotelReadWhere(context),
      });
    },
    pityCash: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.pityCash.findMany({
        where: tenantHotelReadWhere(context),
      });
    },
    CreditRegistration: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const rows = await prisma.creditRegistration.findMany({
        where: tenantHotelReadWhere(context),
      });
      const role = String(context.user.Role || "");
      if (role === "Cashier") {
        return rows.filter((r) => {
          const s = String(r.approvalStatus || "").trim().toUpperCase();
          return !s || s === "AUTHORIZED";
        });
      }
      return rows;
    },
    ItemRegistration: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      // Prefer TIN-only scope so shared brand names never leak another hotel's stock.
      await remapModelHotelNameDisplayToTin(prisma, "itemRegistration", context);
      const tenantWhere = tenantRegistryReadWhere(context);
      const role = String(context.user.Role || "");
      const where =
        role === "Store"
          ? { AND: [tenantWhere, itemRegistrationStoreReadWhere()] }
          : tenantWhere;
      const rows = await prisma.itemRegistration.findMany({
        where,
        orderBy: [{ registrationDate: "asc" }, { id: "asc" }],
      });
      if (rows.length === 0) return rows;
      // Reconstruct each line's ORIGINALLY-registered quantity by adding back only the
      // stock movements that actually decremented THIS specific registration row.
      // Stock-out/wastage/return is applied via an approved StockOutRequest, which both
      // creates an ItemStatus row and decrements ItemRegistration.amount for the exact
      // itemRegistrationId it targets. Attributing deductions by that id (instead of the
      // previous name/price/supplier identity key) is precise: the old heuristic summed
      // every same-identity movement and broadcast it onto each matching registration,
      // inflating `registeredAmount` -> `registeredValue`/owed and mislabeling fully-paid
      // lines as "on credit" whenever an item was registered more than once. Computing it
      // per-row here also self-corrects every previously mislabeled record at read time.
      const regIds = rows.map((r) => r.id);
      const appliedMovements = await prisma.stockOutRequest.groupBy({
        by: ["itemRegistrationId"],
        where: {
          itemRegistrationId: { in: regIds },
          status: "APPROVED",
        },
        _sum: { amount: true },
      });
      const deductedByRegId = new Map(
        appliedMovements.map((m) => [
          m.itemRegistrationId,
          Number(m._sum.amount || 0),
        ]),
      );
      return rows.map((r) => {
        const deducted = deductedByRegId.get(r.id) || 0;
        const registeredAmount = Number(r.amount) + deducted;
        const registeredValue = computeInventoryTotalETB({
          amount: registeredAmount,
          unitPrice: r.unitPrice,
          purchaseWithVat: r.purchaseWithVat,
        });
        return withVoucherDisplay({
          ...r,
          registeredAmount,
          registeredValue,
        });
      });
    },
    ItemStatus: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const rows = await prisma.itemStatus.findMany({
        where: tenantHotelReadWhere(context),
        orderBy: { actionDate: "desc" },
      });
      return rows.map(withVoucherDisplay);
    },
    stationIngredientStocks: async (_, __, context) => {
      // Cashier/kitchen need on-hand to block orders when Cafe+Inventory are both on.
      assertRole(context, [
        "Admin",
        "Manager",
        "Cashier",
        "HotelCashier",
        "Kitchen",
        "Chef",
        "Barista",
        "Bar",
        "Store",
        "CostControl",
      ]);
      const scope = tenantHotelReadWhere(context);
      const keys = tenantHotelKeysFromContext(context);
      for (const hotel of keys) {
        try {
          await ensureStationIngredientStockSeeded(
            prisma,
            hotel,
            normalizeKitchenBarStation,
          );
        } catch (err) {
          console.warn(
            "[atrio] Station stock seed failed:",
            err?.message || err,
          );
        }
      }
      return prisma.stationIngredientStock.findMany({
        where: scope,
        orderBy: [{ station: "asc" }, { itemName: "asc" }],
      });
    },
    recipeStockConsumptions: async (_, { from, to }, context) => {
      assertAdminOrManager(context);
      const where = { ...tenantHotelReadWhere(context) };
      if (from || to) {
        where.createdAt = {};
        if (from) where.createdAt.gte = new Date(from);
        if (to) where.createdAt.lte = new Date(to);
      }
      return prisma.recipeStockConsumption.findMany({
        where,
        orderBy: { createdAt: "desc" },
      });
    },
    costControllerProfiles: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.costControllerProfile.findMany({
        where: tenantRegistryReadWhere(context),
        orderBy: { createdAt: "asc" },
      });
    },
    departmentLeaders: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      await remapDepartmentLeadersDisplayToTin(prisma, context);
      const where = tenantRegistryReadWhere(context);
      const scopedHotels = await prisma.departmentLeader.findMany({
        where,
        select: { HotelName: true },
        distinct: ["HotelName"],
      });
      for (const row of scopedHotels) {
        await migrateLegacyHouseKeepingDepartmentLeaders(prisma, row.HotelName);
      }
      return await prisma.departmentLeader.findMany({
        where,
        orderBy: { department: "asc" },
      });
    },
    tenantHotelContact: async (_, __, context) => {
      assertRole(context, ["Manager", "Admin", "Reception"]);
      const tin = tenantScopeFromContext(context);
      if (!tin) throw new Error("Tenant scope required");
      let account = await prisma.tenant_account.findUnique({
        where: { tinNumber: tin },
      });
      if (!account) {
        const user = await prisma.user.findFirst({
          where: { tinNumber: tin },
          select: { HotelName: true, LogoUrl: true, modules: true, businessType: true },
        });
        account = await prisma.tenant_account.create({
          data: {
            tinNumber: tin,
            hotelDisplayName: String(user?.HotelName || tin).trim() || tin,
            logoUrl: user?.LogoUrl || null,
            modules: user?.modules ?? undefined,
            businessType: user?.businessType || null,
            hotelPhone: "",
            hotelPhoneSecondary: "",
          },
        });
      }
      return {
        tinNumber: account.tinNumber,
        hotelPhone: String(account.hotelPhone ?? ""),
        hotelPhoneSecondary: String(account.hotelPhoneSecondary ?? ""),
        hotelDisplayName: account.hotelDisplayName,
      };
    },
    purchaseRequests: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      await remapModelHotelNameDisplayToTin(prisma, "purchaseRequest", context);
      const rows = await prisma.purchaseRequest.findMany({
        where: tenantRegistryReadWhere(context),
        orderBy: { createdAt: "asc" },
      });
      return rows.map(withVoucherDisplay);
    },
    stockOutRequests: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      await remapModelHotelNameDisplayToTin(prisma, "stockOutRequest", context);
      const rows = await prisma.stockOutRequest.findMany({
        where: tenantRegistryReadWhere(context),
        orderBy: { createdAt: "asc" },
      });
      const enriched = await enrichStockOutRequestsWithPricing(rows);
      return enriched.map((r) =>
        withVoucherDisplay({
          ...r,
          status: normalizeStockOutStatus(r.status),
        }),
      );
    },
    freshBazaarArchives: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const rows = await prisma.freshBazaar.findMany({
        where: tenantHotelReadWhere(context),
        orderBy: { archivedAt: "desc" },
      });
      if (!rows.length) return rows;

      const regIds = [
        ...new Set(rows.map((r) => r.itemRegistrationId).filter(Boolean)),
      ];
      const archiveReqIds = rows
        .map((r) => r.stockOutRequestId)
        .filter((id) => id != null && Number(id) > 0);

      const approvedMoves = regIds.length
        ? await prisma.stockOutRequest.findMany({
            where: {
              itemRegistrationId: { in: regIds },
              status: "APPROVED",
            },
            select: {
              id: true,
              itemRegistrationId: true,
              amount: true,
            },
          })
        : [];

      const allReqIds = [
        ...new Set([
          ...archiveReqIds,
          ...approvedMoves.map((m) => m.id),
        ].filter(Boolean)),
      ];
      const allStatuses = allReqIds.length
        ? await prisma.itemStatus.findMany({
            where: { stockOutRequestId: { in: allReqIds } },
            select: {
              stockOutRequestId: true,
              paidAmount: true,
              actionDate: true,
              amount: true,
            },
            orderBy: { id: "asc" },
          })
        : [];

      const qtyByRegId = new Map();
      const reqToReg = new Map();
      for (const m of approvedMoves) {
        qtyByRegId.set(
          m.itemRegistrationId,
          (qtyByRegId.get(m.itemRegistrationId) || 0) + (Number(m.amount) || 0),
        );
        reqToReg.set(m.id, m.itemRegistrationId);
      }
      for (const r of rows) {
        if (r.stockOutRequestId) {
          reqToReg.set(r.stockOutRequestId, r.itemRegistrationId);
        }
      }

      const statusQtyByReg = new Map();
      const statusPaidByReg = new Map();
      const statusDateByReg = new Map();
      const statusByReqId = new Map();
      for (const s of allStatuses) {
        if (
          s.stockOutRequestId != null &&
          !statusByReqId.has(s.stockOutRequestId)
        ) {
          statusByReqId.set(s.stockOutRequestId, s);
        }
        const regId = reqToReg.get(s.stockOutRequestId);
        if (!regId) continue;
        statusQtyByReg.set(
          regId,
          (statusQtyByReg.get(regId) || 0) + (Number(s.amount) || 0),
        );
        // Latest status paid amount wins (registration paidAmount is duplicated on each movement).
        statusPaidByReg.set(regId, Number(s.paidAmount) || 0);
        if (
          s.actionDate &&
          (!statusDateByReg.has(regId) ||
            new Date(s.actionDate) < new Date(statusDateByReg.get(regId)))
        ) {
          statusDateByReg.set(regId, s.actionDate);
        }
      }

      const enriched = rows.map((r) => {
        let amount = Number(r.amount) || 0;
        let paidAmount = Number(r.paidAmount) || 0;
        let registrationDate = r.registrationDate;
        if (!(amount > 0)) {
          amount =
            qtyByRegId.get(r.itemRegistrationId) ||
            statusQtyByReg.get(r.itemRegistrationId) ||
            0;
        }
        if (!(paidAmount > 0)) {
          paidAmount = statusPaidByReg.get(r.itemRegistrationId) || 0;
          if (!(paidAmount > 0) && r.stockOutRequestId) {
            const st = statusByReqId.get(r.stockOutRequestId);
            paidAmount = Number(st?.paidAmount) || 0;
          }
        }
        if (registrationDate == null) {
          registrationDate =
            statusDateByReg.get(r.itemRegistrationId) ||
            (r.stockOutRequestId
              ? statusByReqId.get(r.stockOutRequestId)?.actionDate
              : null) ||
            r.archivedAt ||
            null;
        }
        return { ...r, amount, paidAmount, registrationDate };
      });

      const toPersist = enriched.filter((r, i) => {
        const orig = rows[i];
        return (
          (Number(orig.amount) || 0) !== (Number(r.amount) || 0) ||
          (Number(orig.paidAmount) || 0) !== (Number(r.paidAmount) || 0) ||
          (orig.registrationDate == null && r.registrationDate != null)
        );
      });
      if (toPersist.length) {
        await Promise.all(
          toPersist.map((r) =>
            prisma.freshBazaar
              .update({
                where: { id: r.id },
                data: {
                  amount: Number(r.amount) || 0,
                  paidAmount: Number(r.paidAmount) || 0,
                  registrationDate: r.registrationDate ?? null,
                },
              })
              .catch(() => null),
          ),
        );
      }

      return enriched;
    },
    kitchenBarBeginnings: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.kitchenBarBeginning.findMany({
        where: tenantHotelReadWhere(context),
        orderBy: [{ calendarDate: "asc" }, { id: "asc" }],
      });
    },

    kitchenBarRollupSnapshots: async (_, { fromYmd, toYmd }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const { rangeKey } = normalizeRollupRangeYmd(fromYmd, toYmd);
      return await prisma.kitchenBarMonthlySnapshot.findMany({
        where: {
          ...tenantHotelReadWhere(context),
          monthPeriod: rangeKey,
        },
        orderBy: [{ station: "asc" }, { itemName: "asc" }],
      });
    },

    hotelCreditCompanies: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertNotHotelStoreForCreditReports(context);
      return await prisma.hotelCreditCompany.findMany({
        where: tenantHotelReadWhere(context),
        orderBy: { createdAt: "desc" },
      });
    },

    hotelCorporateCreditTiers: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertNotHotelStoreForCreditReports(context);
      return await prisma.hotelCorporateCreditTier.findMany({
        where: tenantHotelReadWhere(context),
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      });
    },

    hotelCreditParties: async (_, { companyId }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertNotHotelStoreForCreditReports(context);
      const id = Number(companyId);
      const company = await prisma.hotelCreditCompany.findUnique({
        where: { id },
      });
      if (!company || !tenantHotelReadMatches(context, company.HotelName)) {
        throw new Error("Company not found");
      }
      return await prisma.hotelCreditParty.findMany({
        where: { companyId: id, HotelName: company.HotelName },
        orderBy: { createdAt: "desc" },
      });
    },

    hotelCreditConsumptions: async (_, { from, to }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertNotHotelStoreForCreditReports(context);
      const fromD = new Date(from);
      const toD = new Date(to);
      return await prisma.hotelCreditConsumption.findMany({
        where: {
          ...tenantHotelReadWhere(context),
          occurredAt: { gte: fromD, lte: toD },
        },
        orderBy: { occurredAt: "desc" },
      });
    },

    tenantFeedbackInbox: async (_, { limit }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const thread = await getOrCreateFeedbackThread(context);
      const take = Math.min(Math.max(Number(limit) || 80, 1), 200);

      const messagesDesc = await prisma.tenant_feedback_message.findMany({
        where: { threadId: thread.id },
        orderBy: { createdAt: "desc" },
        take,
      });
      const messages = messagesDesc.reverse();

      const unreadFromApex = await prisma.tenant_feedback_message.count({
        where: {
          threadId: thread.id,
          senderSide: "apex",
          readByTenant: false,
        },
      });

      return {
        threadId: thread.id,
        unreadFromApex,
        messages,
      };
    },

    tenantSubscription: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const dbUser = await prisma.user.findUnique({
        where: { id: context.user.userId },
      });
      if (!dbUser) throw new Error("User not found");
      return loadGraphqlTenantSubscription(prisma, dbUser);
    },

    signupPricingPreview: async (_, { businessType, modules }) => {
      const list = parseModulesJson(modules);
      const fees = await resolveSignupPricing(businessType, list);
      return {
        setupFeeETB: fees.setupFeeETB,
        quarterlyFeeETB: fees.quarterlyFeeETB,
        source: fees.source,
      };
    },

    signupRegistrationStatus: async (_, { username }) => {
      const userNameNorm = String(username || "").trim();
      if (!userNameNorm) throw new Error("Username is required");

      const user = await prisma.user.findUnique({
        where: { UserName: userNameNorm },
      });
      if (!user || !["Admin", "Manager"].includes(String(user.Role || ""))) {
        throw new Error("Registration not found for that username");
      }

      return buildSignupRegistrationStatus(prisma, user);
    },

    salesAgents: async (_, { activeOnly }) => {
      if (activeOnly == null) return listActiveSalesAgents(prisma);
      return listSalesAgents({ activeOnly: Boolean(activeOnly) });
    },
  },
  Mutation: {
    CreateAdmin: async (
      _,
      {
        UserName,
        Password,
        Role,
        HotelName,
        LogoUrl,
        tinNumber,
        businessType,
        modules,
        setupFeeETB,
        quarterlyFeeETB,
        paymentChannel,
        paymentTransactionRef,
        cafeOrderMode,
        salesAgentId,
      },
    ) => {
      const userNameNorm = String(UserName).trim();
      const existingUsername = await prisma.user.findUnique({
        where: { UserName: userNameNorm },
      });
      if (existingUsername) {
        throw new Error("User already exists");
      }

      const resolvedTin = await allocateUniqueTinNumber(
        prisma,
        tinNumber || "",
      );

      let modulesJson = modules;
      if (modulesJson == null || modulesJson === "") {
        modulesJson = [];
      } else if (typeof modulesJson === "string") {
        try {
          modulesJson = JSON.parse(modulesJson);
        } catch {
          modulesJson = [];
        }
      }
      if (!Array.isArray(modulesJson)) {
        modulesJson = [];
      }

      const hashedPassword = await bcrypt.hash(Password, 12);
      const now = new Date();
      const effectiveFees = await resolveSignupPricing(
        businessType || null,
        modulesJson,
      );
      const setupNum = effectiveFees.setupFeeETB;
      const quarterlyNum = effectiveFees.quarterlyFeeETB;
      const billingApplies = quarterlyFeeApplies(quarterlyNum);
      const needsPaymentApproval = billingApplies && setupNum > 0;
      if (
        needsPaymentApproval &&
        (!paymentChannel ||
          !paymentTransactionRef ||
          String(paymentTransactionRef).trim().length < 4)
      ) {
        throw new Error(
          "Setup fee payment channel and transaction reference are required",
        );
      }

      const created = await prisma.user.create({
        data: {
          UserName: userNameNorm,
          Password: hashedPassword,
          Role,
          HotelName: HotelName.trim(),
          LogoUrl,
          tinNumber: resolvedTin,
          businessType: businessType || null,
          modules: modulesJson,
          setupFeeETB: setupNum,
          quarterlyFeeETB: quarterlyNum,
          pricingRuleId: effectiveFees.pricingRuleId,
          feesManuallySet: false,
          paymentChannel: paymentChannel
            ? String(paymentChannel).trim()
            : null,
          paymentTransactionRef: paymentTransactionRef
            ? String(paymentTransactionRef).trim()
            : null,
          setupFeeApproved: !needsPaymentApproval,
          subscriptionPaymentApproved: !needsPaymentApproval,
          billingHold: false,
          isIllustrationTenant: false,
          paidQuartersCount:
            billingApplies && !needsPaymentApproval ? 1 : 0,
          billingStartedAt:
            billingApplies && !needsPaymentApproval ? now : null,
          subscriptionPaidUntil:
            billingApplies && !needsPaymentApproval
              ? computeSubscriptionPaidUntil(now, 1, businessType || null)
              : null,
        },
      });

      if (
        needsPaymentApproval &&
        paymentChannel &&
        paymentTransactionRef &&
        String(paymentTransactionRef).trim() !== ""
      ) {
        await createPaymentSubmission(prisma, {
          tinNumber: resolvedTin,
          paymentKind: "setup",
          amountETB: setupNum,
          paymentChannel,
          transactionRef: paymentTransactionRef,
          submittedByUserId: created.id,
          quarterNumber: null,
        });
      }

      const hasCafe = parseModulesJson(modulesJson).includes(
        "Cafe and Restaurant",
      );
      const resolvedMode = hasCafe
        ? parseCafeOrderMode(cafeOrderMode)
        : "digital";
      const resolvedSalesAgentId = await resolveActiveSalesAgentId(
        prisma,
        salesAgentId,
      );
      await prisma.tenant_account.upsert({
        where: { tinNumber: resolvedTin },
        create: {
          tinNumber: resolvedTin,
          hotelDisplayName: String(created.HotelName || "").trim() || resolvedTin,
          businessType: created.businessType ?? null,
          logoUrl: created.LogoUrl ?? null,
          modules: modulesJson,
          cafeOrderMode: resolvedMode,
          cafeOrderModeHistory: initialCafeOrderModeHistory(resolvedMode, now),
          accountStatus: "active",
          salesAgentId: resolvedSalesAgentId,
        },
        update: {
          hotelDisplayName: String(created.HotelName || "").trim() || resolvedTin,
          businessType: created.businessType ?? null,
          logoUrl: created.LogoUrl ?? null,
          modules: modulesJson,
          cafeOrderMode: resolvedMode,
          cafeOrderModeHistory: initialCafeOrderModeHistory(resolvedMode, now),
          salesAgentId: resolvedSalesAgentId,
        },
      });

      return created;
    },
    CreateCashout: async (
      _,
      { items, prices, measuredBy, requiredAmount, totalCalc },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.cashouts.create({
        data: {
          items,
          prices,
          measuredBy,
          requiredAmount,
          totalCalc,
          HotelName: tenantScopeFromContext(context),
        },
      });
    },
    Login: async (_, { UserName, Password }) => {
      const user = await prisma.user.findUnique({
        where: { UserName: String(UserName).trim() },
      });
      if (!user) throw new Error("No user found in this account");

      let receptionistId = null;
      let receptionistName = "";
      const deskPasswordOk = await bcrypt.compare(Password, user.Password);

      if (String(user.Role || "") === "Reception") {
        // Receptionists are saved under tenant TIN (same as Manager writes),
        // not the display HotelName on the Reception user row.
        const hotelKeys = [
          ...new Set(
            [user.tinNumber, user.HotelName]
              .map((v) => String(v ?? "").trim())
              .filter(Boolean),
          ),
        ];
        const receptionists =
          hotelKeys.length === 0
            ? []
            : await prisma.lodging_receptionist.findMany({
                where: {
                  HotelName:
                    hotelKeys.length === 1
                      ? hotelKeys[0]
                      : { in: hotelKeys },
                  isActive: true,
                },
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  passwordHash: true,
                },
              });
        let matched = null;
        for (const r of receptionists) {
          // eslint-disable-next-line no-await-in-loop
          if (await bcrypt.compare(Password, r.passwordHash)) {
            matched = r;
            break;
          }
        }
        if (matched) {
          receptionistId = matched.id;
          receptionistName =
            `${matched.firstName || ""} ${matched.lastName || ""}`.trim();
        } else if (!deskPasswordOk) {
          throw new Error("Invalid Password");
        }
      } else if (!deskPasswordOk) {
        throw new Error("Invalid Password");
      }

      if (user.loginDisabled) {
        throw new Error(
          user.loginDisabledReason?.trim() ||
            "This account has been disabled by Apex support. Contact Apex on WhatsApp for help.",
        );
      }

      const tenantId =
        user.tinNumber != null && String(user.tinNumber).trim() !== ""
          ? String(user.tinNumber).trim()
          : String(user.HotelName).trim();

      const tinForBilling =
        user.tinNumber != null && String(user.tinNumber).trim() !== ""
          ? String(user.tinNumber).trim()
          : String(user.HotelName).trim();

      // Run independent reads in parallel — sequential round-trips to Aiven
      // were stacking several hundred ms each (worse under pool pressure).
      const [tenantAccount, subscription, pendingSetupRow] = await Promise.all([
        prisma.tenant_account.findUnique({
          where: { tinNumber: tenantId },
        }),
        resolveTenantSubscription(prisma, user),
        tinForBilling
          ? prisma.tenant_payment_submission.findFirst({
              where: {
                tinNumber: tinForBilling,
                paymentKind: "setup",
                status: "pending",
              },
              select: { id: true },
            })
          : Promise.resolve(null),
      ]);

      if (tenantAccount?.accountStatus === "deleted") {
        throw new Error(
          tenantAccount.bannedReason?.trim() ||
            "This property has been deleted and no longer has access. Contact Apex support for assistance.",
        );
      }
      if (tenantAccount?.accountStatus === "banned") {
        throw new Error(
          tenantAccount.bannedReason?.trim() ||
            "This property has been banned. Contact Apex support for assistance.",
        );
      }
      if (tenantAccount?.accountStatus === "suspended") {
        throw new Error(
          tenantAccount.suspendedReason?.trim() ||
            "This property is temporarily suspended. Contact Apex support for assistance.",
        );
      }

      if (!roleAllowedForModules(user.Role, subscription.modules, subscription.cafeOrderMode)) {
        throw new Error(
          parseCafeOrderMode(subscription.cafeOrderMode) === "analog" &&
            (user.Role === "Kitchen" || user.Role === "Barista")
            ? "This property uses thermal printer tickets. Kitchen and bar logins are not available."
            : "Your account role is not included in this property's subscribed modules",
        );
      }

      const pendingSetupSubmission = Boolean(pendingSetupRow);

      const periodStatus = computeSubscriptionPeriodStatus(subscription, new Date(), {
        pendingSetupSubmission,
      });
      const loginAccess = resolveLoginAccess(user, subscription, periodStatus);

      if (loginAccess.accessMode === "denied") {
        throw new Error(loginAccess.message);
      }

      const token = jwt.sign(
        {
          userId: user.id,
          UserName: user.UserName,
          Role: user.Role,
          HotelName: user.HotelName,
          tinNumber: user.tinNumber,
          tenantId,
          businessType: user.businessType ?? null,
          accessMode: loginAccess.accessMode,
          ...(receptionistId != null
            ? { receptionistId, receptionistName }
            : {}),
        },
        JWT_Secret,
        { expiresIn: JWT_EXPIRES_IN },
      );
      return {
        token,
        accessMode: loginAccess.accessMode,
        paymentKind: loginAccess.paymentKind ?? null,
        receptionistId: receptionistId ?? null,
        receptionistName: receptionistName || null,
        user: attachSubscriptionFields(
          {
            id: user.id,
            UserName: user.UserName,
            Role: user.Role,
            HotelName: user.HotelName,
            LogoUrl: user.LogoUrl,
            tinNumber: user.tinNumber,
            businessType: user.businessType,
          },
          subscription,
          { pendingSetupSubmission },
        ),
      };
    },
    verifyAdminPassword: async (_, { HotelName, passwordInput }) => {
      let admin = await prisma.user.findFirst({
        where: { tinNumber: HotelName, Role: { in: ["Admin", "Manager"] } },
      });
      if (!admin) {
        admin = await prisma.user.findFirst({
          where: { HotelName: HotelName, Role: { in: ["Admin", "Manager"] } },
        });
      }
      if (!admin) return false;

      const isMatch = await bcrypt.compare(passwordInput, admin.Password);
      return isMatch;
    },
    ApproveTenantQuarterPayment: async (_, { tinNumber }) => {
      const tin = String(tinNumber || "").trim();
      if (!tin) throw new Error("TIN is required");

      const owner = await prisma.user.findFirst({
        where: { tinNumber: tin, Role: { in: ["Admin", "Manager"] } },
        orderBy: { id: "asc" },
      });
      if (!owner) throw new Error("Business not found for this TIN");
      if (!quarterlyFeeApplies(owner.quarterlyFeeETB ?? 0)) {
        throw new Error("This property has no subscription billing");
      }

      const renewalKind = subscriptionRenewalPaymentKind(owner.businessType);
      const nextPeriods = (owner.paidQuartersCount ?? 0) + 1;
      const paidUntil = computePaidUntilForOwner(owner, nextPeriods);
      const now = new Date();

      const pending = await prisma.tenant_payment_submission.findFirst({
        where: {
          tinNumber: tin,
          paymentKind: renewalKind,
          status: "pending",
        },
        orderBy: { submittedAt: "desc" },
      });
      if (pending) {
        await prisma.tenant_payment_submission.update({
          where: { id: pending.id },
          data: { status: "approved", approvedAt: now },
        });
      }

      return await prisma.user.update({
        where: { id: owner.id },
        data: {
          subscriptionPaymentApproved: true,
          paidQuartersCount: nextPeriods,
          subscriptionPaidUntil: paidUntil,
        },
      });
    },
    ApproveTenantSetupPayment: async (_, { tinNumber }) => {
      const tin = String(tinNumber || "").trim();
      if (!tin) throw new Error("TIN is required");

      const owner = await prisma.user.findFirst({
        where: { tinNumber: tin, Role: { in: ["Admin", "Manager"] } },
        orderBy: { id: "asc" },
      });
      if (!owner) throw new Error("Business not found for this TIN");

      const now = new Date();
      const billingApplies = quarterlyFeeApplies(owner.quarterlyFeeETB ?? 0);

      const pending = await prisma.tenant_payment_submission.findFirst({
        where: { tinNumber: tin, paymentKind: "setup", status: "pending" },
        orderBy: { submittedAt: "desc" },
      });
      if (pending) {
        await prisma.tenant_payment_submission.update({
          where: { id: pending.id },
          data: { status: "approved", approvedAt: now },
        });
      }

      return await prisma.user.update({
        where: { id: owner.id },
        data: {
          setupFeeApproved: true,
          subscriptionPaymentApproved: billingApplies,
          paidQuartersCount: billingApplies ? 1 : 0,
          billingStartedAt: billingApplies ? now : null,
          subscriptionPaidUntil: billingApplies
            ? computeSubscriptionPaidUntil(now, 1, owner.businessType ?? null)
            : null,
        },
      });
    },
    ReleaseTenantBillingHold: async (_, { tinNumber }) => {
      const tin = String(tinNumber || "").trim();
      if (!tin) throw new Error("TIN is required");

      const owner = await prisma.user.findFirst({
        where: { tinNumber: tin, Role: { in: ["Admin", "Manager"] } },
        orderBy: { id: "asc" },
      });
      if (!owner) throw new Error("Business not found for this TIN");
      if (owner.isIllustrationTenant) {
        throw new Error("Illustration properties do not use billing hold");
      }
      if (!owner.billingHold) {
        throw new Error("This property is not on billing hold");
      }

      const now = new Date();
      const billingApplies = quarterlyFeeApplies(owner.quarterlyFeeETB ?? 0);
      const paidUntil = billingApplies
        ? computeSubscriptionPaidUntil(now, 1, owner.businessType ?? null)
        : null;

      return await prisma.user.update({
        where: { id: owner.id },
        data: {
          billingHold: false,
          billingStartedAt: now,
          paidQuartersCount: billingApplies ? 1 : 0,
          subscriptionPaidUntil: paidUntil,
          subscriptionPaymentApproved:
            billingApplies && Boolean(owner.setupFeeApproved),
        },
      });
    },
    SubmitTenantPayment: async (
      _,
      { paymentKind, paymentChannel, transactionRef },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      if (!["Admin", "Manager"].includes(context.user.Role)) {
        throw new Error("Only Admin or Manager can submit payment verification");
      }

      const kind = String(paymentKind || "").trim().toLowerCase();
      if (kind !== "setup" && kind !== "quarterly" && kind !== "yearly") {
        throw new Error("paymentKind must be setup, quarterly, or yearly");
      }
      const ref = String(transactionRef || "").trim();
      if (!ref) throw new Error("Transaction reference is required");
      const channel = String(paymentChannel || "").trim();
      if (!channel) throw new Error("Payment channel is required");

      const creator = await prisma.user.findUnique({
        where: { id: context.user.userId },
      });
      const subscription = await resolveTenantSubscription(
        prisma,
        creator || context.user,
      );
      if (subscription.isIllustrationTenant || subscription.billingHold) {
        throw new Error(
          "Payment submission is not required for this property (illustration or billing hold).",
        );
      }

      const businessType =
        creator?.businessType ?? context.user.businessType ?? null;
      const expectedRenewalKind = subscriptionRenewalPaymentKind(businessType);

      if (kind === "quarterly" || kind === "yearly") {
        if (kind !== expectedRenewalKind) {
          throw new Error(
            expectedRenewalKind === "yearly"
              ? "Hotels must submit yearly subscription payment"
              : "Café and restaurant properties must submit quarterly subscription payment",
          );
        }
        const periodStatus = computeSubscriptionPeriodStatus(subscription);
        if (periodStatus !== "grace" && periodStatus !== "expired") {
          throw new Error(
            expectedRenewalKind === "yearly"
              ? "Yearly payment can only be submitted after your subscription year ends (during the 10-day grace period)."
              : "Quarterly payment can only be submitted after your quarter ends (during the 10-day grace period).",
          );
        }
      }

      const tin = await tenantTinFromUser(creator || context.user);

      const amountETB =
        kind === "setup"
          ? Number(subscription.setupFeeETB) || 0
          : subscriptionRenewalAmountETB(
              subscription.quarterlyFeeETB,
              businessType,
            );
      if (amountETB <= 0) {
        throw new Error("No payment amount configured for this property");
      }

      const quarterNumber =
        kind === "quarterly" || kind === "yearly"
          ? (subscription.paidQuartersCount ?? 0) + 1
          : null;

      const submission = await createPaymentSubmission(prisma, {
        tinNumber: tin,
        paymentKind: kind,
        amountETB,
        paymentChannel: channel,
        transactionRef: ref,
        submittedByUserId: context.user.userId,
        quarterNumber,
      });

      await prisma.user.updateMany({
        where: { tinNumber: tin, Role: { in: ["Admin", "Manager"] } },
        data: {
          paymentChannel: channel,
          paymentTransactionRef: ref,
          ...(kind === "quarterly" || kind === "yearly"
            ? { subscriptionPaymentApproved: false }
            : {}),
        },
      });

      const owner = await prisma.user.findFirst({
        where: { tinNumber: tin, Role: { in: ["Admin", "Manager"] } },
        orderBy: { id: "asc" },
      });
      if (owner && kind === "setup") {
        await prisma.user.update({
          where: { id: owner.id },
          data: { paymentChannel: channel, paymentTransactionRef: ref },
        });
      }

      return submission;
    },

    resubmitSignupSetupPayment: async (
      _,
      { username, password, paymentChannel, transactionRef },
    ) => {
      const userNameNorm = String(username || "").trim();
      const passwordRaw = String(password || "");
      const channel = String(paymentChannel || "").trim();
      const ref = String(transactionRef || "").trim();

      if (!userNameNorm) throw new Error("Username is required");
      if (!passwordRaw) throw new Error("Password is required");
      if (!channel) throw new Error("Payment channel is required");
      if (ref.length < 4) {
        throw new Error("Transaction reference is required");
      }

      const user = await prisma.user.findUnique({
        where: { UserName: userNameNorm },
      });
      if (!user || !["Admin", "Manager"].includes(String(user.Role || ""))) {
        throw new Error("Invalid username or password");
      }

      const passwordOk = await bcrypt.compare(passwordRaw, user.Password);
      if (!passwordOk) throw new Error("Invalid username or password");

      if (Boolean(user.setupFeeApproved)) {
        throw new Error("Setup fee is already approved — you can sign in.");
      }

      const setupNum = Number(user.setupFeeETB) || 0;
      if (setupNum <= 0) {
        throw new Error("No setup fee is configured for this registration");
      }

      const tin =
        user.tinNumber != null && String(user.tinNumber).trim() !== ""
          ? String(user.tinNumber).trim()
          : "";
      if (!tin) throw new Error("Registration is missing a TIN");

      const latestSetup = await prisma.tenant_payment_submission.findFirst({
        where: { tinNumber: tin, paymentKind: "setup" },
        orderBy: { submittedAt: "desc" },
      });
      if (latestSetup && String(latestSetup.status).toLowerCase() === "pending") {
        throw new Error(
          "A setup payment is already pending review. Please wait for Apex to approve or reject it.",
        );
      }

      await createPaymentSubmission(prisma, {
        tinNumber: tin,
        paymentKind: "setup",
        amountETB: setupNum,
        paymentChannel: channel,
        transactionRef: ref,
        submittedByUserId: user.id,
        quarterNumber: null,
      });

      const updated = await prisma.user.update({
        where: { id: user.id },
        data: {
          paymentChannel: channel,
          paymentTransactionRef: ref,
        },
      });

      return buildSignupRegistrationStatus(prisma, updated);
    },

    sendTenantFeedbackMessage: async (_, { body, imageUrl }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertAdminOrManager(context);
      const text = String(body || "").trim();
      const image = String(imageUrl || "").trim();
      if (!text && !image) {
        throw new Error("Message text or an image is required");
      }
      if (text.length > 4000) {
        throw new Error("Message is too long (max 4000 characters)");
      }
      if (image && !/^https:\/\/.+/i.test(image)) {
        throw new Error("Image URL must be a secure https link");
      }

      const thread = await getOrCreateFeedbackThread(context);
      const msg = await prisma.tenant_feedback_message.create({
        data: {
          threadId: thread.id,
          senderSide: "tenant",
          tenantUserId: context.user.userId,
          tenantUserName: context.user.UserName,
          tenantRole: context.user.Role,
          body: text,
          imageUrl: image || null,
          readByTenant: true,
          readByApex: false,
        },
      });

      await prisma.tenant_feedback_thread.update({
        where: { id: thread.id },
        data: { updatedAt: new Date(), status: "open" },
      });

      return msg;
    },
    markTenantFeedbackRead: async (_, __, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertAdminOrManager(context);
      const thread = await getOrCreateFeedbackThread(context);
      await prisma.tenant_feedback_message.updateMany({
        where: {
          threadId: thread.id,
          senderSide: "apex",
          readByTenant: false,
        },
        data: { readByTenant: true },
      });
      return true;
    },
    requestTenantModuleChange: async (_, { changeType, modules, requestNote, cafeOrderMode }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertAdminOrManager(context);

      const type = String(changeType || "").trim().toLowerCase();
      if (type !== "add" && type !== "remove") {
        throw new Error("changeType must be add or remove");
      }

      const tin = tenantScopeFromContext(context);
      if (!tin) throw new Error("Tenant scope missing");

      const delta = [
        ...new Set(
          parseModulesJson(modules)
            .map((m) => String(m).trim())
            .filter(Boolean),
        ),
      ];
      if (delta.length === 0) {
        throw new Error("Select at least one module");
      }
      if (delta.includes("Credentials(Common)")) {
        throw new Error("Credentials(Common) cannot be requested or removed");
      }

      const owner =
        (await prisma.user.findFirst({
          where: { tinNumber: tin, Role: { in: ["Admin", "Manager"] } },
          orderBy: { id: "asc" },
        })) ||
        (await prisma.user.findUnique({
          where: { id: context.user.userId },
        }));
      if (!owner) throw new Error("Tenant owner not found");

      const subscription = await resolveTenantSubscription(prisma, owner);
      const current = parseModulesJson(subscription.modules);
      const currentSet = new Set(current);

      if (type === "add") {
        const alreadyOwned = delta.filter((m) => currentSet.has(m));
        if (alreadyOwned.length === delta.length) {
          throw new Error("Selected modules are already subscribed");
        }
      } else {
        const missing = delta.filter((m) => !currentSet.has(m));
        if (missing.length) {
          throw new Error(
            `Cannot remove modules that are not subscribed: ${missing.join(", ")}`,
          );
        }
      }

      const projectedSet = new Set(current);
      if (type === "add") {
        for (const m of delta) projectedSet.add(m);
      } else {
        for (const m of delta) projectedSet.delete(m);
      }
      projectedSet.add("Credentials(Common)");
      const projected = [...projectedSet];

      const pending = await prisma.tenant_module_change_request.findFirst({
        where: { tinNumber: tin, status: "pending" },
        orderBy: { createdAt: "desc" },
      });
      if (pending) {
        throw new Error(
          "A module change request is already pending Apex review. Wait for approval or rejection before sending another.",
        );
      }

      let account = await prisma.tenant_account.findUnique({
        where: { tinNumber: tin },
      });
      if (!account) {
        account = await prisma.tenant_account.create({
          data: {
            tinNumber: tin,
            hotelDisplayName: String(owner.HotelName || "").trim() || tin,
            businessType: owner.businessType ?? null,
            logoUrl: owner.LogoUrl ?? null,
            modules: current,
            accountStatus: "active",
          },
        });
      }

      const addingCafe = type === "add" && cafeModuleSelected(delta);
      const requestedCafeMode = addingCafe
        ? parseCafeOrderMode(cafeOrderMode)
        : null;
      if (addingCafe && !String(cafeOrderMode || "").trim()) {
        throw new Error(
          "Choose digital or analog ordering when requesting Cafe and Restaurant",
        );
      }

      const noteParts = [
        `[Module change: ${type}]`,
        `Changed modules: ${delta.join(", ")}`,
        `Current modules: ${current.join(", ") || "None"}`,
        `Projected modules: ${projected.join(", ") || "None"}`,
        `Requested by: ${context.user.UserName} (${context.user.Role})`,
      ];
      if (requestedCafeMode) {
        noteParts.push(cafeOrderModeNoteLine(requestedCafeMode));
      }
      const freeNote = String(requestNote || "").trim();
      if (freeNote) {
        noteParts.push("---", freeNote);
      }

      const row = await prisma.tenant_module_change_request.create({
        data: {
          tinNumber: tin,
          requestedModules: projected,
          requestNote: noteParts.join("\n"),
          status: "pending",
          requestedBySide: "tenant",
          requestedByUserId: context.user.userId,
        },
      });

      return {
        id: row.id,
        tinNumber: row.tinNumber,
        status: row.status,
        requestedBySide: row.requestedBySide,
        requestNote: row.requestNote,
        requestedModules: row.requestedModules,
        createdAt: row.createdAt,
      };
    },
    requestTenantOrderModeChange: async (_, { requestedMode, requestNote }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertAdminOrManager(context);

      const tin = tenantScopeFromContext(context);
      if (!tin) throw new Error("Tenant scope missing");

      const nextMode = parseCafeOrderMode(requestedMode);
      const owner =
        (await prisma.user.findFirst({
          where: { tinNumber: tin, Role: { in: ["Admin", "Manager"] } },
          orderBy: { id: "asc" },
        })) ||
        (await prisma.user.findUnique({
          where: { id: context.user.userId },
        }));
      if (!owner) throw new Error("Tenant owner not found");

      const subscription = await resolveTenantSubscription(prisma, owner);
      const current = parseModulesJson(subscription.modules);
      if (!current.includes("Cafe and Restaurant") && current.length > 0) {
        throw new Error(
          "Café ordering mode can only be requested when Cafe and Restaurant is subscribed",
        );
      }

      const currentMode = parseCafeOrderMode(subscription.cafeOrderMode);
      if (nextMode === currentMode) {
        throw new Error(
          nextMode === "analog"
            ? "This property already uses thermal printer tickets"
            : "This property already uses digital ordering",
        );
      }

      const pending = await prisma.tenant_order_mode_change_request.findFirst({
        where: { tinNumber: tin, status: "pending" },
        orderBy: { createdAt: "desc" },
      });
      if (pending) {
        throw new Error(
          "An order-mode change request is already pending Apex review. Wait for approval or rejection before sending another.",
        );
      }

      let account = await prisma.tenant_account.findUnique({
        where: { tinNumber: tin },
      });
      if (!account) {
        account = await prisma.tenant_account.create({
          data: {
            tinNumber: tin,
            hotelDisplayName: String(owner.HotelName || "").trim() || tin,
            businessType: owner.businessType ?? null,
            logoUrl: owner.LogoUrl ?? null,
            modules: current,
            cafeOrderMode: currentMode,
            cafeOrderModeHistory: initialCafeOrderModeHistory(
              currentMode,
              owner.createdAt,
            ),
            accountStatus: "active",
          },
        });
      }

      const noteParts = [
        `[Order mode change]`,
        `Current mode: ${currentMode}`,
        `Requested mode: ${nextMode}`,
        `Requested by: ${context.user.UserName} (${context.user.Role})`,
      ];
      const freeNote = String(requestNote || "").trim();
      if (freeNote) {
        noteParts.push("---", freeNote);
      }

      const row = await prisma.tenant_order_mode_change_request.create({
        data: {
          tinNumber: tin,
          currentMode,
          requestedMode: nextMode,
          requestNote: noteParts.join("\n"),
          status: "pending",
          requestedBySide: "tenant",
          requestedByUserId: context.user.userId,
        },
      });

      return {
        id: row.id,
        tinNumber: row.tinNumber,
        status: row.status,
        requestedBySide: row.requestedBySide,
        requestNote: row.requestNote,
        currentMode: row.currentMode,
        requestedMode: row.requestedMode,
        createdAt: row.createdAt,
      };
    },
    setCashierCancelOrdersEnabled: async (_, { enabled }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertAdminOrManager(context);
      const tin = tenantScopeFromContext(context);
      if (!tin) throw new Error("Tenant scope missing");

      const owner =
        (await prisma.user.findFirst({
          where: { tinNumber: tin, Role: { in: ["Admin", "Manager"] } },
          orderBy: { id: "asc" },
        })) ||
        (await prisma.user.findUnique({
          where: { id: context.user.userId },
        }));
      if (!owner) throw new Error("Tenant owner not found");

      const subscription = await resolveTenantSubscription(prisma, owner);
      const current = parseModulesJson(subscription.modules);
      const currentMode = parseCafeOrderMode(subscription.cafeOrderMode);
      if (currentMode !== "analog") {
        throw new Error(
          "Cashier cancel permission applies only to thermal-printer (analog) properties",
        );
      }

      await prisma.tenant_account.upsert({
        where: { tinNumber: tin },
        create: {
          tinNumber: tin,
          hotelDisplayName: String(owner.HotelName || "").trim() || tin,
          businessType: owner.businessType ?? null,
          logoUrl: owner.LogoUrl ?? null,
          modules: current,
          cafeOrderMode: currentMode,
          cafeOrderModeHistory: initialCafeOrderModeHistory(
            currentMode,
            owner.createdAt,
          ),
          cashierCancelOrdersEnabled: Boolean(enabled),
          accountStatus: "active",
        },
        update: { cashierCancelOrdersEnabled: Boolean(enabled) },
      });

      return loadGraphqlTenantSubscription(prisma, owner);
    },
    setReceptionCmPortalEnabled: async (_, { enabled }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertAdminOrManager(context);
      const tin = tenantScopeFromContext(context);
      if (!tin) throw new Error("Tenant scope missing");

      const owner =
        (await prisma.user.findFirst({
          where: { tinNumber: tin, Role: { in: ["Admin", "Manager"] } },
          orderBy: { id: "asc" },
        })) ||
        (await prisma.user.findUnique({
          where: { id: context.user.userId },
        }));
      if (!owner) throw new Error("Tenant owner not found");

      const subscription = await resolveTenantSubscription(prisma, owner);
      const current = parseModulesJson(subscription.modules);
      const currentMode = parseCafeOrderMode(subscription.cafeOrderMode);

      await prisma.tenant_account.upsert({
        where: { tinNumber: tin },
        create: {
          tinNumber: tin,
          hotelDisplayName: String(owner.HotelName || "").trim() || tin,
          businessType: owner.businessType ?? null,
          logoUrl: owner.LogoUrl ?? null,
          modules: current,
          cafeOrderMode: currentMode,
          cafeOrderModeHistory: initialCafeOrderModeHistory(
            currentMode,
            owner.createdAt,
          ),
          receptionCmPortalEnabled: Boolean(enabled),
          accountStatus: "active",
        },
        update: { receptionCmPortalEnabled: Boolean(enabled) },
      });

      return loadGraphqlTenantSubscription(prisma, owner);
    },
    CreateCredential: async (
      _,
      { UserName, Password, Role, HotelName, LogoUrl },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      assertAdminOrManager(context);

      const userNameNorm = String(UserName).trim();
      const existingUser = await prisma.user.findUnique({
        where: { UserName: userNameNorm },
      });

      if (existingUser) {
        throw new Error(
          "Username already exists. Please choose a different username.",
        );
      }

      const orgTin =
        context.user.tinNumber != null &&
        String(context.user.tinNumber).trim() !== ""
          ? String(context.user.tinNumber).trim()
          : tenantScopeFromContext(context);

      const hashedPassword = await bcrypt.hash(Password, 12);
      const creator = await prisma.user.findUnique({
        where: { id: context.user.userId },
      });
      const businessType =
        (creator && creator.businessType) ||
        context.user.businessType ||
        null;

      const subscription = await resolveTenantSubscription(prisma, creator || context.user);
      const periodStatus = computeSubscriptionPeriodStatus(subscription);
      if (!subscriptionAllowsFullSystemAccess(periodStatus)) {
        throw new Error(
          "Staff credentials cannot be created while subscription payment is pending or in grace renewal.",
        );
      }
      if (!roleAllowedForModules(Role, subscription.modules, subscription.cafeOrderMode)) {
        throw new Error(
          parseCafeOrderMode(subscription.cafeOrderMode) === "analog" &&
            (Role === "Kitchen" || Role === "Barista")
            ? "Thermal printer properties do not use Kitchen or Bar logins"
            : `Role "${Role}" requires a module that is not subscribed for this property`,
        );
      }

      const lodgingBusiness =
        businessType === "Hotel" ||
        businessType === "Resort" ||
        businessType === "Pension";
      if (String(Role).trim() === "HR" && !lodgingBusiness) {
        throw new Error(
          "HR staff logins are only for hotel / resort / pension. Café Admin runs HR from the Admin workspace.",
        );
      }

      return await prisma.user.create({
        data: {
          UserName: userNameNorm,
          Password: hashedPassword,
          HotelName: context.user.HotelName,
          tinNumber: orgTin,
          Role,
          LogoUrl,
          businessType,
        },
      });
    },
    BatchOrderCreation: async (_, { orders }, context) => {
      const authCtx = await resolveAuthContext(context, prisma);
      if (!authCtx) throw new Error("Not Authenticated");

      const hotelName = tenantScopeFromContext(authCtx);
      const subscription = await resolveTenantSubscription(
        prisma,
        authCtx.user,
      );
      // Use read where (TIN + legacy display name) so recipe freeze finds the
      // same menu items cashiers see — TIN-only missed legacy-keyed recipes.
      const menuItems = await prisma.item.findMany({
        where: tenantHotelReadWhere(authCtx),
        select: { name: true, recipeJson: true, isSuspended: true },
      });
      const hotelKeys = tenantHotelKeysFromContext(authCtx);

      for (const orderData of orders) {
        const title = String(orderData.title || "").trim();
        const menuHit = menuItems.find(
          (i) =>
            String(i.name || "")
              .trim()
              .toLowerCase() === title.toLowerCase(),
        );
        if (menuHit?.isSuspended) {
          throw new Error(
            `“${title}” is suspended and cannot be ordered.`,
          );
        }
        await assertRecipeStationStockForOrder(prisma, {
          hotelName,
          hotelKeys,
          title,
          category: orderData.category,
          type: orderData.type,
          servings: orderData.orderAmount,
          modules: subscription.modules,
          tenantHasModule,
          normalizeStation: normalizeKitchenBarStation,
        });
      }

      const ordersWithCaptions = await Promise.all(
        orders.map(async (orderData) => {
          const explicit =
            orderData.serviceCaption != null
              ? String(orderData.serviceCaption).trim()
              : "";
          return {
            orderData,
            serviceCaption:
              explicit ||
              (await serviceCaptionForTableNo(orderData.tableNo, authCtx)),
            unitCostAtSale: unitCostAtSaleFromItems(menuItems, orderData.title),
          };
        }),
      );

      const createdOrders = await prisma.$transaction(
        async (tx) => {
          const rows = [];
          for (const {
            orderData,
            serviceCaption,
            unitCostAtSale,
          } of ordersWithCaptions) {
            rows.push(
              await tx.order.create({
                data: {
                  title: orderData.title,
                  imageUrl: orderData.imageUrl,
                  tableNo: orderData.tableNo,
                  waiterName: orderData.waiterName,
                  waiterId:
                    orderData.waiterId != null
                      ? Number(orderData.waiterId)
                      : null,
                  orderAmount: orderData.orderAmount,
                  HotelName: hotelName,
                  status: orderData.status || null,
                  payment: orderData.payment || "Unpaid",
                  category: orderData.category,
                  type: orderData.type,
                  price: orderData.price,
                  unitCostAtSale,
                  serviceCaption,
                },
              }),
            );
          }
          return rows;
        },
        LARGE_BATCH_TRANSACTION_OPTS,
      );

      return createdOrders;
    },
    UpdateAdminCredential: async (_, { Password }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      if (!["Admin", "Manager"].includes(context.user.Role)) {
        throw new Error("Not authorized");
      }

      const hashedPassword = await bcrypt.hash(Password, 12);

      const admin = await prisma.user.findFirst({
        where: {
          ...sameOrganizationWhere(context),
          Role: { in: ["Admin", "Manager"] },
        },
      });

      if (!admin) throw new Error("Admin not found");

      return await prisma.user.update({
        where: { id: admin.id },
        data: { Password: hashedPassword },
      });
    },
    ChangeOwnPassword: async (_, { currentPassword, newPassword }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const userId = Number(context.user.userId ?? context.user.id);
      if (!Number.isFinite(userId) || userId <= 0) {
        throw new Error("Not Authenticated");
      }
      const next = String(newPassword ?? "").trim();
      if (next.length < 6) {
        throw new Error("New password must be at least 6 characters");
      }

      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) throw new Error("User not found");

      const ok = await bcrypt.compare(
        String(currentPassword ?? ""),
        user.Password,
      );
      if (!ok) throw new Error("Current password is incorrect");

      const hashedPassword = await bcrypt.hash(next, 12);
      await prisma.user.update({
        where: { id: user.id },
        data: { Password: hashedPassword },
      });
      return true;
    },
    DeleteCredential: async (_, { UserName }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      if (!["Admin", "Manager"].includes(context.user.Role)) {
        throw new Error("Not authorized");
      }

      const userNameNorm = String(UserName).trim();
      if (userNameNorm === String(context.user.UserName || "").trim()) {
        throw new Error("You cannot delete your own account");
      }

      const target = await prisma.user.findFirst({
        where: {
          ...sameOrganizationWhere(context),
          UserName: userNameNorm,
        },
      });

      if (!target) throw new Error("User not found");
      if (target.Role === "Admin" || target.Role === "Manager") {
        throw new Error("Admin accounts cannot be deleted here");
      }

      await prisma.user.delete({
        where: { id: target.id },
      });
      return true;
    },
    CreateItem: async (
      _,
      { name, price, category, imageUrl, type, recipeJson },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.item.create({
        data: {
          name,
          price,
          category,
          type,
          imageUrl,
          recipeJson: recipeJson ?? null,
          HotelName: tenantScopeFromContext(context),
        },
      });
    },
    OrderCreation: async (
      _,
      {
        title,
        imageUrl,
        tableNo,
        waiterName,
        waiterId,
        status,
        payment,
        category,
        type,
        price,
        orderAmount,
      },
      context,
    ) => {
      const authCtx = await resolveAuthContext(context, prisma);
      if (!authCtx) throw new Error("Not Authenticated");
      try {
        const hotelName = tenantScopeFromContext(authCtx);
        const subscription = await resolveTenantSubscription(
          prisma,
          authCtx.user,
        );
        const [serviceCaption, menuItems] = await Promise.all([
          serviceCaptionForTableNo(tableNo, authCtx),
          prisma.item.findMany({
            where: tenantHotelReadWhere(authCtx),
            select: { name: true, recipeJson: true, isSuspended: true },
          }),
        ]);
        const menuHit = menuItems.find(
          (i) =>
            String(i.name || "")
              .trim()
              .toLowerCase() === String(title || "").trim().toLowerCase(),
        );
        if (menuHit?.isSuspended) {
          throw new Error(
            `“${String(title || "").trim()}” is suspended and cannot be ordered.`,
          );
        }
        await assertRecipeStationStockForOrder(prisma, {
          hotelName,
          hotelKeys: tenantHotelKeysFromContext(authCtx),
          title,
          category,
          type,
          servings: orderAmount,
          modules: subscription.modules,
          tenantHasModule,
          normalizeStation: normalizeKitchenBarStation,
        });
        const order = await prisma.order.create({
          data: {
            title,
            imageUrl,
            tableNo,
            waiterName,
            waiterId: waiterId != null ? Number(waiterId) : null,
            orderAmount,
            status: status,
            HotelName: hotelName,
            payment: payment,
            category,
            type,
            price,
            unitCostAtSale: unitCostAtSaleFromItems(menuItems, title),
            serviceCaption,
          },
        });

        return order;
      } catch (error) {
        throw error;
      }
    },
    UpdateLiveOrder: async (
      _,
      { id, tableNo, waiterName, orderAmount, title },
      context,
    ) => {
      const authCtx = await resolveAuthContext(context, prisma);
      if (!authCtx) {
        throw new Error(
          context.user?.__authExpired ? "JWT expired" : "Not Authenticated",
        );
      }
      const order = await findTenantOrderById(authCtx, prisma, id);
      if (!order) {
        throw new Error("Order not found or not authorized");
      }
      const isRoomService = isRoomServiceTableNo(order.tableNo);
      const canCashierUpdate = roleIsOneOf(authCtx.user, [
        "Cashier",
        "HotelCashier",
        "Admin",
        "Manager",
      ]);
      // Reception may revise room-service tickets created from lodging F&B.
      const canReceptionRoomService =
        isRoomService &&
        roleIsOneOf(authCtx.user, ["Reception", "Admin", "Manager"]);
      if (!canCashierUpdate && !canReceptionRoomService) {
        throw new Error("Not authorized to update live orders");
      }
      const analogMode =
        (await loadTenantCafeOrderMode(prisma, tenantScopeFromContext(authCtx))) ===
        "analog";
      if (analogMode && !isRoomService) {
        throw new Error(
          "Thermal printer properties can add items to a ticket, but cannot edit existing lines",
        );
      }
      if (String(order.payment || "").toLowerCase() === "paid") {
        throw new Error("Paid orders cannot be edited");
      }
      if (String(order.status || "").toLowerCase() === "cancelled") {
        throw new Error("Cancelled orders cannot be edited");
      }
      if (String(order.status || "").toLowerCase() === "completed") {
        throw new Error("Completed orders cannot be edited");
      }
      if (!isSameCafeBusinessDay(order.createdAt)) {
        throw new Error("Only today's unpaid orders can be edited");
      }
      const data = {};
      let kitchenRelevantChange = false;
      const normWaiter = (v) => String(v ?? "").trim();
      const normTable = (v) => Math.floor(Number(v));

      if (tableNo != null) {
        const nextTable = normTable(tableNo);
        // Reception cannot move room-service tickets onto floor tables.
        if (
          canReceptionRoomService &&
          !canCashierUpdate &&
          !isRoomServiceTableNo(nextTable)
        ) {
          throw new Error("Reception can only keep room-service orders on a stay");
        }
        if (nextTable !== normTable(order.tableNo)) {
          data.tableNo = nextTable;
          if (isRoomServiceTableNo(nextTable)) {
            const stayId = stayIdFromRoomServiceTableNo(nextTable);
            if (stayId != null) {
              const stay = await prisma.lodging_stay.findUnique({
                where: { id: stayId },
                include: { rooms: { include: { room: true } } },
              });
              if (stay) {
                const rooms = (stay.rooms || [])
                  .map((sr) => sr.room?.roomNumber)
                  .filter(Boolean)
                  .join(", ");
                data.serviceCaption = rooms
                  ? `Room ${rooms}`
                  : "Room service";
              } else {
                data.serviceCaption = await serviceCaptionForTableNo(
                  nextTable,
                  authCtx,
                );
              }
            }
          } else {
            data.serviceCaption = await serviceCaptionForTableNo(
              nextTable,
              authCtx,
            );
          }
          kitchenRelevantChange = true;
        }
      }
      if (waiterName != null) {
        const nextWaiter = normWaiter(waiterName);
        if (nextWaiter !== normWaiter(order.waiterName)) {
          data.waiterName = nextWaiter;
          kitchenRelevantChange = true;
        }
      }
      if (orderAmount != null) {
        const nextAmount = Math.floor(Number(orderAmount));
        if (nextAmount !== Math.floor(Number(order.orderAmount))) {
          if (nextAmount > Math.floor(Number(order.orderAmount))) {
            const subscription = await resolveTenantSubscription(
              prisma,
              authCtx.user,
            );
            await assertRecipeStationStockForOrder(prisma, {
              hotelName: String(order.HotelName || "").trim(),
              hotelKeys: tenantHotelKeysFromContext(authCtx),
              title: order.title,
              category: order.category,
              type: order.type,
              servings: nextAmount,
              modules: subscription.modules,
              tenantHasModule,
              normalizeStation: normalizeKitchenBarStation,
            });
          }
          data.orderAmount = nextAmount;
          // Re-queue same ticket at kitchen/bar with the new total quantity.
          data.status = "Pending";
          kitchenRelevantChange = true;
        }
      }
      if (kitchenRelevantChange) {
        const prevCount =
          Number(order.orderRevisionCount) ||
          (order.orderRevisedAt || order.quantityRevisedAt ? 1 : 0);
        data.orderRevisionCount = prevCount + 1;
        data.orderRevisedAt = new Date();
      }
      if (title != null) data.title = title;

      const nextTitle =
        data.title != null ? data.title : order.title;
      if (data.title != null && String(data.title) !== String(order.title)) {
        const menuItems = await prisma.item.findMany({
          where: tenantHotelReadWhere(authCtx),
          select: { name: true, recipeJson: true },
        });
        data.unitCostAtSale = unitCostAtSaleFromItems(menuItems, nextTitle);
      }

      const tableChanged = data.tableNo != null;
      const qtyChanged = data.orderAmount != null;
      const wasRoomService = isRoomServiceTableNo(order.tableNo);
      const becomesRoomService = isRoomServiceTableNo(
        data.tableNo != null ? data.tableNo : order.tableNo,
      );

      const updated = await prisma.order.update({
        where: { id },
        data,
      });

      // Keep Active stays F&B lines aligned with café room-service edits.
      if (
        (wasRoomService || becomesRoomService) &&
        (tableChanged || qtyChanged)
      ) {
        await syncLodgingBillForRoomServiceOrderUpdate(prisma, {
          orderId: updated.id,
          prevTableNo: order.tableNo,
          nextTableNo: updated.tableNo,
          nextOrderAmount: qtyChanged ? updated.orderAmount : null,
          HotelName: updated.HotelName,
        });
      }

      return updated;
    },
      UpdatePayment: async (
      _,
      { id, payment, withBank, telebirr, telebirrAmount, bankTransferAmount, bankTipCashDeduction },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      const dbUser = await loadAuthUserFromDb(context, prisma);
      const authCtx = enrichContextUser(context, dbUser);
      const order = await findTenantOrderById(authCtx, prisma, id);
      if (!order) {
        throw new Error("Order not found or not authorized");
      }
      const isRoomService = isRoomServiceTableNo(order.tableNo);
      const canPay = roleIsOneOf(authCtx.user, [
        "Cashier",
        "Admin",
        "Manager",
        "HotelCashier",
      ]);
      // Reception may settle room-service tickets at lodging checkout only.
      const canReceptionRoomService =
        isRoomService &&
        roleIsOneOf(authCtx.user, ["Reception", "Admin", "Manager"]);
      if (!canPay && !canReceptionRoomService) {
        throw new Error("Not authorized");
      }

      const markingPaid = String(payment || "").toLowerCase() === "paid";
      if (markingPaid && !isRoomService && canPay) {
        const subscription = await resolveTenantSubscription(
          prisma,
          authCtx.user,
        );
        if (
          subscription.waiterOrderingEnabled &&
          subscription.waiterPaymentApprovalEnabled &&
          !(
            order.paymentApprovalRequestId != null &&
            Number(order.paymentApprovalRequestId) > 0
          )
        ) {
          throw new Error(
            "Wait for a waiter payment approval request before marking this order paid",
          );
        }
      }

      const data = {
        payment: payment,
        withBank: withBank,
      };
      if (withBank != null) {
        data.telebirr = withBank === true && telebirr === true;
        data.telebirrAmount =
          withBank === true && telebirr !== true && Number(telebirrAmount) > 0
            ? Number(telebirrAmount)
            : null;
      }
      if (markingPaid) {
        data.paymentApprovalRequestId = null;
      }
      if (withBank === false) {
        data.bankTransferAmount = null;
        data.bankTipCashDeduction = null;
      } else if (withBank === true) {
        if (bankTransferAmount != null) {
          data.bankTransferAmount = bankTransferAmount;
        }
        if (bankTipCashDeduction != null) {
          data.bankTipCashDeduction = bankTipCashDeduction;
        }
      }
      // Room-service settle at checkout should count as completed for café reports.
      // Analog thermal tickets have no kitchen screen — payment approval completes them.
      if (
        markingPaid &&
        String(order.status || "").toLowerCase() !== "cancelled" &&
        String(order.status || "").toLowerCase() !== "failed"
      ) {
        const analogPaid =
          (await loadTenantCafeOrderMode(prisma, tenantScopeFromContext(authCtx))) ===
          "analog";
        if (isRoomService || analogPaid) {
          data.status = "Completed";
        }
      }
      const updated = await prisma.order.update({
        where: { id: id },
        data,
      });

      if (
        markingPaid &&
        order.paymentApprovalRequestId != null &&
        Number(order.paymentApprovalRequestId) > 0
      ) {
        const resolverName =
          String(authCtx.user.UserName || authCtx.user.userName || "").trim() ||
          "Cashier";
        try {
          await prisma.waiter_payment_approval_request.updateMany({
            where: {
              id: Number(order.paymentApprovalRequestId),
              status: "pending",
            },
            data: {
              status: "approved",
              resolvedByUserName: resolverName,
              resolvedAt: new Date(),
            },
          });
        } catch {
          /* non-fatal — order is already paid */
        }
      }

      return updated;
    },
    UpdateCredit: async (_, { id, credittorName, creditAmount }, context) => {
      if (!context.user) {
        throw new Error("Not Authenticated");
      }

      try {
        const dbUser = await loadAuthUserFromDb(context, prisma);
        const authCtx = enrichContextUser(context, dbUser);
        if (!roleIsOneOf(authCtx.user, ["Cashier", "HotelCashier", "Admin", "Manager"])) {
          throw new Error("Not authorized");
        }
        const order = await findTenantOrderById(authCtx, prisma, id);

        if (!order) {
          throw new Error("Order not found or not authorized");
        }

        const updatedOrder = await prisma.order.update({
          where: { id: id },
          data: {
            credit: true,
            credittorName: credittorName,
            creditAmount: creditAmount,
            payment: "Paid",
            withBank: null,
            telebirr: null,
            telebirrAmount: null,
            ...(((await loadTenantCafeOrderMode(
              prisma,
              tenantScopeFromContext(authCtx),
            )) === "analog" &&
              String(order.status || "").toLowerCase() !== "cancelled" &&
              String(order.status || "").toLowerCase() !== "failed")
              ? { status: "Completed" }
              : {}),
          },
        });

        return updatedOrder;
      } catch (error) {
        throw error;
      }
    },
    DeleteItem: async (_, { id }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const item = await prisma.item.findUnique({
        where: { id: id },
      });
      if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
        throw new Error("Item not found or not authorized");
      }
      return await prisma.item.delete({
        where: { id: id },
      });
    },
    UpdatePityDeduction: async (_, { id, amount }, context) => {
      if (!context.user) throw new Error("Not Authenticated");

      const pityCash = await prisma.pityCash.findUnique({
        where: { id: id },
      });

      if (!pityCash || !tenantHotelReadMatches(context, pityCash.HotelName)) {
        throw new Error("Pity Cash not found or not authorized");
      }

      return await prisma.pityCash.update({
        where: { id: id },
        data: {
          amount: amount,
        },
      });
    },
    UpdateCreditRegistrantDeduction: async (_, { id, amount }, context) => {
      if (!context.user) throw new Error("Not Authenticated");

      const creditReg = await prisma.creditRegistration.findUnique({
        where: { id: id },
      });

      if (!creditReg || !tenantHotelReadMatches(context, creditReg.HotelName)) {
        throw new Error("Credit Registration not found or not authorized");
      }

      const next = Number(amount);
      if (!Number.isFinite(next) || next < 0) {
        throw new Error("Remaining credit cannot be negative");
      }

      return await prisma.creditRegistration.update({
        where: { id: id },
        data: {
          amount: next,
        },
      });
    },
    UpdateItem: async (
      _,
      { id, name, category, price, imageUrl, type, recipeJson },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      try {
        const item = await prisma.item.findUnique({
          where: { id: id },
        });
        if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
          throw new Error("Item not found or not authorized");
        }
        // Update menu recipe / price only. Do NOT rewrite Order.unitCostAtSale —
        // historical lines keep the cost frozen at their sale time; new orders
        // pick up the updated recipe on the next create.
        const updated = await prisma.item.update({
          where: { id: id },
          data: {
            name,
            price,
            category,
            type,
            imageUrl,
            ...(recipeJson !== undefined ? { recipeJson } : {}),
          },
        });
        return updated;
      } catch (e) {
        throw e;
      }
    },
    UpdateItemStationPrepQty: async (
      _,
      { id, showStationPrepQty },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      if (!roleIsOneOf(context.user, ["Admin"])) {
        throw new Error("Not authorized to update prep quantity display");
      }
      const item = await prisma.item.findUnique({
        where: { id },
      });
      if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
        throw new Error("Item not found or not authorized");
      }
      return prisma.item.update({
        where: { id },
        data: { showStationPrepQty: Boolean(showStationPrepQty) },
      });
    },
    UpdateItemSuspension: async (
      _,
      { id, isSuspended },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      if (!roleIsOneOf(context.user, ["Admin"])) {
        throw new Error("Not authorized to suspend items");
      }
      const item = await prisma.item.findUnique({
        where: { id },
      });
      if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
        throw new Error("Item not found or not authorized");
      }
      return prisma.item.update({
        where: { id },
        data: { isSuspended: Boolean(isSuspended) },
      });
    },
    UpdateStatus: async (_, { id, status }, context) => {
      const authCtx = await resolveAuthContext(context, prisma);
      if (!authCtx) {
        throw new Error(
          context.user?.__authExpired ? "JWT expired" : "Not Authenticated",
        );
      }
      const order = await findTenantOrderById(authCtx, prisma, id);
      if (!order) {
        throw new Error("Order not found or not authorized");
      }
      const next = status != null ? String(status).trim() : "";
      const nextLower = next.toLowerCase();
      const prevStatusLower = String(order.status || "").trim().toLowerCase();
      if (nextLower === "cancelled") {
        if (!(await canCancelLiveOrder(authCtx.user, order, prisma))) {
          throw new Error("Not authorized to remove this order");
        }
        if (String(order.payment || "").toLowerCase() === "paid") {
          throw new Error("Paid orders cannot be removed");
        }
        if (String(order.status || "").toLowerCase() === "cancelled") {
          throw new Error("Order is already removed");
        }
        if (!isSameCafeBusinessDay(order.createdAt)) {
          throw new Error("Only today's unpaid orders can be removed");
        }
      } else if (nextLower === "completed") {
        if (!canCompleteLiveOrder(authCtx.user, order)) {
          throw new Error("Not authorized to complete this order");
        }
      }
      const updateData = { status: status };
      if (nextLower === "cancelled") {
        updateData.cancelledBy = cancelledByLabelFromUser(authCtx.user);
      }
      if (nextLower === "completed" || nextLower === "cancelled") {
        updateData.orderRevisedAt = null;
        updateData.orderRevisionCount = 0;
      }
      const updatedOrder = await prisma.order.update({
        where: { id: id },
        data: updateData,
      });
      if (
        nextLower === "completed" &&
        prevStatusLower !== "completed"
      ) {
        try {
          const subscription = await resolveTenantSubscription(
            prisma,
            authCtx.user,
          );
          const decrementResult = await applyRecipeStockDecrementOnComplete(prisma, {
            order: updatedOrder,
            hotelKeys: tenantHotelKeysFromContext(authCtx),
            completedBy:
              cancelledByLabelFromUser(authCtx.user) ||
              authCtx.user?.name ||
              authCtx.user?.UserName ||
              "",
            modules: subscription.modules,
            tenantHasModule,
            calendarDateYmd: cafeBusinessDateYmd(new Date()),
            normalizeStation: normalizeKitchenBarStation,
            kitchenBarStationPrismaWhere,
            sumApprovedStockOutToStation,
            findPreviousKitchenBarRow,
            computeClosingOnHand,
          });
          if (decrementResult?.skipped) {
            console.info(
              `[atrio] Order ${updatedOrder.id} recipe decrement: ${decrementResult.reason}`,
            );
          }
        } catch (err) {
          console.warn(
            "[atrio] Recipe stock decrement failed after order complete:",
            err?.message || err,
          );
        }
      }
      if (
        nextLower === "cancelled" &&
        isRoomServiceTableNo(updatedOrder.tableNo)
      ) {
        try {
          await removeRoomServiceOrderFromLodgingBill(prisma, updatedOrder);
        } catch (err) {
          console.warn(
            "[atrio] Failed to remove cancelled room-service order from lodging bill:",
            err?.message || err,
          );
        }
      } else if (
        (nextLower === "completed" || nextLower === "pending") &&
        isRoomServiceTableNo(updatedOrder.tableNo)
      ) {
        try {
          await syncCafeOrderFulfillmentToBillLine(
            prisma,
            updatedOrder,
            cancelledByLabelFromUser(authCtx.user) || authCtx.user?.name || "",
          );
        } catch (err) {
          console.warn(
            "[atrio] Failed to sync room-service fulfillment to lodging bill:",
            err?.message || err,
          );
        }
      }
      return updatedOrder;
    },
    CreateWaiter: async (
      _,
      { name, age, sex, experience, phoneNumber, passkey, isActive },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      const normalizedPasskey = normalizeWaiterPasskey(passkey);
      await assertPasskeyAvailable(prisma, normalizedPasskey);
      return await prisma.waiter.create({
        data: {
          name,
          HotelName: tenantScopeFromContext(context),
          age,
          sex,
          experience,
          phoneNumber,
          passkey: normalizedPasskey,
          isActive: isActive == null ? true : Boolean(isActive),
          price: [],
          tablesServed: [],
          payment: [],
          incomeAt: [],
        },
      });
    },
    CreateTable: async (_, { tableNo, capacity, orderCaption }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const caption =
        orderCaption != null ? String(orderCaption).trim() : "";
      return await prisma.table.create({
        data: {
          tableNo,
          HotelName: tenantScopeFromContext(context),
          capacity,
          orderCaption: caption || null,
          price: [], // default empty array
          payment: [], // default empty array
          incomeAt: [],
        },
      });
    },
    UpdatePaymentWaiter: async (
      _,
      { payment, price, tablesServed, incomeAt, id },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      const waiter = await prisma.waiter.findUnique({
        where: { id: id },
      });
      if (!waiter || !tenantHotelReadMatches(context, waiter.HotelName)) {
        throw new Error("Waiter not found or not authorized");
      }
      // combine existing arrays with new values so we don't overwrite
      const existingPayment = Array.isArray(waiter.payment)
        ? waiter.payment
        : [];
      const existingPrice = Array.isArray(waiter.price) ? waiter.price : [];
      const existingTables = Array.isArray(waiter.tablesServed)
        ? waiter.tablesServed
        : [];
      const existingIncomeAt = Array.isArray(waiter.incomeAt)
        ? waiter.incomeAt
        : [];
      const newIncomeAt = Array.isArray(incomeAt) ? incomeAt : [];
      return await prisma.waiter.update({
        where: { id: id },
        data: {
          payment: [...existingPayment, ...payment],
          price: [...existingPrice, ...price],
          tablesServed: [...existingTables, ...tablesServed],
          incomeAt: [...existingIncomeAt, ...newIncomeAt],
        },
      });
    },
    UpdatePaymentTable: async (_, { id, payment, price, incomeAt }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const table = await prisma.table.findUnique({
        where: { id: id },
      });
      if (!table || !tenantHotelReadMatches(context, table.HotelName)) {
        throw new Error("Table not found or not authorized");
      }
      const existingPayment = Array.isArray(table.payment) ? table.payment : [];
      const existingPrice = Array.isArray(table.price) ? table.price : [];
      const existingIncomeAt = Array.isArray(table.incomeAt)
        ? table.incomeAt
        : [];
      const newIncomeAt = Array.isArray(incomeAt) ? incomeAt : [];
      return await prisma.table.update({
        where: { id: id },
        data: {
          payment: [...existingPayment, ...payment],
          price: [...existingPrice, ...price],
          incomeAt: [...existingIncomeAt, ...newIncomeAt],
        },
      });
    },
    DeleteWaiter: async (_, { id }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const waiter = await prisma.waiter.findUnique({
        where: { id: id },
      });
      if (!waiter || !tenantHotelReadMatches(context, waiter.HotelName)) {
        throw new Error("Waiter not found or not authorized");
      }
      return await prisma.waiter.delete({
        where: { id: id },
      });
    },
    DeleteTable: async (_, { id }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const table = await prisma.table.findUnique({
        where: { id: id },
      });
      if (!table || !tenantHotelReadMatches(context, table.HotelName)) {
        throw new Error("Table not found or not authorized");
      }
      return await prisma.table.delete({
        where: { id: id },
      });
    },
    UpdateWaiter: async (
      _,
      { id, name, age, sex, experience, phoneNumber, passkey, isActive },
      context,
    ) => {
      if (!context.user) throw new Error("Not authenticated");
      const waiter = await prisma.waiter.findUnique({
        where: { id: id },
      });
      if (!waiter || !tenantHotelReadMatches(context, waiter.HotelName)) {
        throw new Error("Waiter not found or not authorized");
      }
      const data = {
        name: name,
        age: age,
        sex: sex,
        experience: experience,
        phoneNumber: phoneNumber,
      };
      if (passkey !== undefined) {
        const normalizedPasskey = normalizeWaiterPasskey(passkey);
        await assertPasskeyAvailable(prisma, normalizedPasskey, id);
        data.passkey = normalizedPasskey;
      }
      if (isActive !== undefined && isActive !== null) {
        data.isActive = Boolean(isActive);
      }
      return await prisma.waiter.update({
        where: { id: id },
        data,
      });
    },
    UpdateTable: async (_, { id, tableNo, capacity, orderCaption }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const table = await prisma.table.findUnique({
        where: { id: id },
      });
      if (!table || !tenantHotelReadMatches(context, table.HotelName)) {
        throw new Error("Table not found or not authorized");
      }
      const data = { tableNo, capacity };
      if (orderCaption !== undefined) {
        const caption = String(orderCaption ?? "").trim();
        data.orderCaption = caption || null;
      }
      return await prisma.table.update({
        where: { id: id },
        data,
      });
    },
    CreateCreditLevel: async (
      _,
      { level, requiredAmount, timeInterval, timeFrame },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.creditLevel.create({
        data: {
          level,
          requiredAmount,
          timeInterval,
          timeFrame,
          HotelName: tenantScopeFromContext(context),
        },
      });
    },
    CreatePityCash: async (_, { amount, startDate, endDate }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      return await prisma.pityCash.create({
        data: {
          amount,
          startDate,
          endDate,
          HotelName: tenantScopeFromContext(context),
        },
      });
    },
    CreditRegistration: async (
      _,
      {
        name,
        imageUrl,
        sex,
        creditLevel,
        phoneNumber,
        amount,
        timeInterval,
        timeFrame,
        paidAmount,
        registrationDate,
        registrantType,
        companyTinNumber,
        affiliatedCompany,
      },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      const tenant = tenantScopeFromContext(context);
      const requested = Number(amount);
      const paid = Number(paidAmount) || 0;
      if (!Number.isFinite(requested) || requested <= 0) {
        throw new Error("Requested credit must be greater than zero");
      }
      if (paid < 0 || paid > requested + 1e-6) {
        throw new Error("Presale paid cannot exceed requested credit");
      }
      const tierRow = await prisma.creditLevel.findFirst({
        where: { HotelName: tenant, level: String(creditLevel).trim() },
      });
      if (tierRow && requested > Number(tierRow.requiredAmount) + 1e-6) {
        throw new Error(
          `Requested credit cannot exceed ${creditLevel} tier maximum of ETB ${tierRow.requiredAmount}`,
        );
      }
      const role = String(context.user.Role || "");
      const type = String(registrantType || "STAFF").trim().toUpperCase();
      const approvalStatus = role === "Admin" ? "AUTHORIZED" : "PENDING_ADMIN";
      const adminActorName =
        role === "Admin" ? String(context.user.UserName || "").trim() : null;
      const adminAuthorizedAt = role === "Admin" ? new Date() : null;
      return await prisma.creditRegistration.create({
        data: {
          name,
          imageUrl,
          sex,
          creditLevel,
          phoneNumber,
          amount: requested,
          timeInterval,
          timeFrame,
          paidAmount: paid,
          registrationDate,
          HotelName: tenant,
          registrantType: type === "COMPANY" ? "COMPANY" : "STAFF",
          approvalStatus,
          companyTinNumber: String(companyTinNumber || "").trim(),
          affiliatedCompany: String(affiliatedCompany || "").trim(),
          adminActorName: adminActorName || undefined,
          adminAuthorizedAt: adminAuthorizedAt || undefined,
        },
      });
    },
    AuthorizeCreditRegistration: async (_, { id }, context) => {
      assertRole(context, ["Admin"]);
      const creditReg = await prisma.creditRegistration.findUnique({
        where: { id },
      });
      if (
        !creditReg ||
        !tenantHotelReadMatches(context, creditReg.HotelName)
      ) {
        throw new Error("Credit registration not found");
      }
      return await prisma.creditRegistration.update({
        where: { id },
        data: {
          approvalStatus: "AUTHORIZED",
          rejectionReason: null,
          adminActorName: String(context.user.UserName || "").trim() || null,
          adminAuthorizedAt: new Date(),
        },
      });
    },
    RejectCreditRegistration: async (_, { id, reason }, context) => {
      assertRole(context, ["Admin"]);
      const creditReg = await prisma.creditRegistration.findUnique({
        where: { id },
      });
      if (
        !creditReg ||
        !tenantHotelReadMatches(context, creditReg.HotelName)
      ) {
        throw new Error("Credit registration not found");
      }
      return await prisma.creditRegistration.update({
        where: { id },
        data: {
          approvalStatus: "REJECTED",
          rejectionReason: String(reason || "").trim() || "Rejected by admin",
          adminActorName: String(context.user.UserName || "").trim() || null,
          adminAuthorizedAt: new Date(),
        },
      });
    },
    ItemRegistration: async (
      _,
      {
        name,
        imageUrl,
        category,
        amount,
        measuredBy,
        unitPrice,
        registrationDate,
        expireDate,
        supplierName,
        supplierPhone,
        Address,
        purchaseWithVat,
        supplierTinNumber,
        paidAmount,
        purchaseRequestId,
        voucherNumber: sharedVoucherNumber,
      },
      context
    ) => {
      assertRole(context, ["Store"]);
      const tenant = tenantScopeFromContext(context);
      if (purchaseRequestId != null) {
        const pr = await prisma.purchaseRequest.findUnique({
          where: { id: purchaseRequestId },
        });
        if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
          throw new Error("Purchase request not found");
        }
        if (!isPurchaseRequestAuthorized(pr.status)) {
          throw new Error(
            "Purchase request must be authorized by manager before receiving stock",
          );
        }
      }
      const shared = Math.floor(Number(sharedVoucherNumber) || 0);
      const voucherNumber =
        shared > 0
          ? shared
          : (
              await allocateVoucherNumber(
                prisma,
                tenant,
                VOUCHER_TYPES.ITEM_REGISTRATION,
                tenantHotelKeysFromContext(context),
              )
            ).voucherNumber;
      const row = await prisma.itemRegistration.create({
        data: {
          name,
          imageUrl,
          category,
          amount,
          measuredBy,
          unitPrice,
          registrationDate,
          expireDate,
          supplierName,
          supplierPhone,
          Address,
          purchaseWithVat: isVatEnabled(purchaseWithVat),
          supplierTinNumber: String(supplierTinNumber ?? "").trim(),
          paidAmount,
          HotelName: tenant,
          voucherNumber,
          purchaseRequestId: purchaseRequestId ?? null,
          approvalStatus: isLodgingBusiness(context) ? PENDING_STORE : "AUTHORIZED",
          statusBy: isLodgingBusiness(context)
            ? String(context.user.UserName ?? "").trim()
            : undefined,
        },
      });
      return withVoucherDisplay(row);
    },

    createItemRegistrationsBatch: async (
      _,
      { lines, receivedByDepartment, receivedByLeaderName },
      context,
    ) => {
      assertRole(context, ["Store"]);
      const items = Array.isArray(lines) ? lines : [];
      if (!items.length) throw new Error("At least one registration line is required");
      const isLodging = isLodgingBusiness(context);
      const deptCode = String(receivedByDepartment ?? "").trim();
      // Hotels/resorts/pensions track who received the goods via department
      // leaders. Cafe/restaurant businesses don't, so the "received by" snapshot
      // is skipped for them entirely.
      if (isLodging && !REGISTRATION_RECEIVED_BY_DEPARTMENTS.includes(deptCode)) {
        throw new Error("Received by must be Store, Kitchen, or Bar");
      }
      const { tenant, voucherNumber } = await allocateSharedVoucherForTenant(
        prisma,
        context,
        VOUCHER_TYPES.ITEM_REGISTRATION,
      );
      const receiptSnap = isLodging
        ? registrationReceiptSnapshots(
            await fetchLeaderMap(prisma, tenant),
            deptCode,
            receivedByLeaderName,
          )
        : {
            receivedByDepartment: "",
            receivedByLeaderName: "",
            financeDeptLeaderName: "",
            gmDeptLeaderName: "",
          };
      const approvalStatus = isLodging ? PENDING_STORE : "AUTHORIZED";
      for (const line of items) {
        if (line.purchaseRequestId != null) {
          const pr = await prisma.purchaseRequest.findUnique({
            where: { id: line.purchaseRequestId },
          });
          if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
            throw new Error("Purchase request not found");
          }
          if (!isPurchaseRequestAuthorized(pr.status)) {
            throw new Error(
              "Purchase request must be authorized by manager before receiving stock",
            );
          }
        }
      }
      const rows = await createItemRegistrationRowsInTransaction(
        prisma,
        items,
        tenant,
        voucherNumber,
        receiptSnap,
        approvalStatus,
        context.user.UserName,
      );
      return rows.map(withVoucherDisplay);
    },

    DeleteCreditLevel: async (_, { id }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const creditLevel = await prisma.creditLevel.findUnique({
        where: { id: id },
      });
      if (!creditLevel || !tenantHotelReadMatches(context, creditLevel.HotelName)) {
        throw new Error("Credit Level not found or not authorized");
      }
      return await prisma.creditLevel.delete({
        where: { id: id },
      });
    },
    DeletePityCash: async (_, { id }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const pityCash = await prisma.pityCash.findUnique({
        where: { id: id },
      });
      if (!pityCash || !tenantHotelReadMatches(context, pityCash.HotelName)) {
        throw new Error("Pity Cash not found or not authorized");
      }
      return await prisma.pityCash.delete({
        where: { id: id },
      });
    },
    DeleteCreditRegistration: async (_, { id }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const creditRegistration = await prisma.creditRegistration.findUnique({
        where: { id: id },
      });
      if (
        !creditRegistration ||
        !tenantHotelReadMatches(context, creditRegistration.HotelName)
      ) {
        throw new Error("Credit Registration not found or not authorized");
      }
      return await prisma.creditRegistration.delete({
        where: { id: id },
      });
    },
    DeleteItemRegistration: async (_, { id }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const itemRegistration = await prisma.itemRegistration.findUnique({
        where: { id: id },
      });
      if (
        !itemRegistration ||
        !tenantHotelReadMatches(context, itemRegistration.HotelName)
      ) {
        throw new Error("Item Registration not found or not authorized");
      }
      if (
        context.user.Role === "Store" &&
        itemRegistration.approvalStatus !== PENDING_STORE
      ) {
        if (
          isItemRegistrationActive(itemRegistration.approvalStatus) &&
          Number(itemRegistration.amount) === 0
        ) {
          return await prisma.itemRegistration.delete({
            where: { id: id },
          });
        }
        throw new Error(
          "Only registrations awaiting your review can be deleted",
        );
      }
      return await prisma.itemRegistration.delete({
        where: { id: id },
      });
    },
    UpdateCreditLevel: async (
      _,
      { id, level, requiredAmount, timeInterval, timeFrame },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      const creditLevel = await prisma.creditLevel.findUnique({
        where: { id: id },
      });
      if (!creditLevel || !tenantHotelReadMatches(context, creditLevel.HotelName)) {
        throw new Error("Credit Level not found or not authorized");
      }
      return await prisma.creditLevel.update({
        where: { id: id },
        data: {
          level,
          requiredAmount,
          timeInterval,
          timeFrame,
        },
      });
    },
    UpdatePityCash: async (_, { id, amount, startDate, endDate }, context) => {
      if (!context.user) throw new Error("Not Authenticated");
      const pityCash = await prisma.pityCash.findUnique({
        where: { id: id },
      });
      if (!pityCash || !tenantHotelReadMatches(context, pityCash.HotelName)) {
        throw new Error("Pity Cash not found or not authorized");
      }
      return await prisma.pityCash.update({
        where: { id: id },
        data: {
          amount,
          startDate,
          endDate,
        },
      });
    },
    UpdateCreditRegistration: async (
      _,
      {
        id,
        imageUrl,
        name,
        sex,
        creditLevel,
        phoneNumber,
        amount,
        timeInterval,
        timeFrame,
        paidAmount,
        registrationDate,
      },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      const creditReg = await prisma.creditRegistration.findUnique({
        where: { id: id },
      });
      if (!creditReg || !tenantHotelReadMatches(context, creditReg.HotelName)) {
        throw new Error("Credit Registration not found or not authorized");
      }
      return await prisma.creditRegistration.update({
        where: { id: id },
        data: {
          name,
          imageUrl,
          sex,
          creditLevel,
          phoneNumber,
          amount,
          timeInterval,
          timeFrame,
          paidAmount,
          registrationDate,
        },
      });
    },
    UpdateItemRegistration: async (
      _,
      {
        id,
        name,
        imageUrl,
        category,
        amount,
        measuredBy,
        unitPrice,
        registrationDate,
        expireDate,
        supplierName,
        supplierPhone,
        Address,
        purchaseWithVat,
        supplierTinNumber,
        paidAmount,
      },
      context,
    ) => {
      if (!context.user) throw new Error("Not Authenticated");
      const itemReg = await prisma.itemRegistration.findUnique({
        where: { id: id },
      });
      if (!itemReg || !tenantHotelReadMatches(context, itemReg.HotelName)) {
        throw new Error("Item Registration not found or not authorized");
      }
      if (
        context.user.Role === "Store" &&
        itemReg.approvalStatus !== PENDING_STORE
      ) {
        const incoming = {
          name,
          imageUrl,
          category,
          measuredBy,
          unitPrice,
          registrationDate,
          expireDate,
          supplierName,
          supplierPhone,
          Address,
          purchaseWithVat,
          supplierTinNumber,
          paidAmount,
        };
        if (isStoreInventoryQuantityAdjustment(itemReg, amount, incoming)) {
          const deduct = Number(itemReg.amount) - Number(amount);
          assertMovableStockAmount(itemReg.amount, deduct);
          return await prisma.itemRegistration.update({
            where: { id: id },
            data: { amount: Number(amount) },
          });
        }
        throw new Error(
          "Only registrations awaiting your review can be edited",
        );
      }
      return await prisma.itemRegistration.update({
        where: { id: id },
        data: {
          name,
          imageUrl,
          category,
          amount,
          measuredBy,
          unitPrice,
          registrationDate,
          expireDate,
          supplierName,
          supplierPhone,
          Address,
          purchaseWithVat: isVatEnabled(purchaseWithVat),
          supplierTinNumber: String(supplierTinNumber ?? "").trim(),
          paidAmount
        },
      });
    },

    submitItemRegistrationsToCostControl: async (_, { ids }, context) => {
      assertStoreUser(context);
      const uniqueIds = [...new Set((ids || []).map((x) => Math.floor(Number(x))).filter((x) => x > 0))];
      if (!uniqueIds.length) throw new Error("Select at least one line");
      const rows = await prisma.itemRegistration.findMany({
        where: { id: { in: uniqueIds } },
      });
      if (rows.length !== uniqueIds.length) {
        throw new Error("One or more registrations were not found");
      }
      for (const item of rows) {
        if (!tenantHotelReadMatches(context, item.HotelName)) {
          throw new Error("Registration not found");
        }
        assertRegistrationPendingStore(item);
      }
      const batchUpdated = await batchUpdateItemRegistrations(
        prisma,
        uniqueIds,
        { approvalStatus: PENDING_STORE },
        { approvalStatus: "PENDING_CC" },
      );
      if (!batchUpdated) {
        throw new Error("One or more registrations could not be submitted");
      }
      return batchUpdated.map(withVoucherDisplay);
    },

    createCostControllerProfile: async (_, { displayName }, context) => {
      assertRole(context, ["Manager"]);
      const tenant = tenantScopeFromContext(context);
      return await prisma.costControllerProfile.create({
        data: {
          displayName: String(displayName).trim(),
          HotelName: tenant,
        },
      });
    },
    deleteCostControllerProfile: async (_, { id }, context) => {
      assertRole(context, ["Manager"]);
      const row = await prisma.costControllerProfile.findUnique({
        where: { id },
      });
      if (!row || !tenantRegistryReadMatches(context, row.HotelName)) {
        throw new Error("Profile not found");
      }
      await prisma.costControllerProfile.delete({ where: { id } });
      return true;
    },

    upsertDepartmentLeader: async (_, { department, leaderName }, context) => {
      assertRole(context, ["Manager"]);
      const dept = String(department ?? "").trim();
      const name = String(leaderName ?? "")
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .join(", ");
      if (!MANAGEABLE_DEPARTMENTS.includes(dept)) {
        throw new Error("Invalid department");
      }
      if (name.length < 2) {
        throw new Error("Leader name must be at least 2 characters");
      }
      const tenant = tenantScopeFromContext(context);
      const row = await prisma.departmentLeader.upsert({
        where: {
          HotelName_department: { HotelName: tenant, department: dept },
        },
        create: { HotelName: tenant, department: dept, leaderName: name },
        update: { leaderName: name },
      });
      return row;
    },

    deleteDepartmentLeader: async (_, { department }, context) => {
      assertRole(context, ["Manager"]);
      const dept = String(department ?? "").trim();
      if (!MANAGEABLE_DEPARTMENTS.includes(dept)) {
        throw new Error("Invalid department");
      }
      const tenant = tenantScopeFromContext(context);
      const row = await prisma.departmentLeader.findUnique({
        where: {
          HotelName_department: { HotelName: tenant, department: dept },
        },
      });
      if (!row) throw new Error("Department leader not found");
      await prisma.departmentLeader.delete({
        where: {
          HotelName_department: { HotelName: tenant, department: dept },
        },
      });
      return true;
    },

    updateTenantHotelPhone: async (
      _,
      { hotelPhone, hotelPhoneSecondary },
      context,
    ) => {
      assertRole(context, ["Manager"]);
      const tin = tenantScopeFromContext(context);
      if (!tin) throw new Error("Tenant scope required");
      const phone = String(hotelPhone ?? "").trim().slice(0, 40);
      const phone2 = String(hotelPhoneSecondary ?? "").trim().slice(0, 40);
      if (!phone) throw new Error("Primary hotel phone is required");
      const user = await prisma.user.findFirst({
        where: { tinNumber: tin },
        select: {
          HotelName: true,
          LogoUrl: true,
          modules: true,
          businessType: true,
        },
      });
      const account = await prisma.tenant_account.upsert({
        where: { tinNumber: tin },
        create: {
          tinNumber: tin,
          hotelDisplayName: String(user?.HotelName || tin).trim() || tin,
          logoUrl: user?.LogoUrl || null,
          modules: user?.modules ?? undefined,
          businessType: user?.businessType || null,
          hotelPhone: phone,
          hotelPhoneSecondary: phone2,
        },
        update: {
          hotelPhone: phone,
          hotelPhoneSecondary: phone2,
        },
      });
      return {
        tinNumber: account.tinNumber,
        hotelPhone: String(account.hotelPhone ?? ""),
        hotelPhoneSecondary: String(account.hotelPhoneSecondary ?? ""),
        hotelDisplayName: account.hotelDisplayName,
      };
    },

    createPurchaseRequest: async (
      _,
      {
        itemName,
        quantity,
        measuredBy,
        entranceDate,
        notes,
        estimatedUnitPrice,
        supplierName,
        supplierPhone,
        category,
        purchaseWithVat,
      },
      context,
    ) => {
      assertRole(context, ["Store"]);
      const tenant = tenantScopeFromContext(context);
      const { voucherNumber } = await allocateVoucherNumber(
        prisma,
        tenant,
        VOUCHER_TYPES.PURCHASE_REQUEST,
        tenantHotelKeysFromContext(context),
      );
      const row = await prisma.purchaseRequest.create({
        data: {
          HotelName: tenant,
          itemName: String(itemName).trim(),
          quantity,
          measuredBy,
          entranceDate: entranceDate ?? new Date(),
          notes: notes ?? "",
          estimatedUnitPrice: estimatedUnitPrice ?? 0,
          supplierName: supplierName ?? "",
          supplierPhone: supplierPhone ?? "",
          category: category ?? "Others",
          purchaseWithVat: isVatEnabled(purchaseWithVat),
          status: PENDING_STORE,
          storeUserName: context.user.UserName,
          voucherNumber,
        },
      });
      return withVoucherDisplay(row);
    },

    createPurchaseRequestsBatch: async (
      _,
      { lines, requestedByDepartment, requestedByLeaderName },
      context,
    ) => {
      assertRole(context, ["Store"]);
      const items = Array.isArray(lines) ? lines : [];
      if (!items.length) throw new Error("At least one purchase line is required");
      const deptCode = normalizeDepartmentCode(String(requestedByDepartment ?? "").trim());
      if (!PURCHASE_REQUESTED_BY_DEPARTMENTS.includes(deptCode)) {
        throw new Error("Requested by department is invalid");
      }
      const { tenant, voucherNumber } = await allocateSharedVoucherForTenant(
        prisma,
        context,
        VOUCHER_TYPES.PURCHASE_REQUEST,
      );
      const leaderMap = await fetchLeaderMap(prisma, tenant);
      const receiptSnap = requestReceiptSnapshots(leaderMap, deptCode, {
        storeUserName: context.user.UserName,
        requestedByLeaderName,
      });
      const rows = await createPurchaseRequestRowsInTransaction(
        prisma,
        items,
        tenant,
        voucherNumber,
        receiptSnap,
        context.user.UserName,
      );
      return rows.map(withVoucherDisplay);
    },

    updatePurchaseRequestStoreDraft: async (
      _,
      {
        id,
        itemName,
        quantity,
        measuredBy,
        entranceDate,
        notes,
        estimatedUnitPrice,
        supplierName,
        supplierPhone,
        category,
        purchaseWithVat,
      },
      context,
    ) => {
      assertStoreUser(context);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      assertPurchasePendingStore(pr);
      const data = {};
      if (itemName != null) data.itemName = String(itemName).trim();
      if (quantity != null) data.quantity = quantity;
      if (measuredBy != null) data.measuredBy = measuredBy;
      if (entranceDate != null) data.entranceDate = entranceDate;
      if (notes != null) data.notes = notes;
      if (estimatedUnitPrice != null) data.estimatedUnitPrice = estimatedUnitPrice;
      if (supplierName != null) data.supplierName = supplierName;
      if (supplierPhone != null) data.supplierPhone = supplierPhone;
      if (category != null) data.category = category;
      if (purchaseWithVat != null) {
        data.purchaseWithVat = isVatEnabled(purchaseWithVat);
      }
      const row = await prisma.purchaseRequest.update({ where: { id }, data });
      return withVoucherDisplay(row);
    },

    deletePurchaseRequestStoreDraft: async (_, { id }, context) => {
      assertStoreUser(context);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      assertPurchasePendingStore(pr);
      await prisma.purchaseRequest.delete({ where: { id } });
      return true;
    },

    updatePurchaseRequest: async (
      _,
      {
        id,
        itemName,
        quantity,
        measuredBy,
        entranceDate,
        notes,
        estimatedUnitPrice,
        supplierName,
        supplierPhone,
        category,
        purchaseWithVat,
      },
      context,
    ) => {
      assertRole(context, ["Manager"]);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      assertPurchaseAuthorizedForManagerEdit(pr);
      const data = {};
      if (itemName != null) data.itemName = String(itemName).trim();
      if (quantity != null) data.quantity = quantity;
      if (measuredBy != null) data.measuredBy = measuredBy;
      if (entranceDate != null) data.entranceDate = entranceDate;
      if (notes != null) data.notes = notes;
      if (estimatedUnitPrice != null) data.estimatedUnitPrice = estimatedUnitPrice;
      if (supplierName != null) data.supplierName = supplierName;
      if (supplierPhone != null) data.supplierPhone = supplierPhone;
      if (category != null) data.category = category;
      if (purchaseWithVat != null) {
        data.purchaseWithVat = isVatEnabled(purchaseWithVat);
      }
      const row = await prisma.purchaseRequest.update({ where: { id }, data });
      return withVoucherDisplay(row);
    },

    deletePurchaseRequest: async (_, { id }, context) => {
      assertRole(context, ["Manager"]);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      assertPurchaseAuthorizedForManagerEdit(pr);
      const receivedCount = await prisma.itemRegistration.count({
        where: { purchaseRequestId: id },
      });
      if (receivedCount > 0) {
        throw new Error(
          "Cannot delete: stock has already been received against this purchase request",
        );
      }
      await prisma.purchaseRequest.delete({ where: { id } });
      return true;
    },

    submitPurchaseRequestsToCostControl: async (_, { ids }, context) => {
      assertStoreUser(context);
      const uniqueIds = [...new Set((ids || []).map((x) => Math.floor(Number(x))).filter((x) => x > 0))];
      if (!uniqueIds.length) throw new Error("Select at least one line");
      const rows = await prisma.purchaseRequest.findMany({
        where: { id: { in: uniqueIds } },
      });
      if (rows.length !== uniqueIds.length) {
        throw new Error("One or more purchase requests were not found");
      }
      for (const pr of rows) {
        if (!tenantHotelReadMatches(context, pr.HotelName)) {
          throw new Error("Purchase request not found");
        }
        assertPurchasePendingStore(pr);
      }
      const batchUpdated = await batchUpdatePurchaseRequests(
        prisma,
        uniqueIds,
        { status: PENDING_STORE },
        { status: "PENDING_CC" },
      );
      if (!batchUpdated) {
        throw new Error("One or more purchase requests could not be submitted");
      }
      return batchUpdated.map(withVoucherDisplay);
    },

    approvePurchaseRequestCC: async (
      _,
      { id, costControllerProfileId },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (pr.status !== "PENDING_CC") {
        throw new Error("Request is not awaiting cost control check");
      }
      const prof = await prisma.costControllerProfile.findFirst({
        where: {
          id: costControllerProfileId,
          HotelName: pr.HotelName,
        },
      });
      if (!prof) {
        throw new Error("Select a registered cost controller identity");
      }
      const row = await prisma.purchaseRequest.update({
        where: { id },
        data: {
          status: "PENDING_FINANCE",
          ccProfileId: prof.id,
          ccActorName: prof.displayName,
          ccApprovedAt: new Date(),
          rejectionReason: null,
        },
      });
      return withVoucherDisplay(row);
    },

    approvePurchaseRequestsCCBatch: async (
      _,
      { ids, costControllerProfileId },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.purchaseRequest.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Purchase request not found");
      const hotel = rows[0].HotelName;
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Purchase request not found");
      }
      if (!rows.every((r) => r.HotelName === hotel)) {
        throw new Error("All requests must belong to the same property");
      }
      if (!rows.every((r) => r.status === "PENDING_CC")) {
        throw new Error("One or more requests are not awaiting cost control check");
      }
      const prof = await prisma.costControllerProfile.findFirst({
        where: { id: costControllerProfileId, HotelName: hotel },
      });
      if (!prof) {
        throw new Error("Select a registered cost controller identity");
      }
      const now = new Date();
      const updated = await batchUpdatePurchaseRequests(
        prisma,
        unique,
        { HotelName: hotel, status: "PENDING_CC" },
        {
          status: "PENDING_FINANCE",
          ccProfileId: prof.id,
          ccActorName: prof.displayName,
          ccApprovedAt: now,
          rejectionReason: null,
        },
      );
      if (!updated) {
        throw new Error("One or more requests are not awaiting cost control check");
      }
      return updated.map(withVoucherDisplay);
    },

    rejectPurchaseRequestCC: async (_, { id, reason }, context) => {
      assertRole(context, ["CostControl"]);
      const rejectionReason = requireRejectionReason(reason);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (pr.status !== "PENDING_CC") {
        throw new Error("Request is not awaiting cost control approval");
      }
      return await prisma.purchaseRequest.update({
        where: { id },
        data: {
          status: "REJECTED_CC",
          rejectionReason,
        },
      });
    },

    rejectPurchaseRequestsCCBatch: async (_, { ids, reason }, context) => {
      assertRole(context, ["CostControl"]);
      const rejectionReason = requireRejectionReason(reason);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.purchaseRequest.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Purchase request not found");
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Purchase request not found");
      }
      if (!rows.every((r) => r.status === "PENDING_CC")) {
        throw new Error("One or more requests are not awaiting cost control approval");
      }
      const updated = await batchUpdatePurchaseRequests(
        prisma,
        unique,
        { status: "PENDING_CC" },
        {
          status: "REJECTED_CC",
          rejectionReason,
        },
      );
      if (!updated) {
        throw new Error("One or more requests are not awaiting cost control approval");
      }
      return updated.map(withVoucherDisplay);
    },

    approvePurchaseRequestFinance: async (_, { id }, context) => {
      assertRole(context, ["Finance"]);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (pr.status !== "PENDING_FINANCE") {
        throw new Error("Request is not awaiting finance approval");
      }
      const row = await prisma.purchaseRequest.update({
        where: { id },
        data: {
          status: "PENDING_MANAGER",
          financeApprovedAt: new Date(),
          financeActorName: context.user.UserName,
          rejectionReason: null,
        },
      });
      return withVoucherDisplay(row);
    },

    approvePurchaseRequestsFinanceBatch: async (_, { ids }, context) => {
      assertRole(context, ["Finance"]);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.purchaseRequest.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Purchase request not found");
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Purchase request not found");
      }
      if (!rows.every((r) => r.status === "PENDING_FINANCE")) {
        throw new Error("One or more requests are not awaiting finance approval");
      }
      const now = new Date();
      const actor = context.user.UserName;
      const updated = await batchUpdatePurchaseRequests(
        prisma,
        unique,
        { status: "PENDING_FINANCE" },
        {
          status: "PENDING_MANAGER",
          financeApprovedAt: now,
          financeActorName: actor,
          rejectionReason: null,
        },
      );
      if (!updated) {
        throw new Error("One or more requests are not awaiting finance approval");
      }
      return updated.map(withVoucherDisplay);
    },

    authorizePurchaseRequestManager: async (_, { id }, context) => {
      assertRole(context, ["Manager"]);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (pr.status !== "PENDING_MANAGER") {
        throw new Error("Request is not awaiting manager authorization");
      }
      const row = await prisma.purchaseRequest.update({
        where: { id },
        data: {
          status: "AUTHORIZED",
          managerAuthorizedAt: new Date(),
          managerActorName: context.user.UserName,
          rejectionReason: null,
        },
      });
      return withVoucherDisplay(row);
    },

    rejectPurchaseRequestFinance: async (_, { id, reason }, context) => {
      assertRole(context, ["Finance"]);
      const rejectionReason = requireRejectionReason(reason);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (pr.status !== "PENDING_FINANCE") {
        throw new Error("Request is not awaiting finance approval");
      }
      return await prisma.purchaseRequest.update({
        where: { id },
        data: {
          status: "REJECTED_FINANCE",
          rejectionReason,
        },
      });
    },

    rejectPurchaseRequestsFinanceBatch: async (_, { ids, reason }, context) => {
      assertRole(context, ["Finance"]);
      const rejectionReason = requireRejectionReason(reason);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.purchaseRequest.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Purchase request not found");
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Purchase request not found");
      }
      if (!rows.every((r) => r.status === "PENDING_FINANCE")) {
        throw new Error("Request is not awaiting finance approval");
      }
      const updated = await batchUpdatePurchaseRequests(
        prisma,
        unique,
        { status: "PENDING_FINANCE" },
        {
          status: "REJECTED_FINANCE",
          rejectionReason,
        },
      );
      if (!updated) {
        throw new Error("Request is not awaiting finance approval");
      }
      return updated.map(withVoucherDisplay);
    },

    rejectPurchaseRequestManager: async (_, { id, reason }, context) => {
      assertRole(context, ["Manager"]);
      const rejectionReason = requireRejectionReason(reason);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (pr.status !== "PENDING_MANAGER") {
        throw new Error("Request is not awaiting manager authorization");
      }
      const row = await prisma.purchaseRequest.update({
        where: { id },
        data: {
          status: "REJECTED_MANAGER",
          rejectionReason,
        },
      });
      return withVoucherDisplay(row);
    },

    submitPurchaseRequestUnitPriceChange: async (
      _,
      { id, proposedUnitPrice },
      context,
    ) => {
      assertRole(context, ["Store"]);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (!isPurchaseRequestAuthorized(pr.status)) {
        throw new Error("Only authorized purchase requests can revise unit price");
      }
      const price = Number(proposedUnitPrice);
      if (!(price >= 0)) throw new Error("Invalid unit price");
      const row = await prisma.purchaseRequest.update({
        where: { id },
        data: {
          pendingUnitPrice: price,
          unitPriceChangeStatus: "PENDING_CC",
        },
      });
      return withVoucherDisplay(row);
    },

    checkPurchaseRequestUnitPriceCC: async (
      _,
      { id, costControllerProfileId },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (pr.unitPriceChangeStatus !== "PENDING_CC") {
        throw new Error("No unit price change awaiting cost control");
      }
      const prof = await prisma.costControllerProfile.findFirst({
        where: { id: costControllerProfileId, HotelName: pr.HotelName },
      });
      if (!prof) throw new Error("Select a registered cost controller identity");
      const row = await prisma.purchaseRequest.update({
        where: { id },
        data: { unitPriceChangeStatus: "PENDING_FINANCE" },
      });
      return withVoucherDisplay(row);
    },

    approvePurchaseRequestUnitPriceFinance: async (_, { id }, context) => {
      assertRole(context, ["Finance"]);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (pr.unitPriceChangeStatus !== "PENDING_FINANCE") {
        throw new Error("No unit price change awaiting finance");
      }
      const row = await prisma.purchaseRequest.update({
        where: { id },
        data: { unitPriceChangeStatus: "PENDING_MANAGER" },
      });
      return withVoucherDisplay(row);
    },

    authorizePurchaseRequestUnitPriceManager: async (_, { id }, context) => {
      assertRole(context, ["Manager"]);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      if (pr.unitPriceChangeStatus !== "PENDING_MANAGER") {
        throw new Error("No unit price change awaiting manager");
      }
      const price = Number(pr.pendingUnitPrice);
      const row = await prisma.purchaseRequest.update({
        where: { id },
        data: {
          estimatedUnitPrice: price,
          pendingUnitPrice: null,
          unitPriceChangeStatus: "AUTHORIZED",
        },
      });
      return withVoucherDisplay(row);
    },

    rejectPurchaseRequestUnitPrice: async (_, { id, reason }, context) => {
      const role = context.user?.Role;
      if (!["CostControl", "Finance", "Manager"].includes(role)) {
        throw new Error("Not authorized");
      }
      const rejectionReason = requireRejectionReason(reason);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
      if (!pr || !tenantHotelReadMatches(context, pr.HotelName)) {
        throw new Error("Purchase request not found");
      }
      const row = await prisma.purchaseRequest.update({
        where: { id },
        data: {
          pendingUnitPrice: null,
          unitPriceChangeStatus: "REJECTED",
          rejectionReason,
        },
      });
      return withVoucherDisplay(row);
    },

    submitItemRegistrationUnitPriceChange: async (
      _,
      { id, proposedUnitPrice },
      context,
    ) => {
      assertRole(context, ["Store"]);
      const item = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
        throw new Error("Inventory item not found");
      }
      if (!isItemRegistrationActive(item.approvalStatus)) {
        throw new Error(
          "Only authorized inventory items can revise unit price",
        );
      }
      const price = Number(proposedUnitPrice);
      if (!(price >= 0)) throw new Error("Invalid unit price");
      const row = await prisma.itemRegistration.update({
        where: { id },
        data: {
          pendingUnitPrice: price,
          unitPriceChangeStatus: "PENDING_CC",
        },
      });
      return withVoucherDisplay(row);
    },

    checkItemRegistrationUnitPriceCC: async (
      _,
      { id, costControllerProfileId },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const item = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
        throw new Error("Inventory item not found");
      }
      if (item.unitPriceChangeStatus !== "PENDING_CC") {
        throw new Error("No unit price change awaiting cost control");
      }
      const prof = await prisma.costControllerProfile.findFirst({
        where: { id: costControllerProfileId, HotelName: item.HotelName },
      });
      if (!prof) throw new Error("Select a registered cost controller identity");
      const row = await prisma.itemRegistration.update({
        where: { id },
        data: { unitPriceChangeStatus: "PENDING_FINANCE" },
      });
      return withVoucherDisplay(row);
    },

    approveItemRegistrationUnitPriceFinance: async (_, { id }, context) => {
      assertRole(context, ["Finance"]);
      const item = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
        throw new Error("Inventory item not found");
      }
      if (item.unitPriceChangeStatus !== "PENDING_FINANCE") {
        throw new Error("No unit price change awaiting finance");
      }
      const row = await prisma.itemRegistration.update({
        where: { id },
        data: { unitPriceChangeStatus: "PENDING_MANAGER" },
      });
      return withVoucherDisplay(row);
    },

    authorizeItemRegistrationUnitPriceManager: async (_, { id }, context) => {
      assertRole(context, ["Manager"]);
      const item = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
        throw new Error("Inventory item not found");
      }
      if (item.unitPriceChangeStatus !== "PENDING_MANAGER") {
        throw new Error("No unit price change awaiting manager");
      }
      const price = Number(item.pendingUnitPrice);
      const row = await prisma.itemRegistration.update({
        where: { id },
        data: {
          unitPrice: price,
          pendingUnitPrice: null,
          unitPriceChangeStatus: "AUTHORIZED",
        },
      });
      return withVoucherDisplay(row);
    },

    rejectItemRegistrationUnitPrice: async (_, { id, reason }, context) => {
      const role = context.user?.Role;
      if (!["CostControl", "Finance", "Manager"].includes(role)) {
        throw new Error("Not authorized");
      }
      const rejectionReason = requireRejectionReason(reason);
      const item = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
        throw new Error("Inventory item not found");
      }
      const row = await prisma.itemRegistration.update({
        where: { id },
        data: {
          pendingUnitPrice: null,
          unitPriceChangeStatus: "REJECTED",
          rejectionReason,
        },
      });
      return withVoucherDisplay(row);
    },

    createStockOutRequest: async (
      _,
      {
        itemRegistrationId,
        movementType,
        amount,
        stakeHolderOrReason,
        requestedByDepartment,
        requestedByLeaderName,
        movementDate,
      },
      context,
    ) => {
      assertRole(context, ["Store"]);
      const item = await prisma.itemRegistration.findUnique({
        where: { id: itemRegistrationId },
      });
      if (!item || !tenantHotelReadMatches(context, item.HotelName)) {
        throw new Error("Item not found");
      }
      const amt = Number(amount);
      const stakeText = String(stakeHolderOrReason ?? "").trim();
      const stakeKey = normalizeKitchenBarStation(stakeText);
      if (stakeKey === "MANAGEMENT") {
        throw new Error(
          "Management stock issue must be recorded from station daily count, not store stock-out.",
        );
      }
      const pendingByRegId = await pendingStockOutAmountByRegistration(prisma, [
        itemRegistrationId,
      ]);
      const reserved = Number(pendingByRegId.get(itemRegistrationId) || 0);
      assertMovableStockAmount(item.amount, amt, reserved);
      const deptCode = normalizeDepartmentCode(
        String(requestedByDepartment ?? "").trim(),
      );
      if (!REQUESTED_BY_DEPARTMENTS.includes(deptCode)) {
        throw new Error("Requested by department is invalid");
      }
      const tenant = tenantScopeFromContext(context);
      const { voucherNumber } = await allocateVoucherNumber(
        prisma,
        tenant,
        VOUCHER_TYPES.STOCK_MOVEMENT,
        tenantHotelKeysFromContext(context),
      );
      const leaderMap = await fetchLeaderMap(prisma, tenant);
      const receiptSnap = requestReceiptSnapshots(leaderMap, deptCode, {
        storeUserName: context.user.UserName,
        requestedByLeaderName,
      });
      const row = await prisma.stockOutRequest.create({
        data: {
          HotelName: tenant,
          itemRegistrationId,
          itemNameSnapshot: String(item.name ?? "").trim(),
          movementType: String(movementType),
          amount: amt,
          stakeHolderOrReason: stakeText,
          movementDate: parseMovementDateInput(movementDate),
          status: PENDING_STORE,
          voucherNumber,
          requestedByUserName: context.user.UserName,
          ...receiptSnap,
        },
      });
      return withVoucherDisplay(row);
    },

    createStockOutRequestsBatch: async (
      _,
      { lines, requestedByDepartment, requestedByLeaderName },
      context,
    ) => {
      assertRole(context, ["Store"]);
      const items = Array.isArray(lines) ? lines : [];
      if (!items.length) throw new Error("At least one movement line is required");
      const deptCode = normalizeDepartmentCode(String(requestedByDepartment ?? "").trim());
      if (!REQUESTED_BY_DEPARTMENTS.includes(deptCode)) {
        throw new Error("Requested by department is invalid");
      }
      const itemIds = [
        ...new Set(
          items.map((l) => Math.floor(Number(l.itemRegistrationId))).filter((id) => id > 0),
        ),
      ];
      const stockItems = await prisma.itemRegistration.findMany({
        where: { id: { in: itemIds } },
      });
      const itemById = new Map(stockItems.map((i) => [i.id, i]));
      const tenant = tenantScopeFromContext(context);
      const pendingByRegId = await pendingStockOutAmountByRegistration(
        prisma,
        itemIds,
      );
      validateStockOutMovementLines(items, itemById, context, pendingByRegId);
      const { voucherNumber } = await allocateSharedVoucherForTenant(
        prisma,
        context,
        VOUCHER_TYPES.STOCK_MOVEMENT,
      );
      const leaderMap = await fetchLeaderMap(prisma, tenant);
      const receiptSnap = requestReceiptSnapshots(leaderMap, deptCode, {
        storeUserName: context.user.UserName,
        requestedByLeaderName,
      });
      const rows = await createStockOutRequestRowsInTransaction(
        prisma,
        items,
        itemById,
        tenant,
        voucherNumber,
        receiptSnap,
        context.user.UserName,
      );
      return rows.map(withVoucherDisplay);
    },

    updateStockOutRequestStoreDraft: async (
      _,
      { id, movementType, amount, stakeHolderOrReason, movementDate },
      context,
    ) => {
      assertStoreUser(context);
      const reqRow = await prisma.stockOutRequest.findUnique({ where: { id } });
      if (!reqRow || !tenantHotelReadMatches(context, reqRow.HotelName)) {
        throw new Error("Request not found");
      }
      assertStockPendingStore(reqRow);
      const item = await prisma.itemRegistration.findUnique({
        where: { id: reqRow.itemRegistrationId },
      });
      if (!item) throw new Error("Item not found");
      const data = {};
      if (movementType != null) {
        data.movementType = String(movementType);
      }
      if (stakeHolderOrReason != null) {
        const stakeText = String(stakeHolderOrReason).trim();
        const stakeKey = normalizeKitchenBarStation(stakeText);
        if (stakeKey === "MANAGEMENT") {
          throw new Error(
            "Management stock issue must be recorded from station daily count.",
          );
        }
        data.stakeHolderOrReason = stakeText;
      }
      if (amount != null) {
        const amt = Number(amount);
        const otherPending = await prisma.stockOutRequest.aggregate({
          where: {
            itemRegistrationId: reqRow.itemRegistrationId,
            status: PENDING_STORE,
            id: { not: id },
          },
          _sum: { amount: true },
        });
        const reserved = Number(otherPending._sum.amount || 0);
        assertMovableStockAmount(item.amount, amt, reserved);
        data.amount = amt;
      }
      if (movementDate !== undefined) {
        data.movementDate = parseMovementDateInput(movementDate);
      }
      const row = await prisma.stockOutRequest.update({ where: { id }, data });
      return withVoucherDisplay({
        ...row,
        status: normalizeStockOutStatus(row.status),
      });
    },

    deleteStockOutRequestStoreDraft: async (_, { id }, context) => {
      assertStoreUser(context);
      const reqRow = await prisma.stockOutRequest.findUnique({ where: { id } });
      if (!reqRow || !tenantHotelReadMatches(context, reqRow.HotelName)) {
        throw new Error("Request not found");
      }
      assertStockPendingStore(reqRow);
      await prisma.stockOutRequest.delete({ where: { id } });
      return true;
    },

    submitStockOutRequestsToCostControl: async (_, { ids }, context) => {
      assertStoreUser(context);
      const uniqueIds = [...new Set((ids || []).map((x) => Math.floor(Number(x))).filter((x) => x > 0))];
      if (!uniqueIds.length) throw new Error("Select at least one line");
      const rows = await prisma.stockOutRequest.findMany({
        where: { id: { in: uniqueIds } },
      });
      if (rows.length !== uniqueIds.length) {
        throw new Error("One or more movement requests were not found");
      }
      for (const reqRow of rows) {
        if (!tenantHotelReadMatches(context, reqRow.HotelName)) {
          throw new Error("Request not found");
        }
        assertStockPendingStore(reqRow);
      }
      const batchUpdated = await batchUpdateStockOutRequests(
        prisma,
        uniqueIds,
        { status: PENDING_STORE },
        { status: "PENDING_CC" },
      );
      if (!batchUpdated) {
        throw new Error("One or more movement requests could not be submitted");
      }
      return batchUpdated.map((row) =>
        withVoucherDisplay({
          ...row,
          status: normalizeStockOutStatus(row.status),
        }),
      );
    },

    checkStockOutRequestCC: async (
      _,
      { id, costControllerProfileId },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const reqRow = await prisma.stockOutRequest.findUnique({
        where: { id },
      });
      if (!reqRow || !tenantHotelReadMatches(context, reqRow.HotelName)) {
        throw new Error("Request not found");
      }
      if (!isStockOutPendingCC(reqRow.status)) {
        throw new Error("Request is not awaiting cost control check");
      }
      const prof = await prisma.costControllerProfile.findFirst({
        where: {
          id: costControllerProfileId,
          HotelName: reqRow.HotelName,
        },
      });
      if (!prof) {
        throw new Error("Select a registered cost controller identity");
      }
      const row = await prisma.stockOutRequest.update({
        where: { id },
        data: {
          status: "PENDING_FINANCE",
          ccProfileId: prof.id,
          ccActorName: prof.displayName,
          ccCheckedAt: new Date(),
          rejectionReason: null,
        },
      });
      return withVoucherDisplay(row);
    },

    approveStockOutRequestsBatch: async (
      _,
      { ids, costControllerProfileId },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.stockOutRequest.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Request not found");
      const hotel = rows[0].HotelName;
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Request not found");
      }
      if (!rows.every((r) => r.HotelName === hotel)) {
        throw new Error("All requests must belong to the same property");
      }
      if (!rows.every((r) => isStockOutPendingCC(r.status))) {
        throw new Error("One or more requests are not awaiting cost control check");
      }
      const prof = await prisma.costControllerProfile.findFirst({
        where: { id: costControllerProfileId, HotelName: hotel },
      });
      if (!prof) {
        throw new Error("Select a registered cost controller identity");
      }
      const now = new Date();
      const updated = await batchUpdateStockOutRequests(
        prisma,
        unique,
        { HotelName: hotel, status: { in: ["PENDING", "PENDING_CC"] } },
        {
          status: "PENDING_FINANCE",
          ccProfileId: prof.id,
          ccActorName: prof.displayName,
          ccCheckedAt: now,
          rejectionReason: null,
        },
      );
      if (!updated) {
        throw new Error("One or more requests are not awaiting cost control check");
      }
      return updated.map(withVoucherDisplay);
    },

    approveStockOutRequestFinance: async (_, { id }, context) => {
      assertRole(context, ["Finance"]);
      const reqRow = await prisma.stockOutRequest.findUnique({
        where: { id },
      });
      if (!reqRow || !tenantHotelReadMatches(context, reqRow.HotelName)) {
        throw new Error("Request not found");
      }
      if (!isStockOutPendingFinance(reqRow.status)) {
        throw new Error("Request is not awaiting finance approval");
      }
      const row = await prisma.stockOutRequest.update({
        where: { id },
        data: {
          status: "PENDING_MANAGER",
          financeApprovedAt: new Date(),
          financeActorName: context.user.UserName,
          rejectionReason: null,
        },
      });
      return withVoucherDisplay(row);
    },

    authorizeStockOutRequestManager: async (_, { id }, context) => {
      assertRole(context, ["Manager"]);
      const reqRow = await prisma.stockOutRequest.findUnique({
        where: { id },
      });
      if (!reqRow || !tenantHotelReadMatches(context, reqRow.HotelName)) {
        throw new Error("Request not found");
      }
      if (!isStockOutPendingManager(reqRow.status)) {
        throw new Error("Request is not awaiting manager authorization");
      }
      const actor =
        String(reqRow.managerActorName || "").trim() ||
        context.user.UserName;
      const decidedNow = new Date();
      await prisma.$transaction(async (tx) => {
        await applyStockOutToInventory(
          tx,
          reqRow,
          String(reqRow.ccActorName || actor).trim() || actor,
        );
        await tx.stockOutRequest.update({
          where: { id },
          data: {
            status: "APPROVED",
            managerAuthorizedAt: decidedNow,
            managerActorName: context.user.UserName,
            decidedAt: decidedNow,
            rejectionReason: null,
          },
        });
      });
      const row = await prisma.stockOutRequest.findUnique({ where: { id } });
      return withVoucherDisplay(row);
    },

    approveStockOutRequest: async (
      _,
      { id, costControllerProfileId },
      context,
    ) => {
      return resolvers.Mutation.checkStockOutRequestCC(
        _,
        { id, costControllerProfileId },
        context,
      );
    },

    rejectStockOutRequest: async (_, { id, reason }, context) => {
      const role = context.user?.Role;
      if (!["CostControl", "Finance", "Manager"].includes(role)) {
        throw new Error("Not authorized");
      }
      const rejectionReason = requireRejectionReason(reason);
      const reqRow = await prisma.stockOutRequest.findUnique({
        where: { id },
      });
      if (!reqRow || !tenantHotelReadMatches(context, reqRow.HotelName)) {
        throw new Error("Request not found");
      }
      const pending =
        isStockOutPendingCC(reqRow.status) ||
        isStockOutPendingFinance(reqRow.status) ||
        isStockOutPendingManager(reqRow.status);
      if (!pending) {
        throw new Error("Request already processed");
      }
      const row = await prisma.stockOutRequest.update({
        where: { id },
        data: {
          status: "REJECTED",
          decidedAt: new Date(),
          rejectionReason,
        },
      });
      return withVoucherDisplay(row);
    },

    rejectStockOutRequestsBatch: async (_, { ids, reason }, context) => {
      assertRole(context, ["CostControl"]);
      const rejectionReason = requireRejectionReason(reason);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.stockOutRequest.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Request not found");
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Request not found");
      }
      if (!rows.every((r) => isStockOutPendingCC(r.status))) {
        throw new Error("One or more requests are not awaiting cost control check");
      }
      const now = new Date();
      const updated = await batchUpdateStockOutRequests(
        prisma,
        unique,
        { status: { in: ["PENDING", "PENDING_CC"] } },
        {
          status: "REJECTED",
          decidedAt: now,
          rejectionReason,
        },
      );
      if (!updated) {
        throw new Error("One or more requests are not awaiting cost control check");
      }
      return updated.map(withVoucherDisplay);
    },

    checkItemRegistrationCC: async (
      _,
      { id, costControllerProfileId },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const row = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Registration not found");
      }
      if (row.approvalStatus !== "PENDING_CC") {
        throw new Error("Not awaiting cost control check");
      }
      const prof = await prisma.costControllerProfile.findFirst({
        where: { id: costControllerProfileId, HotelName: row.HotelName },
      });
      if (!prof) throw new Error("Select a registered cost controller identity");
      const updated = await prisma.itemRegistration.update({
        where: { id },
        data: {
          approvalStatus: "PENDING_FINANCE",
          ccProfileId: prof.id,
          ccActorName: prof.displayName,
          ccCheckedAt: new Date(),
          rejectionReason: null,
        },
      });
      return withVoucherDisplay(updated);
    },

    checkItemRegistrationsCCBatch: async (
      _,
      { ids, costControllerProfileId },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.itemRegistration.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Registration not found");
      const hotel = rows[0].HotelName;
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Registration not found");
      }
      if (!rows.every((r) => r.HotelName === hotel)) {
        throw new Error("All registrations must belong to the same property");
      }
      if (!rows.every((r) => r.approvalStatus === "PENDING_CC")) {
        throw new Error("One or more registrations are not awaiting cost control check");
      }
      const prof = await prisma.costControllerProfile.findFirst({
        where: { id: costControllerProfileId, HotelName: hotel },
      });
      if (!prof) throw new Error("Select a registered cost controller identity");
      const now = new Date();
      const updated = await batchUpdateItemRegistrations(
        prisma,
        unique,
        { HotelName: hotel, approvalStatus: "PENDING_CC" },
        {
          approvalStatus: "PENDING_FINANCE",
          ccProfileId: prof.id,
          ccActorName: prof.displayName,
          ccCheckedAt: now,
          rejectionReason: null,
        },
      );
      if (!updated) {
        throw new Error("One or more registrations are not awaiting cost control check");
      }
      return updated.map(withVoucherDisplay);
    },

    rejectItemRegistrationCC: async (_, { id, reason }, context) => {
      assertRole(context, ["CostControl"]);
      const rejectionReason = requireRejectionReason(reason);
      const row = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Registration not found");
      }
      if (row.approvalStatus !== "PENDING_CC") {
        throw new Error("Not awaiting cost control check");
      }
      const updated = await prisma.itemRegistration.update({
        where: { id },
        data: {
          approvalStatus: "REJECTED_CC",
          rejectionReason,
        },
      });
      return withVoucherDisplay(updated);
    },

    rejectItemRegistrationsCCBatch: async (_, { ids, reason }, context) => {
      assertRole(context, ["CostControl"]);
      const rejectionReason = requireRejectionReason(reason);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.itemRegistration.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Registration not found");
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Registration not found");
      }
      if (!rows.every((r) => r.approvalStatus === "PENDING_CC")) {
        throw new Error("One or more registrations are not awaiting cost control check");
      }
      const updated = await batchUpdateItemRegistrations(
        prisma,
        unique,
        { approvalStatus: "PENDING_CC" },
        {
          approvalStatus: "REJECTED_CC",
          rejectionReason,
        },
      );
      if (!updated) {
        throw new Error("One or more registrations are not awaiting cost control check");
      }
      return updated.map(withVoucherDisplay);
    },

    approveItemRegistrationFinance: async (_, { id }, context) => {
      assertRole(context, ["Finance"]);
      const row = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Registration not found");
      }
      if (row.approvalStatus !== "PENDING_FINANCE") {
        throw new Error("Not awaiting finance approval");
      }
      const updated = await prisma.itemRegistration.update({
        where: { id },
        data: {
          approvalStatus: "PENDING_MANAGER",
          financeApprovedAt: new Date(),
          financeActorName: context.user.UserName,
          rejectionReason: null,
        },
      });
      return withVoucherDisplay(updated);
    },

    approveItemRegistrationsFinanceBatch: async (_, { ids }, context) => {
      assertRole(context, ["Finance"]);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.itemRegistration.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Registration not found");
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Registration not found");
      }
      if (!rows.every((r) => r.approvalStatus === "PENDING_FINANCE")) {
        throw new Error("One or more registrations are not awaiting finance approval");
      }
      const now = new Date();
      const actor = context.user.UserName;
      const updated = await batchUpdateItemRegistrations(
        prisma,
        unique,
        { approvalStatus: "PENDING_FINANCE" },
        {
          approvalStatus: "PENDING_MANAGER",
          financeApprovedAt: now,
          financeActorName: actor,
          rejectionReason: null,
        },
      );
      if (!updated) {
        throw new Error("One or more registrations are not awaiting finance approval");
      }
      return updated.map(withVoucherDisplay);
    },

    rejectItemRegistrationFinance: async (_, { id, reason }, context) => {
      assertRole(context, ["Finance"]);
      const rejectionReason = requireRejectionReason(reason);
      const row = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Registration not found");
      }
      if (row.approvalStatus !== "PENDING_FINANCE") {
        throw new Error("Not awaiting finance approval");
      }
      const updated = await prisma.itemRegistration.update({
        where: { id },
        data: {
          approvalStatus: "REJECTED_FINANCE",
          rejectionReason,
        },
      });
      return withVoucherDisplay(updated);
    },

    rejectItemRegistrationsFinanceBatch: async (_, { ids, reason }, context) => {
      assertRole(context, ["Finance"]);
      const rejectionReason = requireRejectionReason(reason);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.itemRegistration.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Registration not found");
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Registration not found");
      }
      if (!rows.every((r) => r.approvalStatus === "PENDING_FINANCE")) {
        throw new Error("One or more registrations are not awaiting finance approval");
      }
      const updated = await batchUpdateItemRegistrations(
        prisma,
        unique,
        { approvalStatus: "PENDING_FINANCE" },
        {
          approvalStatus: "REJECTED_FINANCE",
          rejectionReason,
        },
      );
      if (!updated) {
        throw new Error("One or more registrations are not awaiting finance approval");
      }
      return updated.map(withVoucherDisplay);
    },

    authorizeItemRegistrationManager: async (_, { id }, context) => {
      assertRole(context, ["Manager"]);
      const row = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Registration not found");
      }
      if (row.approvalStatus !== "PENDING_MANAGER") {
        throw new Error("Not awaiting manager authorization");
      }
      const updated = await prisma.itemRegistration.update({
        where: { id },
        data: {
          approvalStatus: "AUTHORIZED",
          managerAuthorizedAt: new Date(),
          managerActorName: context.user.UserName,
          rejectionReason: null,
        },
      });
      return withVoucherDisplay(updated);
    },

    authorizeItemRegistrationsManagerBatch: async (_, { ids }, context) => {
      assertRole(context, ["Manager"]);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.itemRegistration.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Registration not found");
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Registration not found");
      }
      if (!rows.every((r) => r.approvalStatus === "PENDING_MANAGER")) {
        throw new Error("One or more registrations are not awaiting manager authorization");
      }
      const now = new Date();
      const actor = context.user.UserName;
      const updated = await batchUpdateItemRegistrations(
        prisma,
        unique,
        { approvalStatus: "PENDING_MANAGER" },
        {
          approvalStatus: "AUTHORIZED",
          managerAuthorizedAt: now,
          managerActorName: actor,
          rejectionReason: null,
        },
      );
      if (!updated) {
        throw new Error("One or more registrations are not awaiting manager authorization");
      }
      return updated.map(withVoucherDisplay);
    },

    rejectItemRegistrationManager: async (_, { id, reason }, context) => {
      assertRole(context, ["Manager"]);
      const rejectionReason = requireRejectionReason(reason);
      const row = await prisma.itemRegistration.findUnique({ where: { id } });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Registration not found");
      }
      if (row.approvalStatus !== "PENDING_MANAGER") {
        throw new Error("Not awaiting manager authorization");
      }
      const updated = await prisma.itemRegistration.update({
        where: { id },
        data: {
          approvalStatus: "REJECTED_MANAGER",
          rejectionReason,
        },
      });
      return withVoucherDisplay(updated);
    },

    rejectItemRegistrationsManagerBatch: async (_, { ids, reason }, context) => {
      assertRole(context, ["Manager"]);
      const rejectionReason = requireRejectionReason(reason);
      const unique = uniquePositiveIds(ids);
      if (!unique.length) return [];
      const rows = await prisma.itemRegistration.findMany({
        where: { id: { in: unique } },
      });
      if (!rows.length) throw new Error("Registration not found");
      if (!rows.every((r) => tenantHotelReadMatches(context, r.HotelName))) {
        throw new Error("Registration not found");
      }
      if (!rows.every((r) => r.approvalStatus === "PENDING_MANAGER")) {
        throw new Error("One or more registrations are not awaiting manager authorization");
      }
      const updated = await batchUpdateItemRegistrations(
        prisma,
        unique,
        { approvalStatus: "PENDING_MANAGER" },
        {
          approvalStatus: "REJECTED_MANAGER",
          rejectionReason,
        },
      );
      if (!updated) {
        throw new Error("One or more registrations are not awaiting manager authorization");
      }
      return updated.map(withVoucherDisplay);
    },

    createKitchenBarBeginning: async (
      _,
      {
        station,
        itemName,
        amount,
        measuredBy,
        managementTakenDay,
        invitationTakenDay,
        salesDay,
        countVariance,
        countVarianceAmount,
        roomSourceStation,
        monthPeriod,
        notes,
        calendarDate,
      },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const tenant = tenantScopeFromContext(context);
      const cal = String(calendarDate).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cal)) {
        throw new Error("calendarDate must be YYYY-MM-DD");
      }
      const mp =
        monthPeriod != null && String(monthPeriod).trim().length >= 7
          ? String(monthPeriod).trim().slice(0, 7)
          : monthPeriodFromCalendarDate(cal);
      const item = String(itemName).trim();
      if (!item) {
        throw new Error("Item name is required");
      }
      const stationKey = normalizeKitchenBarStation(station);
      const variance = normalizeCountVariance(countVariance);
      const varianceAmt =
        variance === "NEUTRAL"
          ? 0
          : round2(Math.max(0, Number(countVarianceAmount) || 0));
      if (variance !== "NEUTRAL" && varianceAmt <= 0) {
        throw new Error("Enter the shortage or overage amount");
      }
      const roomSource = normalizeRoomSourceStation(
        roomSourceStation,
        stationKey,
      );
      if (stationKey === "ROOM" && !roomSource) {
        throw new Error("Room counts require Kitchen or Bar as the source station");
      }
      const inv = await prisma.itemRegistration.findFirst({
        where: {
          ...tenantHotelReadWhere(context),
          name: item,
        },
      });
      const unit = String(measuredBy || inv?.measuredBy || "").trim();
      if (!unit) {
        throw new Error("Unit is required");
      }
      const dup = await prisma.kitchenBarBeginning.findFirst({
        where: {
          HotelName: tenant,
          itemName: item,
          calendarDate: cal,
          ...kitchenBarStationPrismaWhere(stationKey),
        },
      });
      if (dup) {
        throw new Error(
          "A row already exists for this station, item, and calendar date.",
        );
      }
      const sum = await sumApprovedStockOutToStation(
        prisma,
        tenant,
        stationKey,
        item,
        cal,
      );
      const opening = round2(Number(amount));
      const mgmtTaken = round2(Number(managementTakenDay ?? 0));
      const inviteTaken = round2(Number(invitationTakenDay ?? 0));
      const salesTaken =
        salesDay == null ? null : round2(Number(salesDay) || 0);
      const prev = await findPreviousKitchenBarRow(
        prisma,
        tenant,
        stationKey,
        item,
        cal,
      );
      const closing = round2(
        computeClosingOnHand(
          opening,
          sum,
          mgmtTaken,
          prev,
          inviteTaken,
          salesTaken,
        ),
      );

      // Room: reallocate sales from kitchen/bar (deduct from source sales).
      if (stationKey === "ROOM" && roomSource && (salesTaken || 0) > 0) {
        await adjustSourceStationSales(
          prisma,
          tenant,
          roomSource,
          item,
          cal,
          -Number(salesTaken || 0),
        );
      }

      return await prisma.kitchenBarBeginning.create({
        data: {
          HotelName: tenant,
          station: stationKey,
          itemName: item,
          amount: opening,
          measuredBy: unit,
          monthPeriod: mp,
          calendarDate: cal,
          stockOutDay: round2(sum),
          managementTakenDay: mgmtTaken,
          invitationTakenDay: inviteTaken,
          salesDay: salesTaken,
          countVariance: variance,
          countVarianceAmount: varianceAmt,
          roomSourceStation: roomSource,
          closingOnHand: closing,
          notes: notes ?? "",
        },
      });
    },

    updateKitchenBarBeginning: async (
      _,
      {
        id,
        station,
        itemName,
        amount,
        measuredBy,
        managementTakenDay,
        invitationTakenDay,
        salesDay,
        countVariance,
        countVarianceAmount,
        roomSourceStation,
        monthPeriod,
        notes,
        calendarDate,
      },
      context,
    ) => {
      assertRole(context, ["CostControl"]);
      const row = await prisma.kitchenBarBeginning.findUnique({
        where: { id },
      });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Record not found");
      }
      const cal = String(calendarDate).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cal)) {
        throw new Error("calendarDate must be YYYY-MM-DD");
      }
      const mp =
        monthPeriod != null && String(monthPeriod).trim().length >= 7
          ? String(monthPeriod).trim().slice(0, 7)
          : monthPeriodFromCalendarDate(cal);
      const item = String(itemName).trim();
      if (!item) {
        throw new Error("Item name is required");
      }
      const stationKey = normalizeKitchenBarStation(station);
      const variance = normalizeCountVariance(countVariance);
      const varianceAmt =
        variance === "NEUTRAL"
          ? 0
          : round2(Math.max(0, Number(countVarianceAmount) || 0));
      if (variance !== "NEUTRAL" && varianceAmt <= 0) {
        throw new Error("Enter the shortage or overage amount");
      }
      const roomSource = normalizeRoomSourceStation(
        roomSourceStation,
        stationKey,
      );
      if (stationKey === "ROOM" && !roomSource) {
        throw new Error("Room counts require Kitchen or Bar as the source station");
      }
      const inv = await prisma.itemRegistration.findFirst({
        where: {
          ...tenantHotelReadWhere(context),
          name: item,
        },
      });
      const unit = String(measuredBy || inv?.measuredBy || row.measuredBy || "").trim();
      if (!unit) {
        throw new Error("Unit is required");
      }
      const dup = await prisma.kitchenBarBeginning.findFirst({
        where: {
          HotelName: row.HotelName,
          itemName: item,
          calendarDate: cal,
          NOT: { id },
          ...kitchenBarStationPrismaWhere(stationKey),
        },
      });
      if (dup) {
        throw new Error(
          "Another row already uses this station, item, and calendar date.",
        );
      }

      // Reverse prior room→source sales reallocation before applying the new one.
      const prevStation = normalizeKitchenBarStation(row.station);
      const prevRoomSource = normalizeRoomSourceStation(
        row.roomSourceStation,
        prevStation,
      );
      const prevSales =
        row.salesDay != null ? round2(Number(row.salesDay) || 0) : 0;
      if (prevStation === "ROOM" && prevRoomSource && prevSales > 0) {
        await adjustSourceStationSales(
          prisma,
          row.HotelName,
          prevRoomSource,
          String(row.itemName).trim(),
          String(row.calendarDate).trim(),
          prevSales,
        );
      }

      const sum = await sumApprovedStockOutToStation(
        prisma,
        row.HotelName,
        stationKey,
        item,
        cal,
      );
      const opening = round2(Number(amount));
      const mgmtTaken = round2(Number(managementTakenDay ?? 0));
      const inviteTaken = round2(Number(invitationTakenDay ?? 0));
      const salesTaken =
        salesDay == null ? null : round2(Number(salesDay) || 0);
      const prev = await findPreviousKitchenBarRow(
        prisma,
        row.HotelName,
        stationKey,
        item,
        cal,
      );
      const closing = round2(
        computeClosingOnHand(
          opening,
          sum,
          mgmtTaken,
          prev,
          inviteTaken,
          salesTaken,
        ),
      );

      if (stationKey === "ROOM" && roomSource && (salesTaken || 0) > 0) {
        await adjustSourceStationSales(
          prisma,
          row.HotelName,
          roomSource,
          item,
          cal,
          -Number(salesTaken || 0),
        );
      }

      return await prisma.kitchenBarBeginning.update({
        where: { id },
        data: {
          station: stationKey,
          itemName: item,
          amount: opening,
          measuredBy: unit,
          monthPeriod: mp,
          calendarDate: cal,
          stockOutDay: round2(sum),
          managementTakenDay: mgmtTaken,
          invitationTakenDay: inviteTaken,
          salesDay: salesTaken,
          countVariance: variance,
          countVarianceAmount: varianceAmt,
          roomSourceStation: roomSource,
          closingOnHand: closing,
          notes: notes ?? "",
        },
      });
    },

    deleteKitchenBarBeginning: async (_, { id }, context) => {
      assertRole(context, ["CostControl"]);
      const row = await prisma.kitchenBarBeginning.findUnique({
        where: { id },
      });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Record not found");
      }
      const stationKey = normalizeKitchenBarStation(row.station);
      const roomSource = normalizeRoomSourceStation(
        row.roomSourceStation,
        stationKey,
      );
      const sales =
        row.salesDay != null ? round2(Number(row.salesDay) || 0) : 0;
      if (stationKey === "ROOM" && roomSource && sales > 0) {
        await adjustSourceStationSales(
          prisma,
          row.HotelName,
          roomSource,
          String(row.itemName).trim(),
          String(row.calendarDate).trim(),
          sales,
        );
      }
      await prisma.kitchenBarBeginning.delete({ where: { id } });
      return true;
    },

    syncKitchenBarRollup: async (_, { fromYmd, toYmd }, context) => {
      assertRole(context, ["CostControl"]);
      const tenant = tenantScopeFromContext(context);
      const { fromYmd: from, toYmd: to, rangeKey } = normalizeRollupRangeYmd(
        fromYmd,
        toYmd,
      );
      const rows = await prisma.kitchenBarBeginning.findMany({
        where: {
          ...tenantHotelReadWhere(context),
          calendarDate: { gte: from, lte: to },
        },
      });
      const groups = new Map();
      for (const r of rows) {
        const key = `${normalizeKitchenBarStation(r.station)}\t${String(r.itemName).trim()}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
      }
      const results = [];
      for (const [, list] of groups) {
        list.sort((a, b) =>
          String(a.calendarDate).localeCompare(String(b.calendarDate)),
        );
        let totalSales = 0;
        let totalShortage = 0;
        let totalOverage = 0;
        for (let i = 0; i < list.length; i++) {
          const row = list[i];
          const prev = i > 0 ? list[i - 1] : null;
          totalSales += resolveKitchenBarSalesDay(
            Number(row.amount),
            prev,
            row.salesDay,
          );
          const varianceKind = normalizeCountVariance(row.countVariance);
          const varianceAmt = round2(
            Math.max(0, Number(row.countVarianceAmount) || 0),
          );
          if (varianceKind === "SHORTAGE") totalShortage += varianceAmt;
          else if (varianceKind === "OVERAGE") totalOverage += varianceAmt;
        }
        const last = list[list.length - 1];
        const closing =
          Number(last.closingOnHand) > 0
            ? Number(last.closingOnHand)
            : Number(last.amount);
        const itemName = String(last.itemName).trim();
        const station = normalizeKitchenBarStation(last.station);
        const existing = await prisma.kitchenBarMonthlySnapshot.findFirst({
          where: {
            HotelName: tenant,
            station,
            itemName,
            monthPeriod: rangeKey,
          },
        });
        const payload = {
          totalImpliedSales: round2(totalSales),
          lastDayClosingOnHand: closing,
          totalShortage: round2(totalShortage),
          totalOverage: round2(totalOverage),
          syncedAt: new Date(),
        };
        if (existing) {
          results.push(
            await prisma.kitchenBarMonthlySnapshot.update({
              where: { id: existing.id },
              data: payload,
            }),
          );
        } else {
          results.push(
            await prisma.kitchenBarMonthlySnapshot.create({
              data: {
                HotelName: tenant,
                station,
                itemName,
                monthPeriod: rangeKey,
                ...payload,
              },
            }),
          );
        }
      }
      return results;
    },

    createHotelCreditCompany: async (
      _,
      {
        companyName,
        companyTinNumber,
        contactName,
        phoneNumber,
        email,
        payTiming,
        hotelCorporateCreditTierId,
        allowedMenuJson,
        dealNotes,
        imageUrl,
        creditLimit,
        paidAmount,
      },
      context,
    ) => {
      assertRole(context, ["HotelCashier", "Cashier"]);
      const tenant = tenantScopeFromContext(context);
      const tierId = Number(hotelCorporateCreditTierId);
      if (!tierId) throw new Error("Select a manager-defined credit tier");
      const tier = await prisma.hotelCorporateCreditTier.findUnique({
        where: { id: tierId },
      });
      if (!tier || !tenantHotelReadMatches(context, tier.HotelName)) {
        throw new Error("Credit tier not found");
      }
      const timing = String(payTiming || "AFTER_SERVICE").trim().toUpperCase();
      if (!["NOW", "AFTER_SERVICE"].includes(timing)) {
        throw new Error("payTiming must be NOW or AFTER_SERVICE");
      }
      const ceiling = Number(tier.creditCeiling);
      const requested =
        creditLimit != null ? Number(creditLimit) : ceiling;
      if (!Number.isFinite(requested) || requested <= 0) {
        throw new Error("Requested credit must be greater than zero");
      }
      if (requested > ceiling + 1e-6) {
        throw new Error(
          `Requested credit cannot exceed tier maximum of ETB ${ceiling}`,
        );
      }
      const paid = paidAmount != null ? Number(paidAmount) : 0;
      if (paid < 0 || paid > requested + 1e-6) {
        throw new Error("Presale paid cannot exceed requested credit");
      }
      const logo = String(imageUrl || "").trim();
      if (!logo) throw new Error("Company logo or photo is required");
      return await prisma.hotelCreditCompany.create({
        data: {
          HotelName: tenant,
          companyName: String(companyName).trim(),
          companyTinNumber:
            companyTinNumber != null ? String(companyTinNumber).trim() : "",
          contactName: contactName != null ? String(contactName) : "",
          phoneNumber:
            phoneNumber != null ? String(phoneNumber).trim() : "",
          email: email != null ? String(email).trim() : "",
          payTiming: timing,
          approvalStatus: "PENDING_MANAGER",
          creditLevel: String(tier.name).trim(),
          creditLimit: requested,
          timeInterval: Number(tier.timeInterval),
          timeFrame: String(tier.timeFrame).trim(),
          hotelCorporateCreditTierId: tier.id,
          allowedMenuJson: String(allowedMenuJson || "[]"),
          dealNotes: dealNotes != null ? String(dealNotes) : "",
          imageUrl: logo,
          paidAmount: paid,
        },
      });
    },

    updateHotelCreditCompany: async (
      _,
      {
        id,
        companyName,
        companyTinNumber,
        contactName,
        phoneNumber,
        email,
        payTiming,
        hotelCorporateCreditTierId,
        allowedMenuJson,
        dealNotes,
        imageUrl,
        creditLimit,
        paidAmount,
      },
      context,
    ) => {
      assertRole(context, ["HotelCashier", "Cashier"]);
      const row = await prisma.hotelCreditCompany.findUnique({
        where: { id },
      });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Company not found");
      }
      let tierPatch = {};
      let ceiling = Number(row.creditLimit);
      if (hotelCorporateCreditTierId != null) {
        const tid = Number(hotelCorporateCreditTierId);
        const tier = await prisma.hotelCorporateCreditTier.findUnique({
          where: { id: tid },
        });
        if (!tier || !tenantHotelReadMatches(context, tier.HotelName)) {
          throw new Error("Credit tier not found");
        }
        ceiling = Number(tier.creditCeiling);
        tierPatch = {
          hotelCorporateCreditTierId: tier.id,
          creditLevel: String(tier.name).trim(),
          timeInterval: Number(tier.timeInterval),
          timeFrame: String(tier.timeFrame).trim(),
        };
      } else {
        const tier = row.hotelCorporateCreditTierId
          ? await prisma.hotelCorporateCreditTier.findUnique({
              where: { id: row.hotelCorporateCreditTierId },
            })
          : null;
        if (tier) ceiling = Number(tier.creditCeiling);
      }
      const requested =
        creditLimit != null ? Number(creditLimit) : Number(row.creditLimit);
      if (!Number.isFinite(requested) || requested <= 0) {
        throw new Error("Requested credit must be greater than zero");
      }
      if (requested > ceiling + 1e-6) {
        throw new Error(
          `Requested credit cannot exceed tier maximum of ETB ${ceiling}`,
        );
      }
      const paid =
        paidAmount != null ? Number(paidAmount) : Number(row.paidAmount) || 0;
      if (paid < 0 || paid > requested + 1e-6) {
        throw new Error("Presale paid cannot exceed requested credit");
      }
      tierPatch = { ...tierPatch, creditLimit: requested, paidAmount: paid };
      const timing =
        payTiming != null
          ? String(payTiming).trim().toUpperCase()
          : row.payTiming;
      if (payTiming != null && !["NOW", "AFTER_SERVICE"].includes(timing)) {
        throw new Error("payTiming must be NOW or AFTER_SERVICE");
      }
      return await prisma.hotelCreditCompany.update({
        where: { id },
        data: {
          companyName: String(companyName).trim(),
          companyTinNumber:
            companyTinNumber != null
              ? String(companyTinNumber).trim()
              : row.companyTinNumber,
          contactName: contactName != null ? String(contactName) : "",
          phoneNumber:
            phoneNumber != null ? String(phoneNumber).trim() : row.phoneNumber,
          email: email != null ? String(email).trim() : "",
          payTiming: timing,
          allowedMenuJson: String(allowedMenuJson || "[]"),
          dealNotes: dealNotes != null ? String(dealNotes) : "",
          imageUrl: imageUrl != null ? String(imageUrl) : "",
          ...tierPatch,
        },
      });
    },

    authorizeHotelCreditCompany: async (_, { id }, context) => {
      assertRole(context, ["Manager", "Admin"]);
      const row = await prisma.hotelCreditCompany.findUnique({ where: { id } });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Company not found");
      }
      if (row.approvalStatus !== "PENDING_MANAGER") {
        throw new Error("Company is not awaiting authorization");
      }
      return await prisma.hotelCreditCompany.update({
        where: { id },
        data: {
          approvalStatus: "AUTHORIZED",
          managerActorName: context.user.UserName,
          managerAuthorizedAt: new Date(),
          rejectionReason: null,
        },
      });
    },

    rejectHotelCreditCompany: async (_, { id, reason }, context) => {
      assertRole(context, ["Manager", "Admin"]);
      const row = await prisma.hotelCreditCompany.findUnique({ where: { id } });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Company not found");
      }
      if (row.approvalStatus !== "PENDING_MANAGER") {
        throw new Error("Company is not awaiting authorization");
      }
      return await prisma.hotelCreditCompany.update({
        where: { id },
        data: {
          approvalStatus: "REJECTED",
          rejectionReason: reason ?? "",
        },
      });
    },

    deleteHotelCreditCompany: async (_, { id }, context) => {
      assertRole(context, ["HotelCashier", "Manager"]);
      const row = await prisma.hotelCreditCompany.findUnique({
        where: { id },
      });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Company not found");
      }
      await prisma.hotelCreditCompany.delete({ where: { id } });
      return true;
    },

    createHotelCreditParty: async (
      _,
      { companyId, displayName, phoneNumber, sex, notes },
      context,
    ) => {
      assertRole(context, ["HotelCashier", "Cashier"]);
      const cid = Number(companyId);
      const company = await prisma.hotelCreditCompany.findUnique({
        where: { id: cid },
      });
      if (!company || !tenantHotelReadMatches(context, company.HotelName)) {
        throw new Error("Company not found");
      }
      return await prisma.hotelCreditParty.create({
        data: {
          HotelName: company.HotelName,
          companyId: cid,
          displayName: String(displayName).trim(),
          phoneNumber: phoneNumber != null ? String(phoneNumber).trim() : "",
          sex: sex != null ? String(sex) : "",
          notes: notes != null ? String(notes) : "",
        },
      });
    },

    createHotelCreditConsumption: async (
      _,
      { companyId, partyId, guestName, guestPhone, linesJson, totalAmount, occurredAt },
      context,
    ) => {
      assertRole(context, ["HotelCashier", "Cashier"]);
      const cid = Number(companyId);
      const pid = partyId != null ? Number(partyId) : 0;
      const company = await prisma.hotelCreditCompany.findUnique({
        where: { id: cid },
      });
      if (!company || !tenantHotelReadMatches(context, company.HotelName)) {
        throw new Error("Company not found");
      }
      if (!isCompanyAuthorized(company)) {
        throw new Error(
          "Company must be authorized by the manager before recording usage",
        );
      }
      let party = null;
      if (pid > 0) {
        party = await prisma.hotelCreditParty.findFirst({
          where: {
            id: pid,
            companyId: cid,
            HotelName: company.HotelName,
          },
        });
      }
      if (!party) {
        const requestedName = String(guestName || "").trim();
        const fallbackName =
          requestedName || String(company.companyName || "").trim() || "Company";
        const fallbackPhone = String(guestPhone || company.phoneNumber || "").trim();
        party =
          (await prisma.hotelCreditParty.findFirst({
            where: {
              companyId: cid,
              HotelName: company.HotelName,
              displayName: fallbackName,
            },
          })) ||
          (await prisma.hotelCreditParty.create({
            data: {
              HotelName: company.HotelName,
              companyId: cid,
              displayName: fallbackName,
              phoneNumber: fallbackPhone,
              notes: "Auto-created default bill-to for company credit usage",
            },
          }));
      }

      let lines;
      try {
        lines = JSON.parse(String(linesJson || "[]"));
      } catch {
        throw new Error("linesJson must be valid JSON");
      }
      if (!Array.isArray(lines) || lines.length === 0) {
        throw new Error("At least one line item is required");
      }

      let allowed;
      try {
        allowed = JSON.parse(String(company.allowedMenuJson || "[]"));
      } catch {
        allowed = [];
      }
      if (!Array.isArray(allowed)) allowed = [];
      const allowedNames = new Set(
        allowed.map((a) =>
          String(a.name || a.title || "")
            .trim()
            .toLowerCase(),
        ),
      );

      const menuByLowerName = new Map();
      const menuById = new Map();
      for (const it of await prisma.item.findMany({
        where: { HotelName: company.HotelName },
      })) {
        const nm = String(it.name || "")
          .trim()
          .toLowerCase();
        if (nm) menuByLowerName.set(nm, it);
        menuById.set(it.id, it);
      }

      const normalizedLines = [];
      for (const line of lines) {
        const nm = String(line.name || "")
          .trim()
          .toLowerCase();
        if (!nm || !allowedNames.has(nm)) {
          throw new Error(`Item not on company deal list: ${line.name || ""}`);
        }
        const qty = Number(line.qty) || 0;
        if (qty <= 0) throw new Error(`Quantity must be positive for item: ${line.name || ""}`);
        const allowedEntry = allowed.find(
          (a) =>
            String(a.name || a.title || "")
              .trim()
              .toLowerCase() === nm,
        );
        const menuItem =
          (allowedEntry?.itemId != null ? menuById.get(Number(allowedEntry.itemId)) : null) ||
          menuByLowerName.get(nm) ||
          null;
        if (!menuItem) {
          throw new Error(`Menu item not found in database for: ${line.name || ""}`);
        }
        normalizedLines.push({
          name: String(menuItem.name || line.name).trim(),
          qty,
          unitPrice: round2(Number(menuItem.price) || 0),
        });
      }

      const winStart = hotelCreditWindowStart(
        company.timeInterval,
        company.timeFrame,
      );
      const prior = await prisma.hotelCreditConsumption.findMany({
        where: {
          companyId: cid,
          HotelName: company.HotelName,
          occurredAt: { gte: winStart },
        },
      });

      let spent = 0;
      for (const c of prior) {
        spent += Number(c.totalAmount) || 0;
      }

      // No max-servings cap: allowedMenuJson now only controls which items are allowed.

      const computedTotal = normalizedLines.reduce(
        (s, l) => s + Number(l.qty) * Number(l.unitPrice),
        0,
      );
      const add = round2(computedTotal);
      if (spent + add > Number(company.creditLimit) + 1e-6) {
        throw new Error(
          "Company credit ceiling reached for this period — cannot register more.",
        );
      }

      const me = await prisma.user.findUnique({
        where: { id: context.user.userId },
      });
      const recordedBy = me?.UserName || "unknown";

      return await prisma.hotelCreditConsumption.create({
        data: {
          HotelName: company.HotelName,
          companyId: cid,
          partyId: party.id,
          linesJson: JSON.stringify(normalizedLines),
          totalAmount: add,
          occurredAt: occurredAt ? new Date(occurredAt) : new Date(),
          recordedBy,
        },
      });
    },

    createHotelCorporateCreditTier: async (
      _,
      { name, creditCeiling, timeInterval, timeFrame, sortOrder },
      context,
    ) => {
      assertRole(context, ["Manager", "Admin"]);
      const tenant = tenantScopeFromContext(context);
      return await prisma.hotelCorporateCreditTier.create({
        data: {
          HotelName: tenant,
          name: String(name).trim(),
          creditCeiling: Number(creditCeiling),
          timeInterval: Number(timeInterval),
          timeFrame: String(timeFrame).trim(),
          sortOrder: sortOrder != null ? Number(sortOrder) : 0,
        },
      });
    },

    updateHotelCorporateCreditTier: async (
      _,
      { id, name, creditCeiling, timeInterval, timeFrame, sortOrder },
      context,
    ) => {
      assertRole(context, ["Manager", "Admin"]);
      const row = await prisma.hotelCorporateCreditTier.findUnique({
        where: { id },
      });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Tier not found");
      }
      return await prisma.hotelCorporateCreditTier.update({
        where: { id },
        data: {
          name: String(name).trim(),
          creditCeiling: Number(creditCeiling),
          timeInterval: Number(timeInterval),
          timeFrame: String(timeFrame).trim(),
          sortOrder: sortOrder != null ? Number(sortOrder) : row.sortOrder,
        },
      });
    },

    deleteHotelCorporateCreditTier: async (_, { id }, context) => {
      assertRole(context, ["Manager", "Admin"]);
      const row = await prisma.hotelCorporateCreditTier.findUnique({
        where: { id },
      });
      if (!row || !tenantHotelReadMatches(context, row.HotelName)) {
        throw new Error("Tier not found");
      }
      await prisma.hotelCorporateCreditTier.delete({ where: { id } });
      return true;
    },

    CreateItemStatus: async(_, {name, imageUrl, category, amount, measuredBy, unitPrice, actionDate, supplierName, supplierPhone, Address, purchaseWithVat, supplierTinNumber, paidAmount, status, statusBy}, context) => {
      if (!context.user) throw new Error("Not Authorized")
      const tenant = tenantScopeFromContext(context);
      const { voucherNumber } = await allocateVoucherNumber(
        prisma,
        tenant,
        VOUCHER_TYPES.STOCK_MOVEMENT,
        tenantHotelKeysFromContext(context),
      );
      const created = await prisma.itemStatus.create({
        data: {
          name: name,
          imageUrl: imageUrl,
          category: category,
          amount: amount,
          measuredBy: measuredBy,
          unitPrice: unitPrice,
          actionDate: actionDate,
          supplierName: supplierName,
          supplierPhone: supplierPhone,
          Address: Address,
          purchaseWithVat: isVatEnabled(purchaseWithVat),
          supplierTinNumber: String(supplierTinNumber ?? "").trim(),
          paidAmount: paidAmount,
          status: status,
          statusBy: statusBy,
          HotelName: tenant,
          voucherNumber,
        },
      });
      try {
        if (String(status || "").trim().toLowerCase() === "stock out") {
          const stationKey = normalizeKitchenBarStation(statusBy);
          if (isRecipeStationKey(stationKey)) {
            await creditStationIngredientStock(prisma, {
              hotelName: tenant,
              hotelKeys: tenantHotelKeysFromContext(context),
              stationKey,
              itemName: String(name || "").trim(),
              amount,
              measuredBy,
              unitPrice,
              normalizeStation: normalizeKitchenBarStation,
            });
          }
        }
      } catch (err) {
        console.warn(
          "[atrio] Station ingredient credit failed after CreateItemStatus:",
          err?.message || err,
        );
      }
      return created;
    },
    DeleteItemStatus: async (_, {id}, context) => {
      if (!context.user) throw new Error("Not Authorized")
      const itemStatus = await prisma.itemStatus.findUnique({
        where: {id: id}
      })
      if (!itemStatus || !tenantHotelReadMatches(context, itemStatus.HotelName)) {
        throw new Error("Item Status not found or not authorized");
      }
      return await prisma.itemStatus.delete({
        where: { id: id },
      });
    },

    ...lodgingResolvers.Mutation,
    ...hrResolvers.Mutation,
    ...hrPhaseBResolvers.Mutation,
    ...atsResolvers.Mutation,
    ...hrChatResolvers.Mutation,
    ...crystalNameResolvers.Mutation,
    ...waiterOrderingResolvers.Mutation,
    ...waiterPortalResolvers.Mutation,
    ...guestResolvers.Mutation,
    ...employeeResolvers.Mutation,
    ...empChatResolvers.Mutation,
    ...ownerResolvers.Mutation,
    ...apexResolvers.Mutation,
    deleteCrystalName: async (parent, args, context, info) => {
      if (context.apex) {
        return apexResolvers.Mutation.deleteCrystalName(parent, args, context, info);
      }
      return crystalNameResolvers.Mutation.deleteCrystalName(
        parent,
        args,
        context,
        info,
      );
    },
  },
};

const app = express();
app.use(cors());

const server = new ApolloServer({
  typeDefs,
  resolvers,
  context: ({ req }) => buildGraphqlContext(req),
});

await server.start();
server.applyMiddleware({
  app,
  path: "/graphql",
  bodyParserConfig: { limit: "2mb" },
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "OK",
    timestamp: new Date().toISOString(),
    service: "GraphQL API",
  });
});

/** Mounted by thin `index.js` (Vercel entry + local listen). */
export default app;
