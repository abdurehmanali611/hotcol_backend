import bcrypt from "bcryptjs";
import { DateTimeResolver, GraphQLJSON } from "graphql-scalars";
import { signApexToken } from "./lib/apex/apexAuth.js";
import { prisma } from "./lib/apex/prisma.js";
import { assertApex } from "./lib/apex/apexAuth.js";
import { writeApexAudit } from "./lib/apex/auditLog.js";
import {
  quarterlyFeeApplies,
  tenantBillingRowFromOwner,
  computeSubscriptionPeriodStatus,
  computePaidUntilForOwner,
} from "./lib/apex/tenantBilling.js";
import {
  computeSubscriptionPaidUntil,
  subscriptionRenewalPaymentKind,
} from "./lib/apex/subscriptionBillingPeriod.js";
import { parseModulesJson } from "./lib/apex/subscriptionPricing.js";
import {
  buildModulesKey,
  listPricingRules,
  normalizePricingBusinessType,
  resolveSignupPricing,
} from "./lib/apex/pricingRules.js";
import {
  findTenantOwner,
  ensureTenantAccount,
  syncOwnerModulesToAllUsers,
  buildTenantListItem,
  listDistinctTenantOwners,
  tenantUsersForTin,
  loadTenantAccountsByTin,
  loadUnreadFeedbackCountByTin,
  loadOwnerHotelNamesByTin,
  accountOrOwnerFallback,
  getOrCreateFeedbackThreadForTin,
} from "./lib/apex/tenantHelpers.js";
import {
  countTenantsByBusinessType,
  loadUserMonitoringCounts,
  loadTenantOperationalSnapshot,
  listTenantUsersForMonitoring,
  normalizeBusinessType,
} from "./lib/apex/monitoringHelpers.js";
import {
  createTenantOwnerUser,
  createOwnerForExistingTenant,
  createPortfolioOwnerAccount,
  linkOwnerToProperty,
  listTenantsWithoutOwner,
  listOwnerAccounts,
} from "./lib/apex/tenantOnboarding.js";
import {
  listSalesAgents,
  mapSalesAgentRow,
  resolveActiveSalesAgentId,
  salesAgentNameFromAccount,
} from "./lib/apex/salesAgents.js";
import {
  approveCrystalNameProposalRow,
  deleteCrystalNameRow,
  listCrystalNameProposals,
  listCrystalNames,
  mergeCrystalNameProposalRow,
  rejectCrystalNameProposalRow,
  repairCrystalNamePropagations,
  upsertCrystalNameRow,
} from "./lib/apex/crystalNames.js";
import { apexImportTenantExcel } from "./lib/apex/apexExcelImport.js";
import {
  applyCafeOrderModeChange,
  cafeModuleSelected,
  cafeOrderModeForModules,
  cafeOrderModeSnapshot,
  parseCafeOrderMode,
  parseCafeOrderModeFromRequestNote,
} from "./lib/apex/cafeOrderMode.js";

async function mapPaymentRow(row, hotelDisplayName, cafeOrderMode = null, salesAgentName = null) {
  return {
    ...row,
    hotelDisplayName: hotelDisplayName ?? null,
    cafeOrderMode: cafeOrderMode ?? null,
    salesAgentId: row.salesAgentId ?? null,
    salesAgentName: salesAgentName ?? null,
  };
}

function mapPricingRuleRow(row) {
  return {
    id: row.id,
    businessType: row.businessType,
    modulesKey: row.modulesKey,
    modules: parseModulesJson(row.modules),
    setupFeeETB: row.setupFeeETB,
    quarterlyFeeETB: row.quarterlyFeeETB,
    description: row.description,
    isActive: row.isActive,
    sortOrder: row.sortOrder,
    updatedAt: row.updatedAt,
  };
}

async function assertTenantActiveForChat(tinNumber) {
  const tin = String(tinNumber || "").trim();
  const account = await prisma.tenant_account.findUnique({
    where: { tinNumber: tin },
    select: { accountStatus: true },
  });
  const status = String(account?.accountStatus || "active").toLowerCase();
  if (status !== "active") {
    throw new Error("Only active tenants can receive chat");
  }
}

async function postApexOpeningMessageToTenant(apex, tinNumber, text) {
  const tin = String(tinNumber || "").trim();
  await assertTenantActiveForChat(tin);
  let thread = await getOrCreateFeedbackThreadForTin(tin);

  if (thread.status === "closed") {
    thread = await prisma.tenant_feedback_thread.update({
      where: { id: thread.id },
      data: {
        status: "open",
        closedAt: null,
        closedByApexMemberId: null,
        updatedAt: new Date(),
      },
    });
  }

  const member = await prisma.apex_team_member.findUnique({
    where: { id: apex.apexMemberId },
  });
  await prisma.tenant_feedback_message.create({
    data: {
      threadId: thread.id,
      senderSide: "apex",
      apexMemberId: apex.apexMemberId,
      apexDisplayName: member?.displayName || member?.UserName || "Apex",
      body: text,
      readByApex: true,
      readByTenant: false,
    },
  });
  thread = await prisma.tenant_feedback_thread.update({
    where: { id: thread.id },
    data: { updatedAt: new Date(), status: "open" },
  });

  const messages = await prisma.tenant_feedback_message.findMany({
    where: { threadId: thread.id },
    orderBy: { createdAt: "asc" },
  });

  return { ...thread, messages };
}

async function catalogFeePatch(businessType, modules) {
  const fees = await resolveSignupPricing(businessType, modules);
  return {
    setupFeeETB: fees.setupFeeETB,
    quarterlyFeeETB: fees.quarterlyFeeETB,
    pricingRuleId: fees.pricingRuleId,
    feesManuallySet: false,
  };
}

export const resolvers = {
  DateTime: DateTimeResolver,
  JSON: GraphQLJSON,

  Query: {
    apexMe: async (_, __, context) => {
      const apex = assertApex(context);
      const member = await prisma.apex_team_member.findUnique({
        where: { id: apex.apexMemberId },
      });
      if (!member?.isActive) throw new Error("Member inactive");
      return {
        id: member.id,
        UserName: member.UserName,
        displayName: member.displayName,
        role: member.role,
      };
    },

    apexDashboardSummary: async (_, __, context) => {
      assertApex(context);
      const [
        pendingSetupPayments,
        pendingQuarterlyPayments,
        pendingYearlyPayments,
        unreadFeedback,
        suspendedTenants,
        bannedTenants,
        inactiveTenants,
        owners,
        userCounts,
        pendingModuleRequests,
        pendingOrderModeRequests,
      ] = await Promise.all([
        prisma.tenant_payment_submission.count({
          where: { paymentKind: "setup", status: "pending" },
        }),
        prisma.tenant_payment_submission.count({
          where: { paymentKind: "quarterly", status: "pending" },
        }),
        prisma.tenant_payment_submission.count({
          where: { paymentKind: "yearly", status: "pending" },
        }),
        prisma.tenant_feedback_message.count({
          where: { senderSide: "tenant", readByApex: false },
        }),
        prisma.tenant_account.count({ where: { accountStatus: "suspended" } }),
        prisma.tenant_account.count({ where: { accountStatus: "banned" } }),
        prisma.tenant_account.count({
          where: { accountStatus: { in: ["suspended", "banned", "deleted"] } },
        }),
        listDistinctTenantOwners(),
        loadUserMonitoringCounts(),
        prisma.tenant_module_change_request.count({ where: { status: "pending" } }),
        prisma.tenant_order_mode_change_request.count({ where: { status: "pending" } }),
      ]);

      const ownerTins = owners.map((owner) =>
        owner.tinNumber != null && String(owner.tinNumber).trim() !== ""
          ? String(owner.tinNumber).trim()
          : String(owner.HotelName).trim(),
      );
      const accountMap = await loadTenantAccountsByTin(ownerTins);
      const currentOwners = owners.filter((owner) => {
        const tin =
          owner.tinNumber != null && String(owner.tinNumber).trim() !== ""
            ? String(owner.tinNumber).trim()
            : String(owner.HotelName).trim();
        const status = String(
          accountMap.get(tin)?.accountStatus ?? "active",
        ).toLowerCase();
        return status !== "deleted";
      });

      const now = new Date();
      const trialCutoff = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      let setupPendingTenants = 0;
      let billingHoldTenants = 0;
      let graceOrExpiredTenants = 0;
      let trialsEndingSoon = 0;
      let trialExpiredTenants = 0;

      for (const owner of currentOwners) {
        const sub = tenantBillingRowFromOwner(owner);
        const status = computeSubscriptionPeriodStatus(sub, now);
        if (status === "setup_pending") setupPendingTenants += 1;
        if (status === "on_hold" || Boolean(owner.billingHold)) billingHoldTenants += 1;
        if (status === "grace" || status === "expired") graceOrExpiredTenants += 1;
        if (status === "trial_expired") trialExpiredTenants += 1;
        if (status === "trial_ending") trialsEndingSoon += 1;
        else if (owner.freeTrialEndsAt) {
          const end = new Date(owner.freeTrialEndsAt);
          if (
            !Number.isNaN(end.getTime()) &&
            end > now &&
            end <= trialCutoff &&
            !owner.isIllustrationTenant
          ) {
            trialsEndingSoon += 1;
          }
        }
      }

      return {
        pendingSetupPayments,
        pendingQuarterlyPayments,
        pendingYearlyPayments,
        unreadFeedback,
        suspendedTenants,
        bannedTenants,
        setupPendingTenants,
        inactiveTenants,
        billingHoldTenants,
        graceOrExpiredTenants,
        trialsEndingSoon,
        trialExpiredTenants,
        totalTenants: currentOwners.length,
        totalUsers: userCounts.totalUsers,
        disabledUsers: userCounts.disabledUsers,
        pendingModuleRequests,
        pendingOrderModeRequests,
        tenantsByBusinessType: countTenantsByBusinessType(currentOwners),
      };
    },

    apexTenants: async (_, { search, businessType }, context) => {
      assertApex(context);
      const owners = await listDistinctTenantOwners();
      const q = String(search || "").trim().toLowerCase();
      const typeFilter = businessType ? String(businessType).trim() : null;

      const tins = owners.map((owner) =>
        owner.tinNumber != null && String(owner.tinNumber).trim() !== ""
          ? String(owner.tinNumber).trim()
          : String(owner.HotelName).trim(),
      );

      const [accountMap, unreadByTin] = await Promise.all([
        loadTenantAccountsByTin(tins),
        loadUnreadFeedbackCountByTin(),
      ]);

      const items = [];
      for (const owner of owners) {
        const tin =
          owner.tinNumber != null && String(owner.tinNumber).trim() !== ""
            ? String(owner.tinNumber).trim()
            : String(owner.HotelName).trim();
        const account = accountOrOwnerFallback(accountMap.get(tin), owner, tin);
        const sub = tenantBillingRowFromOwner(owner);
        const subscriptionStatus = computeSubscriptionPeriodStatus(sub);

        if (typeFilter && normalizeBusinessType(owner.businessType) !== typeFilter) {
          continue;
        }

        if (q) {
          const hay = `${account.hotelDisplayName} ${tin} ${owner.UserName}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }

        items.push(
          buildTenantListItem(
            owner,
            account,
            subscriptionStatus,
            unreadByTin.get(tin) ?? 0,
          ),
        );
      }

      return items;
    },

    apexTenantDetail: async (_, { tinNumber }, context) => {
      assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");

      await ensureTenantAccount(tin, owner);
      const account = await prisma.tenant_account.findUnique({
        where: { tinNumber: tin },
        include: { salesAgent: { select: { id: true, displayName: true } } },
      });
      const sub = tenantBillingRowFromOwner(owner);
      const users = await tenantUsersForTin(tin);
      const recentPayments = await prisma.tenant_payment_submission.findMany({
        where: { tinNumber: tin },
        orderBy: { submittedAt: "desc" },
        take: 20,
      });
      const operationalSnapshot = await loadTenantOperationalSnapshot(tin);
      const modules = parseModulesJson(account.modules ?? owner.modules);
      const suggested = await resolveSignupPricing(owner.businessType, modules);
      const setupFeeETB = owner.setupFeeETB ?? 0;
      const quarterlyFeeETB = owner.quarterlyFeeETB ?? 0;

      return {
        tinNumber: tin,
        hotelDisplayName: account.hotelDisplayName,
        businessType: owner.businessType,
        logoUrl: account.logoUrl ?? owner.LogoUrl,
        accountStatus: account.accountStatus,
        subscriptionStatus: computeSubscriptionPeriodStatus(sub),
        modules,
        setupFeeETB,
        quarterlyFeeETB,
        suggestedSetupFeeETB: suggested.setupFeeETB,
        suggestedQuarterlyFeeETB: suggested.quarterlyFeeETB,
        feesManuallySet: Boolean(owner.feesManuallySet),
        pricingRuleId: owner.pricingRuleId ?? suggested.pricingRuleId,
        feesMatchCatalog:
          setupFeeETB === suggested.setupFeeETB &&
          quarterlyFeeETB === suggested.quarterlyFeeETB,
        setupFeeApproved: Boolean(owner.setupFeeApproved),
        subscriptionPaymentApproved: Boolean(owner.subscriptionPaymentApproved),
        subscriptionPaidUntil: owner.subscriptionPaidUntil,
        paidQuartersCount: owner.paidQuartersCount ?? 0,
        billingHold: Boolean(owner.billingHold),
        billingStartedAt: owner.billingStartedAt,
        isIllustrationTenant: Boolean(owner.isIllustrationTenant),
        freeTrialEndsAt: owner.freeTrialEndsAt,
        billingNotes: owner.billingNotes,
        paymentChannel: owner.paymentChannel,
        paymentTransactionRef: owner.paymentTransactionRef,
        ownerUserName: owner.UserName,
        suspendedReason: account.suspendedReason,
        bannedReason: account.bannedReason,
        users,
        recentPayments: recentPayments.map((p) =>
          mapPaymentRow(
            p,
            account.hotelDisplayName,
            null,
            salesAgentNameFromAccount(account),
          ),
        ),
        operationalSnapshot,
        cafeOrderMode: cafeOrderModeSnapshot(account, owner.createdAt).cafeOrderMode,
        cafeOrderModeHistory: cafeOrderModeSnapshot(account, owner.createdAt)
          .cafeOrderModeHistory,
        waiterOrderingEnabled: Boolean(account?.waiterOrderingEnabled),
        hrSoloManagerEnabled: Boolean(account?.hrSoloManagerEnabled),
        hrBiometricsEnabled: Boolean(account?.hrBiometricsEnabled),
        salesAgentId: account.salesAgentId ?? null,
        salesAgentName: salesAgentNameFromAccount(account),
      };
    },

    apexTenantUsers: async (_, args, context) => {
      assertApex(context);
      return listTenantUsersForMonitoring(args);
    },

    apexAuditLogs: async (_, { limit, tinNumber }, context) => {
      assertApex(context);
      const where = {};
      if (tinNumber) where.targetTinNumber = String(tinNumber).trim();
      const rows = await prisma.apex_audit_log.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: Math.min(limit ?? 50, 100),
        include: {
          apexMember: { select: { UserName: true, displayName: true } },
        },
      });
      return rows.map((row) => ({
        id: row.id,
        action: row.action,
        targetTinNumber: row.targetTinNumber,
        targetUserId: row.targetUserId,
        reason: row.reason,
        apexMemberName:
          row.apexMember?.displayName || row.apexMember?.UserName || null,
        createdAt: row.createdAt,
      }));
    },

    apexModuleChangeRequests: async (_, { status, limit }, context) => {
      assertApex(context);
      const statusFilter = status ? String(status).trim() : "pending";
      const where =
        statusFilter === "all" ? {} : { status: statusFilter };
      const rows = await prisma.tenant_module_change_request.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: Math.min(limit ?? 50, 100),
        include: { tenantAccount: { select: { hotelDisplayName: true } } },
      });
      return rows.map((row) => ({
        id: row.id,
        tinNumber: row.tinNumber,
        hotelDisplayName: row.tenantAccount?.hotelDisplayName ?? row.tinNumber,
        status: row.status,
        requestedBySide: row.requestedBySide,
        requestNote: row.requestNote,
        requestedModules: row.requestedModules,
        requestedCafeOrderMode: parseCafeOrderModeFromRequestNote(row.requestNote),
        createdAt: row.createdAt,
      }));
    },

    apexOrderModeChangeRequests: async (_, { status, limit }, context) => {
      assertApex(context);
      const statusFilter = status ? String(status).trim() : "pending";
      const where =
        statusFilter === "all" ? {} : { status: statusFilter };
      const rows = await prisma.tenant_order_mode_change_request.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: Math.min(limit ?? 50, 100),
        include: { tenantAccount: { select: { hotelDisplayName: true } } },
      });
      return rows.map((row) => ({
        id: row.id,
        tinNumber: row.tinNumber,
        hotelDisplayName: row.tenantAccount?.hotelDisplayName ?? row.tinNumber,
        status: row.status,
        requestedBySide: row.requestedBySide,
        requestNote: row.requestNote,
        currentMode: row.currentMode,
        requestedMode: row.requestedMode,
        createdAt: row.createdAt,
      }));
    },

    apexPendingPayments: async (_, { kind }, context) => {
      assertApex(context);
      const where = { status: "pending" };
      if (kind === "setup" || kind === "quarterly" || kind === "yearly") {
        where.paymentKind = kind;
      }
      const rows = await prisma.tenant_payment_submission.findMany({
        where,
        orderBy: { submittedAt: "desc" },
        take: 100,
      });

      const tins = [...new Set(rows.map((r) => String(r.tinNumber).trim()))];
      const [hotelByTin, accountMap, owners] = await Promise.all([
        loadOwnerHotelNamesByTin(tins),
        loadTenantAccountsByTin(tins),
        tins.length
          ? prisma.user.findMany({
              where: { tinNumber: { in: tins }, Role: { in: ["Admin", "Manager"] } },
              select: { tinNumber: true, modules: true },
              orderBy: { id: "asc" },
            })
          : [],
      ]);
      const ownerModulesByTin = new Map();
      for (const owner of owners) {
        const tin = String(owner.tinNumber || "").trim();
        if (tin && !ownerModulesByTin.has(tin)) {
          ownerModulesByTin.set(tin, parseModulesJson(owner.modules));
        }
      }
      return Promise.all(
        rows.map((row) => {
          const tin = String(row.tinNumber).trim();
          const account = accountMap.get(tin);
          const modules =
            ownerModulesByTin.get(tin) ?? parseModulesJson(account?.modules);
          return mapPaymentRow(
            row,
            hotelByTin.get(tin) ?? null,
            cafeOrderModeForModules(modules, account?.cafeOrderMode),
            salesAgentNameFromAccount(account),
          );
        }),
      );
    },

    apexTenantPaymentHistory: async (_, { tinNumber, limit }, context) => {
      assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      const account = owner ? await ensureTenantAccount(tin, owner) : null;
      const accountWithAgent =
        account?.salesAgentId != null
          ? await prisma.tenant_account.findUnique({
              where: { tinNumber: tin },
              include: {
                salesAgent: { select: { id: true, displayName: true } },
              },
            })
          : account;
      const rows = await prisma.tenant_payment_submission.findMany({
        where: { tinNumber: tin },
        orderBy: { submittedAt: "desc" },
        take: Math.min(limit ?? 50, 100),
      });
      const hotelName = accountWithAgent?.hotelDisplayName ?? owner?.HotelName ?? tin;
      const cafeOrderMode = cafeOrderModeForModules(
        parseModulesJson(owner?.modules ?? accountWithAgent?.modules),
        accountWithAgent?.cafeOrderMode,
      );
      return Promise.all(
        rows.map((row) =>
          mapPaymentRow(
            row,
            hotelName,
            cafeOrderMode,
            salesAgentNameFromAccount(accountWithAgent),
          ),
        ),
      );
    },

    apexSignupPipeline: async (_, { limit }, context) => {
      assertApex(context);
      const owners = await listDistinctTenantOwners();
      const take = Math.min(limit ?? 50, 100);
      const pipeline = [];
      const tins = owners.map((owner) =>
        owner.tinNumber != null && String(owner.tinNumber).trim() !== ""
          ? String(owner.tinNumber).trim()
          : String(owner.HotelName).trim(),
      );
      const accountMap = await loadTenantAccountsByTin(tins);

      for (const owner of owners) {
        const sub = tenantBillingRowFromOwner(owner);
        if (computeSubscriptionPeriodStatus(sub) !== "setup_pending") continue;
        const tin =
          owner.tinNumber != null && String(owner.tinNumber).trim() !== ""
            ? String(owner.tinNumber).trim()
            : String(owner.HotelName).trim();
        const pending = await prisma.tenant_payment_submission.findFirst({
          where: { tinNumber: tin, paymentKind: "setup", status: "pending" },
          orderBy: { submittedAt: "desc" },
        });
        const account = accountMap.get(tin);
        pipeline.push({
          tinNumber: tin,
          hotelDisplayName: owner.HotelName,
          businessType: owner.businessType,
          ownerUserName: owner.UserName,
          setupFeeETB: owner.setupFeeETB ?? 0,
          paymentTransactionRef: owner.paymentTransactionRef,
          paymentChannel: owner.paymentChannel,
          registeredAt: owner.createdAt,
          pendingSetupPaymentId: pending?.id ?? null,
          cafeOrderMode: cafeOrderModeForModules(
            parseModulesJson(owner.modules),
            account?.cafeOrderMode,
          ),
          salesAgentId: account?.salesAgentId ?? null,
          salesAgentName: salesAgentNameFromAccount(account),
        });
      }

      pipeline.sort(
        (a, b) => new Date(b.registeredAt).getTime() - new Date(a.registeredAt).getTime(),
      );
      return pipeline.slice(0, take);
    },

    apexPricingRules: async (_, { businessType }, context) => {
      assertApex(context);
      const rows = await listPricingRules(businessType);
      return rows.map(mapPricingRuleRow);
    },

    apexSignupPricingPreview: async (_, { businessType, modules }, context) => {
      assertApex(context);
      const fees = await resolveSignupPricing(businessType, modules);
      return {
        setupFeeETB: fees.setupFeeETB,
        quarterlyFeeETB: fees.quarterlyFeeETB,
        source: fees.source,
      };
    },

    apexTenantsWithoutOwner: async (_, __, context) => {
      assertApex(context);
      return listTenantsWithoutOwner();
    },

    apexOwnerAccounts: async (_, { search }, context) => {
      assertApex(context);
      return listOwnerAccounts(search);
    },

    apexSalesAgents: async (_, { activeOnly }, context) => {
      assertApex(context);
      return listSalesAgents({ activeOnly: Boolean(activeOnly) });
    },

    salesAgents: async (_, { activeOnly }) => {
      return listSalesAgents({
        activeOnly: activeOnly == null ? true : Boolean(activeOnly),
      });
    },

    apexCrystalNames: async (_, { search, take, skip }, context) => {
      assertApex(context);
      return listCrystalNames(prisma, { search, take, skip });
    },

    apexCrystalNameProposals: async (_, { status, take }, context) => {
      assertApex(context);
      return listCrystalNameProposals(prisma, { status, take });
    },

    apexFeedbackTenantContext: async (_, { tinNumber }, context) => {
      return resolvers.Query.apexTenantDetail(_, { tinNumber }, context);
    },

    apexFeedbackDirectory: async (_, { search }, context) => {
      assertApex(context);
      const owners = await listDistinctTenantOwners();
      const q = String(search || "").trim().toLowerCase();

      const threads = await prisma.tenant_feedback_thread.findMany({
        orderBy: { updatedAt: "desc" },
      });
      const threadByTin = new Map(threads.map((t) => [t.tinNumber, t]));
      const threadIds = threads.map((t) => t.id);

      const [unreadByThread, messages] = await Promise.all([
        threadIds.length
          ? prisma.tenant_feedback_message.groupBy({
              by: ["threadId"],
              where: {
                threadId: { in: threadIds },
                senderSide: "tenant",
                readByApex: false,
              },
              _count: { _all: true },
            })
          : [],
        threadIds.length
          ? prisma.tenant_feedback_message.findMany({
              where: { threadId: { in: threadIds } },
              orderBy: { createdAt: "desc" },
            })
          : [],
      ]);

      const unreadMap = new Map(
        unreadByThread.map((r) => [r.threadId, r._count._all]),
      );
      const lastByThread = new Map();
      for (const msg of messages) {
        if (!lastByThread.has(msg.threadId)) lastByThread.set(msg.threadId, msg);
      }

      const tins = owners.map((owner) =>
        owner.tinNumber != null && String(owner.tinNumber).trim() !== ""
          ? String(owner.tinNumber).trim()
          : String(owner.HotelName).trim(),
      );
      const accountMap = await loadTenantAccountsByTin(tins);

      const rows = [];
      for (const owner of owners) {
        const tin =
          owner.tinNumber != null && String(owner.tinNumber).trim() !== ""
            ? String(owner.tinNumber).trim()
            : String(owner.HotelName).trim();
        const account = accountOrOwnerFallback(accountMap.get(tin), owner, tin);
        const displayName = account?.hotelDisplayName ?? owner.HotelName ?? tin;
        const accountStatus = String(
          account?.accountStatus || "active",
        ).toLowerCase();
        if (accountStatus !== "active") continue;

        if (q) {
          const hay = `${displayName} ${tin} ${owner.UserName}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }

        const thread = threadByTin.get(tin);
        const logoUrl = account?.logoUrl ?? owner?.LogoUrl ?? null;
        if (thread) {
          rows.push({
            tinNumber: tin,
            hotelDisplayName: thread.hotelDisplayName || displayName,
            logoUrl,
            threadId: thread.id,
            chatStatus: thread.status,
            unreadFromTenant: unreadMap.get(thread.id) ?? 0,
            updatedAt: thread.updatedAt,
            lastMessage: lastByThread.get(thread.id) ?? null,
          });
        } else {
          rows.push({
            tinNumber: tin,
            hotelDisplayName: displayName,
            logoUrl,
            threadId: null,
            chatStatus: "no_thread",
            unreadFromTenant: 0,
            updatedAt: owner.createdAt,
            lastMessage: null,
          });
        }
      }

      rows.sort((a, b) => {
        if (b.unreadFromTenant !== a.unreadFromTenant) {
          return b.unreadFromTenant - a.unreadFromTenant;
        }
        const bt = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
        const at = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
        if (bt !== at) return bt - at;
        return a.hotelDisplayName.localeCompare(b.hotelDisplayName);
      });

      return rows;
    },

    apexFeedbackThreads: async (_, { limit }, context) => {
      assertApex(context);
      const threads = await prisma.tenant_feedback_thread.findMany({
        orderBy: { updatedAt: "desc" },
        take: limit ?? 500,
      });

      const threadIds = threads.map((t) => t.id);
      const [unreadByThread, messages] = await Promise.all([
        prisma.tenant_feedback_message.groupBy({
          by: ["threadId"],
          where: {
            threadId: { in: threadIds },
            senderSide: "tenant",
            readByApex: false,
          },
          _count: { _all: true },
        }),
        threadIds.length
          ? prisma.tenant_feedback_message.findMany({
              where: { threadId: { in: threadIds } },
              orderBy: { createdAt: "desc" },
            })
          : [],
      ]);

      const unreadMap = new Map(
        unreadByThread.map((r) => [r.threadId, r._count._all]),
      );
      const lastByThread = new Map();
      for (const msg of messages) {
        if (!lastByThread.has(msg.threadId)) lastByThread.set(msg.threadId, msg);
      }

      return threads.map((thread) => ({
        ...thread,
        unreadFromTenant: unreadMap.get(thread.id) ?? 0,
        lastMessage: lastByThread.get(thread.id) ?? null,
      }));
    },

    apexFeedbackThread: async (_, { threadId }, context) => {
      assertApex(context);
      const thread = await prisma.tenant_feedback_thread.findUnique({
        where: { id: threadId },
      });
      if (!thread) throw new Error("Thread not found");

      const messages = await prisma.tenant_feedback_message.findMany({
        where: { threadId },
        orderBy: { createdAt: "asc" },
      });

      await prisma.tenant_feedback_message.updateMany({
        where: { threadId, senderSide: "tenant" },
        data: { readByApex: true },
      });

      return { ...thread, messages };
    },
  },

  Mutation: {
    apexLogin: async (_, { UserName, Password }) => {
      const name = String(UserName).trim();
      const member = await prisma.apex_team_member.findUnique({
        where: { UserName: name },
      });
      if (!member || !member.isActive) {
        throw new Error("Invalid username or password");
      }
      const valid = await bcrypt.compare(Password, member.Password);
      if (!valid) throw new Error("Invalid username or password");

      const token = signApexToken(member);
      return {
        token,
        member: {
          id: member.id,
          UserName: member.UserName,
          displayName: member.displayName,
          role: member.role,
        },
      };
    },

    approveTenantSetupPayment: async (_, { tinNumber }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");

      const now = new Date();
      const createdAt = owner.createdAt ? new Date(owner.createdAt) : now;
      const billingApplies = quarterlyFeeApplies(owner.quarterlyFeeETB ?? 0);

      const pending = await prisma.tenant_payment_submission.findFirst({
        where: { tinNumber: tin, paymentKind: "setup", status: "pending" },
        orderBy: { submittedAt: "desc" },
      });
      if (pending) {
        await prisma.tenant_payment_submission.update({
          where: { id: pending.id },
          data: {
            status: "approved",
            approvedAt: now,
            approvedByApexMemberId: apex.apexMemberId,
          },
        });
      }

      await prisma.user.update({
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

      await ensureTenantAccount(tin, owner);
      await writeApexAudit(apex.apexMemberId, "approve_setup", {
        targetTinNumber: tin,
      });
      return true;
    },

    rejectTenantSetupPayment: async (_, { tinNumber, reason }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const note = String(reason || "").trim();
      if (!note) throw new Error("Rejection reason is required");

      const now = new Date();
      const pending = await prisma.tenant_payment_submission.findFirst({
        where: { tinNumber: tin, paymentKind: "setup", status: "pending" },
        orderBy: { submittedAt: "desc" },
      });
      if (pending) {
        await prisma.tenant_payment_submission.update({
          where: { id: pending.id },
          data: {
            status: "rejected",
            rejectedAt: now,
            rejectedByApexMemberId: apex.apexMemberId,
            rejectionReason: note,
          },
        });
      }

      await writeApexAudit(apex.apexMemberId, "reject_setup", {
        targetTinNumber: tin,
        reason: note,
        payload: { submissionId: pending?.id ?? null },
      });
      return true;
    },

    rejectTenantPayment: async (_, { submissionId, reason }, context) => {
      const apex = assertApex(context);
      const note = String(reason || "").trim();
      if (!note) throw new Error("Rejection reason is required");
      const now = new Date();
      const row = await prisma.tenant_payment_submission.update({
        where: { id: submissionId },
        data: {
          status: "rejected",
          rejectedAt: now,
          rejectedByApexMemberId: apex.apexMemberId,
          rejectionReason: note,
        },
      });
      await writeApexAudit(apex.apexMemberId, "reject_payment", {
        targetTinNumber: row.tinNumber,
        payload: { submissionId },
        reason,
      });
      return true;
    },

    approveTenantQuarterPayment: async (_, { tinNumber }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      if (!quarterlyFeeApplies(owner.quarterlyFeeETB ?? 0)) {
        throw new Error("No subscription billing for this tenant");
      }
      if (subscriptionRenewalPaymentKind(owner.businessType) !== "quarterly") {
        throw new Error("This property uses yearly billing — use yearly payment approval");
      }

      const nextPeriods = (owner.paidQuartersCount ?? 0) + 1;
      const paidUntil = computePaidUntilForOwner(owner, nextPeriods);
      const now = new Date();

      const pending = await prisma.tenant_payment_submission.findFirst({
        where: { tinNumber: tin, paymentKind: "quarterly", status: "pending" },
        orderBy: { submittedAt: "desc" },
      });
      if (pending) {
        await prisma.tenant_payment_submission.update({
          where: { id: pending.id },
          data: {
            status: "approved",
            approvedAt: now,
            approvedByApexMemberId: apex.apexMemberId,
          },
        });
      }

      await prisma.user.update({
        where: { id: owner.id },
        data: {
          subscriptionPaymentApproved: true,
          paidQuartersCount: nextPeriods,
          subscriptionPaidUntil: paidUntil,
        },
      });

      await writeApexAudit(apex.apexMemberId, "approve_quarterly", {
        targetTinNumber: tin,
      });
      return true;
    },

    approveTenantYearlyPayment: async (_, { tinNumber }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      if (!quarterlyFeeApplies(owner.quarterlyFeeETB ?? 0)) {
        throw new Error("No subscription billing for this tenant");
      }
      if (subscriptionRenewalPaymentKind(owner.businessType) !== "yearly") {
        throw new Error("This property uses quarterly billing — use quarterly payment approval");
      }

      const nextPeriods = (owner.paidQuartersCount ?? 0) + 1;
      const paidUntil = computePaidUntilForOwner(owner, nextPeriods);
      const now = new Date();

      const pending = await prisma.tenant_payment_submission.findFirst({
        where: { tinNumber: tin, paymentKind: "yearly", status: "pending" },
        orderBy: { submittedAt: "desc" },
      });
      if (pending) {
        await prisma.tenant_payment_submission.update({
          where: { id: pending.id },
          data: {
            status: "approved",
            approvedAt: now,
            approvedByApexMemberId: apex.apexMemberId,
          },
        });
      }

      await prisma.user.update({
        where: { id: owner.id },
        data: {
          subscriptionPaymentApproved: true,
          paidQuartersCount: nextPeriods,
          subscriptionPaidUntil: paidUntil,
        },
      });

      await writeApexAudit(apex.apexMemberId, "approve_yearly", {
        targetTinNumber: tin,
      });
      return true;
    },

    releaseTenantBillingHold: async (_, { tinNumber }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      if (owner.isIllustrationTenant) {
        throw new Error("Illustration tenants do not use billing hold");
      }
      if (!owner.billingHold) throw new Error("Not on billing hold");

      const now = new Date();
      const billingApplies = quarterlyFeeApplies(owner.quarterlyFeeETB ?? 0);
      const paidUntil = billingApplies
        ? computeSubscriptionPaidUntil(now, 1, owner.businessType ?? null)
        : null;

      await prisma.user.update({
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

      await writeApexAudit(apex.apexMemberId, "release_billing_hold", {
        targetTinNumber: tin,
      });
      return true;
    },

    suspendTenant: async (_, { tinNumber, reason }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const now = new Date();
      await ensureTenantAccount(tin, owner);
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: {
          accountStatus: "suspended",
          suspendedAt: now,
          suspendedReason: String(reason || "").trim() || null,
          suspendedByApexMemberId: apex.apexMemberId,
          bannedAt: null,
          bannedReason: null,
          bannedByApexMemberId: null,
        },
      });
      await writeApexAudit(apex.apexMemberId, "suspend_tenant", {
        targetTinNumber: tin,
        reason,
      });
      return true;
    },

    unsuspendTenant: async (_, { tinNumber, reason }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: {
          accountStatus: "active",
          suspendedAt: null,
          suspendedReason: null,
          suspendedByApexMemberId: null,
        },
      });
      await writeApexAudit(apex.apexMemberId, "unsuspend_tenant", {
        targetTinNumber: tin,
        reason,
      });
      return true;
    },

    banTenant: async (_, { tinNumber, reason }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const now = new Date();
      await ensureTenantAccount(tin, owner);
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: {
          accountStatus: "banned",
          bannedAt: now,
          bannedReason: String(reason || "").trim() || null,
          bannedByApexMemberId: apex.apexMemberId,
        },
      });
      await writeApexAudit(apex.apexMemberId, "ban_tenant", {
        targetTinNumber: tin,
        reason,
      });
      return true;
    },

    unbanTenant: async (_, { tinNumber, reason }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: {
          accountStatus: "active",
          bannedAt: null,
          bannedReason: null,
          bannedByApexMemberId: null,
        },
      });
      await writeApexAudit(apex.apexMemberId, "unban_tenant", {
        targetTinNumber: tin,
        reason,
      });
      return true;
    },

    deleteTenant: async (_, { tinNumber, reason }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const note = String(reason || "").trim();
      if (!note) throw new Error("A deletion reason is required");

      await ensureTenantAccount(tin, owner);
      const now = new Date();
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: {
          accountStatus: "deleted",
          // Reuse banned* columns as deletion metadata (status distinguishes delete vs ban).
          bannedAt: now,
          bannedReason: note,
          bannedByApexMemberId: apex.apexMemberId,
          suspendedAt: null,
          suspendedReason: null,
          suspendedByApexMemberId: null,
        },
      });
      await writeApexAudit(apex.apexMemberId, "delete_tenant", {
        targetTinNumber: tin,
        reason: note,
      });
      return true;
    },

    restoreDeletedTenant: async (_, { tinNumber, reason }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const account = await prisma.tenant_account.findUnique({
        where: { tinNumber: tin },
      });
      if (!account) throw new Error("Tenant not found");
      if (String(account.accountStatus) !== "deleted") {
        throw new Error("Tenant is not deleted");
      }

      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: {
          accountStatus: "active",
          bannedAt: null,
          bannedReason: null,
          bannedByApexMemberId: null,
          suspendedAt: null,
          suspendedReason: null,
          suspendedByApexMemberId: null,
        },
      });
      await writeApexAudit(apex.apexMemberId, "restore_deleted_tenant", {
        targetTinNumber: tin,
        reason,
      });
      return true;
    },

    setUserLoginDisabled: async (_, { userId, disabled, reason }, context) => {
      const apex = assertApex(context);
      const now = new Date();
      await prisma.user.update({
        where: { id: userId },
        data: disabled
          ? {
              loginDisabled: true,
              loginDisabledReason: reason ? String(reason).trim() : null,
              loginDisabledAt: now,
              loginDisabledByApexMemberId: apex.apexMemberId,
            }
          : {
              loginDisabled: false,
              loginDisabledReason: null,
              loginDisabledAt: null,
              loginDisabledByApexMemberId: null,
            },
      });
      await writeApexAudit(apex.apexMemberId, disabled ? "disable_user_login" : "enable_user_login", {
        targetUserId: userId,
        reason,
      });
      return true;
    },

    updateTenantBilling: async (_, args, context) => {
      const apex = assertApex(context);
      const tin = String(args.tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");

      const data = {};
      if (args.setupFeeETB != null) data.setupFeeETB = Number(args.setupFeeETB);
      if (args.quarterlyFeeETB != null) data.quarterlyFeeETB = Number(args.quarterlyFeeETB);
      if (args.setupFeeETB != null || args.quarterlyFeeETB != null) {
        data.feesManuallySet = true;
        data.pricingRuleId = null;
      }
      if (args.billingNotes !== undefined) data.billingNotes = args.billingNotes;
      if (args.isIllustrationTenant != null) {
        data.isIllustrationTenant = Boolean(args.isIllustrationTenant);
      }
      if (args.billingHold != null) data.billingHold = Boolean(args.billingHold);
      if (args.freeTrialEndsAt !== undefined) {
        data.freeTrialEndsAt = args.freeTrialEndsAt
          ? new Date(args.freeTrialEndsAt)
          : null;
      }

      await prisma.user.update({ where: { id: owner.id }, data });
      await writeApexAudit(apex.apexMemberId, "update_tenant_billing", {
        targetTinNumber: tin,
        payload: data,
      });
      return true;
    },

    applySuggestedTenantFees: async (_, { tinNumber }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");

      const list = parseModulesJson(owner.modules);
      const feeData = await catalogFeePatch(owner.businessType, list);

      await prisma.user.update({ where: { id: owner.id }, data: feeData });
      await writeApexAudit(apex.apexMemberId, "apply_catalog_fees", {
        targetTinNumber: tin,
        payload: feeData,
      });
      return true;
    },

    upsertPricingRule: async (_, args, context) => {
      const apex = assertApex(context);
      const bt = normalizePricingBusinessType(args.businessType);
      const list = parseModulesJson(args.modules);
      const modulesKey = buildModulesKey(list);
      const payload = {
        businessType: bt,
        modulesKey,
        modules: list,
        setupFeeETB: Number(args.setupFeeETB),
        quarterlyFeeETB: Number(args.quarterlyFeeETB),
        description: args.description != null ? String(args.description).trim() : null,
        isActive: args.isActive != null ? Boolean(args.isActive) : true,
        sortOrder: args.sortOrder != null ? Number(args.sortOrder) : 0,
      };

      let row;
      if (args.id != null) {
        row = await prisma.subscription_pricing_rule.update({
          where: { id: Number(args.id) },
          data: payload,
        });
      } else {
        row = await prisma.subscription_pricing_rule.upsert({
          where: { businessType_modulesKey: { businessType: bt, modulesKey } },
          create: payload,
          update: payload,
        });
      }

      await writeApexAudit(apex.apexMemberId, "upsert_pricing_rule", {
        payload: { id: row.id, businessType: bt, modulesKey },
      });
      return mapPricingRuleRow(row);
    },

    setPricingRuleActive: async (_, { id, isActive }, context) => {
      const apex = assertApex(context);
      await prisma.subscription_pricing_rule.update({
        where: { id: Number(id) },
        data: { isActive: Boolean(isActive) },
      });
      await writeApexAudit(apex.apexMemberId, "set_pricing_rule_active", {
        payload: { id, isActive },
      });
      return true;
    },

    deletePricingRule: async (_, { id }, context) => {
      const apex = assertApex(context);
      const ruleId = Number(id);
      await prisma.subscription_pricing_rule.delete({
        where: { id: ruleId },
      });
      await writeApexAudit(apex.apexMemberId, "delete_pricing_rule", {
        payload: { id: ruleId },
      });
      return true;
    },

    updateTenantModules: async (_, { tinNumber, modules, recalcFees }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");

      const list = parseModulesJson(modules);
      const shouldRecalc =
        recalcFees != null ? Boolean(recalcFees) : !owner.feesManuallySet;
      const feeData = shouldRecalc
        ? await catalogFeePatch(owner.businessType, list)
        : {};

      await prisma.user.update({
        where: { id: owner.id },
        data: {
          modules: list,
          ...feeData,
        },
      });
      await syncOwnerModulesToAllUsers(tin, list);
      await ensureTenantAccount(tin, owner);
      const accountPatch = { modules: list };
      if (!cafeModuleSelected(list)) {
        accountPatch.waiterOrderingEnabled = false;
      }
      if (!list.includes("HR Module")) {
        accountPatch.hrSoloManagerEnabled = false;
        accountPatch.hrBiometricsEnabled = false;
      }
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: accountPatch,
      });

      const fees = await resolveSignupPricing(owner.businessType, list);
      await writeApexAudit(apex.apexMemberId, "update_tenant_modules", {
        targetTinNumber: tin,
        payload: { modules: list, fees, recalcFees: shouldRecalc },
      });
      return true;
    },

    syncTenantStaffModules: async (_, { tinNumber }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const list = parseModulesJson(owner.modules);
      await syncOwnerModulesToAllUsers(tin, list);
      await writeApexAudit(apex.apexMemberId, "sync_staff_modules", {
        targetTinNumber: tin,
        payload: { modules: list },
      });
      return true;
    },

    approveModuleChangeRequest: async (_, { requestId, reviewNote }, context) => {
      const apex = assertApex(context);
      const row = await prisma.tenant_module_change_request.findUnique({
        where: { id: requestId },
      });
      if (!row || row.status !== "pending") {
        throw new Error("Module change request not found or not pending");
      }
      const tin = String(row.tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");

      const list = parseModulesJson(row.requestedModules);
      const fees = await resolveSignupPricing(owner.businessType, list);
      const feeData = owner.feesManuallySet
        ? {}
        : {
            setupFeeETB: fees.setupFeeETB,
            quarterlyFeeETB: fees.quarterlyFeeETB,
            pricingRuleId: fees.pricingRuleId,
            feesManuallySet: false,
          };
      const now = new Date();

      await prisma.user.update({
        where: { id: owner.id },
        data: {
          modules: list,
          ...feeData,
        },
      });
      await syncOwnerModulesToAllUsers(tin, list);
      const account = await ensureTenantAccount(tin, owner);
      const addingCafe =
        /\[Module change:\s*add\]/i.test(String(row.requestNote || "")) &&
        /Changed modules:.*Cafe and Restaurant/i.test(String(row.requestNote || ""));
      const accountUpdate = { modules: list };
      if (addingCafe && cafeModuleSelected(list)) {
        const nextMode =
          parseCafeOrderModeFromRequestNote(row.requestNote) || "digital";
        accountUpdate.cafeOrderMode = nextMode;
        accountUpdate.cafeOrderModeHistory = applyCafeOrderModeChange(
          account.cafeOrderModeHistory,
          nextMode,
          now,
        );
      }
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: accountUpdate,
      });
      await prisma.tenant_module_change_request.update({
        where: { id: requestId },
        data: {
          status: "approved",
          reviewedByApexMemberId: apex.apexMemberId,
          reviewedAt: now,
          reviewNote: reviewNote ? String(reviewNote).trim() : null,
          setupFeeETB: fees.setupFeeETB,
          quarterlyFeeETB: fees.quarterlyFeeETB,
        },
      });

      await writeApexAudit(apex.apexMemberId, "approve_module_change", {
        targetTinNumber: tin,
        payload: { requestId, modules: list, fees },
        reason: reviewNote,
      });
      return true;
    },

    rejectModuleChangeRequest: async (_, { requestId, reviewNote }, context) => {
      const apex = assertApex(context);
      const row = await prisma.tenant_module_change_request.findUnique({
        where: { id: requestId },
      });
      if (!row || row.status !== "pending") {
        throw new Error("Module change request not found or not pending");
      }
      await prisma.tenant_module_change_request.update({
        where: { id: requestId },
        data: {
          status: "rejected",
          reviewedByApexMemberId: apex.apexMemberId,
          reviewedAt: new Date(),
          reviewNote: reviewNote ? String(reviewNote).trim() : null,
        },
      });
      await writeApexAudit(apex.apexMemberId, "reject_module_change", {
        targetTinNumber: row.tinNumber,
        payload: { requestId },
        reason: reviewNote,
      });
      return true;
    },

    approveOrderModeChangeRequest: async (_, { requestId, reviewNote }, context) => {
      const apex = assertApex(context);
      const row = await prisma.tenant_order_mode_change_request.findUnique({
        where: { id: requestId },
      });
      if (!row || row.status !== "pending") {
        throw new Error("Order mode change request not found or not pending");
      }
      const tin = String(row.tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const nextMode = parseCafeOrderMode(row.requestedMode);
      const now = new Date();
      const account = await ensureTenantAccount(tin, owner);
      const history = applyCafeOrderModeChange(
        account.cafeOrderModeHistory,
        nextMode,
        now,
      );
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: {
          cafeOrderMode: nextMode,
          cafeOrderModeHistory: history,
        },
      });
      await prisma.tenant_order_mode_change_request.update({
        where: { id: requestId },
        data: {
          status: "approved",
          reviewedByApexMemberId: apex.apexMemberId,
          reviewedAt: now,
          reviewNote: reviewNote ? String(reviewNote).trim() : null,
        },
      });
      await writeApexAudit(apex.apexMemberId, "approve_order_mode_change", {
        targetTinNumber: tin,
        payload: { requestId, from: row.currentMode, to: nextMode },
        reason: reviewNote,
      });
      return true;
    },

    rejectOrderModeChangeRequest: async (_, { requestId, reviewNote }, context) => {
      const apex = assertApex(context);
      const row = await prisma.tenant_order_mode_change_request.findUnique({
        where: { id: requestId },
      });
      if (!row || row.status !== "pending") {
        throw new Error("Order mode change request not found or not pending");
      }
      await prisma.tenant_order_mode_change_request.update({
        where: { id: requestId },
        data: {
          status: "rejected",
          reviewedByApexMemberId: apex.apexMemberId,
          reviewedAt: new Date(),
          reviewNote: reviewNote ? String(reviewNote).trim() : null,
        },
      });
      await writeApexAudit(apex.apexMemberId, "reject_order_mode_change", {
        targetTinNumber: row.tinNumber,
        payload: { requestId },
        reason: reviewNote,
      });
      return true;
    },

    updateTenantCafeOrderMode: async (_, { tinNumber, cafeOrderMode }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const nextMode = parseCafeOrderMode(cafeOrderMode);
      const now = new Date();
      const account = await ensureTenantAccount(tin, owner);
      const current = parseCafeOrderMode(account.cafeOrderMode);
      if (current === nextMode) return true;
      const history = applyCafeOrderModeChange(
        account.cafeOrderModeHistory,
        nextMode,
        now,
      );
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: {
          cafeOrderMode: nextMode,
          cafeOrderModeHistory: history,
        },
      });
      await writeApexAudit(apex.apexMemberId, "update_cafe_order_mode", {
        targetTinNumber: tin,
        payload: { from: current, to: nextMode },
      });
      return true;
    },

    updateTenantLogo: async (_, { tinNumber, logoUrl }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const url = String(logoUrl || "").trim();
      if (!tin) throw new Error("TIN is required");
      if (!url) throw new Error("Logo URL is required");
      if (!/^https?:\/\//i.test(url)) {
        throw new Error("Logo URL must be an http(s) image URL");
      }
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      await ensureTenantAccount(tin, owner);
      const previous =
        (
          await prisma.tenant_account.findUnique({
            where: { tinNumber: tin },
            select: { logoUrl: true },
          })
        )?.logoUrl ??
        owner.LogoUrl ??
        null;
      await prisma.$transaction([
        prisma.tenant_account.update({
          where: { tinNumber: tin },
          data: { logoUrl: url },
        }),
        prisma.user.updateMany({
          where: { tinNumber: tin },
          data: { LogoUrl: url },
        }),
      ]);
      await writeApexAudit(apex.apexMemberId, "update_tenant_logo", {
        targetTinNumber: tin,
        payload: { previousLogoUrl: previous, logoUrl: url },
      });
      return true;
    },

    setTenantWaiterOrderingEnabled: async (_, { tinNumber, enabled }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const account = await ensureTenantAccount(tin, owner);
      const modules = parseModulesJson(account.modules ?? owner.modules);
      if (enabled && !cafeModuleSelected(modules)) {
        throw new Error(
          "Waiter ordering requires the Café and Restaurant module",
        );
      }
      const next = Boolean(enabled);
      if (Boolean(account.waiterOrderingEnabled) === next) return true;
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: { waiterOrderingEnabled: next },
      });
      await writeApexAudit(apex.apexMemberId, "set_waiter_ordering_enabled", {
        targetTinNumber: tin,
        payload: { enabled: next },
      });
      return true;
    },

    setTenantHrSoloManagerEnabled: async (_, { tinNumber, enabled }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const account = await ensureTenantAccount(tin, owner);
      const modules = parseModulesJson(account.modules ?? owner.modules);
      if (enabled && !modules.includes("HR Module")) {
        throw new Error("Solo HR Manager requires the HR Module");
      }
      const next = Boolean(enabled);
      if (Boolean(account.hrSoloManagerEnabled) === next) return true;
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: { hrSoloManagerEnabled: next },
      });
      await writeApexAudit(apex.apexMemberId, "set_hr_solo_manager_enabled", {
        targetTinNumber: tin,
        payload: { enabled: next },
      });
      return true;
    },

    setTenantHrBiometricsEnabled: async (_, { tinNumber, enabled }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber).trim();
      const owner = await findTenantOwner(tin);
      if (!owner) throw new Error("Tenant not found");
      const account = await ensureTenantAccount(tin, owner);
      const modules = parseModulesJson(account.modules ?? owner.modules);
      if (enabled && !modules.includes("HR Module")) {
        throw new Error("HR biometrics requires the HR Module");
      }
      const next = Boolean(enabled);
      if (Boolean(account.hrBiometricsEnabled) === next) return true;
      await prisma.tenant_account.update({
        where: { tinNumber: tin },
        data: { hrBiometricsEnabled: next },
      });
      await writeApexAudit(apex.apexMemberId, "set_hr_biometrics_enabled", {
        targetTinNumber: tin,
        payload: { enabled: next },
      });
      return true;
    },

    startApexChatWithTenant: async (_, { tinNumber, body }, context) => {
      const apex = assertApex(context);
      const tin = String(tinNumber || "").trim();
      if (!tin) throw new Error("TIN required");
      const text = String(body || "").trim();
      if (!text) throw new Error("Opening message is required");

      const result = await postApexOpeningMessageToTenant(apex, tin, text);
      await writeApexAudit(apex.apexMemberId, "start_apex_chat", {
        targetTinNumber: tin,
        payload: { threadId: result.id, hasOpeningMessage: true },
      });
      return result;
    },

    broadcastApexChatToTenants: async (_, { tinNumbers, body }, context) => {
      const apex = assertApex(context);
      const text = String(body || "").trim();
      if (!text) throw new Error("Broadcast message is required");

      const uniqueTins = [
        ...new Set(
          (Array.isArray(tinNumbers) ? tinNumbers : [])
            .map((t) => String(t || "").trim())
            .filter(Boolean),
        ),
      ];
      if (uniqueTins.length === 0) {
        throw new Error("Select at least one property");
      }
      if (uniqueTins.length > 50) {
        throw new Error("Broadcast is limited to 50 properties at once");
      }

      const threadIds = [];
      const failures = [];

      for (const tin of uniqueTins) {
        try {
          const thread = await postApexOpeningMessageToTenant(apex, tin, text);
          threadIds.push(thread.id);
        } catch (e) {
          failures.push({
            tinNumber: tin,
            message: e instanceof Error ? e.message : "Failed to send",
          });
        }
      }

      await writeApexAudit(apex.apexMemberId, "broadcast_apex_chat", {
        payload: {
          sentCount: threadIds.length,
          failedCount: failures.length,
          tinNumbers: uniqueTins,
          threadIds,
        },
      });

      return {
        sentCount: threadIds.length,
        failedCount: failures.length,
        threadIds,
        failures,
      };
    },

    sendApexFeedbackMessage: async (_, { threadId, body, imageUrl }, context) => {
      const apex = assertApex(context);
      const text = String(body || "").trim();
      const image = String(imageUrl || "").trim();
      if (!text && !image) throw new Error("Message or image required");

      const member = await prisma.apex_team_member.findUnique({
        where: { id: apex.apexMemberId },
      });

      const msg = await prisma.tenant_feedback_message.create({
        data: {
          threadId,
          senderSide: "apex",
          apexMemberId: apex.apexMemberId,
          apexDisplayName: member?.displayName || member?.UserName || "Apex Team",
          body: text,
          imageUrl: image || null,
          readByApex: true,
          readByTenant: false,
        },
      });

      await prisma.tenant_feedback_thread.update({
        where: { id: threadId },
        data: { updatedAt: new Date(), status: "open" },
      });

      return msg;
    },

    markApexFeedbackRead: async (_, { threadId }, context) => {
      assertApex(context);
      await prisma.tenant_feedback_message.updateMany({
        where: { threadId, senderSide: "tenant" },
        data: { readByApex: true },
      });
      return true;
    },

    closeFeedbackThread: async (_, { threadId, reason }, context) => {
      const apex = assertApex(context);
      await prisma.tenant_feedback_thread.update({
        where: { id: threadId },
        data: {
          status: "closed",
          closedAt: new Date(),
          closedByApexMemberId: apex.apexMemberId,
        },
      });
      await writeApexAudit(apex.apexMemberId, "close_feedback_thread", {
        payload: { threadId },
        reason,
      });
      return true;
    },

    apexCreateTenant: async (_, args, context) => {
      const apex = assertApex(context);
      return createTenantOwnerUser({
        apex,
        hotelName: args.hotelName,
        userName: args.userName,
        password: args.password,
        businessType: args.businessType,
        modules: args.modules,
        tinNumber: args.tinNumber,
        logoUrl: args.logoUrl,
        paymentChannel: args.paymentChannel,
        paymentTransactionRef: args.paymentTransactionRef,
        confirmPaymentReceived: Boolean(args.confirmPaymentReceived),
        isIllustrationTenant: Boolean(args.isIllustrationTenant),
        billingNotes: args.billingNotes,
        cafeOrderMode: args.cafeOrderMode,
        salesAgentId: args.salesAgentId ?? null,
      });
    },

    apexCreateTenantOwner: async (_, args, context) => {
      const apex = assertApex(context);
      return createOwnerForExistingTenant({
        apex,
        tinNumber: args.tinNumber,
        userName: args.userName,
        password: args.password,
        logoUrl: args.logoUrl,
        paymentChannel: args.paymentChannel,
        paymentTransactionRef: args.paymentTransactionRef,
        confirmPaymentReceived: Boolean(args.confirmPaymentReceived),
      });
    },

    apexCreateOwnerAccount: async (_, args, context) => {
      const apex = assertApex(context);
      const owner = await createPortfolioOwnerAccount({
        apex,
        userName: args.userName,
        password: args.password,
        displayName: args.displayName,
        phone: args.phone,
        email: args.email,
        linkTinNumber: args.linkTinNumber,
      });
      return {
        id: owner.id,
        userName: owner.UserName,
        displayName: owner.displayName,
        phone: owner.phone,
        email: owner.email,
        isActive: owner.isActive,
        propertyCount: args.linkTinNumber ? 1 : 0,
        createdAt: owner.createdAt,
      };
    },

    apexLinkOwnerProperty: async (_, { ownerAccountId, tinNumber, label }, context) => {
      const apex = assertApex(context);
      await linkOwnerToProperty(ownerAccountId, tinNumber, label);
      await writeApexAudit(apex.apexMemberId, "apex_link_owner_property", {
        targetTinNumber: String(tinNumber).trim(),
        payload: { ownerAccountId, label },
      });
      return true;
    },

    upsertSalesAgent: async (_, args, context) => {
      const apex = assertApex(context);
      const displayName = String(args.displayName || "").trim();
      if (!displayName) throw new Error("Sales agent name is required");
      const phone =
        args.phone != null && String(args.phone).trim() !== ""
          ? String(args.phone).trim()
          : null;
      const email =
        args.email != null && String(args.email).trim() !== ""
          ? String(args.email).trim()
          : null;
      const city =
        args.city != null && String(args.city).trim() !== ""
          ? String(args.city).trim()
          : null;
      const notes =
        args.notes != null && String(args.notes).trim() !== ""
          ? String(args.notes).trim()
          : null;
      const isActive = args.isActive == null ? true : Boolean(args.isActive);
      const payload = { displayName, phone, email, city, notes, isActive };

      let row;
      if (args.id != null) {
        row = await prisma.sales_agent.update({
          where: { id: Number(args.id) },
          data: payload,
          include: { _count: { select: { tenants: true } } },
        });
      } else {
        row = await prisma.sales_agent.create({
          data: payload,
          include: { _count: { select: { tenants: true } } },
        });
      }

      await writeApexAudit(apex.apexMemberId, "upsert_sales_agent", {
        payload: { id: row.id, displayName, isActive },
      });
      return mapSalesAgentRow(row, row._count?.tenants);
    },

    setSalesAgentActive: async (_, { id, isActive }, context) => {
      const apex = assertApex(context);
      await prisma.sales_agent.update({
        where: { id: Number(id) },
        data: { isActive: Boolean(isActive) },
      });
      await writeApexAudit(apex.apexMemberId, "set_sales_agent_active", {
        payload: { id, isActive: Boolean(isActive) },
      });
      return true;
    },

    deleteSalesAgent: async (_, { id }, context) => {
      const apex = assertApex(context);
      await prisma.sales_agent.delete({ where: { id: Number(id) } });
      await writeApexAudit(apex.apexMemberId, "delete_sales_agent", {
        payload: { id },
      });
      return true;
    },

    upsertCrystalName: async (_, args, context) => {
      const apex = assertApex(context);
      const row = await upsertCrystalNameRow(prisma, args);
      await writeApexAudit(apex.apexMemberId, "upsert_crystal_name", {
        payload: {
          id: row.id,
          crystalLabel: row.crystalLabel,
          created: args.id == null,
        },
      });
      return row;
    },

    deleteCrystalName: async (_, { id }, context) => {
      const apex = assertApex(context);
      await deleteCrystalNameRow(prisma, id);
      await writeApexAudit(apex.apexMemberId, "delete_crystal_name", {
        payload: { id },
      });
      return true;
    },

    approveCrystalNameProposal: async (_, { id, amharic, romanized, english }, context) => {
      const apex = assertApex(context);
      const reviewedBy =
        String(apex.UserName || apex.displayName || apex.apexMemberId || "").trim() ||
        String(apex.apexMemberId);
      const result = await approveCrystalNameProposalRow(prisma, {
        id,
        reviewedBy,
        amharic,
        romanized,
        english,
      });
      await writeApexAudit(apex.apexMemberId, "approve_crystal_name_proposal", {
        payload: {
          proposalId: id,
          crystalId: result.crystal?.id,
          crystalLabel: result.crystal?.crystalLabel,
        },
      });
      return result;
    },

    mergeCrystalNameProposal: async (_, { id, targetCrystalNameId }, context) => {
      const apex = assertApex(context);
      const reviewedBy =
        String(apex.UserName || apex.displayName || apex.apexMemberId || "").trim() ||
        String(apex.apexMemberId);
      const result = await mergeCrystalNameProposalRow(prisma, {
        id,
        targetCrystalNameId,
        reviewedBy,
      });
      await writeApexAudit(apex.apexMemberId, "merge_crystal_name_proposal", {
        payload: {
          proposalId: id,
          targetCrystalNameId,
          crystalLabel: result.crystal?.crystalLabel,
        },
      });
      return result;
    },

    rejectCrystalNameProposal: async (_, { id, reason }, context) => {
      const apex = assertApex(context);
      const reviewedBy =
        String(apex.UserName || apex.displayName || apex.apexMemberId || "").trim() ||
        String(apex.apexMemberId);
      const proposal = await rejectCrystalNameProposalRow(prisma, {
        id,
        reason,
        reviewedBy,
      });
      await writeApexAudit(apex.apexMemberId, "reject_crystal_name_proposal", {
        payload: { proposalId: id, reason },
      });
      return proposal;
    },

    repairCrystalNamePropagations: async (_, { take }, context) => {
      const apex = assertApex(context);
      const result = await repairCrystalNamePropagations(prisma, { take });
      await writeApexAudit(apex.apexMemberId, "repair_crystal_name_propagations", {
        payload: result,
      });
      return result;
    },

    apexImportTenantExcel: async (_, { tinNumber, kind, rows }, context) => {
      const apex = assertApex(context);
      const result = await apexImportTenantExcel({ tinNumber, kind, rows });
      await writeApexAudit(apex.apexMemberId, "apex_import_tenant_excel", {
        targetTinNumber: String(tinNumber).trim(),
        payload: {
          kind,
          importedCount: result.importedCount,
          skippedCount: result.skippedCount,
          errorCount: result.errors.length,
        },
      });
      return result;
    },
  },
};
